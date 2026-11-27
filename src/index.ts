/**
 * pi-ultraswitch — multi-provider, multi-account key rotation for Pi.
 *
 * Mechanism (all verified):
 * - Each provider's models.json entry resolves its API key per request
 *   via `!cat <provider keys>/current`; commands in models.json run at
 *   request time and are not cached, so flipping a symlink switches every
 *   Pi session on its next request — no restarts.
 * - Pi's provider layer retries 429s itself; a flip between the 429 and
 *   the retry lands the retry on the fresh key (within a provider).
 * - Quota comes from each provider's usage API (Z.ai monitor, Kimi
 *   /usages — see docs/ and the research briefs); one quota-free GET per
 *   account.
 *
 * Wiring structure: the POLICY (rotation.ts) owns which account to pick —
 * tiered, so within-provider switches are gap-driven and invisible, while
 * cross-provider switches happen only when the active provider runs dry
 * (a model change mid-conversation is expensive; see the cross policy).
 * This module owns WHEN to ask (poll timer, 429 escalation, manual
 * commands), applies every switch through ONE seam (`switchTo`), and
 * follows provider changes with `pi.setModel` via the model mapping
 * (pool.ts) — guarded by isIdle so a running turn is never disturbed.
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
  readPoolState,
  resolveTargetModel,
  writePoolState,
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
  let currentModelRef: string | null = null;

  // 429 escalation state (this session's requests only)
  let fail429 = 0;
  let lastSuccessAt = 0;
  let escalating = false;

  // the model ref of the last switch the extension itself performed — lets
  // model_select distinguish our own setModel from a user's /model choice
  let lastSelfSetRef: string | null = null;

  function specFor(pid: string): ProviderSpec | undefined {
    return specs.find((s) => s.id === pid);
  }

  function policy(): PolicyOptions {
    return { ...DEFAULT_POLICY, crossBalance: readConfig().crossBalance ?? false };
  }

  function notify(text: string, level: "info" | "warning" | "error" = "info"): void {
    if (uiCtx?.hasUI) uiCtx.ui.notify(text, level);
  }

  // --- active account ---

  function activeAccount(): { provider: string; label: string } {
    const pool = readPoolState();
    const spec = specFor(pool.activeProvider) ?? specs[0];
    if (!spec) return { provider: "(none)", label: "(none)" };
    const label = store.readCurrent(spec.root);
    return { provider: spec.id, label: label ?? store.readKeyLabels(spec.root)[0] ?? "(none)" };
  }

  function activeAccountId(): string {
    const { provider, label } = activeAccount();
    return accountId(provider, label);
  }

  /** Per-member 5h cap from pool config; read fresh so edits apply on the
   *  next poll. */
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

  function fmtReset(ms: number | undefined): string {
    if (!ms) return "?";
    return new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  }

  function pct(v: number | undefined): string {
    if (v === undefined) return "?";
    return (Math.round(v * 10) / 10).toString();
  }

  function fmtQuota(q: KeyQuota, longLabel: "wk" | "mo"): string {
    return `${pct(q.used5h)}%/5h · ${pct(q.usedWeekly)}%/${longLabel} · reset ${fmtReset(q.reset5h)}`;
  }

  function longLabelFor(pid: string): "wk" | "mo" {
    return specFor(pid)?.usageKind === "kimi" ? "mo" : "wk";
  }

  function statusLine(): string {
    const { provider, label } = activeAccount();
    const q = quotas.get(accountId(provider, label));
    let main: string;
    if (!q) main = `${provider}/${label}`;
    else if (!q.ok) main = `${provider}/${label} · ${q.error ?? "no data"}`;
    else main = `${provider}/${label} · ${fmtQuota(q, longLabelFor(provider))}`;
    const others: string[] = [];
    for (const spec of specs) {
      if (spec.id === provider) continue;
      const best = [...quotas.entries()]
        .filter(([account, quota]) => providerOf(account) === spec.id && quota.ok)
        .sort((a, b) => (a[1].used5h ?? 0) - (b[1].used5h ?? 0))[0];
      if (best) others.push(`${spec.id} ${pct(best[1].used5h)}%/5h`);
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
    const merged = fetched.transient && prev?.ok ? prev : fetched;
    quotas.set(account, merged);

    const state = store.readState(spec.root);
    state.keys ??= {};
    state.keys[label] = { deadUntil: nextBench(fetched, state.keys[label]?.deadUntil, Date.now(), DEFAULT_POLICY, capFor(account)) };
    store.writeState(state, spec.root);
    return merged;
  }

  // --- model following (the mapping layer) ---

  /** Switch this session's model to the target provider's equivalent.
   *  Guarded by isIdle so a running turn is never disturbed; the poll's
   *  convergence retries while busy. */
  async function followProviderModel(pid: string): Promise<boolean> {
    if (!uiCtx || !currentModelRef) return false;
    if (providerOf(currentModelRef) === pid) return false;
    if (uiCtx.isIdle && !uiCtx.isIdle()) return false;
    const target = resolveTargetModel(currentModelRef, pid);
    const targetProvider = providerOf(target);
    const targetId = target.slice(targetProvider.length + 1);
    const model = uiCtx.modelRegistry?.find?.(targetProvider, targetId);
    if (!model) {
      notify(`no model '${target}' to follow the pool switch to ${pid}`, "error");
      return false;
    }
    lastSelfSetRef = target;
    const ok = await pi.setModel(model);
    if (!ok) {
      notify(`setModel(${target}) refused — auth not configured`, "error");
      return false;
    }
    notify(`model -> ${target} (pool switched to ${pid})`);
    return true;
  }

  // --- the ONE switch seam ---

  function switchTo(pid: string, label: string, detail: string, trigger: string, cross: boolean): void {
    const spec = specFor(pid);
    if (!spec) return;
    store.setCurrent(label, spec.root);
    const state = store.readState(spec.root);
    state.lastSwitchAt = Date.now();
    store.writeState(state, spec.root);

    const pool = readPoolState();
    pool.activeProvider = pid;
    if (cross) pool.lastCrossAt = Date.now();
    writePoolState(pool);

    fail429 = 0;
    notify(`pool -> ${pid}/${label} (${detail}) [${trigger}]${cross ? " · model follows" : ""}`);
    renderStatus();
    if (cross) void followProviderModel(pid);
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
      await maybeRotate("poll");
      // convergence: this session's model follows the pool's provider —
      // only for pool providers; a deliberate non-pool choice (e.g. an
      // anthropic model) is left alone
      const pool = readPoolState();
      if (
        currentModelRef &&
        specs.some((s) => s.id === providerOf(currentModelRef)) &&
        providerOf(currentModelRef) !== pool.activeProvider
      ) {
        await followProviderModel(pool.activeProvider);
      }
    } finally {
      polling = false;
    }
  }

  async function maybeRotate(trigger: "poll" | "429" | "manual"): Promise<void> {
    const { provider, label } = activeAccount();
    if (provider === "(none)") return;
    const spec = specFor(provider);
    if (!spec) return;
    const state = store.readState(spec.root);
    const pool = readPoolState();
    const decision = pickTarget(
      quotas,
      poolStates(),
      accountId(provider, label),
      Date.now(),
      state.lastSwitchAt ?? 0,
      pool.lastCrossAt ?? 0,
      policy(),
    );
    if (!decision || decision.account === accountId(provider, label)) return;

    const targetProvider = providerOf(decision.account);
    const targetLabel = decision.account.slice(targetProvider.length + 1);
    const q = quotas.get(decision.account);
    const usage = q?.ok ? `, ${q.used5h ?? "?"}%/5h` : "";
    switchTo(targetProvider, targetLabel, `${decision.reason}${usage}`, trigger, decision.cross === true);
  }

  pi.on("session_start", async (_event, ctx) => {
    uiCtx = ctx;
    if (ctx.model) currentModelRef = `${ctx.model.provider}/${ctx.model.id}`;
    renderStatus();
    await pollAll();
    timer = setInterval(() => void pollAll(), POLL_INTERVAL_MS);
    timer.unref?.();
  });

  pi.on("model_select", async (event) => {
    const ref = `${event.model.provider}/${event.model.id}`;
    currentModelRef = ref;
    if (ref === lastSelfSetRef) {
      lastSelfSetRef = null; // one-shot marker: consumed by our own switch
      return;
    }
    // user steering: a /model (or Ctrl+P) choice of another pool provider
    // moves the pool — every session follows the user's choice instead of
    // "correcting" it back
    const pid = event.model.provider;
    if (specs.some((s) => s.id === pid)) {
      const pool = readPoolState();
      if (pool.activeProvider !== pid) {
        pool.activeProvider = pid;
        pool.lastCrossAt = Date.now();
        writePoolState(pool);
        // keep the provider's pointer in step with the pool so the
        // convergence does not fight the symlink on the next poll
        const spec = specFor(pid);
        if (spec) {
          const label = store.readCurrent(spec.root);
          if (label) store.setCurrent(label, spec.root);
        }
        notify(`pool -> ${pid} (following your model choice)`);
        renderStatus();
      }
    }
  });

  pi.on("session_shutdown", async () => {
    if (timer) clearInterval(timer);
    timer = undefined;
    uiCtx = undefined;
  });

  /**
   * Sustained 429s: re-poll the account this session is actually using and
   * rotate if warranted. Transient 429s (per-account concurrency) are left
   * to Pi's own retry; only repeated failures with no recent success
   * escalate here.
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
      await maybeRotate("429");
    } finally {
      escalating = false;
    }
  });

  // --- commands ---

  function statusLines(): string[] {
    const { provider, label: activeLabel } = activeAccount();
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
        const active = spec.id === provider && label === activeLabel;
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
    // lines look like "▶ zai/key-a: max · …" — selecting one switches
    // through the same path as /uswitch use
    const match = /^[▶ ] ([^ ]+): /.exec(picked);
    if (match) await cmdUse(match[1], ctx);
  }

  async function cmdNext(ctx: ExtensionContext): Promise<void> {
    const before = activeAccount();
    await pollAll();
    const active = activeAccount();
    if (active.provider === "(none)") return;
    if (active.provider !== before.provider || active.label !== before.label) return; // the poll already rotated
    const pick = pickNext(quotas, poolStates(), activeAccountId(), Date.now(), policy());
    if (!pick) {
      notify("already on the best available account", "info");
      return;
    }
    const targetProvider = providerOf(pick.account);
    const targetLabel = pick.account.slice(targetProvider.length + 1);
    const q = quotas.get(pick.account);
    switchTo(targetProvider, targetLabel, `${q?.used5h ?? "?"}%/5h`, "manual", pick.cross === true);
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

  /** Resolve an argument as a MODEL ID on a pool provider (e.g. "glm-5.3").
   *  Users think in models, not key labels — `/uswitch use glm-5.3` must
   *  work. Provider-qualified "zai/glm-5.3" is checked against the
   *  provider's registry too. */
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
      const cross = resolved.provider !== activeAccount().provider;
      switchTo(resolved.provider, resolved.label, "selected", "manual", cross);
      await pollAll();
      return;
    }
    // model id — the user named a model, not a key label: steer the pool
    // to that provider and set this session's model to it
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
    // switch pool without model-follow, then set the requested model
    // directly — its model_select steers to the same provider (no-op)
    switchTo(modelHit.provider, label, `model ${arg}`, "manual", false);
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
    description: "Pool keys: status / next / use <label> / add",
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
          // bare argument: /uswitch <label or model> switches directly,
          // matching the completions and the zswap CLI
          if (rest.length === 0 && cmd) return cmdUse(cmd, ctx);
          notify(`unknown subcommand '${cmd}' — status | next | use <label or model> | add`, "warning");
      }
    },
  });
}
