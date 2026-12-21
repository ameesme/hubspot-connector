import express from "express";
import Stripe from "stripe";
import dotenv from "dotenv";
import { getClientIp, getCountryFromIp } from "../utilities/Geolocation";
import { getDonor } from "../utilities/Donor";
import { submitStripeDonationForm } from "../utilities/Hubspot";
import { languageFields, sendPlunkEvent } from "../utilities/Plunk";

dotenv.config();

export const stripe = new Stripe(process.env.STRIPE_SECRET_KEY ?? "", {
  apiVersion: "2025-01-27.acacia",
  typescript: true,
});

interface FormData {
  donationFrequency: "oneTime" | "monthly";
  donationAmount: string | "other";
  oneTimeCustomAmount?: string;
  monthlyCustomAmount?: string;

  email: string;
  firstName: string;
  lastName?: string;
  newsletter: boolean;
  confirmationPDF: boolean;

  isCompany: boolean;
  companyName?: string;
  companyURL?: string;
  address?: string;
  city?: string;
  country?: string;

  agreeCheck: boolean;
  campaignName?: string;
  utm?: Record<string, unknown>;
  locale?: string;
  clientId?: string;
  sessionId?: string;
}

function isFormDataValid(data: FormData): boolean {
  if (
    !data.donationFrequency ||
    !data.donationAmount ||
    !data.email ||
    !data.firstName ||
    !data.agreeCheck
  ) {
    return false;
  }

  if (data.donationAmount === "other") {
    if (
      (data.donationFrequency === "oneTime" && !data.oneTimeCustomAmount) ||
      (data.donationFrequency === "monthly" && !data.monthlyCustomAmount)
    ) {
      return false;
    }
  }

  if (data.isCompany && (!data.companyURL || !data.companyName)) {
    return false;
  }

  return true;
}

const UTM_KEYS = [
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_term",
  "utm_content",
];

// Stripe rejects metadata values over 500 characters, so a long tag must not fail the donation.
function pickUtm(body: FormData): Record<string, string> {
  const utm: Record<string, string> = {};
  for (const key of UTM_KEYS) {
    const value =
      body.utm?.[key] ?? (key === "utm_campaign" ? body.campaignName : undefined);
    if (typeof value === "string" && value.trim()) {
      utm[key] = value.trim().slice(0, 500);
    }
  }
  return utm;
}

const redirectUrlMap: Record<string, string> = {
  "nl-NL": "https://sheltersuit.com/nl/doneer/bedankt",
  nl: "https://sheltersuit.com/nl/doneer/bedankt",
  "de-DE": "https://sheltersuit.com/de/spenden/danke",
  de: "https://sheltersuit.com/de/spenden/danke",
};

