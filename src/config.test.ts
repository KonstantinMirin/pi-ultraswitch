import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { max5hPct, readConfig } from "./config.ts";

function withConfig<T>(content: string | null, fn: () => T): T {
  const file = join(mkdtempSync(join(tmpdir(), "ultraswitch-cfg-")), "config.json");
  if (content !== null) writeFileSync(file, content);
  process.env.PI_ULTRASWITCH_CONFIG = file;
  try {
    return fn();
  } finally {
    delete process.env.PI_ULTRASWITCH_CONFIG;
    rmSync(join(file, ".."), { recursive: true, force: true });
  }
}

test("missing config file yields the default", () => {
  withConfig(null, () => {
    assert.deepEqual(readConfig(), { version: 1 });
    assert.equal(max5hPct("zai/key-a"), undefined);
  });
});

test("max5hPct reads a member cap and ignores invalid values", () => {
  withConfig(
    JSON.stringify({
      version: 1,
      accounts: {
        "zai/zai-postindustria": { max5hPct: 50 },
        "zai/bad-negative": { max5hPct: -1 },
        "zai/bad-over": { max5hPct: 101 },
        "zai/bad-type": { max5hPct: "50" },
      },
    }),
    () => {
      assert.equal(max5hPct("zai/zai-postindustria"), 50);
      assert.equal(max5hPct("zai/bad-negative"), undefined);
      assert.equal(max5hPct("zai/bad-over"), undefined);
      assert.equal(max5hPct("zai/bad-type"), undefined);
      assert.equal(max5hPct("zai/unknown"), undefined);
    },
  );
});

test("malformed JSON yields the default, not a crash", () => {
  withConfig("{ not json", () => {
    assert.deepEqual(readConfig(), { version: 1 });
  });
});
