import Stripe from "stripe";

const MAIL_SYSTEM = "mail-system";

export interface Donor {
  mailSystem: "plunk" | "hubspot";
  donationNumber: number;
}

// Donors who gave before Plunk went live stay in HubSpot; everyone who starts after that stays in Plunk.
export async function getDonor(
  stripe: Stripe,
  email: string,
  current?: { customer: Stripe.Customer; paymentIntent?: string },
): Promise<Donor> {
  const { data: customers } = await stripe.customers.list({ email, limit: 100 });
  if (current && !customers.some(({ id }) => id === current.customer.id)) {
    customers.push(current.customer);
  }

  // ponytail: reads at most 100 charges per Stripe customer; paginate if an exact donationNumber ever matters.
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
  const startedInPlunk = customers.some(
    ({ metadata }) => metadata?.[MAIL_SYSTEM] === "plunk",
  );
  // Removing the Plunk key sends every donor back to HubSpot.
  const plunkEnabled = !!process.env.PLUNK_PUBLIC_KEY;

  return {
    mailSystem:
      plunkEnabled && (startedInPlunk || earlier.length === 0)
        ? "plunk"
        : "hubspot",
    donationNumber: earlier.length + 1,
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
