/**
 * Provider registry and model mapping.
 *
 * An ACCOUNT is a (provider, label) pair addressed as "provider/label"
 * (labels never contain "/" — the store's guard). A provider is one
 * subscription family with its own key store, usage client, and endpoint:
 *   zai          ~/.pi/zai-keys    Z.ai monitor API (bare key)
 *   kimi-coding  ~/.pi/kimi-keys   Kimi /usages API (Bearer)
 *
 * No global pool state: each session picks its own model, and the
 * extension in that session ensures the provider behind it has a good
 * key, crossing to the mapped equivalent on the other provider only
 * when its own provider runs dry.
 */

import { homedir } from "node:os";
import { join } from "node:path";
import { readConfig, type PoolConfig } from "./config.ts";

export type UsageKind = "zai" | "kimi";

export interface ProviderSpec {
  id: string;
  /** keys directory (shared with the zswap CLI for zai) */
  root: string;
  usageKind: UsageKind;
  /** usage API base URL */
  usageBase: string;
  /** fallback model "provider/model-id" for unmapped cross switches */
  defaultModel: string;
}

const DEFAULT_ZAI_ROOT = process.env.PI_ULTRASWITCH_ROOT ?? join(homedir(), ".pi", "zai-keys");
const DEFAULT_ZAI_BASE = process.env.PI_ULTRASWITCH_MONITOR_BASE ?? "https://api.z.ai";
const DEFAULT_KIMI_ROOT = process.env.PI_ULTRASWITCH_KIMI_ROOT ?? join(homedir(), ".pi", "kimi-keys");
const DEFAULT_KIMI_BASE = process.env.PI_ULTRASWITCH_KIMI_BASE ?? "https://api.kimi.com";

const KNOWN_PROVIDERS: Record<string, UsageKind> = {
  zai: "zai",
  "kimi-coding": "kimi",
};

export const DEFAULT_MAPPINGS: Record<string, string> = {
  "zai/glm-5.2": "kimi-coding/k3",
  "zai/glm-5.3": "kimi-coding/k3.1-pro",
  "zai/glm-5.2-highspeed": "kimi-coding/kimi-k2.7-code-highspeed",
  "zai/glm-5.3-flash": "kimi-coding/k3-256k",
};

/** The provider registry: config.providers (if set) or the defaults. */
export function providerSpecs(config: PoolConfig = readConfig()): ProviderSpec[] {
  const configured = config.providers;
  if (!configured || Object.keys(configured).length === 0) {
    return [
      { id: "zai", root: DEFAULT_ZAI_ROOT, usageKind: "zai", usageBase: DEFAULT_ZAI_BASE, defaultModel: "zai/glm-5.2" },
      { id: "kimi-coding", root: DEFAULT_KIMI_ROOT, usageKind: "kimi", usageBase: DEFAULT_KIMI_BASE, defaultModel: "kimi-coding/k3" },
    ];
  }
  return Object.entries(configured).map(([id, cfg]) => ({
    id,
    root: cfg.root ?? (id === "kimi-coding" ? DEFAULT_KIMI_ROOT : DEFAULT_ZAI_ROOT),
    usageKind: KNOWN_PROVIDERS[id] ?? (id === "kimi-coding" ? "kimi" : "zai"),
    usageBase: cfg.usageBase ?? (id === "kimi-coding" ? DEFAULT_KIMI_BASE : DEFAULT_ZAI_BASE),
    defaultModel: cfg.defaultModel ?? (id === "kimi-coding" ? "kimi-coding/k3" : "zai/glm-5.2"),
  }));
}

// --- account ids ---

export function accountId(provider: string, label: string): string {
  return `${provider}/${label}`;
}

/** Provider part of an account id. Unqualified labels belong to the
 *  default (empty) provider, so bare-label callers keep single-provider
 *  semantics. */
export function providerOf(account: string): string {
  const slash = account.indexOf("/");
  return slash === -1 ? "" : account.slice(0, slash);
}

export function labelOf(account: string): string {
  const slash = account.indexOf("/");
  return slash === -1 ? account : account.slice(slash + 1);
}

// --- model mapping ---

/**
 * The equivalent model on the target provider for a cross switch.
 * Explicit pairs (defaults + config, config wins) are matched in both
 * directions; an unmapped model falls back to the target provider's
 * default model.
 */
export function resolveTargetModel(current: string, targetProvider: string, config: PoolConfig = readConfig()): string {
  const pairs: Record<string, string> = { ...DEFAULT_MAPPINGS, ...(config.mappings ?? {}) };
  const direct = pairs[current];
  if (direct && providerOf(direct) === targetProvider) return direct;
  for (const [a, b] of Object.entries(pairs)) {
    if (b === current && providerOf(a) === targetProvider) return a;
  }
  const spec = providerSpecs(config).find((s) => s.id === targetProvider);
  return spec?.defaultModel ?? `${targetProvider}/${labelOf(current)}`;
}
