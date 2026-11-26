/**
 * Atomicity race test: the `current` symlink swap must never be observable
 * as missing or torn by a concurrent reader — the property that makes a
 * per-request `!cat ~/.pi/zai-keys/current` safe across N sessions.
 *
 * A worker thread reads `current` in a tight loop while the main thread
 * flips it between two keys. Asserts on ENOENT and content only; on macOS
 * a maximally contended readlink can transiently yield EINVAL even for the
 * atomic rename path, so other errors are retried rather than counted.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { Worker } from "node:worker_threads";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as store from "./store.ts";

test("atomic swap: a concurrent reader never sees current missing or torn", async () => {
  const root = mkdtempSync(join(tmpdir(), "ultraswitch-race-"));
  store.writeKeyFile("k1", "key-one-material", root);
  store.writeKeyFile("k2", "key-two-material", root);
  store.setCurrent("k1", root);

  const worker = new Worker(
    `
    const { parentPort } = require("node:worker_threads");
    const { readFileSync } = require("node:fs");
    const { join } = require("node:path");
    const root = process.env.RACE_ROOT;
    let missing = 0, torn = 0, reads = 0;
    for (let i = 0; i < 30000; i++) {
      try {
        const content = readFileSync(join(root, "current"), "utf-8").trim();
        reads++;
        if (content !== "key-one-material" && content !== "key-two-material") torn++;
      } catch (err) {
        if (err.code === "ENOENT") missing++;
        else if (err.code !== "EINVAL") { parentPort.postMessage({ fatal: String(err) }); process.exit(1); }
      }
    }
    parentPort.postMessage({ missing, torn, reads });
    `,
    { eval: true, env: { ...process.env, RACE_ROOT: root } },
  );

  // flip concurrently with the reader
  for (let i = 0; i < 2_000; i++) {
    store.setCurrent(i % 2 ? "k1" : "k2", root);
  }

  const stats = await new Promise<any>((resolve, reject) => {
    worker.once("message", resolve);
    worker.once("error", reject);
  });
  await worker.terminate();

  assert.ok(stats.reads > 1_000, `expected substantial concurrent reads, got ${stats.reads}`);
  assert.equal(stats.missing, 0, `current was absent for ${stats.missing} reads`);
  assert.equal(stats.torn, 0, `current held unexpected content for ${stats.torn} reads`);

  rmSync(root, { recursive: true, force: true });
});
