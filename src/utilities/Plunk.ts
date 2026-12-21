import dotenv from "dotenv";
dotenv.config();

// The track endpoint refuses secret keys, so this is the project's public pk_ key.
const PLUNK_PUBLIC_KEY = process.env.PLUNK_PUBLIC_KEY;
const PLUNK_API_KEY = process.env.PLUNK_API_KEY;
const PLUNK_URL = "https://next-api.useplunk.com";

type PlunkValue = string | number | boolean | undefined;

interface PlunkEvent {
  event: string;
  email: string;
  // Saved on the contact, usable in every later template.
  contact?: Record<string, PlunkValue>;
  // Only available to whatever this event triggers.
  data?: Record<string, PlunkValue>;
  // askedNow is true only while the donor is submitting the form, not for an answer read back later.
  newsletter: { ticked: boolean; askedNow: boolean };
  // Makes a retried call a no-op instead of a second trigger.
  idempotencyKey?: string;
}

// Plunk's own footer and unsubscribe page read `locale` and only know bare codes; our workflows branch on `language`.
export function languageFields(
  browserLocale?: string,
): Record<string, PlunkValue> {
  const language = browserLocale?.trim().toLowerCase();
  if (!language) return {};
  const code = language.split(/[-_]/)[0];
  return { language, locale: ["nl", "de"].includes(code) ? code : "en" };
}

async function contactExists(email: string): Promise<boolean> {
  const response = await fetch(`${PLUNK_URL}/contacts/lookup`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${PLUNK_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ emails: [email] }),
  });
  if (!response.ok) throw new Error(`Contact lookup: ${response.status}`);
  const { notFound } = (await response.json()) as { notFound: string[] };
  return notFound.length === 0;
}

// Plunk subscribes new contacts by default, and an old or empty answer must never change an existing contact.
async function subscription(
  email: string,
  { ticked, askedNow }: PlunkEvent["newsletter"],
): Promise<boolean | undefined> {
  if (ticked && askedNow) return true;
  return (await contactExists(email)) ? undefined : ticked;
}

// Resolves to false only when trying again later could succeed.
export async function sendPlunkEvent({
  event,
  email: rawEmail,
  contact = {},
  data = {},
  newsletter,
  idempotencyKey,
}: PlunkEvent): Promise<boolean> {
  if (!PLUNK_PUBLIC_KEY) {
    console.log(`[PLUNK] PLUNK_PUBLIC_KEY not set, skipping ${event}`);
    return true;
  }

  const email = rawEmail.trim().toLowerCase();
  const oneOff = Object.fromEntries(
    Object.entries(data)
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) => [key, { value, persistent: false }]),
  );

  try {
    const response = await fetch(`${PLUNK_URL}/v1/track`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${PLUNK_PUBLIC_KEY}`,
        "Content-Type": "application/json",
        ...(idempotencyKey && { "Idempotency-Key": idempotencyKey }),
      },
      body: JSON.stringify({
        event,
        email,
        subscribed: await subscription(email, newsletter),
        data: { ...contact, ...oneOff },
      }),
    });

    if (response.ok || response.status === 409) {
      console.log(`[PLUNK] ${event} sent for ${idempotencyKey ?? email}`);
      return true;
    }
    console.error(
      `[PLUNK] Failed to send ${event}: ${response.status} ${await response.text()}`,
    );
    return response.status === 422;
  } catch (error) {
    console.error(`[PLUNK] Error sending ${event}:`, error);
    return false;
  }
}
