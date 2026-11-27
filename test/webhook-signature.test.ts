import { describe, it, expect } from "vitest";
import { verifySignature } from "../src/services/webhook-signature.js";
import { sign } from "./fixtures/webhook.js";

const SECRET = "a-long-random-test-secret";
const body = Buffer.from('{"hello":"world"}');

describe("verifySignature", () => {
  it("accepts a correct signature", () => {
    expect(verifySignature(SECRET, body, sign(SECRET, body.toString()))).toBe(true);
  });

  it("rejects a signature made with a different secret", () => {
    expect(verifySignature(SECRET, body, sign("another-secret-entirely", body.toString()))).toBe(false);
  });

  it("rejects a body that was tampered with after signing", () => {
    const header = sign(SECRET, body.toString());
    expect(verifySignature(SECRET, Buffer.from('{"hello":"WORLD"}'), header)).toBe(false);
  });

  it("rejects missing, malformed, and wrong-length headers without throwing", () => {
    expect(verifySignature(SECRET, body, undefined)).toBe(false);
    expect(verifySignature(SECRET, body, "")).toBe(false);
    expect(verifySignature(SECRET, body, "sha1=abc")).toBe(false);
    expect(verifySignature(SECRET, body, "sha256=tooshort")).toBe(false);
  });
});