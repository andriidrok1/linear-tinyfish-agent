import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { verifyLinearWebhook } from "../src/signature.js";

const secret = "lin_wh_test";
const sign = (body: Buffer) => createHmac("sha256", secret).update(body).digest("hex");

describe("verifyLinearWebhook", () => {
  const now = 1_765_000_000_000;
  const body = Buffer.from(JSON.stringify({ type: "AgentSessionEvent", webhookTimestamp: now - 1_000 }));

  it("accepts a correctly signed, fresh payload", () => {
    const r = verifyLinearWebhook(body, sign(body), secret, now);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.payload.type).toBe("AgentSessionEvent");
  });

  it("rejects a wrong signature", () => {
    expect(verifyLinearWebhook(body, sign(Buffer.from("other")), secret, now).ok).toBe(false);
  });

  it("rejects a missing or malformed header", () => {
    expect(verifyLinearWebhook(body, undefined, secret, now).ok).toBe(false);
    expect(verifyLinearWebhook(body, "abc", secret, now).ok).toBe(false);
  });

  it("checks the raw bytes, so re-serialized JSON fails", () => {
    const pretty = Buffer.from(JSON.stringify(JSON.parse(body.toString()), null, 2));
    expect(verifyLinearWebhook(pretty, sign(body), secret, now).ok).toBe(false);
  });

  it("rejects payloads older than 60 seconds", () => {
    const old = Buffer.from(JSON.stringify({ webhookTimestamp: now - 61_000 }));
    const r = verifyLinearWebhook(old, sign(old), secret, now);
    expect(r).toEqual({ ok: false, reason: "webhookTimestamp outside the 60 s window", stale: true });
  });
});
