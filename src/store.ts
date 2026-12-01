/**
 * Key store shared by the Pi extension and the zswap CLI: ~/.pi/zai-keys/
 *
 *   keys/<label>   one API key per subscription (mode 600)
 *   current        symlink → keys/<label>; the models.json apiKey command
 *                  `!cat ~/.pi/zai-keys/current` resolves this per request
 *   state.json     rotation state: lastSwitchAt (hysteresis clock) and
 *                  keys.<label>.deadUntil (bench markers). Read and written
 *                  by both the extension and the CLI.
 *
 * Labels are path components here — every function that builds a path from
 * a label rejects path separators and "."/".." (readKey returns null;
 * setCurrent/writeKeyFile throw), so no caller can point `current` outside
 * the keys directory.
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
  /** epoch ms until which this key must not be selected */
  deadUntil?: number;
}

export interface StoredState {
  version: 1;
  lastSwitchAt?: number;
  keys?: Record<string, StoredKeyState>;
}

export function defaultRoot(): string {
  return process.env.PI_ULTRASWITCH_ROOT ?? join(homedir(), ".pi", "zai-keys");
}

export function validLabel(label: string): boolean {
  return (
    label.length > 0 &&
    label !== "." &&
    label !== ".." &&
    !label.includes("/") &&
    !label.includes("\\") &&
    !label.includes("\0")
  );
}

function assertLabel(label: string): void {
  if (!validLabel(label)) {
    throw new Error(`invalid key label: ${JSON.stringify(label)}`);
  }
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

/** Key material for a label, trimmed. null when the label is invalid or the file is missing/unreadable. */
export function readKey(label: string, root: string = defaultRoot()): string | null {
  if (!validLabel(label)) return null;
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

/**
 * Atomically point `current` at keys/<label>: a pid-suffixed tmp symlink
 * renamed over the target, so a concurrent `!cat` reader never sees the
 * link missing or half-written. (A plain `ln -sfn` unlinks before
 * re-symlinking and leaves a window where `current` does not exist.)
 */
export function setCurrent(label: string, root: string = defaultRoot()): void {
  assertLabel(label);
  // refuse to point at a key file that doesn't exist — a stale in-memory
  // account (e.g. a key file removed while a session was running) would
  // otherwise make every request resolve an empty key
  if (!existsSync(join(root, "keys", label))) {
    throw new Error(`key file '${label}' does not exist in ${root}/keys/`);
  }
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

/** Atomic write: tmp file + rename, safe against concurrent sessions.
 * Sanitized to the declared shape so legacy/unknown fields do not linger. */
export function writeState(state: StoredState, root: string = defaultRoot()): void {
  const sanitized: StoredState = {
    version: 1,
    lastSwitchAt: state.lastSwitchAt,
    keys: state.keys,
  };
  const path = join(root, "state.json");
  const tmp = `${path}.tmp.${process.pid}`;
  writeFileSync(tmp, JSON.stringify(sanitized, null, 2) + "\n");
  renameSync(tmp, path);
}

/** Persist a new key file (mode 600 on creation). The file holds the key trimmed, plus a newline; consumers trim. */
export function writeKeyFile(label: string, key: string, root: string = defaultRoot()): void {
  assertLabel(label);
  const dir = join(root, "keys");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, label), key.trim() + "\n", { mode: 0o600 });
}
