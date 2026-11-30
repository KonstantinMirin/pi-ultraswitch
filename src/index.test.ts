/**
 * Wiring harness: drives the real extension (src/index.ts) end-to-end
 * against a fake ExtensionAPI and a local HTTP server that serves BOTH
 * usage APIs (Z.ai monitor path + Kimi /usages path), with a temp key
 * store per provider. Asserts on the observables — the `current`
 * symlinks, state.json, notify/status strings, setModel calls, and the
 * server hit count.
 *
 * The new architecture is per-session: each session's model determines
 * its provider, and only that session crosses providers when its own
 * provider runs dry.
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

test("session_start polls all providers and balance-rotates within zai only", async () => {
  await handlers.session_start({}, ctx);
  assert.equal(zaiTarget(), "keys/beta"); // alpha 60% vs beta 10% → balance, same provider
  assert.equal(kimiTarget(), "keys/kimi-main"); // untouched
  assert.equal(setModelCalls.length, 0); // no model change for a within-provider switch
  assert.ok(recorded.status["pool"]?.includes("zai/beta"));
  assert.ok(recorded.notifications.some((n) => n.text.includes("zai/beta")));
});

test("when zai runs dry THIS session crosses to kimi (per-session, not global)", async () => {
  zaiBodies.set(KEY_A, zaiOk(100));
  zaiBodies.set(KEY_B, zaiOk(100));
  await handlers.session_start({}, ctx);
  assert.equal(setModelCalls[setModelCalls.length - 1], "kimi-coding/k3"); // THIS session crossed
  assert.equal(kimiTarget(), "keys/kimi-main");
  assert.ok(recorded.notifications.some((n) => n.text.includes("crossed")));
});

test("a session already on kimi is NOT affected when zai runs dry", async () => {
  // simulate another session that's already on kimi
  // (this session crossed in the previous test; zai is dry)
  zaiBodies.set(KEY_A, zaiOk(100));
  zaiBodies.set(KEY_B, zaiOk(100));
  kimiBodies.set(KEY_K, kimiOk(0.02)); // kimi healthy
  const modelCallsBefore = setModelCalls.length;
  await handlers.session_start({}, ctx);
  // this session is on kimi; zai being dry doesn't cause any model change for it
  assert.equal(setModelCalls.length, modelCallsBefore);
});

test("when kimi runs dry THIS session crosses back to zai", async () => {
  kimiBodies.set(KEY_K, kimiOk(1.0)); // 100% of the 5h window
  zaiBodies.set(KEY_A, zaiOk(60)); // zai recovered
  await handlers.session_start({}, ctx);
  assert.equal(setModelCalls[setModelCalls.length - 1], "zai/glm-5.2");
  assert.equal(zaiTarget(), "keys/alpha"); // best zai account
});

test("sustained 429s on zai escalate and rotate within the provider", async () => {
  zaiBodies.set(KEY_A, zaiOk(60));
  zaiBodies.set(KEY_B, zaiOk(10));
  kimiBodies.set(KEY_K, kimiOk(0.001));
  await handlers.session_start({}, ctx); // poll: no switch (interval gate)

  zaiBodies.set(KEY_A, zaiOk(100)); // active alpha dries between polls
  const hitsBefore = monitorHits;
  await handlers.after_provider_response({ status: 429, headers: {} }, ctx);
  await handlers.after_provider_response({ status: 429, headers: {} }, ctx);
  assert.ok(monitorHits > hitsBefore, "escalation re-polled the monitor");
  assert.equal(zaiTarget(), "keys/beta");
  assert.equal(zaiState().keys?.alpha?.deadUntil, FIXED_RESET_MS);
});

test("a single permanent monitor failure does not cross; two consecutive do", async () => {
  zaiBodies.set(KEY_A, zaiOk(60));
  zaiBodies.set(KEY_B, zaiOk(60));
  kimiBodies.set(KEY_K, kimiOk(0.001));
  await handlers.session_start({}, ctx);
  assert.equal(ctx.model.provider, "zai"); // home = zai

  const permFail = { code: 401, msg: "bad key", success: false };
  zaiBodies.set(KEY_A, permFail);
  zaiBodies.set(KEY_B, permFail);
  await handlers.session_start({}, ctx); // first failure: hold
  assert.equal(ctx.model.provider, "zai"); // still home, no cross
  assert.equal(zaiState().keys?.alpha?.deadUntil, undefined);

  await handlers.session_start({}, ctx); // second failure: confirmed
  assert.equal(ctx.model.provider, "kimi-coding"); // crossed
  assert.ok(zaiState().keys?.alpha?.deadUntil! > Date.now(), "bench written");

  // zai recovers: quotas healthy again → cross-back to the home model
  zaiBodies.set(KEY_A, zaiOk(30));
  zaiBodies.set(KEY_B, zaiOk(30));
  const { writeFileSync } = await import("node:fs");
  writeFileSync(process.env.PI_ULTRASWITCH_CONFIG ?? "", JSON.stringify({ version: 1, policy: { crossMinIntervalMs: 0 } }));
  await handlers.session_start({}, ctx);
  assert.equal(ctx.model.provider, "zai");
  assert.equal(ctx.model.id, "glm-5.2");
  assert.ok(recorded.notifications.some((n) => n.text.includes("back on zai/glm-5.2")));

  // cleanup: restore the default config
  writeFileSync(process.env.PI_ULTRASWITCH_CONFIG ?? "", JSON.stringify({ version: 1 }));
});

test("cross-back respects the cooldown", async () => {
  const { writeFileSync } = await import("node:fs");
  zaiBodies.set(KEY_A, zaiOk(100));
  zaiBodies.set(KEY_B, zaiOk(100));
  kimiBodies.set(KEY_K, kimiOk(0.001));
  await handlers.session_start({}, ctx);
  assert.equal(ctx.model.provider, "kimi-coding"); // crossed away

  zaiBodies.set(KEY_A, zaiOk(30));
  zaiBodies.set(KEY_B, zaiOk(30));
  writeFileSync(process.env.PI_ULTRASWITCH_CONFIG ?? "", JSON.stringify({ version: 1, policy: { crossMinIntervalMs: 3_600_000 } }));
  await handlers.session_start({}, ctx);
  assert.equal(ctx.model.provider, "kimi-coding"); // cooldown holds: no cross-back yet

  writeFileSync(process.env.PI_ULTRASWITCH_CONFIG ?? "", JSON.stringify({ version: 1, policy: { crossMinIntervalMs: 0 } }));
  await handlers.session_start({}, ctx);
  assert.equal(ctx.model.provider, "zai"); // cooldown cleared: cross-back
  writeFileSync(process.env.PI_ULTRASWITCH_CONFIG ?? "", JSON.stringify({ version: 1 }));
});

test("a manual /model after crossing prevents automatic cross-back", async () => {
  zaiBodies.set(KEY_A, zaiOk(100));
  zaiBodies.set(KEY_B, zaiOk(100));
  kimiBodies.set(KEY_K, kimiOk(0.001));
  await handlers.session_start({}, ctx);
  assert.equal(ctx.model.provider, "kimi-coding"); // crossed away from zai

  // user manually picks a kimi model — that becomes the new home
  ctx.model = { provider: "kimi-coding", id: "k3.1-pro" };
  await handlers.model_select({ model: ctx.model }, ctx);

  zaiBodies.set(KEY_A, zaiOk(30));
  zaiBodies.set(KEY_B, zaiOk(30));
  const { writeFileSync } = await import("node:fs");
  writeFileSync(process.env.PI_ULTRASWITCH_CONFIG ?? "", JSON.stringify({ version: 1, policy: { crossMinIntervalMs: 0 } }));
  await handlers.session_start({}, ctx);
  assert.equal(ctx.model.provider, "kimi-coding"); // stays where the user put it
  assert.equal(ctx.model.id, "k3.1-pro");
  writeFileSync(process.env.PI_ULTRASWITCH_CONFIG ?? "", JSON.stringify({ version: 1 }));
});

test("a session approaching the limit (96% but < 100%) is NOT crossed away", async () => {
  // put the session on kimi (healthy)
  ctx.model = { provider: "kimi-coding", id: "k3" };
  await handlers.model_select({ model: ctx.model }, ctx);
  kimiBodies.set(KEY_K, kimiOk(0.001));
  zaiBodies.set(KEY_A, zaiOk(60));
  zaiBodies.set(KEY_B, zaiOk(60));
  await handlers.session_start({}, ctx);
  assert.equal(ctx.model.provider, "kimi-coding"); // on kimi, healthy

  // kimi approaches the wall (96% of 5h) but requests still work
  kimiBodies.set(KEY_K, kimiOk(0.96));
  await handlers.session_start({}, ctx);
  assert.equal(ctx.model.provider, "kimi-coding"); // stayed — not crossed
});

test("a session at 100% of the 5h window IS crossed away", async () => {
  // session is on kimi from the previous test
  kimiBodies.set(KEY_K, kimiOk(1.0)); // fully exhausted
  zaiBodies.set(KEY_A, zaiOk(30));
  zaiBodies.set(KEY_B, zaiOk(30));
  await handlers.session_start({}, ctx);
  assert.equal(ctx.model.provider, "zai"); // crossed
  assert.equal(setModelCalls[setModelCalls.length - 1], "zai/glm-5.2");
});

test("a session at 100% weekly but 0% of 5h IS crossed away (weekly exhaustion)", async () => {
  // user picks k3 again
  ctx.model = { provider: "kimi-coding", id: "k3" };
  await handlers.model_select({ model: ctx.model }, ctx);
  assert.equal(ctx.model.provider, "kimi-coding");

  // kimi: 5h is 0% but monthly is exhausted (requests will 1310)
  kimiBodies.set(KEY_K, { usages: { limit_5h: { used_ratio: 0, reset_time: "2030-01-01T00:00:00Z" }, limit_month_total: { used_ratio: 1.0, reset_time: "2030-01-01T00:00:00Z" } } });
  zaiBodies.set(KEY_A, zaiOk(30));
  zaiBodies.set(KEY_B, zaiOk(30));
  await handlers.session_start({}, ctx);
  assert.equal(ctx.model.provider, "zai"); // crossed away from the dead account
});

test("crossing does NOT land on an account whose weekly is exhausted", async () => {
  // kimi dries → cross to zai. key-a has 0%/5h but 100% weekly (dead).
  // zai-postindustria (beta) is healthy. The cross should land on beta.
  ctx.model = { provider: "kimi-coding", id: "k3" };
  await handlers.model_select({ model: ctx.model }, ctx);
  kimiBodies.set(KEY_K, kimiOk(1.0)); // kimi exhausted
  zaiBodies.set(KEY_A, { success: true, data: { level: "max", limits: [
    { type: "TOKENS_LIMIT", unit: 3, percentage: 0, nextResetTime: FIXED_RESET_MS },
    { type: "TOKENS_LIMIT", unit: 6, percentage: 100, nextResetTime: FIXED_RESET_MS },
  ] } }); // key-a: 5h=0%, weekly=100% (dead)
  zaiBodies.set(KEY_B, zaiOk(30)); // beta healthy
  await handlers.session_start({}, ctx);
  assert.equal(ctx.model.provider, "zai");
  assert.equal(zaiTarget(), "keys/beta"); // landed on the healthy account, not the weekly-dead one
});

test("429s on non-pool providers are ignored", async () => {
  const hitsBefore = monitorHits;
  const otherCtx = { ...ctx, model: { provider: "anthropic" } };
  await handlers.after_provider_response({ status: 429, headers: {} }, otherCtx);
  await handlers.after_provider_response({ status: 429, headers: {} }, otherCtx);
  assert.equal(monitorHits, hitsBefore);
});

test("/uswitch use with a key label crosses the session to the other provider", async () => {
  kimiBodies.set(KEY_K, kimiOk(0.02)); // healthy so the poll after use doesn't cross back
  zaiBodies.set(KEY_A, zaiOk(30));
  zaiBodies.set(KEY_B, zaiOk(30));
  await commands.uswitch.handler("use kimi-main", ctx);
  assert.equal(kimiTarget(), "keys/kimi-main");
  assert.equal(setModelCalls[setModelCalls.length - 1], "kimi-coding/k3");
});

test("/uswitch use with a MODEL ID sets the session's model", async () => {
  await commands.uswitch.handler("use glm-5.3", ctx);
  assert.equal(setModelCalls[setModelCalls.length - 1], "zai/glm-5.3");
  assert.ok(recorded.notifications.some((n) => n.text.includes("model glm-5.3")));
});

test("/uswitch use with no argument prints usage, not a confusing warning", async () => {
  await commands.uswitch.handler("use", ctx);
  assert.ok(recorded.notifications.some((n) => n.text.includes("usage: /uswitch use")));
});

test("/uswitch use rejects path-escaping labels", async () => {
  const before = zaiTarget();
  await commands.uswitch.handler("use ../state.json", ctx);
  assert.equal(zaiTarget(), before);
  assert.ok(recorded.notifications.some((n) => n.text.includes("no key file")));
});

test("a per-member cap benches a cross-provider account", async () => {
  const { writeFileSync } = await import("node:fs");
  writeFileSync(
    process.env.PI_ULTRASWITCH_CONFIG ?? "",
    JSON.stringify({ version: 1, accounts: { "kimi-coding/kimi-main": { max5hPct: 0.5 } } }),
  );
  kimiBodies.set(KEY_K, kimiOk(0.01)); // 1% — above the 0.5% cap
  await handlers.session_start({}, ctx);
  const kimiState = JSON.parse(readFileSync(join(KIMI_ROOT, "state.json"), "utf-8"));
  assert.equal(kimiState.keys?.["kimi-main"]?.deadUntil, Date.parse("2030-01-01T00:00:00Z"));
});

test("/uswitch add validates against the selected provider's usage API", async () => {
  // clear the cap config
  const { writeFileSync } = await import("node:fs");
  writeFileSync(process.env.PI_ULTRASWITCH_CONFIG ?? "", JSON.stringify({ version: 1 }));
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

test("the status line rounds percentages (no float noise)", async () => {
  kimiBodies.set(KEY_K, kimiOk(0.0798));
  await handlers.session_start({}, ctx);
  const line = recorded.status["pool"] ?? "";
  assert.ok(!line.includes("9999"), `no float noise: ${line}`);
});
