import express from "express";
import Stripe from "stripe";
import dotenv from "dotenv";
import { sendGA4Purchase } from "../utilities/GA4";
import { sendPlunkEvent } from "../utilities/Plunk";

dotenv.config();

export const stripe = new Stripe(process.env.STRIPE_SECRET_KEY ?? "", {
  apiVersion: "2025-01-27.acacia",
  typescript: true,
});

// ponytail: "frequent" means any earlier paid charge, checked against Stripe only; HubSpot's own rule for the stage is unconfirmed.
async function lifecycleStage(
  invoice: Stripe.Invoice,
): Promise<"new" | "frequent" | "periodic"> {
  if (invoice.subscription) return "periodic";
  const charges = await stripe.charges.list({
    customer: invoice.customer as string,
    limit: 100,
  });
  const paymentIntent =
    typeof invoice.payment_intent === "string"
      ? invoice.payment_intent
      : invoice.payment_intent?.id;
  const earlier = charges.data.some(
    (charge) => charge.paid && charge.payment_intent !== paymentIntent,
  );
  return earlier ? "frequent" : "new";
}

async function handleStripeWebhook(
  req: express.Request,
  res: express.Response,
): Promise<void> {
  const eventType = req.body?.type;

  if (!eventType) {
    res.status(400).send("Invalid request body");
    return;
  }

  console.log(`[WEBHOOK] Received Stripe event "${eventType}"`);

  if (eventType === "invoice.paid") {
    const event = req.body as Stripe.InvoicePaidEvent;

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

    await sendPlunkEvent({
      event: "donation.created",
      email: customerEmail,
      contact: {
        firstName: metadata["first-name"] || customer.name?.split(" ")[0],
        language: metadata["locale"]?.toLowerCase(),
        lifecycleStage: await lifecycleStage(event.data.object),
      },
      data: {
        amount: totalAmount / 100,
        currency: currency.toUpperCase(),
        recurring,
      },
      subscribed: metadata["newsletter"] === "true",
      idempotencyKey: event.data.object.id,
    });

    // Send GA4 purchase event
    if (clientId) {
      await sendGA4Purchase({
        clientId,
        sessionId: sessionId || undefined,
        transactionId: event.data.object.id,
        value: totalAmount / 100, // cents to euros
        currency,
        recurring,
        isCompany: metadata["is-company"] === "true",
        locale: metadata["locale"] || undefined,
      });
    }
  }

  res.status(200).send();
}

export default handleStripeWebhook;
