import { test } from "node:test";
import assert from "node:assert/strict";
import { parseQuota } from "./monitor.ts";

/** The live response observed 2026-11-26 with a real Max-plan key. */
const liveBody = {
  code: 200,
  msg: "Operation successful",
  data: {
    limits: [
      { type: "TOKENS_LIMIT", unit: 3, number: 5, percentage: 28, nextResetTime: 1795740069142 },
      { type: "TOKENS_LIMIT", unit: 6, number: 1, percentage: 5, nextResetTime: 1796326866999 },
      {
        type: "TIME_LIMIT",
        unit: 5,
        number: 1,
        usage: 4000,
        currentValue: 0,
        remaining: 4000,
        percentage: 0,
        nextResetTime: 1796040490998,
      },
    ],
    level: "max",
  },
  success: true,
};

test("parses the live response", () => {
  const q = parseQuota(liveBody);
  assert.equal(q.ok, true);
  assert.equal(q.level, "max");
  assert.equal(q.used5h, 28);
  assert.equal(q.reset5h, 1795740069142);
  assert.equal(q.usedWeekly, 5);
  assert.equal(q.resetWeekly, 1796326866999);
});

test("errors arrive as HTTP 200 envelopes: success is the signal", () => {
  const q = parseQuota({ code: 401, msg: "token expired or incorrect", success: false });
  assert.equal(q.ok, false);
  assert.equal(q.transient, false); // permanent: bad key
  assert.match(q.error ?? "", /401/);
});

test("no coding plan is a permanent failure", () => {
  const q = parseQuota({ code: 500, msg: "当前用户不存在coding plan", success: false });
  assert.equal(q.ok, false);
  assert.equal(q.transient, false);
});

test("unknown envelope codes are transient, not verdicts on the key", () => {
  const q = parseQuota({ code: 999, msg: "weird", success: false });
  assert.equal(q.ok, false);
  assert.equal(q.transient, true);
});

test("CREDIT_LIMIT rows parse the same as TOKENS_LIMIT", () => {
  const q = parseQuota({
    success: true,
    data: {
      level: "pro",
      limits: [
        { type: "CREDIT_LIMIT", unit: 3, percentage: 61, nextResetTime: 12345 },
        { type: "CREDIT_LIMIT", unit: 6, percentage: 10 },
      ],
    },
  });
  assert.equal(q.used5h, 61);
  assert.equal(q.reset5h, 12345);
  assert.equal(q.usedWeekly, 10);
  assert.equal(q.resetWeekly, undefined);
});

test("missing rows leave fields undefined but ok", () => {
  const q = parseQuota({ success: true, data: { level: "lite", limits: [] } });
  assert.equal(q.ok, true);
  assert.equal(q.used5h, undefined);
});

test("non-object body fails transiently", () => {
  const q = parseQuota({} as never);
  assert.equal(q.ok, false);
  assert.equal(q.transient, true);
});
