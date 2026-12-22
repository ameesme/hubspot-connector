import Stripe from "stripe";
import { getApiKeyForSite } from "./Kentaa";

const IRAISER_SITES = [4038, 4555];
const COUNTED = ["paid", "refunded", "chargedback"];

// The gift being handled now, so it is never counted as an earlier one.
export interface CurrentGift {
  source: "stripe" | "iraiser";
  id?: string;
}

async function stripeGifts(
  stripe: Stripe,
  email: string,
  current?: CurrentGift,
) {
  const { data: customers } = await stripe.customers.list({
    email,
    limit: 100,
  });
  // ponytail: reads at most 100 charges per Stripe customer, enough to find the oldest of any real donor.
  const lists = await Promise.all(
    customers.map(({ id }) =>
      stripe.charges.list({ customer: id, limit: 100 }),
    ),
  );
  return lists
    .flatMap(({ data }) => data)
    .filter(
      (charge) =>
        charge.paid &&
        !(current?.source === "stripe" && charge.payment_intent === current.id),
    )
    .map((charge) => charge.created * 1000);
}

async function iraiserGifts(email: string, current?: CurrentGift) {
  const lists = await Promise.all(
    IRAISER_SITES.map(async (site) => {
      const url = `https://api.kentaa.nl/v1/donations?${new URLSearchParams({ email, per_page: "100" })}`;
      const response = await fetch(url, {
        headers: { "X-Api-Key": getApiKeyForSite(site) },
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok)
        throw new Error(`iRaiser donations: ${response.status}`);
      const body = (await response.json()) as {
        donations: { id: number; created_at: string; payment_status: string }[];
      };
      return body.donations;
    }),
  );
  return lists
    .flat()
    .filter(
      (d) =>
        COUNTED.includes(d.payment_status) &&
        !(current?.source === "iraiser" && String(d.id) === current.id),
    )
    .map((d) => Date.parse(d.created_at));
}

// The same rule as the data server's plunk_events.py: a donor whose first gift, on any channel, came before PLUNK_GO_LIVE stays in HubSpot.
export async function isHubspotDonor(
  stripe: Stripe,
  email: string,
  current?: CurrentGift,
): Promise<boolean> {
  const goLive = Date.parse(process.env.PLUNK_GO_LIVE ?? "");
  if (Number.isNaN(goLive)) return true;
  // Stripe and iRaiser match emails exactly, while the data server ignores capitals.
  const spellings = [...new Set([email.trim(), email.trim().toLowerCase()])];
  const earlier = (
    await Promise.all(
      spellings.flatMap((spelling) => [
        stripeGifts(stripe, spelling, current),
        iraiserGifts(spelling, current),
      ]),
    )
  ).flat();
  return earlier.some((at) => at < goLive);
}
