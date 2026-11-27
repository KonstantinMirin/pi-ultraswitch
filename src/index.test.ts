/**
 * Wiring harness: drives the real extension (src/index.ts) end-to-end
 * against a fake ExtensionAPI and a local HTTP monitor server, asserting
 * on the observables — the `current` symlink, state.json, notify/status
 * strings, and the monitor hit count. Each test file runs in its own
 * process (node --test), so the env overrides below are isolated.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtempSync, existsSync, readFileSync, readlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as store from "./store.ts";

const ROOT = mkdtempSync(join(tmpdir(), "ultraswitch-wiring-"));
process.env.PI_ULTRASWITCH_ROOT = ROOT;

// local monitor server: the raw authorization header (the key) selects the body
const keyBodies = new Map<string, object>();
let monitorHits = 0;
const server: Server = createServer((req, res) => {
  monitorHits += 1;
  const auth = String(req.headers["authorization"] ?? "");
  const body = keyBodies.get(auth) ?? { code: 401, msg: "unknown key", success: false };
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
});

const KEY_A = "wiring-key-alpha-0000000001";
const KEY_B = "wiring-key-beta-00000000002";

function okBody(used5h: number, level = "max"): object {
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

const FIXED_RESET_MS = 1_795_740_069_142;

function currentTarget(): string {
  return readlinkSync(join(ROOT, "current"));
}

function readStateFile(): { lastSwitchAt?: number; keys?: Record<string, { deadUntil?: number }> } {
  return JSON.parse(readFileSync(join(ROOT, "state.json"), "utf-8"));
}

// ---- harness ----

interface Recorded {
  notifications: { text: string; level: string }[];
  status: Record<string, string>;
  inputs: string[];
  selects: string[];
}

function makePi() {
  const handlers: Record<string, (event: any, ctx: any) => any> = {};
  const commands: Record<string, any> = {};
  const recorded: Recorded = { notifications: [], status: {}, inputs: [], selects: [] };
  const pi: any = {
    on: (name: string, handler: any) => {
      handlers[name] = handler;
    },
    registerCommand: (name: string, def: any) => {
      commands[name] = def;
    },
  };
  const ctx: any = {
    hasUI: true,
    model: { provider: "zai" },
    ui: {
      notify: (text: string, level: string) => {
        recorded.notifications.push({ text, level });
      },
      setStatus: (id: string, text: string) => {
        recorded.status[id] = text;
      },
      select: async (_title: string, items: string[]) => {
        recorded.selects.push(items.join(","));
        return items[items.length - 1]; // "Type / paste" in the add flow
      },
      input: async (_prompt: string) => {
        recorded.inputs.push(_prompt);
        return typedKey;
      },
    },
  };
  return { pi, ctx, handlers, commands, recorded };
}

let typedKey = "";

test.before(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  process.env.PI_ULTRASWITCH_MONITOR_BASE = `http://127.0.0.1:${(server.address() as any).port}`;

  store.writeKeyFile("alpha", KEY_A, ROOT);
  store.writeKeyFile("beta", KEY_B, ROOT);
  store.setCurrent("alpha", ROOT);
  keyBodies.set(KEY_A, okBody(60));
  keyBodies.set(KEY_B, okBody(10));

  // the factory reads its env config at construction — call it only now,
  // after the monitor base and root overrides are in place
  const mod = await import("./index.ts");
  mod.default(pi);
});

test.after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const { pi, ctx, handlers, commands, recorded } = makePi();

// ---- the wiring, driven end to end ----

test("session_start polls and balance-rotates to the least-used key", async () => {
  await handlers.session_start({}, ctx);

  assert.equal(currentTarget(), "keys/beta"); // alpha 60% vs beta 10% → balance switch
  assert.ok(recorded.status["zai"]?.includes("beta"));
  assert.ok(recorded.status["zai"]?.includes("10%/5h"));
  assert.ok(recorded.notifications.some((n) => n.text.includes("beta") && n.text.includes("balance")));

  const state = readStateFile();
  assert.equal(typeof state.lastSwitchAt, "number"); // hysteresis clock stamped
  assert.equal((state as any).active, undefined); // no mirrors: the symlink is the authority
  assert.equal((state as any).keys?.alpha?.lastQuota, undefined);
});

test("sustained 429s escalate: quota re-polled, exhausted key benched, rotation applied", async () => {
  // beta (active) hits its wall; alpha is usable again at 60%
  keyBodies.set(KEY_B, okBody(100));
  const hitsBefore = monitorHits;
  const switchesBefore = recorded.notifications.length;

  await handlers.after_provider_response({ status: 429, headers: {} }, ctx);
  await handlers.after_provider_response({ status: 429, headers: {} }, ctx);

  assert.ok(monitorHits > hitsBefore, "escalation re-polled the monitor");
  const state = readStateFile();
  assert.equal(state.keys?.beta?.deadUntil, FIXED_RESET_MS, "beta benched until its reset");
  assert.equal(currentTarget(), "keys/alpha"); // rotated off the exhausted key
  assert.ok(recorded.notifications.length > switchesBefore);
});

test("a single 429 after a switch does not escalate (counter was reset by the switch)", async () => {
  const hitsBefore = monitorHits;
  await handlers.after_provider_response({ status: 429, headers: {} }, ctx);
  assert.equal(monitorHits, hitsBefore, "no monitor re-poll for a lone 429");
  assert.equal(currentTarget(), "keys/alpha");
});

test("a 200 response resets the escalation window", async () => {
  await handlers.after_provider_response({ status: 200, headers: {} }, ctx);
  await handlers.after_provider_response({ status: 429, headers: {} }, ctx);
  await handlers.after_provider_response({ status: 429, headers: {} }, ctx);
  // lastSuccessAt is now recent: the 60s gate holds even though fail429 reached 2
  const hitsBefore = monitorHits;
  await handlers.after_provider_response({ status: 429, headers: {} }, ctx);
  await handlers.after_provider_response({ status: 429, headers: {} }, ctx);
  assert.equal(monitorHits, hitsBefore, "recent success suppresses escalation");
});

test("429s on other providers are ignored", async () => {
  const hitsBefore = monitorHits;
  const otherCtx = { ...ctx, model: { provider: "anthropic" } };
  await handlers.after_provider_response({ status: 429, headers: {} }, otherCtx);
  await handlers.after_provider_response({ status: 429, headers: {} }, otherCtx);
  assert.equal(monitorHits, hitsBefore);
});

test("/uswitch use rejects a path-escaping label and leaves the pointer intact", async () => {
  const before = currentTarget();
  await commands.uswitch.handler("use ../state.json", ctx);
  assert.equal(currentTarget(), before);
  assert.ok(recorded.notifications.some((n) => n.text.includes("no key file")));
});

test("/uswitch add validates the key against the monitor before saving", async () => {
  typedKey = "definitely-not-a-valid-key";
  await commands.uswitch.handler("add reject-me", ctx);
  assert.equal(existsSync(join(ROOT, "keys", "reject-me")), false);
  assert.ok(recorded.notifications.some((n) => n.text.includes("key rejected")));

  typedKey = KEY_B;
  keyBodies.set(KEY_B, okBody(10));
  await commands.uswitch.handler("add accepted", ctx);
  assert.ok(existsSync(join(ROOT, "keys", "accepted")));
  assert.ok(recorded.notifications.some((n) => n.text.includes("added accepted")));
});

test("/uswitch next routes through the policy", async () => {
  // every key exhausted: no alternative available, the command reports it
  keyBodies.set(KEY_A, okBody(100));
  keyBodies.set(KEY_B, okBody(100));
  await commands.uswitch.handler("next", ctx);
  assert.ok(recorded.notifications.some((n) => n.text.includes("already on the best available key")));
  assert.equal(currentTarget(), "keys/alpha");

  // a healthy key reappears: next picks the least-used other key (label tie-break)
  keyBodies.set(KEY_B, okBody(10));
  await commands.uswitch.handler("next", ctx);
  assert.equal(currentTarget(), "keys/accepted");
  assert.ok(recorded.notifications.some((n) => n.text.includes("accepted")));
});

test("/uswitch status renders every key with its quota", async () => {
  await commands.uswitch.handler("status", ctx);
  assert.ok(recorded.selects.some((s) => s.includes("alpha") && s.includes("beta")));
});

test("a bare label switches directly, matching the completions and the CLI", async () => {
  keyBodies.set(KEY_A, okBody(60)); // healthy again so the post-switch poll does not rotate off it
  await commands.uswitch.handler("alpha", ctx);
  assert.equal(currentTarget(), "keys/alpha");
  assert.ok(recorded.notifications.some((n) => n.text.includes("zai key -> alpha")));
});

test("an unknown argument that is not a key label is refused", async () => {
  const before = currentTarget();
  await commands.uswitch.handler("frobnicate", ctx);
  assert.equal(currentTarget(), before);
  assert.ok(recorded.notifications.some((n) => n.text.includes("unknown subcommand")));
});
