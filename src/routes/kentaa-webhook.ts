import express from "express";
import { isHubspotDonor } from "../utilities/Donor";
import {
  submitKentaaDonationForm,
  submitStripeDonationForm,
} from "../utilities/Hubspot";
import { stripe } from "./stripe-webhook";
import {
  Donation,
  getApiKeyForSite,
  getDonation,
  isKentaaDonationComplete,
  isKentaaWebhookValid,
  KentaaWebhookData,
} from "../utilities/Kentaa";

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

  let hubspot: boolean;
  try {
    hubspot = await isHubspotDonor(stripe, donation.email, {
      source: "iraiser",
      id: String(donation.id),
    });
  } catch (error) {
    console.error("[DONOR] Failed to look up donor:", error);
    res.status(500).send("Failed to look up donor");
    return;
  }

  // New donors get their mails from Plunk, sent by the data server; HubSpot only hears about a newsletter sign-up.
  if (!hubspot) {
    if (donation.newsletter && donation.payment_status === "paid") {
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
    res.status(200).send();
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
