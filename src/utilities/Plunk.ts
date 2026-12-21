import dotenv from "dotenv";
dotenv.config();

// The track endpoint refuses secret keys, so this is the project's public pk_ key.
const PLUNK_PUBLIC_KEY = process.env.PLUNK_PUBLIC_KEY;

type PlunkValue = string | number | boolean | undefined;

interface PlunkEvent {
  event: string;
  email: string;
  // Saved on the contact, usable in every later template.
  contact?: Record<string, PlunkValue>;
  // Only available to whatever this event triggers.
  data?: Record<string, PlunkValue>;
  // Omitted keeps an existing contact's subscription as it is.
  subscribed?: boolean;
  // Makes a retried call a no-op instead of a second trigger.
  idempotencyKey?: string;
}

// Resolves to false only when trying again later could succeed.
export async function sendPlunkEvent({
  event,
  email,
  contact = {},
  data = {},
  subscribed,
  idempotencyKey,
}: PlunkEvent): Promise<boolean> {
  if (!PLUNK_PUBLIC_KEY) {
    console.log(`[PLUNK] PLUNK_PUBLIC_KEY not set, skipping ${event}`);
    return true;
  }

  const oneOff = Object.fromEntries(
    Object.entries(data)
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) => [key, { value, persistent: false }]),
  );

  try {
    const response = await fetch("https://next-api.useplunk.com/v1/track", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${PLUNK_PUBLIC_KEY}`,
        "Content-Type": "application/json",
        ...(idempotencyKey && { "Idempotency-Key": idempotencyKey }),
      },
      body: JSON.stringify({
        event,
        email,
        subscribed,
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
