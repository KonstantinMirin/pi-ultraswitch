# Changelog

## [0.1.0] - 2026-11-26

- Initial release.
- `/uswitch` command: status table, forced next key, `use <label>`, `add` (label + clipboard/typed key, validated against the usage monitor before saving).
- Even-usage rotation with hysteresis: keys within 8 percentage points of each other stay put; at 8 or more (and at least 5 minutes after the last switch), traffic moves to the least-used key.
- Live quota in the Pi status bar (`zai: key-a · 28%/5h · 5%/wk · reset 01:41`), refreshed every 90 seconds from Z.ai's usage monitor.
- Exhaustion failover: a key at ≥95% of its 5-hour window is benched until its reset time.
- Per-member 5h caps via `~/.pi/ultraswitch/config.json` (`max5hPct`): an account is benched at its own threshold until the window resets.
- Sustained-429 escalation: transient throttling is left to Pi's built-in retry; repeated failures re-poll the quota and rotate if warranted.
- `zswap` CLI (`bin/zswap` → `src/cli.ts`), sharing the key store and the hysteresis clock with the extension — one implementation of every store primitive, atomic swap included.
