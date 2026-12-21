import Stripe from "stripe";

const DAY = 24 * 60 * 60 * 1000;
// HubSpot's longest donor series runs 68 days, so after this nobody is still in one.
const HUBSPOT_SERIES_DAYS = 70;
// HubSpot's activation series started in February 2026 and follows a gift by up to 40 days.
const HUBSPOT_ACTIVATION_SINCE = Date.parse("2026-01-01");
const MAIL_SYSTEM = "mail-system";

export interface Donor {
  mailSystem: "plunk" | "hubspot";
  donationNumber: number;
  hadHubspotActivation: boolean;
}

// One system per donor: Plunk, unless an earlier gift can still have a HubSpot series running.
// ponytail: reads at most 100 charges per Stripe customer; paginate if an exact donationNumber ever matters.
export async function getDonor(
  stripe: Stripe,
  email: string,
  current?: { customer: Stripe.Customer; paymentIntent?: string },
): Promise<Donor> {
  const { data: customers } = await stripe.customers.list({ email, limit: 100 });
  if (current && !customers.some(({ id }) => id === current.customer.id)) {
    customers.push(current.customer);
  }

  const lists = await Promise.all(
    customers.map(({ id }) => stripe.charges.list({ customer: id, limit: 100 })),
  );
  const earlier = lists
    .flatMap(({ data }) => data)
    .filter(
      (charge) =>
        charge.paid &&
        !(current && charge.payment_intent === current.paymentIntent),
    );
  const lastGift = Math.max(0, ...earlier.map(({ created }) => created * 1000));

  const movedToPlunk = customers.some(
    ({ metadata }) => metadata?.[MAIL_SYSTEM] === "plunk",
  );
  const inHubspotSeries = lastGift > Date.now() - HUBSPOT_SERIES_DAYS * DAY;
  // Removing the Plunk key sends every donor back to HubSpot.
  const plunkEnabled = !!process.env.PLUNK_PUBLIC_KEY;

  return {
    mailSystem:
      plunkEnabled && (movedToPlunk || !inHubspotSeries) ? "plunk" : "hubspot",
    donationNumber: earlier.length + 1,
    hadHubspotActivation: !movedToPlunk && lastGift >= HUBSPOT_ACTIVATION_SINCE,
  };
}

export async function keepInPlunk(
  stripe: Stripe,
  customer: string,
): Promise<void> {
  await stripe.customers.update(customer, {
    metadata: { [MAIL_SYSTEM]: "plunk" },
  });
}
