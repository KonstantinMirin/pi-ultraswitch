/**
 * Z.AI (GLM Coding Plan) quota monitor client.
 *
 * Endpoint: GET https://api.z.ai/api/monitor/usage/quota/limit
 * Auth: the raw Coding Plan API key in the `authorization` header — NO
 * "Bearer" prefix (adding it fails auth, per Z.ai's own ZCode docs).
 *
 * Quirks verified live (see ~/.pi/zai-keys/research/zai-api-usage.md):
 * - Errors arrive as HTTP 200 in a business envelope: check `success`,
 *   not the HTTP status.
 * - `percentage` is USED percent; remaining = 100 - percentage.
 * - limits[] rows may be missing or reordered; match by type+unit:
 *   TOKENS_LIMIT|CREDIT_LIMIT unit=3 → 5-hour window, unit=6 → weekly,
 *   TIME_LIMIT unit=5 → monthly MCP-tool quota.
 * - nextResetTime is epoch milliseconds, optional per row.
 */

export interface KeyQuota {
  label: string;
  /** false = quota could not be read (see error; transient keeps last-known) */
  ok: boolean;
  /** true = monitor unreachable / unparseable — not a verdict on the key */
  transient?: boolean;
  /** plan tier: lite | pro | max */
  level?: string;
  /** 5-hour window: percent USED (0-100) */
  used5h?: number;
  /** 5-hour window reset time, epoch ms */
  reset5h?: number;
  /** weekly window: percent USED */
  usedWeekly?: number;
  resetWeekly?: number;
  error?: string;
}

export interface RawQuotaRow {
  type?: string;
  unit?: number;
  number?: number;
  percentage?: number;
  nextResetTime?: number;
}

export interface RawQuotaBody {
  code?: number;
  msg?: string;
  success?: boolean;
  data?: { level?: string; limits?: RawQuotaRow[] };
}

export const MONITOR_PATH = "/api/monitor/usage/quota/limit";
export const MONITOR_BASE = "https://api.z.ai";

/** Classify a monitor envelope failure: permanent (bad key / no plan) or transient. */
function classifyFailure(body: RawQuotaBody): { transient: boolean; error: string } {
  const code = body.code;
  const msg = body.msg ?? "unknown error";
  const permanent =
    code === 401 ||
    (code !== undefined && code >= 1000 && code <= 1005) ||
    (code === 500 && /coding plan/i.test(String(msg)));
  return { transient: !permanent, error: `code ${code}: ${msg}` };
}

/** Parse a monitor response body into quota fields. Pure. */
export function parseQuota(body: RawQuotaBody): Omit<KeyQuota, "label"> {
  if (body?.success !== true) {
    const { transient, error } = classifyFailure(body ?? {});
    return { ok: false, transient, error };
  }
  const out: Omit<KeyQuota, "label"> = { ok: true, level: body.data?.level };
  for (const row of body.data?.limits ?? []) {
    const isTokens = row.type === "TOKENS_LIMIT" || row.type === "CREDIT_LIMIT";
    if (isTokens && row.unit === 3) {
      out.used5h = row.percentage;
      out.reset5h = row.nextResetTime;
    } else if (isTokens && row.unit === 6) {
      out.usedWeekly = row.percentage;
      out.resetWeekly = row.nextResetTime;
    }
  }
  return out;
}

/** Fetch one key's quota. Never throws; failures come back as KeyQuota. */
export async function fetchQuota(
  key: string,
  label: string,
  base: string = MONITOR_BASE,
): Promise<KeyQuota> {
  try {
    const res = await fetch(base + MONITOR_PATH, {
      headers: {
        authorization: key,
        accept: "application/json",
        "accept-language": "en-US,en",
      },
      signal: AbortSignal.timeout(10_000),
    });
    const body = (await res.json().catch(() => undefined)) as RawQuotaBody | undefined;
    if (!body) {
      return { label, ok: false, transient: true, error: `HTTP ${res.status}, unparseable body` };
    }
    return { label, ...parseQuota(body) };
  } catch (err) {
    return { label, ok: false, transient: true, error: String(err) };
  }
}
