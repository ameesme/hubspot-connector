import express from "express";
import Stripe from "stripe";
import dotenv from "dotenv";
import { isHubspotDonor } from "../utilities/Donor";
import { sendGA4Purchase } from "../utilities/GA4";
import { submitStripePaymentReceipt } from "../utilities/Hubspot";

dotenv.config();

export const stripe = new Stripe(process.env.STRIPE_SECRET_KEY ?? "", {
  apiVersion: "2025-01-27.acacia",
  typescript: true,
});

export interface RawBodyRequest extends express.Request {
  rawBody?: Buffer;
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

  if (eventType === "invoice.paid" || eventType === "invoice.payment_failed") {
    const invoice = event.data.object;
    const paid = eventType === "invoice.paid";
    console.log(
      `[WEBHOOK] Payment ${paid ? "completed" : "failed"} for invoice ${invoice.id}`,
    );
    const totalAmount = paid ? invoice.amount_paid : 0;
    const currency = invoice.currency;
    const recurring = !!invoice.subscription;

    // Get Stripe Customer
    const customer = await stripe.customers.retrieve(
      invoice.customer as string,
    );

    const customerEmail =
      invoice.customer_email || (customer as Stripe.Customer).email;

    if (
      !customerEmail ||
      (paid && !totalAmount) ||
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

    // New donors get their mails from Plunk, which the data server tells about this payment.
    let hubspot: boolean;
    try {
      hubspot = await isHubspotDonor(stripe, customerEmail, {
        source: "stripe",
        id:
          typeof invoice.payment_intent === "string"
            ? invoice.payment_intent
            : invoice.payment_intent?.id,
      });
    } catch (error) {
      console.error("[DONOR] Failed to look up donor:", error);
      res.status(500).send("Failed to look up donor");
      return;
    }
    console.log(
      `[WEBHOOK] ${invoice.id} is for a ${hubspot ? "HubSpot" : "Plunk"} donor`,
    );

    if (hubspot) {
      try {
        await submitStripePaymentReceipt({
          email: customerEmail,
          amountInCents: totalAmount,
          currency,
          recurring,
          companyURL: metadata["company-url"],
          payment_status: paid ? "Yes" : "No",
        });
      } catch (error) {
        console.error("[HUBSPOT] Failed to submit payment receipt:", error);
        res.status(500).send("Failed to reach HubSpot");
        return;
      }
    }

    // Send GA4 purchase event
    if (paid && clientId) {
      await sendGA4Purchase({
        clientId,
        sessionId: sessionId || undefined,
        transactionId: invoice.id,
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