async function handleCreateDonation(
  req: express.Request,
  res: express.Response,
): Promise<void> {
  const { body }: { body: FormData } = req;

  const requestBodyValid = isFormDataValid(body);
  if (!requestBodyValid) {
    res.status(400).send("Invalid request body");
    return;
  }

  const frequency = body.donationFrequency;
  const fixedAmount =
    body.donationAmount === "other" ? null : parseFloat(body.donationAmount);
  const customAmount =
    body.donationAmount === "other"
      ? body.donationFrequency === "oneTime"
        ? parseFloat(body?.oneTimeCustomAmount as string)
        : parseFloat(body?.monthlyCustomAmount as string)
      : undefined;
  const amount = customAmount || fixedAmount;
  const name = `${body.firstName}${body.lastName ? ` ${body.lastName}` : ""}`;
  const email = body.email;
  const getReceipt = body.confirmationPDF;

  if (!amount) {
    res.status(400).send("Invalid donation amount");
    return;
  }

  // Get country from IP if not provided in form
  let country = body.country;
  if (!country) {
    const clientIp = getClientIp(req);
    const detectedCountry = await getCountryFromIp(clientIp);
    if (detectedCountry) {
      country = detectedCountry;
      console.log(
        `[GEOLOCATION] Using detected country: ${country} for email: ${email}`,
      );
    }
  }

  const companyName = body.companyName?.trim() || null;
  const utm = pickUtm(body);
  const customerMetadata = {
    "company-url": body.companyURL || null,
    "company-name": companyName,
    "first-name": body.firstName,
    "hubspot-integration": "true",
    "ga4-client-id": body.clientId || null,
    "ga4-session-id": body.sessionId || null,
    // The checkbox is never posted, so the company name is the signal, as it is for HubSpot's donates_as_company.
    "is-company": companyName ? "true" : "false",
    newsletter: body.newsletter ? "true" : "false",
    // Marks this form's answers, so the data-lake can tell them from the always-"false" is-company written before.
    "form-submitted-at": new Date().toISOString(),
    locale: body.locale || null,
  };
  // campaign_name is the legacy key; readers should move to utm_campaign.
  const donationMetadata = { campaign_name: utm.utm_campaign || "none", ...utm };

  // Check if customer already exists
  const existingCustomer = await stripe.customers.list({
    email,
    limit: 1,
  });

  let stripeCustomer;

  if (existingCustomer.data.length && !existingCustomer.data[0].deleted) {
    console.log(
      `[STRIPE] Customer already exists: ${existingCustomer.data[0].id}`,
    );
    // Update customer with data
    stripeCustomer = await stripe.customers.update(
      existingCustomer.data[0].id,
      {
        name,
        address: {
          line1: body.address,
          city: body.city,
          country: country,
        },
        metadata: customerMetadata,
      },
    );
  } else {
    console.log("[STRIPE] Creating new customer");
    stripeCustomer = await stripe.customers.create({
      email,
      name,
      address: {
        line1: body.address,
        city: body.city,
        country: country,
      },
      metadata: customerMetadata,
    });
  }

  if (!stripeCustomer.id) {
    res.status(500).send("Failed to create Stripe customer");
    console.log("Failed to create Stripe customer");
    return;
  }

  // Create Stripe recurring payment intent
  const metadata = {
    email,
  };
  const baseSuccessUrl =
    (body.locale && redirectUrlMap[body.locale]) ??
    "https://sheltersuit.com/donate/thankyou";
  const transactionType = frequency === "oneTime" ? "eenmalig" : "maandelijks";
  const successUrl = `${baseSuccessUrl}?tid={CHECKOUT_SESSION_ID}&tr=${amount.toFixed(2)}&currency=EUR&tt=${transactionType}`;

  const paymentIntentData = frequency === "oneTime" && {
    receipt_email: getReceipt ? email : undefined,
    metadata: donationMetadata,
  };
  const paymentIntent = await stripe.checkout.sessions.create({
    mode: frequency === "oneTime" ? "payment" : "subscription",
    customer: stripeCustomer.id,
    invoice_creation:
      frequency === "oneTime"
        ? {
            enabled: true,
          }
        : undefined,
    line_items: [
      {
        price_data: {
          currency: "eur",
          product_data: {
            name: "Sheltersuit Donation",
          },
          unit_amount: amount * 100,
          recurring:
            frequency !== "oneTime"
              ? {
                  interval: "month",
                }
              : undefined,
        },
        quantity: 1,
      },
    ],
    metadata,
    payment_intent_data: paymentIntentData || undefined,
    // Recurring charges carry no metadata of their own; the data-lake reads the subscription's.
    subscription_data:
      frequency === "oneTime" ? undefined : { metadata: donationMetadata },
    success_url: successUrl,
    cancel_url: "https://sheltersuit.com/donate",
  });

  if (!paymentIntent.url) {
    res.status(500).send("Failed to create payment intent");
    console.log("Failed to create payment intent");
    return;
  }

  const checkoutUrl = paymentIntent.url;
  const notifyMailSystem = async () => {
    const { mailSystem } = await getDonor(stripe, email);

    // HubSpot still sends every newsletter, so it needs the sign-ups of Plunk donors too.
    if (mailSystem === "hubspot" || body.newsletter) {
      await submitStripeDonationForm({
        email,
        firstName: body.firstName,
        lastName: body.lastName,
        newsletter: body.newsletter,
        companyName: body.companyName,
        companyURL: body.companyURL,
        address: body.address,
        city: body.city,
        country,
        campaign_name: utm.utm_campaign,
        locale: body.locale,
      }).catch((error) =>
        console.error("[HUBSPOT] Failed to submit donation form:", error),
      );
    }
    if (mailSystem === "hubspot") return;

    // A donation.paid that never follows marks the donation as abandoned.
    await sendPlunkEvent({
      event: "checkout.started",
      email,
      contact: {
        firstName: body.firstName,
        ...languageFields(body.locale),
      },
      data: {
        amount,
        currency: "EUR",
        recurring: frequency !== "oneTime",
        campaign: utm.utm_campaign,
        checkoutUrl,
        checkoutExpiresAt: new Date(paymentIntent.expires_at * 1000).toISOString(),
      },
      newsletter: { ticked: !!body.newsletter, askedNow: true },
      idempotencyKey: paymentIntent.id,
    });
  };
  // Not awaited, so a slow or broken mail system never holds up a donation.
  notifyMailSystem().catch((error) =>
    console.error("[DONATION] Failed to notify mail system:", error),
  );

  res.status(200).send(
    JSON.stringify({
      redirectUrl: paymentIntent.url,
    }),
  );
  return;
}

export default handleCreateDonation;
