/**
 * Kimi (Moonshot) "Kimi for Coding" usage monitor client.
 *
 * Endpoint: GET {base}/coding/v1/usages (default https://api.kimi.com,
 * global accounts https://api.kimi.ai)
 * Auth: `Authorization: Bearer <sk-kimi-…>` — the Bearer prefix is
 * REQUIRED (the opposite of Z.ai's monitor, which rejects it).
 *
 * Verified live (see ~/.pi/ultraswitch/research/kimi-usage-api.md):
 * - The endpoint is undocumented but is the exact one Moonshot's own
 *   clients (kimi-code, kimi-cli) and the web console use; it is
 *   test-pinned in MoonshotAI/kimi-code.
 * - Auth errors are real HTTP 401 with an OpenAI-style body (Z.ai answers
 *   200 in a business envelope). 404 = key without a coding plan.
 * - Two response shapes coexist: the current ratio shape (`usages.limit_5h`)
 *   and the legacy counted shape (`limits[]` with 300-minute windows).
 *   Accounts serve one or the other; parse both.
 * - No reset timestamp is embedded in 429 bodies — the reset clock comes
 *   from this endpoint.
 *
 * Kimi's long-term window is monthly on migrated plans, weekly on legacy;
 * it is mapped into KeyQuota.usedWeekly/resetWeekly (display-only — the
 * pool ranks on the 5-hour window).
 */

import type { KeyQuota } from "./monitor.ts";

export const KIMI_USAGE_PATH = "/coding/v1/usages";
export const KIMI_BASE = "https://api.kimi.com";

interface KimiRatioWindow {
  used_ratio?: number;
  reset_time?: string;
}

interface KimiRatioBody {
  usages?: {
    limit_5h?: KimiRatioWindow;
    limit_7d?: KimiRatioWindow;
    limit_month_total?: KimiRatioWindow;
    limit_month_code?: KimiRatioWindow;
  };
}

interface KimiLegacyDetail {
  limit?: string | number;
  used?: string | number;
  remaining?: string | number;
  resetTime?: string;
}

interface KimiLegacyBody {
  usage?: KimiLegacyDetail;
  limits?: Array<{
    window?: { duration?: number; timeUnit?: string };
    detail?: KimiLegacyDetail;
  }>;
  user?: { membership?: { level?: string } };
}

function ratioToPct(ratio: number | undefined): number | undefined {
  return typeof ratio === "number" && Number.isFinite(ratio) ? ratio * 100 : undefined;
}

function parseReset(iso: string | undefined): number | undefined {
  if (!iso) return undefined;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? undefined : ms;
}

function detailToPct(detail: KimiLegacyDetail | undefined): number | undefined {
  if (!detail) return undefined;
  const limit = Number(detail.limit);
  const used = Number(detail.used);
  if (Number.isFinite(limit) && limit > 0 && Number.isFinite(used)) {
    return Math.min(100, (used / limit) * 100);
  }
  const remaining = Number(detail.remaining);
  if (Number.isFinite(limit) && limit > 0 && Number.isFinite(remaining)) {
    return Math.min(100, ((limit - remaining) / limit) * 100);
  }
  return undefined;
}

/** Parse a /usages body (either shape) into quota fields. Pure. */
export function parseKimiQuota(body: unknown): Omit<KeyQuota, "label"> {
  const ratio = (body ?? {}) as KimiRatioBody;
  const w5 = ratio.usages?.limit_5h;
  if (w5 && typeof w5.used_ratio === "number") {
    const out: Omit<KeyQuota, "label"> = {
      ok: true,
      used5h: ratioToPct(w5.used_ratio),
      reset5h: parseReset(w5.reset_time),
    };
    const month = ratio.usages?.limit_month_total ?? ratio.usages?.limit_7d;
    if (month && typeof month.used_ratio === "number") {
      out.usedWeekly = ratioToPct(month.used_ratio);
      out.resetWeekly = parseReset(month.reset_time);
    }
    return out;
  }

  const legacy = (body ?? {}) as KimiLegacyBody;
  for (const row of legacy.limits ?? []) {
    if (row?.window?.duration === 300 && row?.window?.timeUnit === "TIME_UNIT_MINUTE") {
      const out: Omit<KeyQuota, "label"> = {
        ok: true,
        used5h: detailToPct(row.detail),
        reset5h: parseReset(row.detail?.resetTime),
        level: legacy.user?.membership?.level,
      };
      const weeklyPct = detailToPct(legacy.usage);
      if (weeklyPct !== undefined) {
        out.usedWeekly = weeklyPct;
        out.resetWeekly = parseReset(legacy.usage?.resetTime);
      }
      return out;
    }
  }

  return { ok: false, transient: true, error: "unknown /usages response shape" };
}

/** Fetch one key's quota. Never throws; failures come back as KeyQuota. */
export async function fetchKimiQuota(
  key: string,
  label: string,
  base: string = KIMI_BASE,
): Promise<KeyQuota> {
  try {
    const res = await fetch(base + KIMI_USAGE_PATH, {
      headers: {
        authorization: `Bearer ${key}`,
        accept: "application/json",
      },
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status === 401 || res.status === 403) {
      return { label, ok: false, error: `invalid key (HTTP ${res.status})` };
    }
    if (res.status === 404) {
      return { label, ok: false, error: "no coding plan for this key (404)" };
    }
    const body = await res.json().catch(() => undefined);
    if (!body) {
      return { label, ok: false, transient: true, error: `HTTP ${res.status}, unparseable body` };
    }
    return { label, ...parseKimiQuota(body) };
  } catch (err) {
    return { label, ok: false, transient: true, error: String(err) };
  }
}
