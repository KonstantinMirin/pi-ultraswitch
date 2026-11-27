import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { accountId, labelOf, providerOf, readPoolState, resolveTargetModel, writePoolState, providerSpecs } from "./pool.ts";

function withPoolDir<T>(fn: () => T): T {
  const dir = mkdtempSync(join(tmpdir(), "ultraswitch-pool-"));
  process.env.PI_ULTRASWITCH_CONFIG = join(dir, "config.json");
  try {
    return fn();
  } finally {
    delete process.env.PI_ULTRASWITCH_CONFIG;
    rmSync(dir, { recursive: true, force: true });
  }
}

test("account ids: roundtrip and unqualified labels", () => {
  assert.equal(accountId("zai", "key-a"), "zai/key-a");
  assert.equal(providerOf("zai/key-a"), "zai");
  assert.equal(labelOf("zai/key-a"), "key-a");
  assert.equal(providerOf("key-a"), "");
  assert.equal(labelOf("key-a"), "key-a");
});

test("pool state roundtrip sanitizes to the declared shape", () => {
  withPoolDir(() => {
    writePoolState({ version: 1, activeProvider: "kimi-coding", lastCrossAt: 42, bogus: "junk" } as never);
    assert.deepEqual(readPoolState(), { version: 1, activeProvider: "kimi-coding", lastCrossAt: 42 });
  });
});

test("pool state defaults to zai when missing or malformed", () => {
  withPoolDir(() => {
    assert.deepEqual(readPoolState(), { version: 1, activeProvider: "zai" });
    writePoolState({ version: 1, activeProvider: "kimi-coding" });
    writeFileSync(join(dirname(process.env.PI_ULTRASWITCH_CONFIG ?? ""), "pool.json"), "{ bad");
    assert.deepEqual(readPoolState(), { version: 1, activeProvider: "zai" });
  });
});

test("providerSpecs defaults include zai and kimi-coding with usage kinds", () => {
  withPoolDir(() => {
    const specs = providerSpecs();
    assert.deepEqual(specs.map((s) => [s.id, s.usageKind]), [["zai", "zai"], ["kimi-coding", "kimi"]]);
    assert.equal(specs[0].defaultModel, "zai/glm-5.2");
    assert.equal(specs[1].defaultModel, "kimi-coding/k3");
  });
});

test("providerSpecs honors an explicit config list", () => {
  withPoolDir(() => {
    writeFileSync(
      process.env.PI_ULTRASWITCH_CONFIG ?? "",
      JSON.stringify({ version: 1, providers: { zai: {} } }),
    );
    const specs = providerSpecs();
    assert.equal(specs.length, 1);
    assert.equal(specs[0].id, "zai");
  });
});

test("resolveTargetModel: explicit pair, reverse pair, config override, fallback", () => {
  withPoolDir(() => {
    // default pair, both directions
    assert.equal(resolveTargetModel("zai/glm-5.2", "kimi-coding"), "kimi-coding/k3");
    assert.equal(resolveTargetModel("kimi-coding/k3", "zai"), "zai/glm-5.2");
    // unmapped model falls back to the target provider's default
    assert.equal(resolveTargetModel("zai/glm-4.7", "kimi-coding"), "kimi-coding/k3");
    // config mapping wins over the default pair
    writeFileSync(
      process.env.PI_ULTRASWITCH_CONFIG ?? "",
      JSON.stringify({ version: 1, mappings: { "zai/glm-5.2": "kimi-coding/k3.1-pro" } }),
    );
    assert.equal(resolveTargetModel("zai/glm-5.2", "kimi-coding"), "kimi-coding/k3.1-pro");
    assert.equal(resolveTargetModel("kimi-coding/k3.1-pro", "zai"), "zai/glm-5.2");
  });
});
