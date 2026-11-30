/**
 * Rotation policy: keep the N subscriptions' 5-hour windows evenly used.
 *
 * Rules:
 * - A key is available when its quota reads OK, it is not marked dead
 *   (deadUntil in the future), and its 5h window is under the exhausted
 *   threshold.
 * - If the active key is unavailable → switch immediately to the
 *   least-used available key (reason "exhausted"). No interval wait:
 *   the next request should land on a working key.
 * - Otherwise switch only when the active key is `hysteresisPct` points
 *   more used than the least-used key (gap ≥ hysteresis switches) AND the
 *   minimum switch interval has elapsed (reason "balance"). Hysteresis +
 *   interval keep prompt caches alive by avoiding flapping.
 * - `pickNext` is the forced variant for manual triggers: the best
 *   available key other than the active one, ignoring hysteresis and the
 *   interval. The trigger decides WHEN to ask; the ranking is owned here
 *   and shared by both variants.
 * - `nextBench` is the pure bench transition for a key's deadUntil: the
 *   95%-until-reset and permanent-failure rules, so the wiring layer only
 *   persists what the policy computed.
 *
 * Pure logic — no fs, no clock. `now` and `lastSwitchAt` are parameters.
 */

import type { KeyQuota } from "./monitor.ts";

/** Provider part of an account id "provider/label". Unqualified labels
 *  belong to the default (empty) provider, so bare-label callers keep
 *  single-provider semantics. */
function providerOf(account: string): string {
  const slash = account.indexOf("/");
  return slash === -1 ? "" : account.slice(0, slash);
}

export interface PolicyOptions {
  /** switch for balance when active.used - best.used >= this */
  hysteresisPct: number;
  /** minimum ms between balance switches (within a provider) */
  minIntervalMs: number;
  /** used% at/above which a key counts as exhausted */
  exhaustedPct: number;
  /** how long a permanently-failed key is benched, in ms */
  permanentBenchMs: number;
  /** minimum ms between CROSS-PROVIDER balance switches */
  crossMinIntervalMs: number;
  /** allow gap-driven cross-provider balance switches (tiered default: false —
   *  cross switches happen on exhaustion only) */
  crossBalance: boolean;
}

export const DEFAULT_POLICY: PolicyOptions = {
  hysteresisPct: 8,
  minIntervalMs: 5 * 60_000,
  exhaustedPct: 95,
  permanentBenchMs: 30 * 60_000,
  crossMinIntervalMs: 30 * 60_000,
  crossBalance: false,
};

export interface KeyState {
  /** epoch ms until which this key must not be selected */
  deadUntil?: number;
  /** per-account cap on the 5h window's used percentage. Input-only: composed
   *  from pool config by the wiring, never persisted. Unset = policy default. */
  maxPct?: number;
}

export interface RotationDecision {
  /** target account id "provider/label" (or a bare label) */
  account: string;
  reason: "exhausted" | "balance";
  /** true when the target is on a different provider than the active account */
  cross?: boolean;
}

/** Forced variant of RotationDecision for manual triggers. */
export interface ForcedPick {
  account: string;
  cross?: boolean;
}

export function isAvailable(
  quota: KeyQuota | undefined,
  state: KeyState | undefined,
  now: number,
  policy: PolicyOptions = DEFAULT_POLICY,
): boolean {
  if (!quota || !quota.ok) return false;
  if (state?.deadUntil !== undefined && state.deadUntil > now) return false;
  const threshold = state?.maxPct !== undefined ? state.maxPct : policy.exhaustedPct;
  if ((quota.used5h ?? 0) >= threshold) return false;
  // weekly/monthly quota exhausted → dead regardless of the 5h window:
  // requests against it fail with 1310/1317 even at 0%/5h
  if ((quota.usedWeekly ?? 0) >= 100) return false;
  return true;
}

/** Available accounts ranked least-used first, label as tie-break. Shared by both pick variants. */
function rankAvailable(
  quotas: Map<string, KeyQuota>,
  states: Record<string, KeyState>,
  now: number,
  policy: PolicyOptions,
): { account: string; used: number }[] {
  const available: { account: string; used: number }[] = [];
  for (const [account, quota] of quotas) {
    if (isAvailable(quota, states[account], now, policy)) {
      available.push({ account, used: quota.used5h ?? 0 });
    }
  }
  available.sort((a, b) => a.used - b.used || a.account.localeCompare(b.account));
  return available;
}

