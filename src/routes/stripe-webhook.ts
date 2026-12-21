import express from "express";
import Stripe from "stripe";
import dotenv from "dotenv";
import { sendGA4Purchase } from "../utilities/GA4";
import { languageFields, sendPlunkEvent } from "../utilities/Plunk";

dotenv.config();

export const stripe = new Stripe(process.env.STRIPE_SECRET_KEY ?? "", {
  apiVersion: "2025-01-27.acacia",
  typescript: true,
});

export interface RawBodyRequest extends express.Request {
  rawBody?: Buffer;
}

// ponytail: counts at most 100 earlier charges on this Stripe customer; paginate if an exact number ever matters.
async function countDonations(invoice: Stripe.Invoice): Promise<number> {
  const charges = await stripe.charges.list({
    customer: invoice.customer as string,
    limit: 100,
  });
  const paymentIntent =
    typeof invoice.payment_intent === "string"
      ? invoice.payment_intent
      : invoice.payment_intent?.id;
  const earlier = charges.data.filter(
    (charge) => charge.paid && charge.payment_intent !== paymentIntent,
  );
  return earlier.length + 1;
}

async function hasActiveSubscription(customer: string): Promise<boolean> {
  const subscriptions = await stripe.subscriptions.list({
    customer,
    status: "active",
    limit: 1,
  });
  return subscriptions.data.length > 0;
}

// Before form-submitted-at existed, is-company was always "false" and only the company url told a company apart.
function isCompany(metadata: Stripe.Metadata): boolean {
  return metadata["form-submitted-at"]
    ? metadata["is-company"] === "true"
    : !!metadata["company-url"];
}

async function handleStripeWebhook(
  req: express.Request,
  res: express.Response,
): Promise<void> {
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!secret) {
    console.error("[WEBHOOK] STRIPE_WEBHOOK_SECRET not set, refusing event");
    res.status(500).send("Webhook secret not configured");
    return;
  }

  let event: Stripe.Event;
  try {
    event = stripe.webhooks.constructEvent(
      (req as RawBodyRequest).rawBody ?? "",
      req.headers["stripe-signature"] ?? "",
      secret,
    );
  } catch (error) {
    console.error(
      `[WEBHOOK] Invalid Stripe signature: ${(error as Error).message.split("\n")[0]}`,
    );
    res.status(400).send("Invalid signature");
    return;
  }
  const eventType = event.type;

  console.log(`[WEBHOOK] Received Stripe event "${eventType}"`);

  if (eventType === "invoice.paid") {
    console.log(
      `[WEBHOOK] Payment completed for session ${event.data.object.id}`,
    );
    const totalAmount = event.data.object.amount_paid;
    const currency = event.data.object.currency;
    const recurring = !!event.data.object.subscription;

    // Get Stripe Customer
    const customer = await stripe.customers.retrieve(
      event.data.object.customer as string,
    );

    const customerEmail =
      event.data.object.customer_email || (customer as Stripe.Customer).email;

    if (
      !customerEmail ||
      !totalAmount ||
      !currency ||
      typeof recurring !== "boolean"
    ) {
      console.log("[WEBHOOK] Invalid event data", event);
      res.status(400).send("Invalid event data");
      return;
    }

    if (!customer || customer.deleted) {
      console.log("[WEBHOOK] Customer not found", event);
      res.status(200).send("Customer not found");
      return;
    }

    // Get customer metadata
    const metadata = customer.metadata;
    const clientId = metadata["ga4-client-id"];
    const sessionId = metadata["ga4-session-id"];

    // Check if the customer has hubspot-integration
    if (!metadata || !metadata["hubspot-integration"]) {
      console.log(
        "[WEBHOOK] Customer lacks hubspot-integration metadata",
        event,
      );
      res.status(200).send("Customer lacks hubspot-integration metadata");
      return;
    }

    const donationNumber = await countDonations(event.data.object);

    const donation = {
      email: customerEmail,
      contact: {
        firstName: metadata["first-name"] || customer.name?.split(" ")[0],
        ...languageFields(metadata["locale"]),
        lifecycleStage: recurring
          ? "periodic"
          : donationNumber > 1
            ? "frequent"
            : "new",
        isMonthlyDonor: recurring || (await hasActiveSubscription(customer.id)),
        isCompany: isCompany(metadata),
        companyName: metadata["company-name"],
      },
      data: {
        amount: totalAmount / 100,
        currency: currency.toUpperCase(),
        recurring,
        donationNumber,
        firstMonthly:
          event.data.object.billing_reason === "subscription_create",
      },
      newsletter: {
        ticked: metadata["newsletter"] === "true",
        askedNow: false,
      },
    };

    // donation.created ends a running follow-up flow in Plunk, so donation.followup can only start a new one after it.
    for (const name of ["donation.created", "donation.followup"]) {
      const sent = await sendPlunkEvent({
        ...donation,
        event: name,
        idempotencyKey: `${event.data.object.id}:${name}`,
      });
      if (!sent) {
        res.status(500).send("Failed to reach Plunk");
        return;
      }
    }

    // Send GA4 purchase event
    if (clientId) {
      await sendGA4Purchase({
        clientId,
        sessionId: sessionId || undefined,
        transactionId: event.data.object.id,
        value: totalAmount / 100, // cents to euros
        currency,
        recurring,
        isCompany: isCompany(metadata),
        locale: metadata["locale"] || undefined,
      });
    }
  }

  res.status(200).send();
}

export default handleStripeWebhook;
