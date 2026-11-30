import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_POLICY,
  isAvailable,
  nextBench,
  pickNext,
  pickTarget,
  type KeyQuota,
} from "./rotation.ts";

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
  assert.deepEqual(d, { account: "b", reason: "exhausted" });
});

test("active is the least-used key: stay", () => {
  const d = pickTarget(quotas(quota("a", 20), quota("b", 60)), {}, "a", NOW, 0);
  assert.equal(d, null);
});

test("balance switch when gap clears hysteresis and interval elapsed", () => {
  const d = pickTarget(quotas(quota("a", 50), quota("b", 40)), {}, "a", NOW, THEN);
  assert.deepEqual(d, { account: "b", reason: "balance" });
});

test("balance switch at exactly the hysteresis gap (boundary: >= switches)", () => {
  const d = pickTarget(quotas(quota("a", 48), quota("b", 40)), {}, "a", NOW, THEN);
  assert.deepEqual(d, { account: "b", reason: "balance" });
});

test("balance switch at exactly the elapsed interval (boundary: >= switches)", () => {
  const d = pickTarget(quotas(quota("a", 50), quota("b", 10)), {}, "a", NOW, NOW - DEFAULT_POLICY.minIntervalMs);
  assert.deepEqual(d, { account: "b", reason: "balance" });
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
  assert.deepEqual(d, { account: "b", reason: "exhausted" });
});

test("keys with failed quota are unavailable", () => {
  const d = pickTarget(quotas(quota("a", 10, false), quota("b", 40)), {}, "a", NOW, 0);
  assert.deepEqual(d, { account: "b", reason: "exhausted" });
});

test("an active label with no quota at all stays put — nothing was confirmed", () => {
  const d = pickTarget(quotas(quota("b", 40), quota("c", 30)), {}, "a", NOW, 0);
  assert.equal(d, null);
});

test("isAvailable: weekly/monthly exhaustion makes the account dead regardless of 5h", () => {
  const q: KeyQuota = { label: "a", ok: true, used5h: 0, usedWeekly: 100 };
  assert.equal(isAvailable(q, undefined, NOW), false);
  const q2: KeyQuota = { label: "a", ok: true, used5h: 0, usedWeekly: 99 };
  assert.equal(isAvailable(q2, undefined, NOW), true);
});

test("isAvailable: exhausted threshold and unknown quota", () => {
  assert.equal(isAvailable(quota("a", 94), undefined, NOW), true);
  assert.equal(isAvailable(quota("a", 95), undefined, NOW), false);
  assert.equal(isAvailable(undefined, undefined, NOW), false);
});

// --- pickNext (forced variant for manual triggers) ---

test("pickNext returns the least-used available key other than the active one", () => {
  const pick = pickNext(quotas(quota("a", 10), quota("b", 40), quota("c", 30)), {}, "a", NOW);
  assert.deepEqual(pick, { account: "c" });
});

test("pickNext breaks ties by label", () => {
  const pick = pickNext(
    quotas(quota("zeta", 30), quota("alpha", 30)),
    {},
    "other",
    NOW,
  );
  assert.deepEqual(pick, { account: "alpha" });
});

test("pickNext returns null when only the active key is available", () => {
  const pick = pickNext(quotas(quota("a", 10), quota("b", 40, false)), {}, "a", NOW);
  assert.equal(pick, null);
});

test("pickNext skips benched keys", () => {
  const pick = pickNext(
    quotas(quota("a", 10), quota("b", 20), quota("c", 30)),
    { b: { deadUntil: NOW + 60_000 } },
    "a",
    NOW,
  );
  assert.deepEqual(pick, { account: "c" });
});

// --- nextBench (pure bench transition) ---

test("nextBench: exhausted quota benches until its reset time", () => {
  const bench = nextBench(quota("a", 95), undefined, NOW);
  assert.equal(bench, NOW + 3_600_000);
});

test("nextBench: below the threshold clears the bench", () => {
  const bench = nextBench(quota("a", 94), NOW + 999_999, NOW);
  assert.equal(bench, undefined);
});

