import { createHmac, timingSafeEqual } from "node:crypto";

export const MAX_WEBHOOK_AGE_MS = 60_000;

/** What a Linear-Signature header looks like: hex HMAC-SHA256. */
export const SIGNATURE_FORMAT = /^[0-9a-f]{64}$/i;

/**
 * `stale` means the signature is good but webhookTimestamp is old, which is what a Linear retry
 * (1 min, 1 h, 6 h later) can look like. The server answers those with 200 and drops them, so
 * Linear doesn't count them as failures and disable the webhook.
 */
export type VerifyResult = { ok: true; payload: any } | { ok: false; reason: string; stale?: boolean };

/**
 * Checks a Linear webhook the way https://linear.app/developers/webhooks describes:
 * hex HMAC-SHA256 of the raw body in `Linear-Signature`, and `webhookTimestamp`
 * (ms, inside the JSON body) no older than a minute.
 */
export function verifyLinearWebhook(
  rawBody: Buffer,
  signatureHeader: string | undefined,
  secret: string,
  now = Date.now(),
): VerifyResult {
  if (!signatureHeader || !SIGNATURE_FORMAT.test(signatureHeader)) {
    return { ok: false, reason: "missing or malformed Linear-Signature" };
  }
  const expected = createHmac("sha256", secret).update(rawBody).digest();
  if (!timingSafeEqual(expected, Buffer.from(signatureHeader, "hex"))) {
    return { ok: false, reason: "signature mismatch" };
  }
  let payload: any;
  try {
    payload = JSON.parse(rawBody.toString("utf8"));
  } catch {
    return { ok: false, reason: "body is not JSON" };
  }
  const ts = Number(payload?.webhookTimestamp);
  if (!Number.isFinite(ts) || Math.abs(now - ts) > MAX_WEBHOOK_AGE_MS) {
    return { ok: false, reason: "webhookTimestamp outside the 60 s window", stale: true };
  }
  return { ok: true, payload };
}
