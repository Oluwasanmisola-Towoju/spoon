import { describe, expect, it } from "vitest";
import { envSchema } from "../src/config/env.js";

describe("SECRET_SCANNING_ENABLED", () => {
  it.each([[undefined, false], ["", false], ["false", false], ["true", true]])("reads %j as %s", (value, expected) => {
    expect(envSchema.parse({ SECRET_SCANNING_ENABLED: value }).SECRET_SCANNING_ENABLED).toBe(expected);
  });

  it("refuses a misspelled switch instead of guessing", () => {
    expect(envSchema.safeParse({ SECRET_SCANNING_ENABLED: "ture" }).success).toBe(false);
  });
});
