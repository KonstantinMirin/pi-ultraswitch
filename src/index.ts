/**
 * pi-ultraswitch — per-session, multi-provider key rotation for Pi.
 *
 * Architecture: each session picks its own model (via /model or /uswitch
 * use). The extension in that session ensures the provider behind that
 * model has a good key, crossing to the mapped equivalent on the other
 * provider only when its own provider runs dry. Other sessions are not
 * affected.
 *
 * What's global (shared across sessions):
 * - Key files and the `current` symlink per provider (models.json resolves
 *   the key per request via !cat — one symlink per provider, so all
 *   sessions on the same provider share the same key; same model, invisible)
 * - Quota state (state.json per provider — benches, caps)
 *
 * What's per-session:
 * - The model (Pi owns this: /model, pi.setModel)
 * - Cross-provider decisions (only YOUR session switches when YOUR
 *   provider is dry)
 * - The 429 escalation (only the session that gets 429s acts)
 *
 * Mechanism (all verified):
 * - Pi resolves each provider's API key on every request via the
 *   `!command` in ~/.pi/agent/models.json; commands run at request time
 *   and are not cached, so flipping a symlink switches every session on
 *   that provider on its next request — no restarts.
 * - Pi's provider layer retries 429s itself; a flip between the 429 and
 *   the retry lands the retry on the fresh key.
 * - Quota comes from each provider's usage API; one quota-free GET per
 *   account.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { execSync } from "node:child_process";
import { fetchQuota, type KeyQuota } from "./monitor.ts";
import { fetchKimiQuota } from "./kimi.ts";
import { DEFAULT_POLICY, isAvailable, nextBench, pickNext, pickTarget, type KeyState, type PolicyOptions } from "./rotation.ts";
import { max5hPct, readConfig } from "./config.ts";
import {
  accountId,
  providerOf,
  providerSpecs,
  resolveTargetModel,
  type ProviderSpec,
} from "./pool.ts";
import * as store from "./store.ts";

const POLL_INTERVAL_MS = 90_000;
const STATUS_ID = "pool";

function fetchAccountQuota(spec: ProviderSpec, key: string, label: string): Promise<KeyQuota> {
  const account = accountId(spec.id, label);
  return spec.usageKind === "zai"
    ? fetchQuota(key, account, spec.usageBase)
    : fetchKimiQuota(key, account, spec.usageBase);
}

export default function ultraswitch(pi: ExtensionAPI) {
  const specs = providerSpecs();
  let timer: ReturnType<typeof setInterval> | undefined;
  let uiCtx: ExtensionContext | undefined;
  let quotas = new Map<string, KeyQuota>();
  let polling = false;

  // per-session: the model this session is on (tracked, never steered)
  let currentModelRef: string | null = null;
  /** the model the user chose (session start + explicit /model or
   *  /uswitch use); crossing away is temporary, we return when home
   *  recovers */
  let homeRef: string | null = null;
  /** the home we crossed away from, if currently away */
  let crossedAwayRef: string | null = null;
  /** cooldown clock for cross switches (away and back) */
  let lastCrossSwitchAt = 0;
  /** one-shot marker so model_select can tell our own setModel from the user's */
  let lastSelfSetRef: string | null = null;
  /** consecutive permanent monitor failures per account (confirmation rule) */
  const permaCount = new Map<string, number>();

  // 429 escalation state (this session's requests only)
  let fail429 = 0;
  let lastSuccessAt = 0;
  let escalating = false;

  function specFor(pid: string): ProviderSpec | undefined {
    return specs.find((s) => s.id === pid);
  }

  function policy(): PolicyOptions {
    const cfg = readConfig();
    return { ...DEFAULT_POLICY, ...(cfg.policy ?? {}), crossBalance: cfg.crossBalance ?? false };
  }

  function notify(text: string, level: "info" | "warning" | "error" = "info"): void {
    if (uiCtx?.hasUI) uiCtx.ui.notify(text, level);
  }

  // --- this session's provider ---

  function myProvider(): string {
    return currentModelRef ? providerOf(currentModelRef) : "";
  }

  function myProviderSpec(): ProviderSpec | undefined {
    return specFor(myProvider());
  }

  /** The label MY provider's symlink currently points at. */
  function myActiveLabel(): string | null {
    const spec = myProviderSpec();
    return spec ? store.readCurrent(spec.root) : null;
  }

  function capFor(account: string): number | undefined {
    return max5hPct(account);
  }

  /** Policy input state across all providers: stored benches + composed
   *  caps, keyed by account id. Never persisted. */
  function poolStates(): Record<string, KeyState> {
    const out: Record<string, KeyState> = {};
    for (const spec of specs) {
      const state = store.readState(spec.root);
      for (const label of store.readKeyLabels(spec.root)) {
        const account = accountId(spec.id, label);
        out[account] = { deadUntil: state.keys?.[label]?.deadUntil, maxPct: capFor(account) };
      }
    }
    return out;
  }

  // --- display ---

  function pct(v: number | undefined): string {
    if (v === undefined) return "?";
    return (Math.round(v * 10) / 10).toString();
  }

  function fmtReset(ms: number | undefined): string {
    if (!ms) return "?";
    return new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  }

  function fmtQuota(q: KeyQuota, longLabel: "wk" | "mo"): string {
    return `${pct(q.used5h)}%/5h · ${pct(q.usedWeekly)}%/${longLabel} · reset ${fmtReset(q.reset5h)}`;
  }

  function longLabelFor(pid: string): "wk" | "mo" {
    return specFor(pid)?.usageKind === "kimi" ? "mo" : "wk";
  }

  function statusLine(): string {
    const pid = myProvider();
    const spec = myProviderSpec();
    const label = spec ? store.readCurrent(spec.root) : null;
    const q = label ? quotas.get(accountId(pid, label)) : undefined;
    let main: string;
    if (!q) main = `${pid}/${label ?? "?"}`;
    else if (!q.ok) main = `${pid}/${label} · ${q.error ?? "no data"}`;
    else main = `${pid}/${label} · ${fmtQuota(q, longLabelFor(pid))}`;
    const others: string[] = [];
    for (const s of specs) {
      if (s.id === pid) continue;
      const best = [...quotas.entries()]
        .filter(([account, quota]) => providerOf(account) === s.id && quota.ok)
        .sort((a, b) => (a[1].used5h ?? 0) - (b[1].used5h ?? 0))[0];
      if (best) others.push(`${s.id} ${pct(best[1].used5h)}%/5h`);
    }
    return others.length > 0 ? `⇄ ${main} | ${others.join(" | ")}` : `⇄ ${main}`;
  }

  function renderStatus(): void {
    if (uiCtx?.hasUI) uiCtx.ui.setStatus(STATUS_ID, statusLine());
  }

  // --- quota refresh (one path, per account) ---

  async function refreshQuota(pid: string, label: string): Promise<KeyQuota> {
    const spec = specFor(pid);
    if (!spec) return { label: accountId(pid, label), ok: false, transient: true, error: "unknown provider" };
    const account = accountId(pid, label);
    const key = store.readKey(label, spec.root);
    const prev = quotas.get(account);
    const fetched: KeyQuota = key
      ? await fetchAccountQuota(spec, key, label)
      : { label: account, ok: false, transient: true, error: "key file unreadable" };

    let merged: KeyQuota;
    let consecutivePermanent: number;
    if (!fetched.ok && !fetched.transient) {
      // permanent failure: only bench after it confirms twice in a row;
      // a single failure keeps the last-known good quota (like a transient)
      consecutivePermanent = (permaCount.get(account) ?? 0) + 1;
      permaCount.set(account, consecutivePermanent);
      merged = consecutivePermanent < 2 && prev?.ok ? prev : fetched;
    } else {
      consecutivePermanent = 0;
      permaCount.delete(account);
      merged = fetched.transient && prev?.ok ? prev : fetched;
    }
    quotas.set(account, merged);

    const state = store.readState(spec.root);
    state.keys ??= {};
    state.keys[label] = { deadUntil: nextBench(merged, state.keys[label]?.deadUntil, Date.now(), DEFAULT_POLICY, capFor(account), consecutivePermanent) };
    store.writeState(state, spec.root);
    return merged;
  }

  // --- model switching (per-session) ---

  /** Set this session's model to the mapped equivalent on the target
   *  provider. Returns true on success. */
  async function switchMyModel(pid: string): Promise<boolean> {
    if (!uiCtx || !currentModelRef) return false;
    if (providerOf(currentModelRef) === pid) return false;
    const target = resolveTargetModel(currentModelRef, pid);
    const targetProvider = providerOf(target);
    const targetId = target.slice(targetProvider.length + 1);
    const model = uiCtx.modelRegistry?.find?.(targetProvider, targetId);
    if (!model) {
      notify(`no model '${target}' on ${pid} to cross to`, "error");
      return false;
    }
    lastSelfSetRef = target;
    const ok = await pi.setModel(model);
    if (!ok) {
      lastSelfSetRef = null;
      notify(`setModel(${target}) refused — auth not configured`, "error");
      return false;
    }
    notify(`crossed to ${target} (${pid})`);
    return true;
  }

  // --- the key rotation seam (global for the provider, invisible) ---

  function rotateKey(pid: string, label: string, detail: string): void {
    const spec = specFor(pid);
    if (!spec) return;
    store.setCurrent(label, spec.root);
    const state = store.readState(spec.root);
    state.lastSwitchAt = Date.now();
    store.writeState(state, spec.root);
    fail429 = 0;
    notify(`key -> ${pid}/${label} (${detail})`);
    renderStatus();
  }

  // --- the cross-provider seam (per-session, changes the model) ---

  async function crossSession(pid: string, label: string): Promise<void> {
    const spec = specFor(pid);
    if (!spec) return;
    // ensure the target provider's symlink points at a good key
    store.setCurrent(label, spec.root);
    const state = store.readState(spec.root);
    state.lastSwitchAt = Date.now();
    store.writeState(state, spec.root);
    fail429 = 0;
    lastCrossSwitchAt = Date.now();
    crossedAwayRef = crossedAwayRef ?? homeRef; // remember where home was
    await switchMyModel(pid);
    renderStatus();
  }

  /** If this session crossed away and the home provider has recovered,
   *  return to the home model — the user pinned it for a reason. */
  async function maybeCrossBack(): Promise<void> {
    if (!crossedAwayRef || !homeRef) return;
    const homePid = providerOf(crossedAwayRef);
    if (myProvider() === homePid) {
      crossedAwayRef = null;
      return;
    }
    if (Date.now() - lastCrossSwitchAt < policy().crossMinIntervalMs) return;
    const homeSpec = specFor(homePid);
    if (!homeSpec) return;
    const states = poolStates();
    const p = policy();
    const now = Date.now();
    const hasAvailable = store.readKeyLabels(homeSpec.root).some((label) => {
      const q = quotas.get(accountId(homePid, label));
      return isAvailable(q, states[accountId(homePid, label)], now, p);
    });
    if (!hasAvailable) return;

    const homeId = homeRef.slice(providerOf(homeRef).length + 1);
    const model = uiCtx?.modelRegistry?.find?.(providerOf(homeRef), homeId);
    if (!model) return;
    lastSelfSetRef = homeRef;
    const ok = await pi.setModel(model);
    if (!ok) {
      lastSelfSetRef = null;
      return;
    }
    crossedAwayRef = null;
    lastCrossSwitchAt = Date.now();
    notify(`back on ${homeRef} (${homePid} recovered)`);
    renderStatus();
  }

  // --- polling ---

  async function pollAll(): Promise<void> {
    if (polling) return;
    polling = true;
    try {
      for (const spec of specs) {
        for (const label of store.readKeyLabels(spec.root)) {
          if (!store.readKey(label, spec.root)) continue;
          await refreshQuota(spec.id, label);
          await new Promise((r) => setTimeout(r, 250));
        }
      }
      renderStatus();
      await maybeRotate();
      await maybeCrossBack();
    } finally {
      polling = false;
    }
  }

  /** Decide and act: rotate keys within my provider, or cross my session
   *  if my provider is dry. Other sessions are not affected.
   *
   *  Cross-provider is guarded: the 95% bench threshold routes NEW traffic
   *  away, but a session already on the model keeps working until requests
   *  actually fail — crossing only on true exhaustion (100%, confirmed
   *  dead, or 429-confirmed), not on "approaching." */
  async function maybeRotate(): Promise<void> {
    const pid = myProvider();
    if (!pid) return;
    const spec = specFor(pid);
    if (!spec) return;
    const label = store.readCurrent(spec.root);
    if (!label) return;

    const states = poolStates();
    const state = store.readState(spec.root);
    const decision = pickTarget(
      quotas,
      states,
      accountId(pid, label),
      Date.now(),
      state.lastSwitchAt ?? 0,
      0,
      policy(),
    );
    if (!decision) return;

    const targetProvider = providerOf(decision.account);
    const targetLabel = decision.account.slice(targetProvider.length + 1);

    if (targetProvider === pid) {
      // same provider: rotate the key (global, invisible)
      rotateKey(pid, targetLabel, decision.reason);
    } else {
      // cross-provider: only when truly exhausted, not just approaching.
      // fail429 >= 2 → requests are actually failing right now.
      const aq = quotas.get(accountId(pid, label));
      const trulyExhausted =
        fail429 >= 2 ||
        !aq ||
        !aq.ok ||
        (aq.used5h ?? 0) >= 100 ||
        (aq.usedWeekly ?? 0) >= 100;
      if (trulyExhausted) {
        await crossSession(targetProvider, targetLabel);
      }
      // else: approaching the limit but requests still work — the session
      // stays on its model; the 429 handler crosses when it actually fails
    }
  }

  pi.on("session_start", async (_event, ctx) => {
    uiCtx = ctx;
    if (ctx.model) currentModelRef = `${ctx.model.provider}/${ctx.model.id}`;
    homeRef ??= currentModelRef; // first init only: the resumed model is home
    renderStatus();
    await pollAll();
    timer = setInterval(() => void pollAll(), POLL_INTERVAL_MS);
    timer.unref?.();
  });

  pi.on("model_select", async (event) => {
    // track the model change — per-session, no steering, no pool state
    const ref = `${event.model.provider}/${event.model.id}`;
    currentModelRef = ref;
    if (ref === lastSelfSetRef) {
      lastSelfSetRef = null; // our own cross/cross-back — home stays put
      return;
    }
    // the user changed the model deliberately: that becomes the new home
    homeRef = ref;
    crossedAwayRef = null;
  });

  pi.on("session_shutdown", async () => {
    if (timer) clearInterval(timer);
    timer = undefined;
    uiCtx = undefined;
  });

  /**
   * Sustained 429s: re-poll the account this session is actually using and
   * rotate if warranted. Only THIS session acts.
   */
  pi.on("after_provider_response", async (event, ctx) => {
    const pid = ctx.model?.provider;
    if (!pid || !specs.some((s) => s.id === pid)) return;
    const now = Date.now();
    if (event.status === 200) {
      fail429 = 0;
      lastSuccessAt = now;
      return;
    }
    if (event.status !== 429) return;
    fail429 += 1;
    if (fail429 < 2 || now - lastSuccessAt < 60_000 || escalating) return;

    escalating = true;
    try {
      const spec = specFor(pid);
      if (!spec) return;
      const label = store.readCurrent(spec.root);
      if (label) await refreshQuota(pid, label);
      await maybeRotate();
    } finally {
      escalating = false;
    }
  });

  // --- commands ---

  function statusLines(): string[] {
    const pid = myProvider();
    const activeLabel = myActiveLabel();
    const now = Date.now();
    const lines: string[] = [];
    for (const spec of specs) {
      const state = store.readState(spec.root);
      for (const label of store.readKeyLabels(spec.root)) {
        const account = accountId(spec.id, label);
        const q = quotas.get(account);
        const dead = state.keys?.[label]?.deadUntil;
        const benched = dead !== undefined && dead > now ? " · benched" : "";
        const cap = capFor(account);
        let desc: string;
        if (!q) desc = "not polled yet";
        else if (!q.ok) desc = q.error ?? "no data";
        else desc = `${q.level ?? "?"} · ${fmtQuota(q, longLabelFor(spec.id))}${cap !== undefined ? ` (cap ${cap}%)` : ""}`;
        const active = spec.id === pid && label === activeLabel;
        lines.push(`${active ? "▶ " : "  "}${account}: ${desc}${benched}`);
      }
    }
    if (lines.length === 0) lines.push("no accounts — /uswitch add <label>");
    return lines;
  }

  async function cmdStatus(ctx: ExtensionContext): Promise<void> {
    const lines = statusLines();
    if (!ctx.hasUI) {
      notify(lines.join(" | "));
      return;
    }
    const picked = await ctx.ui.select("Pool accounts (select to switch, Esc to close)", lines);
    if (!picked) return; // Esc
    const match = /^[▶ ] ([^ ]+): /.exec(picked);
    if (match) await cmdUse(match[1], ctx);
  }

  async function cmdNext(ctx: ExtensionContext): Promise<void> {
    await pollAll();
    const pid = myProvider();
    const spec = myProviderSpec();
    const label = spec ? store.readCurrent(spec.root) : null;
    if (!pid || !spec || !label) return;

    const pick = pickNext(quotas, poolStates(), accountId(pid, label), Date.now(), policy());
    if (!pick) {
      notify("already on the best available account", "info");
      return;
    }
    const targetProvider = providerOf(pick.account);
    const targetLabel = pick.account.slice(targetProvider.length + 1);
    const q = quotas.get(pick.account);
    if (targetProvider === pid) {
      rotateKey(pid, targetLabel, `${q?.used5h ?? "?"}%/5h`);
    } else {
      await crossSession(targetProvider, targetLabel);
    }
  }

  /** Resolve a bare label or "provider/label" to one account. */
  function resolveAccountArg(arg: string): { provider: string; label: string } | { error: string } {
    const slash = arg.indexOf("/");
    if (slash !== -1) {
      const pid = arg.slice(0, slash);
      const label = arg.slice(slash + 1);
      const spec = specFor(pid);
      if (spec && store.readKey(label, spec.root)) return { provider: pid, label };
      return { error: `no key file '${label}' in ${spec?.root ?? pid}` };
    }
    const hits = specs.filter((s) => store.readKey(arg, s.root));
    if (hits.length === 0) return { error: `no key file '${arg}' in any pool provider` };
    if (hits.length > 1) {
      return { error: `ambiguous label '${arg}' — use provider/label: ${hits.map((s) => s.id + "/" + arg).join(", ")}` };
    }
    return { provider: hits[0].id, label: arg };
  }

  /** Resolve an argument as a MODEL ID on a pool provider (e.g. "glm-5.3"). */
  function resolveModelArg(arg: string): { provider: string; model: unknown } | null {
    if (!uiCtx?.modelRegistry?.find) return null;
    const slash = arg.indexOf("/");
    if (slash !== -1) {
      const pid = arg.slice(0, slash);
      const id = arg.slice(slash + 1);
      if (!specs.some((s) => s.id === pid)) return null;
      const m = uiCtx.modelRegistry.find(pid, id);
      return m ? { provider: pid, model: m } : null;
    }
    for (const spec of specs) {
      const m = uiCtx.modelRegistry.find(spec.id, arg);
      if (m) return { provider: spec.id, model: m };
    }
    return null;
  }

  async function cmdUse(arg: string, ctx: ExtensionContext): Promise<void> {
    if (!arg) {
      notify("usage: /uswitch use <key label or model id>", "warning");
      return;
    }
    const resolved = resolveAccountArg(arg);
    if (!("error" in resolved)) {
      const cross = resolved.provider !== myProvider();
      if (cross) {
        await crossSession(resolved.provider, resolved.label);
      } else {
        rotateKey(resolved.provider, resolved.label, "selected");
      }
      await pollAll();
      return;
    }
    // model id — the user named a model, not a key label
    const modelHit = resolveModelArg(arg);
    if (!modelHit) {
      notify(resolved.error, "warning");
      return;
    }
    const spec = specFor(modelHit.provider);
    const label = spec ? store.readCurrent(spec.root) : null;
    if (!spec || !label) {
      notify(`no keys configured for ${modelHit.provider}`, "warning");
      return;
    }
    // ensure the provider's key is good, then set this session's model
    rotateKey(modelHit.provider, label, `model ${arg}`);
    const ok = await pi.setModel(modelHit.model as Parameters<ExtensionAPI["setModel"]>[0]);
    if (!ok) {
      notify(`setModel(${modelHit.provider}/${arg}) refused — auth not configured`, "error");
      return;
    }
    await pollAll();
  }

  async function cmdAdd(labelArg: string | undefined, ctx: ExtensionContext): Promise<void> {
    if (!ctx.hasUI) {
      notify("uswitch add needs an interactive session", "warning");
      return;
    }
    let spec: ProviderSpec | undefined = specs[0];
    if (specs.length > 1) {
      const picked = await ctx.ui.select("Provider:", specs.map((s) => s.id));
      spec = specs.find((s) => s.id === picked);
      if (!spec) return;
    }
    let label = (labelArg ?? "").trim();
    if (!label) label = (await ctx.ui.input("Key label (personal, work, sub3, ...):", "")) ?? "";
    if (!label || !/^[a-zA-Z0-9._-]+$/.test(label) || !store.validLabel(label)) {
      notify("invalid label (letters, digits, dot, dash, underscore)", "warning");
      return;
    }

    let key = "";
    const clipboard = process.platform === "darwin" ? "Clipboard (pbpaste)" : null;
    const source = await ctx.ui.select(
      "Key source:",
      clipboard ? [clipboard, "Type / paste"] : ["Type / paste"],
    );
    if (source === clipboard && clipboard) {
      try {
        key = execSync("pbpaste", { encoding: "utf-8" }).trim();
      } catch {
        key = "";
      }
    } else {
      key = (await ctx.ui.input("API key (visible while typing):", "")) ?? "";
    }
    if (!key || key.length < 20) {
      notify("key missing or too short", "warning");
      return;
    }

    const q = await fetchAccountQuota(spec, key, label);
    if (!q.ok) {
      notify(`key rejected: ${q.error}`, "error");
      return;
    }
    store.writeKeyFile(label, key, spec.root);
    if (!store.readCurrent(spec.root)) store.setCurrent(label, spec.root);
    notify(`added ${spec.id}/${label}: ${q.used5h ?? "?"}%/5h used`);
    await pollAll();
  }

  pi.registerCommand("uswitch", {
    description: "Pool keys: status / next / use <label or model> / add",
    getArgumentCompletions: (prefix: string) => {
      const labels = new Set<string>();
      for (const spec of specs) {
        for (const label of store.readKeyLabels(spec.root)) labels.add(label);
      }
      const options = ["status", "next", "use", "add", ...labels];
      return options
        .filter((o) => o.startsWith(prefix))
        .map((o) => ({ value: o, label: o }));
    },
    handler: async (args: string, ctx: ExtensionContext) => {
      const [cmd, ...rest] = args.trim().split(/\s+/).filter(Boolean);
      switch (cmd ?? "") {
        case "":
        case "status":
          return cmdStatus(ctx);
        case "next":
          return cmdNext(ctx);
        case "use":
          return cmdUse(rest[0] ?? "", ctx);
        case "add":
          return cmdAdd(rest[0], ctx);
        default:
          if (rest.length === 0 && cmd) return cmdUse(cmd, ctx);
          notify(`unknown subcommand '${cmd}' — status | next | use <label or model> | add`, "warning");
      }
    },
  });
}
