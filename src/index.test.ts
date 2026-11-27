/**
 * Wiring harness: drives the real extension (src/index.ts) end-to-end
 * against a fake ExtensionAPI and a local HTTP server that serves BOTH
 * usage APIs (Z.ai monitor path + Kimi /usages path), with a temp key
 * store per provider. Asserts on the observables — the `current`
 * symlinks, pool.json, state.json, notify/status strings, setModel calls,
 * and the server hit count. Each test file runs in its own process
 * (node --test), so the env overrides below are isolated.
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

function poolFile(): { activeProvider?: string; lastCrossAt?: number } {
  return JSON.parse(readFileSync(join(POOL_DIR, "pool.json"), "utf-8"));
}

function zaiState(): { lastSwitchAt?: number; keys?: Record<string, { deadUntil?: number }> } {
  return JSON.parse(readFileSync(join(ZAI_ROOT, "state.json"), "utf-8"));
}

// ---- harness ----

const setModelCalls: string[] = [];
const recorded = { notifications: [] as { text: string; level: string }[], status: {} as Record<string, string>, inputs: [] as string[], selects: [] as string[] };
let typedKey = "";
let nextSelectMarker: string | undefined; // the fake select returns the item containing this marker when set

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
      ctx.model = { provider: model.provider, id: model.id }; // live, like the real session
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

  // the factory reads its env config at construction — call it only now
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
  assert.equal(poolFile().activeProvider, "zai");
  assert.equal(setModelCalls.length, 0); // no model change for a within-provider switch
  assert.ok(recorded.status["pool"]?.includes("zai/beta"));
  assert.ok(recorded.status["pool"]?.includes("kimi-coding 0"));
  assert.ok(recorded.notifications.some((n) => n.text.includes("zai/beta") && n.text.includes("balance")));
});

test("when zai runs dry the pool crosses to kimi and the model follows", async () => {
  zaiBodies.set(KEY_A, zaiOk(100));
  zaiBodies.set(KEY_B, zaiOk(100));
  await handlers.session_start({}, ctx); // a reload-like re-poll

  assert.equal(poolFile().activeProvider, "kimi-coding");
  assert.equal(kimiTarget(), "keys/kimi-main");
  assert.equal(zaiTarget(), "keys/beta"); // the dry provider's pointer stays put
  assert.ok(setModelCalls.includes("kimi-coding/k3")); // the mapping layer
  assert.ok(recorded.notifications.some((n) => n.text.includes("model -> kimi-coding/k3")));
  assert.ok(typeof poolFile().lastCrossAt === "number");
});

test("a user's /model choice of another pool provider steers the pool (and is not corrected back)", async () => {
  zaiBodies.set(KEY_A, zaiOk(60)); // zai has a healthy account again
  ctx.model = { provider: "zai", id: "glm-5.2" }; // user /model
  await handlers.model_select({ model: ctx.model }, ctx);
  assert.equal(poolFile().activeProvider, "zai"); // the pool followed the user
  assert.ok(zaiTarget().startsWith("keys/"), "the symlink was updated too");
  assert.ok(recorded.notifications.some((n) => n.text.includes("following your model choice")));
  await handlers.session_start({}, ctx);
  assert.equal(poolFile().activeProvider, "zai"); // convergence keeps the user's choice
});

test("a non-pool model choice is respected, never fought", async () => {
  ctx.model = { provider: "kimi-coding", id: "k3" }; // back on the pool
  await handlers.model_select({ model: ctx.model }, ctx);
  assert.equal(poolFile().activeProvider, "kimi-coding");
  ctx.model = { provider: "anthropic", id: "claude-opus-5" }; // user picks a non-pool model
  await handlers.model_select({ model: ctx.model }, ctx);
  assert.equal(poolFile().activeProvider, "kimi-coding"); // no steering to anthropic
  const setModelBefore = setModelCalls.length;
  await handlers.session_start({}, ctx);
  assert.equal(setModelCalls.length, setModelBefore); // convergence leaves it alone
});

test("when kimi runs dry the pool crosses back to zai and the model follows", async () => {
  // user steers back to kimi while it is healthy
  ctx.model = { provider: "kimi-coding", id: "k3" };
  await handlers.model_select({ model: ctx.model }, ctx);
  assert.equal(poolFile().activeProvider, "kimi-coding");
  kimiBodies.set(KEY_K, kimiOk(1.0)); // 100% of the 5h window
  zaiBodies.set(KEY_A, zaiOk(60));
  await handlers.session_start({}, ctx);

  assert.equal(poolFile().activeProvider, "zai");
  assert.equal(zaiTarget(), "keys/alpha");
  assert.equal(setModelCalls[setModelCalls.length - 1], "zai/glm-5.2");
});

test("sustained 429s on zai escalate and rotate within the provider", async () => {
  // poll with everyone healthy, then dry the ACTIVE account between polls —
  // exactly the window the 429 escalation exists for
  zaiBodies.set(KEY_A, zaiOk(60));
  zaiBodies.set(KEY_B, zaiOk(10));
  kimiBodies.set(KEY_K, kimiOk(0.001));
  await handlers.session_start({}, ctx); // no switch: interval gate holds after test 4's switch
  zaiBodies.set(KEY_A, zaiOk(100)); // alpha dries between polls
  const hitsBefore = monitorHits;
  await handlers.after_provider_response({ status: 429, headers: {} }, ctx);
  await handlers.after_provider_response({ status: 429, headers: {} }, ctx);
  assert.ok(monitorHits > hitsBefore, "escalation re-polled the monitor");
  assert.equal(zaiTarget(), "keys/beta");
  assert.equal(zaiState().keys?.alpha?.deadUntil, FIXED_RESET_MS);
});
test("429s on non-pool providers are ignored", async () => {
  const hitsBefore = monitorHits;
  const otherCtx = { ...ctx, model: { provider: "anthropic" } };
  await handlers.after_provider_response({ status: 429, headers: {} }, otherCtx);
  await handlers.after_provider_response({ status: 429, headers: {} }, otherCtx);
  assert.equal(monitorHits, hitsBefore);
});

test("/uswitch use crosses providers with the mapped model", async () => {
  kimiBodies.set(KEY_K, kimiOk(0.001)); // kimi healthy again
  await commands.uswitch.handler("use kimi-main", ctx);
  assert.equal(poolFile().activeProvider, "kimi-coding");
  assert.equal(kimiTarget(), "keys/kimi-main");
  assert.equal(setModelCalls[setModelCalls.length - 1], "kimi-coding/k3");
});

test("/uswitch use accepts provider/label form and rejects unknown accounts", async () => {
  await commands.uswitch.handler("use zai/alpha", ctx);
  assert.equal(poolFile().activeProvider, "zai");
  assert.equal(setModelCalls[setModelCalls.length - 1], "zai/glm-5.2");

  const before = zaiTarget();
  await commands.uswitch.handler("use ../state.json", ctx);
  assert.equal(zaiTarget(), before);
  assert.ok(recorded.notifications.some((n) => n.text.includes("no key file")));
});

test("/uswitch use accepts a MODEL ID — the user's mental path — and sets the model", async () => {
  await commands.uswitch.handler("use glm-5.3", ctx);
  assert.equal(poolFile().activeProvider, "zai"); // pool steered to the model's provider
  assert.equal(setModelCalls[setModelCalls.length - 1], "zai/glm-5.3"); // session model set to the requested one
  assert.ok(recorded.notifications.some((n) => n.text.includes("model glm-5.3")));
});

test("/uswitch use with no argument prints usage, not a confusing warning", async () => {
  await commands.uswitch.handler("use", ctx);
  assert.ok(recorded.notifications.some((n) => n.text.includes("usage: /uswitch use")));
  assert.ok(!recorded.notifications.some((n) => n.text.includes("no key file ''")));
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
  assert.equal(poolFile().activeProvider, "zai"); // capped kimi is not a switch target
});

test("/uswitch add validates against the selected provider's usage API", async () => {
  typedKey = "definitely-not-a-valid-key";
  // the select mock returns the LAST option: provider "kimi-coding", then "Type / paste"
  await commands.uswitch.handler("add reject-me", ctx);
  assert.equal(existsSync(join(KIMI_ROOT, "keys", "reject-me")), false);
  assert.ok(recorded.notifications.some((n) => n.text.includes("key rejected")));

  typedKey = KEY_K;
  await commands.uswitch.handler("add accepted", ctx);
  assert.ok(existsSync(join(KIMI_ROOT, "keys", "accepted")));
});

test("selecting an account in the /uswitch status table switches to it", async () => {
  nextSelectMarker = "beta"; // simulate choosing the beta line in the menu
  await commands.uswitch.handler("status", ctx); // bare /uswitch takes the same path
  assert.equal(zaiTarget(), "keys/beta");
  assert.ok(recorded.notifications.some((n) => n.text.includes("zai/beta")));
});

test("/uswitch status renders every account across providers", async () => {
  await commands.uswitch.handler("status", ctx);
  assert.ok(recorded.selects.some((s) => s.includes("zai/alpha") && s.includes("kimi-coding/kimi-main")));
});

test("the status line rounds percentages (no float noise)", async () => {
  kimiBodies.set(KEY_K, kimiOk(0.0798)); // 7.98% — the float-noise case
  await handlers.session_start({}, ctx);
  const line = recorded.status["pool"] ?? "";
  assert.ok(!line.includes("9999"), `no float noise: ${line}`);
});
