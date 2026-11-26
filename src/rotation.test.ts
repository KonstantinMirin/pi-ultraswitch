import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_POLICY, isAvailable, pickTarget, type KeyQuota } from "./rotation.ts";

const NOW = 1_000_000_000_000;
const THEN = NOW - DEFAULT_POLICY.minIntervalMs - 1;

function quota(label: string, used: number, ok = true): KeyQuota {
  return { label, ok, used5h: used, reset5h: NOW + 3_600_000 };
}

function quotas(...qs: KeyQuota[]): Map<string, KeyQuota> {
  return new Map(qs.map((q) => [q.label, q]));
}

test("single key: stay put", () => {
  const d = pickTarget(quotas(quota("a", 50)), {}, "a", NOW, 0);
  assert.equal(d, null);
});

test("active exhausted: switch immediately to least-used, no interval wait", () => {
  const d = pickTarget(quotas(quota("a", 99), quota("b", 30)), {}, "a", NOW, NOW);
  assert.deepEqual(d, { label: "b", reason: "exhausted" });
});

test("active is the least-used key: stay", () => {
  const d = pickTarget(quotas(quota("a", 20), quota("b", 60)), {}, "a", NOW, 0);
  assert.equal(d, null);
});

test("balance switch when gap clears hysteresis and interval elapsed", () => {
  const d = pickTarget(quotas(quota("a", 50), quota("b", 40)), {}, "a", NOW, THEN);
  assert.deepEqual(d, { label: "b", reason: "balance" });
});

test("no balance switch below the hysteresis gap", () => {
  const d = pickTarget(quotas(quota("a", 46), quota("b", 40)), {}, "a", NOW, THEN);
  assert.equal(d, null);
});

test("no balance switch inside the minimum interval", () => {
  const d = pickTarget(quotas(quota("a", 50), quota("b", 10)), {}, "a", NOW, NOW - 1_000);
  assert.equal(d, null);
});

test("deadUntil benches a key", () => {
  const d = pickTarget(quotas(quota("a", 20), quota("b", 40)), { b: { deadUntil: NOW + 60_000 } }, "a", NOW, THEN);
  assert.equal(d, null);
  const d2 = pickTarget(quotas(quota("a", 99), quota("b", 40)), { b: { deadUntil: NOW + 60_000 } }, "a", NOW, 0);
  assert.equal(d2, null); // no candidates at all
});

test("expired deadUntil no longer benches", () => {
  const d = pickTarget(quotas(quota("a", 99), quota("b", 40)), { b: { deadUntil: NOW - 1 } }, "a", NOW, 0);
  assert.deepEqual(d, { label: "b", reason: "exhausted" });
});

test("keys with failed quota are unavailable", () => {
  const d = pickTarget(quotas(quota("a", 10, false), quota("b", 40)), {}, "a", NOW, 0);
  assert.deepEqual(d, { label: "b", reason: "exhausted" });
});

test("unknown active label switches to best available", () => {
  const d = pickTarget(quotas(quota("b", 40), quota("c", 30)), {}, "a", NOW, 0);
  assert.deepEqual(d, { label: "c", reason: "exhausted" });
});

test("isAvailable: exhausted threshold and unknown quota", () => {
  assert.equal(isAvailable(quota("a", 94), undefined, NOW), true);
  assert.equal(isAvailable(quota("a", 95), undefined, NOW), false);
  assert.equal(isAvailable(undefined, undefined, NOW), false);
});