test("nextBench: permanent failure needs confirmation — a single one keeps the previous bench", () => {
  const single = nextBench({ label: "a", ok: false, error: "code 401" }, undefined, NOW, undefined, undefined, 1);
  assert.equal(single, undefined);
  const confirmed = nextBench({ label: "a", ok: false, error: "code 401" }, undefined, NOW, undefined, undefined, 2);
  assert.equal(confirmed, NOW + DEFAULT_POLICY.permanentBenchMs);
  const existing = nextBench({ label: "a", ok: false, error: "code 401" }, NOW + 777, NOW, undefined, undefined, 1);
  assert.equal(existing, NOW + 777);
});

test("nextBench: transient failure keeps the previous bench", () => {
  const bench = nextBench({ label: "a", ok: false, transient: true, error: "unreachable" }, NOW + 123, NOW);
  assert.equal(bench, NOW + 123);
});

// --- transient-unknown active (monitor failures are not exhaustion) ---

test("a transiently-unknown active account is not evidence of exhaustion — stay", () => {
  const quotas = new Map<string, KeyQuota>([
    ["zai/a", { label: "zai/a", ok: false, transient: true, error: "monitor unreachable" }],
    ["kimi-coding/c", { label: "kimi-coding/c", ok: true, used5h: 5, reset5h: NOW + 3_600_000 }],
  ]);
  assert.equal(pickTarget(quotas, {}, "zai/a", NOW, 0), null);
});

test("a bench earned earlier still acts while the quota is transiently unknown", () => {
  const quotas = new Map<string, KeyQuota>([
    ["zai/a", { label: "zai/a", ok: false, transient: true, error: "monitor unreachable" }],
    ["kimi-coding/c", { label: "kimi-coding/c", ok: true, used5h: 5, reset5h: NOW + 3_600_000 }],
  ]);
  const d = pickTarget(quotas, { "zai/a": { deadUntil: NOW + 60_000 } }, "zai/a", NOW, 0);
  assert.deepEqual(d, { account: "kimi-coding/c", reason: "exhausted", cross: true });
});

test("a permanent failure of the active account still switches", () => {
  const quotas = new Map<string, KeyQuota>([
    ["zai/a", { label: "zai/a", ok: false, error: "invalid key (HTTP 401)" }],
    ["kimi-coding/c", { label: "kimi-coding/c", ok: true, used5h: 5, reset5h: NOW + 3_600_000 }],
  ]);
  const d = pickTarget(quotas, {}, "zai/a", NOW, 0);
  assert.deepEqual(d, { account: "kimi-coding/c", reason: "exhausted", cross: true });
});

test("a member cap lowers that member's threshold only", () => {
  // 49% is below a 50% cap, 50% is at it
  assert.equal(isAvailable(quota("a", 49), { maxPct: 50 }, NOW), true);
  assert.equal(isAvailable(quota("a", 50), { maxPct: 50 }, NOW), false);
  // an uncapped sibling still uses the global threshold
  assert.equal(isAvailable(quota("b", 50), undefined, NOW), true);
  assert.equal(isAvailable(quota("b", 95), undefined, NOW), false);
});

test("nextBench benches a capped member at its cap until reset", () => {
  const bench = nextBench(quota("a", 50), undefined, NOW, undefined, 50);
  assert.equal(bench, NOW + 3_600_000);
  const cleared = nextBench(quota("a", 49), NOW + 999, NOW, undefined, 50);
  assert.equal(cleared, undefined);
});

test("pickTarget moves off a capped-out active key immediately", () => {
  const states = { a: { maxPct: 30 } };
  const d = pickTarget(quotas(quota("a", 35), quota("b", 40)), states, "a", NOW, NOW);
  assert.deepEqual(d, { account: "b", reason: "exhausted" });
});

test("pickNext skips a capped-out member", () => {
  const states = { b: { maxPct: 10 } };
  const pick = pickNext(quotas(quota("a", 20), quota("b", 15)), states, "a", NOW);
  assert.equal(pick, null);
  const pick2 = pickNext(quotas(quota("a", 20), quota("b", 15), quota("c", 30)), { b: { maxPct: 10 }, c: { maxPct: 10 } }, "a", NOW);
  assert.equal(pick2, null);
});
