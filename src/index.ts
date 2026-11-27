/**
 * pi-ultraswitch — GLM Coding Plan multi-account key rotation for Pi.
 *
 * Mechanism (all verified):
 * - ~/.pi/agent/models.json sets the built-in zai provider's apiKey to
 *   `!cat ~/.pi/zai-keys/current`; commands in models.json run at request
 *   time and are not cached, so flipping the symlink switches every Pi
 *   session on its next request — no restarts.
 * - Pi's provider layer retries 429s itself; a flip between the 429 and
 *   the retry lands the retry on the fresh key.
 * - Quota comes from Z.ai's monitor endpoint (see monitor.ts and
 *   docs/zai-monitor-api-research.md); one quota-free GET per key.
 *
 * Wiring structure: the POLICY (rotation.ts) owns which key to pick and
 * how benches are derived; this module owns WHEN to ask (poll timer, 429
 * escalation, manual commands) and applies every switch through ONE seam
 * (`switchTo`) so the symlink, the hysteresis clock, the escalation
 * counter, the notify, and the status bar always move together.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { execSync } from "node:child_process";
import { fetchQuota, MONITOR_BASE, type KeyQuota } from "./monitor.ts";
import { DEFAULT_POLICY, nextBench, pickNext, pickTarget, type KeyState } from "./rotation.ts";
import { max5hPct } from "./config.ts";
import * as store from "./store.ts";

const POLL_INTERVAL_MS = 90_000;
const STATUS_ID = "zai";

export default function ultraswitch(pi: ExtensionAPI) {
  // config is read at construction, not import, so test harnesses can
  // set the env overrides before calling the factory
  const monitorBase = process.env.PI_ULTRASWITCH_MONITOR_BASE ?? MONITOR_BASE;
  const root = store.defaultRoot();

  /** Per-member 5h cap from pool config, keyed "zai/<label>"; read fresh so
   *  config edits apply on the next poll. */
  function capFor(label: string): number | undefined {
    return max5hPct(`zai/${label}`);
  }

  /** Policy input state: stored benches + composed caps. Never persisted. */
  function statesWithCaps(keys: Record<string, store.StoredKeyState> | undefined): Record<string, KeyState> {
    const out: Record<string, KeyState> = {};
    for (const [label, ks] of Object.entries(keys ?? {})) {
      out[label] = { deadUntil: ks.deadUntil, maxPct: capFor(label) };
    }
    return out;
  }

  let timer: ReturnType<typeof setInterval> | undefined;
  let uiCtx: ExtensionContext | undefined;
  let quotas = new Map<string, KeyQuota>();
  let polling = false;

  // 429 escalation state (this session's requests only)
  let fail429 = 0;
  let lastSuccessAt = 0;
  let escalating = false;

  function activeLabel(): string {
    return store.readCurrent(root) ?? store.readKeyLabels(root)[0] ?? "(none)";
  }

  function notify(text: string, level: "info" | "warning" | "error" = "info"): void {
    if (uiCtx?.hasUI) uiCtx.ui.notify(text, level);
  }

  function fmtReset(ms: number | undefined): string {
    if (!ms) return "?";
    return new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  }

  function fmtQuota(q: KeyQuota): string {
    return `${q.used5h ?? "?"}%/5h · ${q.usedWeekly ?? "?"}%/wk · reset ${fmtReset(q.reset5h)}`;
  }

  function statusLine(): string {
    const active = activeLabel();
    const q = quotas.get(active);
    if (!q) return `zai: ${active}`;
    if (!q.ok) return `zai: ${active} · ${q.error ?? "no data"}`;
    return `zai: ${active} · ${fmtQuota(q)}`;
  }

  function renderStatus(): void {
    if (uiCtx?.hasUI) uiCtx.ui.setStatus(STATUS_ID, statusLine());
  }

  /**
   * Fetch one key's quota, fold it into the in-memory map (transient
   * failures keep the last-known quota), derive its bench via the policy,
   * and persist it. The one refresh path, used by both the poll loop and
   * the 429 escalation.
   */
  async function refreshQuota(label: string): Promise<KeyQuota> {
    const key = store.readKey(label, root);
    const prev = quotas.get(label);
    const fetched: KeyQuota = key
      ? await fetchQuota(key, label, monitorBase)
      : { label, ok: false, transient: true, error: "key file unreadable" };
    const merged = fetched.transient && prev?.ok ? prev : fetched;
    quotas.set(label, merged);

    const state = store.readState(root);
    state.keys ??= {};
    state.keys[label] = { deadUntil: nextBench(fetched, state.keys[label]?.deadUntil, Date.now(), DEFAULT_POLICY, capFor(label)) };
    store.writeState(state, root);
    return merged;
  }

  /**
   * The ONE switch seam: flip the symlink, stamp the hysteresis clock,
   * reset the escalation counter, notify, re-render. Every trigger —
   * poll, 429 escalation, /uswitch — applies switches through this.
   */
  function switchTo(label: string, detail: string, trigger: string): void {
    store.setCurrent(label, root);
    const state = store.readState(root);
    state.lastSwitchAt = Date.now();
    store.writeState(state, root);
    fail429 = 0;
    notify(`zai key -> ${label} (${detail}) [${trigger}]`);
    renderStatus();
  }

  async function pollAll(): Promise<void> {
    if (polling) return;
    polling = true;
    try {
      for (const label of store.readKeyLabels(root)) {
        if (!store.readKey(label, root)) continue;
        await refreshQuota(label);
        await new Promise((r) => setTimeout(r, 250));
      }
      renderStatus();
      await maybeRotate("poll");
    } finally {
      polling = false;
    }
  }

  async function maybeRotate(trigger: "poll" | "429" | "manual"): Promise<void> {
    const active = store.readCurrent(root);
    if (!active) return;
    const state = store.readState(root);
    const decision = pickTarget(quotas, statesWithCaps(state.keys), active, Date.now(), state.lastSwitchAt ?? 0);
    if (!decision || decision.label === active) return;

    const q = quotas.get(decision.label);
    const usage = q?.ok ? `, ${q.used5h ?? "?"}%/5h` : "";
    switchTo(decision.label, `${decision.reason}${usage}`, trigger);
  }

  pi.on("session_start", async (_event, ctx) => {
    uiCtx = ctx;
    renderStatus();
    await pollAll();
    timer = setInterval(() => void pollAll(), POLL_INTERVAL_MS);
    timer.unref?.();
  });

  pi.on("session_shutdown", async () => {
    if (timer) clearInterval(timer);
    timer = undefined;
    uiCtx = undefined;
  });

  /**
   * Sustained 429s: re-poll the active key's quota and rotate if warranted.
   * Transient 429s (concurrency bursts) are handled by Pi's own retry; only
   * repeated failures with no recent success escalate here.
   */
  pi.on("after_provider_response", async (event, ctx) => {
    if (ctx.model?.provider !== "zai") return;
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
      const active = store.readCurrent(root);
      if (!active) return;
      await refreshQuota(active);
      await maybeRotate("429");
    } finally {
      escalating = false;
    }
  });

  function statusLines(): string[] {
    const state = store.readState(root);
    const active = activeLabel();
    const now = Date.now();
    const lines: string[] = [];
    for (const label of store.readKeyLabels(root)) {
      const q = quotas.get(label);
      const dead = state.keys?.[label]?.deadUntil;
      const benched = dead !== undefined && dead > now ? " · benched" : "";
      let desc: string;
      const cap = capFor(label);
      if (!q) desc = "not polled yet";
      else if (!q.ok) desc = q.error ?? "no data";
      else desc = `${q.level ?? "?"} · ${fmtQuota(q)}${cap !== undefined ? ` (cap ${cap}%)` : ""}`;
      lines.push(`${label === active ? "▶ " : "  "}${label}: ${desc}${benched}`);
    }
    if (lines.length === 0) lines.push("no keys — /uswitch add <label>");
    return lines;
  }

  async function cmdStatus(ctx: ExtensionContext): Promise<void> {
    if (ctx.hasUI) await ctx.ui.select("Z.AI keys (Esc to close)", statusLines());
    else notify(statusLines().join(" | "));
  }

  async function cmdNext(ctx: ExtensionContext): Promise<void> {
    // capture the active key before polling: the poll itself may rotate
    // (exhausted/benched active key), and that switch already reported —
    // forcing a second one on top of it would undo the poll's choice
    const before = store.readCurrent(root);
    await pollAll();
    const active = store.readCurrent(root);
    if (!active) return;
    if (active !== before) return;
    const state = store.readState(root);
    const pick = pickNext(quotas, statesWithCaps(state.keys), active, Date.now());
    if (!pick) {
      notify("already on the best available key", "info");
      return;
    }
    const q = quotas.get(pick.label);
    switchTo(pick.label, `${q?.used5h ?? "?"}%/5h`, "manual");
  }

  async function cmdUse(label: string, ctx: ExtensionContext): Promise<void> {
    if (!label || !store.readKey(label, root)) {
      notify(`no key file '${label}' in ${root}/keys/`, "warning");
      return;
    }
    switchTo(label, "selected", "manual");
    await pollAll();
  }

  async function cmdAdd(labelArg: string | undefined, ctx: ExtensionContext): Promise<void> {
    if (!ctx.hasUI) {
      notify("uswitch add needs an interactive session", "warning");
      return;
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

    const q = await fetchQuota(key, label, monitorBase);
    if (!q.ok) {
      notify(`key rejected: ${q.error}`, "error");
      return;
    }
    store.writeKeyFile(label, key, root);
    if (!store.readCurrent(root)) store.setCurrent(label, root);
    notify(`added ${label}: ${q.level ?? "?"} plan, ${q.used5h ?? "?"}%/5h used`);
    await pollAll();
  }

  pi.registerCommand("uswitch", {
    description: "GLM Coding Plan keys: status / next / use <label> / add",
    getArgumentCompletions: (prefix: string) => {
      const options = ["status", "next", "use", "add", ...store.readKeyLabels(root)];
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
          return cmdUse(rest[0], ctx);
        case "add":
          return cmdAdd(rest[0], ctx);
        default:
          // bare label: /uswitch <label> switches directly, matching the
          // completions and the zswap CLI
          if (store.readKey(cmd ?? "", root)) return cmdUse(cmd ?? "", ctx);
          notify(`unknown subcommand '${cmd}' — status | next | use <label> | add | <label>`, "warning");
      }
    },
  });
}
