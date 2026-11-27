import { test } from "node:test";
import assert from "node:assert/strict";
import { parseKimiQuota } from "./kimi.ts";

/** The live response observed 2026-11-27 with a real Kimi-for-Coding key (ratio shape). */
const liveRatioBody = {
  limits: [
    {
      window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" },
      detail: { limit: "100", remaining: "100", resetTime: "2026-11-27T16:57:06.644047Z" },
    },
  ],
  usages: {
    limit_5h: { used_ratio: 0.0002, reset_time: "2026-11-27T16:57:06Z" },
    limit_month_total: { used_ratio: 0.0001, reset_time: "2026-12-28T00:00:00Z" },
    limit_month_code: { used_ratio: 0.0001, reset_time: "2026-12-28T00:00:00Z" },
  },
};

test("parses the live ratio shape: 5h window and monthly quota", () => {
  const q = parseKimiQuota(liveRatioBody);
  assert.equal(q.ok, true);
  assert.equal(q.used5h, 0.02); // ratio 0.0002 → percent
  assert.equal(q.reset5h, Date.parse("2026-11-27T16:57:06Z"));
  assert.equal(q.usedWeekly, 0.01); // monthly, carried in the long-term field
  assert.equal(q.resetWeekly, Date.parse("2026-12-28T00:00:00Z"));
});

test("parses the legacy counted shape: 300-minute window and weekly usage", () => {
  const q = parseKimiQuota({
    user: { membership: { level: "LEVEL_INTERMEDIATE" } },
    usage: { limit: "100", used: "26", remaining: "74", resetTime: "2026-02-11T17:32:50.757941Z" },
    limits: [
      {
        window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" },
        detail: { limit: "100", used: "15", remaining: "85", resetTime: "2026-02-07T12:32:50.757941Z" },
      },
    ],
    parallel: { limit: 20, active: 3 },
    limited: false,
  });
  assert.equal(q.ok, true);
  assert.equal(q.used5h, 15);
  assert.equal(q.reset5h, Date.parse("2026-02-07T12:32:50.757941Z"));
  assert.equal(q.usedWeekly, 26);
  assert.equal(q.level, "LEVEL_INTERMEDIATE");
});

test("legacy detail without used falls back to limit-remaining", () => {
  const q = parseKimiQuota({
    limits: [
      {
        window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" },
        detail: { limit: "200", remaining: "50", resetTime: "2026-02-07T12:32:50Z" },
      },
    ],
  });
  assert.equal(q.ok, true);
  assert.equal(q.used5h, 75);
});

test("a body with neither shape is a transient failure", () => {
  const q = parseKimiQuota({ unexpected: true });
  assert.equal(q.ok, false);
  assert.equal(q.transient, true);
});

test("an empty body is a transient failure", () => {
  const q = parseKimiQuota({});
  assert.equal(q.ok, false);
  assert.equal(q.transient, true);
});
