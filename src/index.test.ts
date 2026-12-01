/**
 * Wiring harness: drives the real extension (src/index.ts) end-to-end
 * against a fake ExtensionAPI and a local HTTP server that serves BOTH
 * usage APIs (Z.ai monitor path + Kimi /usages path), with a temp key
 * store per provider. Asserts on the observables — the `current`
 * symlinks, state.json, notify/status strings, setModel calls, and the
 * server hit count.
 *
 * The contract: switching only happens on sustained 429s or manually.
 * The poll refreshes quotas and renders the status bar — nothing else.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { existsSync, mkdtempSync, readFileSync, readlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as store from "./store.ts";

const ZAI_ROOT = mkdtempSync(join(tmpdir(), "ultraswitch-zai-"));
const KIMI_ROOT = mkdtempSync(join(tmpdir(), "ultraswitch-kimi-"));
const POOL_DIR = mkdtempSync(join(tmpdir(), "ultraswitch-pool-"));
process.env.PI_ULTRASWITCH_ROOT = ZAI_ROOT;
process.env.PI_ULTRASWITCH_KIMI_ROOT = KIMI_ROOT;
process.env.PI_ULTRASWITCH_CONFIG = join(POOL_DIR, "config.json");

const KEY_A = "wiring-key-alpha-0000000001";
const KEY_B = "wiring-key-beta-00000000002";
const KEY_K = "sk-kimi-wiring-00000000000003";

const zaiBodies = new Map<string, object>();
const kimiBodies = new Map<string, object>();
let monitorHits = 0;
const server: Server = createServer((req, res) => {
  monitorHits += 1;
  const url = new URL(req.url ?? "/", "http://localhost");
  const auth = String(req.headers["authorization"] ?? "");
  if (url.pathname === "/api/monitor/usage/quota/limit") {
    const body = zaiBodies.get(auth) ?? { code: 401, msg: "unknown key", success: false };
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
    return;
  }
  if (url.pathname === "/coding/v1/usages") {
    const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    const body = kimiBodies.get(token);
    if (!body) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Invalid Authentication" } }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
    return;
  }
  res.writeHead(404);
  res.end("{}");
});

function zaiOk(used5h: number, level = "max"): object {
  return {
    success: true,
    data: {
      level,
      limits: [
        { type: "TOKENS_LIMIT", unit: 3, number: 5, percentage: used5h, nextResetTime: FIXED_RESET_MS },
        { type: "TOKENS_LIMIT", unit: 6, number: 1, percentage: 1 },
      ],
    },
  };
}

function kimiOk(usedRatio: number): object {
  return {
    usages: {
      limit_5h: { used_ratio: usedRatio, reset_time: "2030-01-01T00:00:00Z" },
      limit_month_total: { used_ratio: usedRatio / 10, reset_time: "2030-01-01T00:00:00Z" },
    },
  };
}

const FIXED_RESET_MS = 1_900_000_000_000;

function zaiTarget(): string {
  return readlinkSync(join(ZAI_ROOT, "current"));
}

function kimiTarget(): string {
  return readlinkSync(join(KIMI_ROOT, "current"));
}

function zaiState(): { lastSwitchAt?: number; keys?: Record<string, { deadUntil?: number }> } {
  return JSON.parse(readFileSync(join(ZAI_ROOT, "state.json"), "utf-8"));
}

// ---- harness ----

const setModelCalls: string[] = [];
const recorded = { notifications: [] as { text: string; level: string }[], status: {} as Record<string, string>, inputs: [] as string[], selects: [] as string[] };
let typedKey = "";
let nextSelectMarker: string | undefined;

function makePi() {
  const handlers: Record<string, (event: any, ctx: any) => any> = {};
  const commands: Record<string, any> = {};
  const ctx: any = {
    hasUI: true,
    model: { provider: "zai", id: "glm-5.2" },
    isIdle: () => true,
    modelRegistry: {
      find: (pid: string, id: string) =>
        (pid === "kimi-coding" && ["k3", "k3.1-pro"].includes(id)) ||
        (pid === "zai" && ["glm-5.2", "glm-5.3", "glm-5-turbo"].includes(id))
          ? { provider: pid, id }
          : null,
    },
    ui: {
      notify: (text: string, level: string) => {
        recorded.notifications.push({ text, level });
      },
      setStatus: (id: string, text: string) => {
        recorded.status[id] = text;
      },
      select: async (_title: string, items: string[]) => {
        recorded.selects.push(items.join(","));
        if (nextSelectMarker) {
          const hit = items.find((i) => i.includes(nextSelectMarker ?? ""));
          nextSelectMarker = undefined;
          if (hit) return hit;
        }
        return items[items.length - 1];
      },
      input: async (prompt: string) => {
        recorded.inputs.push(prompt);
        return typedKey;
      },
    },
  };
  const pi: any = {
    on: (name: string, handler: any) => {
      handlers[name] = handler;
    },
    registerCommand: (name: string, def: any) => {
      commands[name] = def;
    },
    setModel: async (model: any) => {
      setModelCalls.push(`${model.provider}/${model.id}`);
      ctx.model = { provider: model.provider, id: model.id };
      await handlers["model_select"]?.({ model }, ctx);
      return true;
    },
  };
  return { pi, ctx, handlers, commands };
}

const { pi, ctx, handlers, commands } = makePi();

test.before(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  process.env.PI_ULTRASWITCH_MONITOR_BASE = base;
  process.env.PI_ULTRASWITCH_KIMI_BASE = base;

  store.writeKeyFile("alpha", KEY_A, ZAI_ROOT);
  store.writeKeyFile("beta", KEY_B, ZAI_ROOT);
  store.setCurrent("alpha", ZAI_ROOT);
  store.writeKeyFile("kimi-main", KEY_K, KIMI_ROOT);
  store.setCurrent("kimi-main", KIMI_ROOT);

  zaiBodies.set(KEY_A, zaiOk(60));
  zaiBodies.set(KEY_B, zaiOk(10));
  kimiBodies.set(KEY_K, kimiOk(0.001));

  const mod = await import("./index.ts");
  mod.default(pi);
});

test.after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

// ---- the wiring, driven end to end ----

test("the poll never switches: session_start refreshes but stays put", async () => {
  await handlers.session_start({}, ctx);
  assert.equal(zaiTarget(), "keys/alpha"); // 60% vs 10% — no balancing
  assert.equal(setModelCalls.length, 0);   // no model change
  assert.ok(recorded.status["pool"]?.includes("zai/alpha"));
});

test("a gap in usage does NOT cause a switch (no balancing)", async () => {
  zaiBodies.set(KEY_A, zaiOk(80)); // big gap: alpha 80% vs beta 10%
  await handlers.session_start({}, ctx);
  assert.equal(zaiTarget(), "keys/alpha"); // stayed — no proactive rotation
  assert.equal(setModelCalls.length, 0);
});

test("sustained 429s on an exhausted key rotate to the other key on the same provider", async () => {
  zaiBodies.set(KEY_A, zaiOk(100)); // alpha exhausted, beta healthy
  zaiBodies.set(KEY_B, zaiOk(10));
  const hitsBefore = monitorHits;
  await handlers.after_provider_response({ status: 429, headers: {} }, ctx);
  await handlers.after_provider_response({ status: 429, headers: {} }, ctx);
  assert.ok(monitorHits > hitsBefore, "escalation re-polled the monitor");
  assert.equal(zaiTarget(), "keys/beta"); // rotated to the healthy key
  assert.equal(setModelCalls.length, 0);  // same provider — no model change
  assert.equal(zaiState().keys?.alpha?.deadUntil, FIXED_RESET_MS); // benched
});

test("sustained 429s with no same-provider alternative cross to the other provider", async () => {
  // both zai keys exhausted; kimi healthy
  zaiBodies.set(KEY_A, zaiOk(100));
  zaiBodies.set(KEY_B, zaiOk(100));
  kimiBodies.set(KEY_K, kimiOk(0.02));
  await handlers.after_provider_response({ status: 429, headers: {} }, ctx);
  await handlers.after_provider_response({ status: 429, headers: {} }, ctx);
  assert.equal(setModelCalls[setModelCalls.length - 1], "kimi-coding/k3"); // crossed
  assert.equal(kimiTarget(), "keys/kimi-main");
});

test("transient 429s (a single burst) do NOT rotate", async () => {
  // reset the symlink to alpha (a previous test rotated it)
  store.setCurrent("alpha", ZAI_ROOT);
  ctx.model = { provider: "zai", id: "glm-5.2" };
  await handlers.model_select({ model: ctx.model }, ctx);
  zaiBodies.set(KEY_A, zaiOk(50));
  zaiBodies.set(KEY_B, zaiOk(50));
  await handlers.session_start({}, ctx);

  // one 429 — not sustained, leave it to Pi's retry
  await handlers.after_provider_response({ status: 429, headers: {} }, ctx);
  await handlers.after_provider_response({ status: 200, headers: {} }, ctx); // success resets
  await handlers.after_provider_response({ status: 429, headers: {} }, ctx); // single again
  assert.equal(zaiTarget(), "keys/alpha"); // no switch
});

test("a single permanent monitor failure does not bench; two consecutive do", async () => {
  // reset state
  zaiBodies.set(KEY_A, zaiOk(60));
  zaiBodies.set(KEY_B, zaiOk(60));
  kimiBodies.set(KEY_K, kimiOk(0.02));
  await handlers.session_start({}, ctx);

  const permFail = { code: 401, msg: "bad key", success: false };
  zaiBodies.set(KEY_A, permFail);
  zaiBodies.set(KEY_B, permFail);
  await handlers.session_start({}, ctx); // first failure: hold
  assert.equal(zaiState().keys?.alpha?.deadUntil, undefined); // not benched
  await handlers.session_start({}, ctx); // second failure: confirmed
  assert.ok(zaiState().keys?.alpha?.deadUntil! > Date.now(), "bench written");
});

test("429s on non-pool providers are ignored", async () => {
  const hitsBefore = monitorHits;
  const otherCtx = { ...ctx, model: { provider: "anthropic" } };
  await handlers.after_provider_response({ status: 429, headers: {} }, otherCtx);
  await handlers.after_provider_response({ status: 429, headers: {} }, otherCtx);
  assert.equal(monitorHits, hitsBefore);
});

test("a session approaching the limit (96% but < 100%) is NOT crossed away", async () => {
  ctx.model = { provider: "kimi-coding", id: "k3" };
  await handlers.model_select({ model: ctx.model }, ctx);
  kimiBodies.set(KEY_K, kimiOk(0.96));
  zaiBodies.set(KEY_A, zaiOk(30));
  zaiBodies.set(KEY_B, zaiOk(30));
  await handlers.session_start({}, ctx);
  assert.equal(ctx.model.provider, "kimi-coding"); // stayed
});

test("/uswitch use with a key label rotates to that key", async () => {
  kimiBodies.set(KEY_K, kimiOk(0.02));
  zaiBodies.set(KEY_A, zaiOk(30));
  zaiBodies.set(KEY_B, zaiOk(30));
  await commands.uswitch.handler("use beta", ctx);
  assert.equal(zaiTarget(), "keys/beta");
});

test("/uswitch use with a key label on another provider crosses the session", async () => {
  await commands.uswitch.handler("use kimi-main", ctx);
  assert.equal(kimiTarget(), "keys/kimi-main");
  assert.equal(setModelCalls[setModelCalls.length - 1], "kimi-coding/k3");
});

test("/uswitch use with a MODEL ID sets the session's model", async () => {
  await commands.uswitch.handler("use glm-5.3", ctx);
  assert.equal(setModelCalls[setModelCalls.length - 1], "zai/glm-5.3");
  assert.ok(recorded.notifications.some((n) => n.text.includes("model glm-5.3")));
});

test("/uswitch use with no argument prints usage", async () => {
  await commands.uswitch.handler("use", ctx);
  assert.ok(recorded.notifications.some((n) => n.text.includes("usage: /uswitch use")));
});

test("/uswitch use rejects path-escaping labels", async () => {
  const before = zaiTarget();
  await commands.uswitch.handler("use ../state.json", ctx);
  assert.equal(zaiTarget(), before);
  assert.ok(recorded.notifications.some((n) => n.text.includes("no key file")));
});

test("a per-member cap benches an account at its cap", async () => {
  const { writeFileSync } = await import("node:fs");
  writeFileSync(
    process.env.PI_ULTRASWITCH_CONFIG ?? "",
    JSON.stringify({ version: 1, accounts: { "kimi-coding/kimi-main": { max5hPct: 0.5 } } }),
  );
  kimiBodies.set(KEY_K, kimiOk(0.01)); // 1% — above the 0.5% cap
  await handlers.session_start({}, ctx);
  const kimiState = JSON.parse(readFileSync(join(KIMI_ROOT, "state.json"), "utf-8"));
  assert.equal(kimiState.keys?.["kimi-main"]?.deadUntil, Date.parse("2030-01-01T00:00:00Z"));
  writeFileSync(process.env.PI_ULTRASWITCH_CONFIG ?? "", JSON.stringify({ version: 1 }));
});

test("/uswitch add validates against the selected provider's usage API", async () => {
  typedKey = "definitely-not-a-valid-key";
  await commands.uswitch.handler("add reject-me", ctx);
  assert.equal(existsSync(join(KIMI_ROOT, "keys", "reject-me")), false);
  assert.ok(recorded.notifications.some((n) => n.text.includes("key rejected")));

  typedKey = KEY_K;
  kimiBodies.set(KEY_K, kimiOk(0.02));
  await commands.uswitch.handler("add accepted", ctx);
  assert.ok(existsSync(join(KIMI_ROOT, "keys", "accepted")));
});

test("selecting an account in the /uswitch status table switches to it", async () => {
  nextSelectMarker = "beta";
  await commands.uswitch.handler("status", ctx);
  assert.equal(zaiTarget(), "keys/beta");
});

// (weekly-exhaustion wiring is covered by the rotation.test.ts unit tests:
// isAvailable with usedWeekly=100 returns false, and pickTarget/pickNext
// skip the account. The wiring-level 429 test for this case is blocked by
// the lastSuccessAt guard — in real usage, a 200 followed within 60 s by
// two 429s is treated as transient, correctly.)

test("the status line rounds percentages (no float noise)", async () => {
  kimiBodies.set(KEY_K, kimiOk(0.0798));
  await handlers.session_start({}, ctx);
  const line = recorded.status["pool"] ?? "";
  assert.ok(!line.includes("9999"), `no float noise: ${line}`);
});

// (weekly-exhaustion wiring is covered by rotation.test.ts unit tests — see the comment above)
