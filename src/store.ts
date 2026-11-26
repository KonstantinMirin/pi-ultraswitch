/**
 * Key store shared with the `zswap` CLI: ~/.pi/zai-keys/
 *
 *   keys/<label>   one API key per subscription (mode 600)
 *   current        symlink → keys/<label>; the models.json apiKey command
 *                  `!cat ~/.pi/zai-keys/current` resolves this per request
 *   state.json     rotation state shared by all Pi sessions (atomic writes)
 *
 * All functions take an injectable root for testing.
 */

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";

export interface StoredKeyState {
  deadUntil?: number;
  lastQuota?: unknown;
  lastPolledAt?: number;
}

export interface StoredState {
  version: 1;
  active?: string;
  lastSwitchAt?: number;
  keys?: Record<string, StoredKeyState>;
}

export function defaultRoot(): string {
  return process.env.PI_ULTRASWITCH_ROOT ?? join(homedir(), ".pi", "zai-keys");
}

/** Non-empty key file labels, sorted. Symlinks and empty files are skipped. */
export function readKeyLabels(root: string = defaultRoot()): string[] {
  const dir = join(root, "keys");
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && statSync(join(dir, e.name)).size > 0)
    .map((e) => e.name)
    .sort();
}

/** Key material for a label, trimmed. null when missing/unreadable. */
export function readKey(label: string, root: string = defaultRoot()): string | null {
  try {
    return readFileSync(join(root, "keys", label), "utf-8").trim();
  } catch {
    return null;
  }
}

/** The label the `current` symlink points at, or null. */
export function readCurrent(root: string = defaultRoot()): string | null {
  try {
    return basename(readlinkSync(join(root, "current")));
  } catch {
    return null;
  }
}

/** Atomically point `current` at keys/<label> (symlink + rename, like ln -sfn). */
export function setCurrent(label: string, root: string = defaultRoot()): void {
  const current = join(root, "current");
  const tmp = join(root, `.current.tmp.${process.pid}`);
  rmSync(tmp, { force: true });
  symlinkSync(join("keys", label), tmp);
  renameSync(tmp, current);
}

export function readState(root: string = defaultRoot()): StoredState {
  try {
    const parsed = JSON.parse(readFileSync(join(root, "state.json"), "utf-8"));
    return parsed && typeof parsed === "object" ? (parsed as StoredState) : { version: 1 };
  } catch {
    return { version: 1 };
  }
}

export function writeState(state: StoredState, root: string = defaultRoot()): void {
  const path = join(root, "state.json");
  const tmp = `${path}.tmp.${process.pid}`;
  writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n");
  renameSync(tmp, path);
}

/** Persist a new key file (mode 600 on creation). Trailing newline is fine — Pi trims. */
export function writeKeyFile(label: string, key: string, root: string = defaultRoot()): void {
  const dir = join(root, "keys");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, label), key.trim() + "\n", { mode: 0o600 });
}
