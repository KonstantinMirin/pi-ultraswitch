/**
 * Pool member configuration: ~/.pi/ultraswitch/config.json
 *
 *   {
 *     "version": 1,
 *     "accounts": {
 *       "zai/zai-postindustria": { "max5hPct": 50 }
 *     }
 *   }
 *
 * Account keys are "<provider>/<label>". `max5hPct` caps how much of the
 * account's 5-hour window ultraswitch will use: at the cap the account is
 * benched until the window resets (same mechanics as exhaustion, at a lower
 * bar). Unset accounts use the policy's global exhausted threshold.
 *
 * Read per poll, so edits apply on the next cycle without a reload.
 * Tolerates a missing or malformed file.
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface AccountConfig {
  /** cap on the 5-hour window's used percentage (0-100) */
  max5hPct?: number;
}

export interface PoolConfig {
  version: 1;
  accounts?: Record<string, AccountConfig>;
}

export function configPath(): string {
  return process.env.PI_ULTRASWITCH_CONFIG ?? join(homedir(), ".pi", "ultraswitch", "config.json");
}

export function readConfig(): PoolConfig {
  try {
    const parsed = JSON.parse(readFileSync(configPath(), "utf-8"));
    return parsed && typeof parsed === "object" ? (parsed as PoolConfig) : { version: 1 };
  } catch {
    return { version: 1 };
  }
}

/** 5h cap for one account ("<provider>/<label>"), or undefined for the global default. */
export function max5hPct(account: string, config: PoolConfig = readConfig()): number | undefined {
  const cap = config.accounts?.[account]?.max5hPct;
  return typeof cap === "number" && cap >= 0 && cap <= 100 ? cap : undefined;
}
