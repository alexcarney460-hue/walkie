import { expect, test } from "bun:test";
import { EligibilityCache } from "../../src/daemon/memory/eligibility-cache.ts";

test("eligibility cache reuses only an unchanged safe observation", () => {
  let checks = 0;
  const cache = new EligibilityCache<string>((row) => { checks++; return !row.includes("changed"); }, 2);
  expect(cache.safe(1, '["project","ordinary"]')).toBe(true);
  expect(cache.safe(1, '["project","ordinary"]')).toBe(true);
  expect(checks).toBe(1);
  expect(cache.safe(1, '["project","changed"]')).toBe(false);
  expect(cache.safe(1, '["project","changed"]')).toBe(false);
  expect(checks).toBe(3);
  expect(cache.safe(2, '["project","ordinary"]')).toBe(true);
  expect(checks).toBe(4);
});

test("a failed verifier is never cached and the bounded cache evicts old entries", () => {
  let checks = 0;
  let fail = true;
  const cache = new EligibilityCache<string>(() => { if (fail) throw new Error("fixture"); checks++; return true; }, 1);
  expect(() => cache.safe(1, "one")).toThrow("fixture");
  fail = false;
  expect(cache.safe(1, "one")).toBe(true);
  expect(cache.safe(2, "two")).toBe(true);
  expect(cache.safe(1, "one")).toBe(true);
  expect(checks).toBe(3);
});