export function pickTarget(
  quotas: Map<string, KeyQuota>,
  states: Record<string, KeyState>,
  active: string,
  now: number,
  lastSwitchAt: number,
  lastCrossAt: number = 0,
  policy: PolicyOptions = DEFAULT_POLICY,
): RotationDecision | null {
  const available = rankAvailable(quotas, states, now, policy);
  if (available.length === 0) return null;
  const provider = providerOf(active);
  const same = available.filter((k) => providerOf(k.account) === provider);
  const cross = available.filter((k) => providerOf(k.account) !== provider);

  const activeQuota = quotas.get(active);
  const activeAvailable = isAvailable(activeQuota, states[active], now, policy);

  if (!activeAvailable) {
    // A transiently-unknown active account is not evidence of exhaustion.
    // Stay until the monitor confirms it: a permanent failure or an
    // ok-but-exhausted poll benches the account (deadUntil), and a bench
    // earned earlier still acts — only "the monitor cannot currently see
    // this account and nothing was confirmed before" holds the decision.
    const benched = states[active]?.deadUntil !== undefined && states[active]!.deadUntil! > now;
    const unknown = activeQuota === undefined || ((!activeQuota.ok) && activeQuota.transient === true);
    if (unknown && !benched) return null;

    // tier 1: the best other account on the active provider; tier 2 (only
    // when the provider is dry): the best account on another provider
    const best = same.find((k) => k.account !== active) ?? cross[0];
    if (!best) return null;
    const isCross = providerOf(best.account) !== provider;
    return { account: best.account, reason: "exhausted", ...(isCross ? { cross: true } : {}) };
  }

  // active is available: balance within the provider
  const bestSame = same.find((k) => k.account !== active);
  if (bestSame) {
    const activeUsed = activeQuota?.used5h ?? 0;
    const gap = activeUsed - bestSame.used;
    if (gap >= policy.hysteresisPct && now - lastSwitchAt >= policy.minIntervalMs) {
      return { account: bestSame.account, reason: "balance" };
    }
  }

  // optional cross-provider balancing — tiered default is off: cross
  // switches happen on exhaustion only, so a conversation stays on one
  // model unless the provider runs dry
  if (policy.crossBalance && cross.length > 0) {
    const activeUsed = activeQuota?.used5h ?? 0;
    const gap = activeUsed - cross[0].used;
    if (gap >= policy.hysteresisPct && now - lastCrossAt >= policy.crossMinIntervalMs) {
      return { account: cross[0].account, reason: "balance", cross: true };
    }
  }
  return null;
}

/** Best other available account for a manual trigger, ignoring hysteresis
 *  and intervals — tiered like pickTarget: a same-provider account is
 *  preferred; a cross-provider pick (flagged) happens only when the active
 *  provider has nothing else. Null when there is none. */
export function pickNext(
  quotas: Map<string, KeyQuota>,
  states: Record<string, KeyState>,
  active: string,
  now: number,
  policy: PolicyOptions = DEFAULT_POLICY,
): ForcedPick | null {
  const available = rankAvailable(quotas, states, now, policy).filter((k) => k.account !== active);
  if (available.length === 0) return null;
  const provider = providerOf(active);
  const bestSame = available.find((k) => providerOf(k.account) === provider);
  if (bestSame) return { account: bestSame.account };
  return { account: available[0].account, cross: true };
}

/**
 * Pure bench transition: the next deadUntil for a key, given its latest
 * quota and previous bench.
 * - ok and at/above the account's effective threshold (maxPct, else
 *   exhaustedPct) → bench until the window's reset time
 * - ok and below → clear the bench
 * - transient monitor failure → keep the previous bench
 * - permanent failure (bad key / no plan) → bench for permanentBenchMs,
 *   but only once CONFIRMED (2 consecutive failures); a single permanent
 *   failure keeps the previous bench, treated like a transient hiccup
 */
export function nextBench(
  quota: KeyQuota,
  prevDeadUntil: number | undefined,
  now: number,
  policy: PolicyOptions = DEFAULT_POLICY,
  maxPct?: number,
  consecutivePermanent: number = 0,
): number | undefined {
  if (quota.ok) {
    const threshold = maxPct !== undefined ? maxPct : policy.exhaustedPct;
    return (quota.used5h ?? 0) >= threshold ? quota.reset5h : undefined;
  }
  if (quota.transient) return prevDeadUntil;
  return consecutivePermanent >= 2 ? now + policy.permanentBenchMs : prevDeadUntil;
}
