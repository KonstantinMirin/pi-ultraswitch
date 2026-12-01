import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as store from "./store.ts";

function freshRoot(): string {
  return mkdtempSync(join(tmpdir(), "ultraswitch-test-"));
}

test("readKeyLabels lists non-empty files, skips empty files and symlinks", () => {
  const root = freshRoot();
  const keys = join(root, "keys");
  mkdirSync(keys);
  writeFileSync(join(keys, "personal"), "key-material-1\n");
  writeFileSync(join(keys, "empty"), "");
  symlinkSync("nowhere", join(keys, "dangling"));
  assert.deepEqual(store.readKeyLabels(root), ["personal"]);
  rmSync(root, { recursive: true, force: true });
});

test("writeKeyFile + readKey roundtrip, and setCurrent resolves atomically", () => {
  const root = freshRoot();
  store.writeKeyFile("work", "  key-material-2  ", root);
  assert.equal(store.readKey("work", root), "key-material-2");
  // pin the on-disk bytes — this is what !cat and the CLI consume
  assert.equal(readFileSync(join(root, "keys", "work"), "utf-8"), "key-material-2\n");

  store.setCurrent("work", root);
  assert.equal(store.readCurrent(root), "work");
  assert.equal(readlinkSync(join(root, "current")), join("keys", "work"));

  // re-pointing replaces, does not stack
  store.writeKeyFile("home", "key-material-3", root);
  store.setCurrent("home", root);
  assert.equal(store.readCurrent(root), "home");
  rmSync(root, { recursive: true, force: true });
});

test("label guard: readKey rejects path escapes, setCurrent/writeKeyFile throw", () => {
  const root = freshRoot();
  store.writeKeyFile("real", "real-key-material", root);
  store.setCurrent("real", root);

  assert.equal(store.readKey("../state.json", root), null);
  assert.equal(store.readKey("..", root), null);
  assert.throws(() => store.setCurrent("../state.json", root));
  assert.throws(() => store.setCurrent("..", root));
  assert.throws(() => store.writeKeyFile("../evil", "x", root));

  // the live pointer is untouched by the rejected attempts
  assert.equal(store.readCurrent(root), "real");
  rmSync(root, { recursive: true, force: true });
});

test("setCurrent refuses to point at a key file that does not exist", () => {
  const root = freshRoot();
  store.writeKeyFile("real", "real-key-material", root);
  store.setCurrent("real", root);

  // simulate a key removed while a session was running
  assert.throws(() => store.setCurrent("deleted-key", root));
  assert.equal(store.readCurrent(root), "real"); // pointer unchanged
  assert.ok(store.readKey("real", root) !== null); // the live key still resolves
  rmSync(root, { recursive: true, force: true });
});

test("readCurrent returns null when no symlink", () => {
  const root = freshRoot();
  assert.equal(store.readCurrent(root), null);
  rmSync(root, { recursive: true, force: true });
});

test("state roundtrip survives a missing file and bad JSON", () => {
  const root = freshRoot();
  assert.deepEqual(store.readState(root), { version: 1 });

  store.writeState({ version: 1, lastSwitchAt: 42, keys: { work: { deadUntil: 7 } } }, root);
  assert.deepEqual(store.readState(root), {
    version: 1,
    lastSwitchAt: 42,
    keys: { work: { deadUntil: 7 } },
  });

  writeFileSync(join(root, "state.json"), "{ not json");
  assert.deepEqual(store.readState(root), { version: 1 });
  rmSync(root, { recursive: true, force: true });
});
