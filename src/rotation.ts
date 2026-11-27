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

export interface PolicyOptions {
  /** switch for balance when active.used - best.used >= this */
  hysteresisPct: number;
  /** minimum ms between balance switches */
  minIntervalMs: number;
  /** used% at/above which a key counts as exhausted */
  exhaustedPct: number;
  /** how long a permanently-failed key is benched, in ms */
  permanentBenchMs: number;
}

export const DEFAULT_POLICY: PolicyOptions = {
  hysteresisPct: 8,
  minIntervalMs: 5 * 60_000,
  exhaustedPct: 95,
  permanentBenchMs: 30 * 60_000,
};

export interface KeyState {
  /** epoch ms until which this key must not be selected */
  deadUntil?: number;
  /** per-account cap on the 5h window's used percentage. Input-only: composed
   *  from pool config by the wiring, never persisted. Unset = policy default. */
  maxPct?: number;
}

export interface RotationDecision {
  label: string;
  reason: "exhausted" | "balance";
}

/** Forced variant of RotationDecision for manual triggers. */
export interface ForcedPick {
  label: string;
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
  return (quota.used5h ?? 0) < threshold;
}

/** Available keys ranked least-used first, label as tie-break. Shared by both pick variants. */
function rankAvailable(
  quotas: Map<string, KeyQuota>,
  states: Record<string, KeyState>,
  now: number,
  policy: PolicyOptions,
): { label: string; used: number }[] {
  const available: { label: string; used: number }[] = [];
  for (const [label, quota] of quotas) {
    if (isAvailable(quota, states[label], now, policy)) {
      available.push({ label, used: quota.used5h ?? 0 });
    }
  }
  available.sort((a, b) => a.used - b.used || a.label.localeCompare(b.label));
  return available;
}

export function pickTarget(
  quotas: Map<string, KeyQuota>,
  states: Record<string, KeyState>,
  active: string,
  now: number,
  lastSwitchAt: number,
  policy: PolicyOptions = DEFAULT_POLICY,
): RotationDecision | null {
  const available = rankAvailable(quotas, states, now, policy);
  if (available.length === 0) return null;

  const activeQuota = quotas.get(active);
  const activeAvailable = isAvailable(activeQuota, states[active], now, policy);
  if (!activeAvailable) {
    const best = available[0];
    if (best.label === active) return null; // only usable key; stay
    return { label: best.label, reason: "exhausted" };
  }

  const best = available[0];
  const activeUsed = activeQuota?.used5h ?? 0;
  const gap = activeUsed - best.used;
  if (best.label !== active && gap >= policy.hysteresisPct && now - lastSwitchAt >= policy.minIntervalMs) {
    return { label: best.label, reason: "balance" };
  }
  return null;
}

/** Best available key other than the active one, ignoring hysteresis and the interval. Null when there is none. */
export function pickNext(
  quotas: Map<string, KeyQuota>,
  states: Record<string, KeyState>,
  active: string,
  now: number,
  policy: PolicyOptions = DEFAULT_POLICY,
): ForcedPick | null {
  const available = rankAvailable(quotas, states, now, policy).filter((k) => k.label !== active);
  if (available.length === 0) return null;
  return { label: available[0].label };
}

/**
 * Pure bench transition: the next deadUntil for a key, given its latest
 * quota and previous bench.
 * - ok and at/above the account's effective threshold (maxPct, else
 *   exhaustedPct) → bench until the window's reset time
 * - ok and below → clear the bench
 * - transient monitor failure → keep the previous bench
 * - permanent failure (bad key / no plan) → bench for permanentBenchMs
 */
export function nextBench(
  quota: KeyQuota,
  prevDeadUntil: number | undefined,
  now: number,
  policy: PolicyOptions = DEFAULT_POLICY,
  maxPct?: number,
): number | undefined {
  if (quota.ok) {
    const threshold = maxPct !== undefined ? maxPct : policy.exhaustedPct;
    return (quota.used5h ?? 0) >= threshold ? quota.reset5h : undefined;
  }
  if (quota.transient) return prevDeadUntil;
  return now + policy.permanentBenchMs;
}
