import express from "express";
import { getDonor } from "../utilities/Donor";
import {
  submitKentaaDonationForm,
  submitStripeDonationForm,
} from "../utilities/Hubspot";
import { languageFields, sendPlunkEvent } from "../utilities/Plunk";
import { stripe } from "./stripe-webhook";
import {
  Donation,
  getApiKeyForSite,
  getDonation,
  isKentaaDonationComplete,
  isKentaaWebhookValid,
  KentaaWebhookData,
} from "../utilities/Kentaa";

// iRaiser repeats an update whenever a donation changes, and Plunk only remembers a key for 24 hours.
const RECENT_PAYMENT_MS = 48 * 60 * 60 * 1000;

async function sendToPlunk(
  donation: Donation,
  donationNumber: number,
  isMonthlyDonor: boolean,
  res: express.Response,
): Promise<void> {
  const paidAt = Date.parse(donation.payment_status_at);
  if (
    donation.payment_status !== "paid" ||
    !(Date.now() - paidAt < RECENT_PAYMENT_MS)
  ) {
    res.status(200).send("Skipped: not a new payment");
    return;
  }

  // HubSpot still sends every newsletter, so it needs the sign-ups of Plunk donors too.
  if (donation.newsletter) {
    await submitStripeDonationForm({
      email: donation.email,
      firstName: donation.first_name,
      lastName: donation.last_name,
      newsletter: true,
      locale: donation.locale,
    }).catch((error) =>
      console.error("[HUBSPOT] Failed to submit newsletter sign-up:", error),
    );
  }

  const company = donation.company?.trim();
  const sent = await sendPlunkEvent({
    event: "donation.paid",
    email: donation.email,
    contact: {
      firstName: donation.first_name,
      ...languageFields(donation.locale),
      lifecycleStage: donationNumber > 1 ? "frequent" : "new",
      isMonthlyDonor,
      isCompany: !!company,
      companyName: company || undefined,
    },
    data: {
      amount: parseFloat(donation.total_amount),
      currency: donation.currency.toUpperCase(),
      recurring: false,
      donationNumber,
      firstMonthly: false,
      source: "iraiser",
    },
    newsletter: { ticked: donation.newsletter, askedNow: true },
    idempotencyKey: `iraiser-${donation.id}`,
  });
  res.status(sent ? 200 : 500).send(sent ? undefined : "Failed to reach Plunk");
}

async function handleKentaaWebhook(
  req: express.Request,
  res: express.Response,
): Promise<void> {
  const { body }: { body: KentaaWebhookData } = req;
  const requestBodyValid = isKentaaWebhookValid(body);

  if (!requestBodyValid) {
    res.status(400).send("Invalid request body");
    return;
  }

  if (body.event_type !== "donations.update") {
    console.log(
      `[WEBHOOK] Ignoring event "${body.event_type}" for ${body.object_type} "${body.object_id}"`,
    );
    res.status(200).send();
    return;
  }

  console.log(
    `[WEBHOOK] Received donation update for donation "${body.object_id}"`,
  );

  // Lookup Donation
  const donationId = body.object_id;
  let donation: Donation | null = null;
  try {
    const apiKey = getApiKeyForSite(body.site_id);
    donation = await getDonation(apiKey, donationId);
  } catch (error) {
    console.error(error);
    console.log(`[KENTAA] Failed to fetch donation "${body.object_id}"`);

    res.status(500).send("Failed to fetch donation");
    return;
  }

  if (!donation) {
    console.log(`[KENTAA] No donation found for id "${body.object_id}"`);

    res.status(500).send("Failed to fetch donation");
    return;
  }

  // Check if requested details are provided
  const donationComplete = isKentaaDonationComplete(donation);

  if (!donationComplete) {
    console.log(
      `[KENTAA] Missing donation details for donation "${body.object_id}"`,
    );

    res.status(200).send("Skipped: donation details are incomplete");
    return;
  }

  let mailSystem: "plunk" | "hubspot",
    donationNumber: number,
    isMonthlyDonor: boolean;
  try {
    ({ mailSystem, donationNumber, isMonthlyDonor } = await getDonor(
      stripe,
      donation.email,
      { source: "iraiser", id: String(donation.id), recurring: false },
    ));
  } catch (error) {
    console.error("[DONOR] Failed to look up donor:", error);
    res.status(500).send("Failed to look up donor");
    return;
  }
  console.log(`[KENTAA] Donation "${donation.id}" goes to ${mailSystem}`);

  if (mailSystem === "plunk") {
    await sendToPlunk(donation, donationNumber, isMonthlyDonor, res);
    return;
  }

  // Submit form in HubSpot
  console.log(
    `[HUBSPOT] Submitting form in Hubspot with email "${donation.email}"`,
  );

  try {
    const formResult = await submitKentaaDonationForm({
      email: donation.email,
      firstname: donation.first_name,
      lastname: donation.last_name,
      hs_language: donation.locale,
      subscribeOneOnOne: donation.newsletter,
      subscribeNews: donation.newsletter,
      amount: parseFloat(donation.total_amount),
      actionId: donation.site_id,
      company: donation.company,
    });
    console.log(formResult);
  } catch (error) {
    console.log(
      `[HUBSPOT] Failed submitting form in Hubspot with email "${donation.email}"`,
    );
    console.error(error);
    res.status(500).send("Failed to submit form");
    return;
  }

  res.status(200).send();
  return;
}

export default handleKentaaWebhook;
