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
 *   more used than the least-used key AND the minimum switch interval
 *   has elapsed (reason "balance"). Hysteresis + interval keep prompt
 *   caches alive by avoiding flapping.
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
}

export const DEFAULT_POLICY: PolicyOptions = {
  hysteresisPct: 8,
  minIntervalMs: 5 * 60_000,
  exhaustedPct: 95,
};

export interface KeyState {
  /** epoch ms until which this key must not be selected */
  deadUntil?: number;
}

export interface RotationDecision {
  label: string;
  reason: "exhausted" | "balance";
}

export function isAvailable(
  quota: KeyQuota | undefined,
  state: KeyState | undefined,
  now: number,
  policy: PolicyOptions = DEFAULT_POLICY,
): boolean {
  if (!quota || !quota.ok) return false;
  if (state?.deadUntil !== undefined && state.deadUntil > now) return false;
  return (quota.used5h ?? 0) < policy.exhaustedPct;
}

export function pickTarget(
  quotas: Map<string, KeyQuota>,
  states: Record<string, KeyState>,
  active: string,
  now: number,
  lastSwitchAt: number,
  policy: PolicyOptions = DEFAULT_POLICY,
): RotationDecision | null {
  const available: { label: string; used: number }[] = [];
  for (const [label, quota] of quotas) {
    if (isAvailable(quota, states[label], now, policy)) {
      available.push({ label, used: quota.used5h ?? 0 });
    }
  }
  if (available.length === 0) return null;
  available.sort((a, b) => a.used - b.used || a.label.localeCompare(b.label));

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
