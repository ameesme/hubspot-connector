import Stripe from "stripe";

export interface Donor {
  mailSystem: "plunk" | "hubspot";
  donationNumber: number;
  isMonthlyDonor: boolean;
}

interface Gift {
  id: string;
  at: number;
}

// The gift being handled now, so it is never counted as an earlier one.
export interface CurrentGift {
  source: "stripe" | "iraiser";
  id?: string;
  recurring: boolean;
}

async function lakeHistory(
  email: string,
): Promise<{ gifts: Gift[]; monthly: boolean }> {
  const response = await fetch(`${process.env.DONOR_LOOKUP_URL}/history`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${process.env.DONOR_LOOKUP_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ email }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`Donor lookup: ${response.status}`);
  const body = (await response.json()) as {
    gifts: { id: string; at: string }[];
    monthly: boolean;
  };
  return {
    gifts: body.gifts.map(({ id, at }) => ({ id, at: Date.parse(at) })),
    monthly: body.monthly,
  };
}

// The data-lake refreshes hourly, so the last hour of website gifts comes from Stripe itself.
async function stripeHistory(
  stripe: Stripe,
  email: string,
): Promise<{ gifts: (Gift & { paymentIntent?: string })[]; monthly: boolean }> {
  const { data: customers } = await stripe.customers.list({
    email,
    limit: 100,
  });
  // ponytail: reads at most 100 charges per Stripe customer; paginate if an exact donationNumber ever matters.
  const [charges, subscriptions] = await Promise.all([
    Promise.all(
      customers.map(({ id }) =>
        stripe.charges.list({ customer: id, limit: 100 }),
      ),
    ),
    Promise.all(
      customers.map(({ id }) =>
        stripe.subscriptions.list({ customer: id, status: "active", limit: 1 }),
      ),
    ),
  ]);
  return {
    gifts: charges
      .flatMap(({ data }) => data)
      .filter((charge) => charge.paid)
      .map((charge) => ({
        id: charge.id,
        at: charge.created * 1000,
        paymentIntent:
          typeof charge.payment_intent === "string"
            ? charge.payment_intent
            : charge.payment_intent?.id,
      })),
    monthly: subscriptions.some(({ data }) => data.length > 0),
  };
}

// Donors whose first gift, on any channel, came before PLUNK_GO_LIVE stay in HubSpot; without that date everyone does.
export async function getDonor(
  stripe: Stripe,
  email: string,
  current?: CurrentGift,
): Promise<Donor> {
  const goLive = Date.parse(process.env.PLUNK_GO_LIVE ?? "");
  const live = await stripeHistory(stripe, email);

  let lake: Awaited<ReturnType<typeof lakeHistory>>;
  try {
    lake = await lakeHistory(email);
  } catch (error) {
    console.error(
      "[DONOR] History lookup failed, keeping donor in HubSpot:",
      error,
    );
    return {
      mailSystem: "hubspot",
      donationNumber: live.gifts.length + 1,
      isMonthlyDonor: !!current?.recurring || live.monthly,
    };
  }

  const currentIds = new Set(
    current?.source === "stripe"
      ? live.gifts
          .filter((g) => g.paymentIntent === current.id)
          .map((g) => g.id)
      : current?.id
        ? [current.id]
        : [],
  );
  const earlier = new Map<string, number>();
  for (const gift of [...lake.gifts, ...live.gifts]) {
    if (!currentIds.has(gift.id)) earlier.set(gift.id, gift.at);
  }
  const firstGift = Math.min(...earlier.values());

  return {
    mailSystem:
      process.env.PLUNK_PUBLIC_KEY &&
      !Number.isNaN(goLive) &&
      firstGift >= goLive
        ? "plunk"
        : "hubspot",
    donationNumber: earlier.size + 1,
    isMonthlyDonor: !!current?.recurring || lake.monthly || live.monthly,
  };
}
