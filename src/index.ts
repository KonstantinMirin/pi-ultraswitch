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
 * - Quota comes from Z.ai's monitor endpoint (see monitor.ts); one
 *   quota-free GET per key.
 *
 * The extension adds:
 * - a footer status line: `zai: key-a · 28%/5h · 5%/wk · reset 01:41`
 * - /uswitch command: status, forced next, use <label>, add
 * - even-usage rotation (rotation.ts) re-evaluated on every poll
 * - sustained-429 escalation: re-poll the quota, then rotate if warranted
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { execSync } from "node:child_process";
import { fetchQuota, MONITOR_BASE, type KeyQuota } from "./monitor.ts";
import { DEFAULT_POLICY, isAvailable, pickTarget } from "./rotation.ts";
import * as store from "./store.ts";

const POLL_INTERVAL_MS = 90_000;
const STATUS_ID = "zai";
const monitorBase = process.env.PI_ULTRASWITCH_MONITOR_BASE ?? MONITOR_BASE;

export default function ultraswitch(pi: ExtensionAPI) {
  let timer: ReturnType<typeof setInterval> | undefined;
  let uiCtx: ExtensionContext | undefined;
  let quotas = new Map<string, KeyQuota>();
  let polling = false;

  // 429 escalation state (this session's requests only)
  let fail429 = 0;
  let lastSuccessAt = 0;
  let escalating = false;

  const root = store.defaultRoot();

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

  function statusLine(): string {
    const active = activeLabel();
    const q = quotas.get(active);
    if (!q) return `zai: ${active}`;
    if (!q.ok) return `zai: ${active} · ${q.error ?? "no data"}`;
    return `zai: ${active} · ${q.used5h ?? "?"}%/5h · ${q.usedWeekly ?? "?"}%/wk · reset ${fmtReset(q.reset5h)}`;
  }

  function renderStatus(): void {
    if (uiCtx?.hasUI) uiCtx.ui.setStatus(STATUS_ID, statusLine());
  }

  async function pollAll(): Promise<void> {
    if (polling) return;
    polling = true;
    try {
      const state = store.readState(root);
      state.keys ??= {};
      const next = new Map<string, KeyQuota>();
      for (const label of store.readKeyLabels(root)) {
        const key = store.readKey(label, root);
        if (!key) continue;
        const q = await fetchQuota(key, label, monitorBase);
        const prev = quotas.get(label);
        // transient monitor failures keep the last-known quota
        next.set(label, q.transient && prev?.ok ? prev : q);

        const ks = state.keys[label] ?? {};
        if (q.ok) {
          ks.lastQuota = q;
          ks.lastPolledAt = Date.now();
          ks.deadUntil =
            (q.used5h ?? 0) >= DEFAULT_POLICY.exhaustedPct ? q.reset5h : undefined;
        } else if (!q.transient) {
          // permanent key failure: bench it for half an hour
          ks.deadUntil = Date.now() + 30 * 60_000;
        }
        state.keys[label] = ks;
        await new Promise((r) => setTimeout(r, 250));
      }
      quotas = next;
      state.active = store.readCurrent(root);
      store.writeState(state, root);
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
    const now = Date.now();
    const decision = pickTarget(quotas, state.keys ?? {}, active, now, state.lastSwitchAt ?? 0);
    if (!decision || decision.label === active) return;

    store.setCurrent(decision.label, root);
    state.active = decision.label;
    state.lastSwitchAt = now;
    store.writeState(state, root);
    fail429 = 0;
    const q = quotas.get(decision.label);
    const usage = q?.ok ? `, ${q.used5h ?? "?"}%/5h` : "";
    notify(`zai key -> ${decision.label} (${decision.reason}${usage}) [${trigger}]`);
    renderStatus();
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
      const key = active ? store.readKey(active, root) : null;
      if (!active || !key) return;
      const q = await fetchQuota(key, active, monitorBase);
      if (q.ok) {
        quotas.set(active, q);
        await maybeRotate("429");
      }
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
      const ks = state.keys?.[label];
      let desc: string;
      if (!q) desc = "not polled yet";
      else if (!q.ok) desc = q.error ?? "no data";
      else desc = `${q.level ?? "?"} · ${q.used5h ?? "?"}%/5h · ${q.usedWeekly ?? "?"}%/wk · reset ${fmtReset(q.reset5h)}`;
      const dead = ks?.deadUntil && ks.deadUntil > now ? " · benched" : "";
      lines.push(`${label === active ? "▶ " : "  "}${label}: ${desc}${dead}`);
    }
    if (lines.length === 0) lines.push("no keys — /uswitch add <label>");
    return lines;
  }

  async function cmdStatus(ctx: ExtensionContext): Promise<void> {
    if (ctx.hasUI) await ctx.ui.select("Z.AI keys (Esc to close)", statusLines());
    else notify(statusLines().join(" | "));
  }

  async function cmdNext(ctx: ExtensionContext): Promise<void> {
    await pollAll();
    const active = store.readCurrent(root);
    const state = store.readState(root);
    const now = Date.now();
    const candidates = [...quotas.entries()]
      .filter(([label, q]) => label !== active && isAvailable(q, state.keys?.[label], now))
      .sort((a, b) => (a[1].used5h ?? 0) - (b[1].used5h ?? 0));
    if (active && candidates.length === 0) {
      notify("no other available key", "warning");
      return;
    }
    const target = candidates[0]?.[0];
    if (!target || !active) return;
    store.setCurrent(target, root);
    state.active = target;
    state.lastSwitchAt = now;
    store.writeState(state, root);
    const q = quotas.get(target);
    notify(`zai key -> ${target} (${q?.used5h ?? "?"}%/5h) [manual]`);
    renderStatus();
  }

  async function cmdUse(label: string, ctx: ExtensionContext): Promise<void> {
    if (!label || !store.readKey(label, root)) {
      notify(`no key file '${label}' in ${root}/keys/`, "warning");
      return;
    }
    store.setCurrent(label, root);
    const state = store.readState(root);
    state.active = label;
    state.lastSwitchAt = Date.now();
    store.writeState(state, root);
    notify(`zai key -> ${label} [manual]`);
    await pollAll();
  }

  async function cmdAdd(labelArg: string | undefined, ctx: ExtensionContext): Promise<void> {
    if (!ctx.hasUI) {
      notify("uswitch add needs an interactive session", "warning");
      return;
    }
    let label = (labelArg ?? "").trim();
    if (!label) label = (await ctx.ui.input("Key label (personal, work, sub3, ...):", "")) ?? "";
    if (!label || !/^[a-zA-Z0-9._-]+$/.test(label) || label === "." || label === "..") {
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
      const options = ["status", "next", "add", ...store.readKeyLabels(root)];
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
          notify(`unknown subcommand '${cmd}' — status | next | use <label> | add`, "warning");
      }
    },
  });
}
