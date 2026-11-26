# Changelog

## [0.1.0] - 2026-11-26

- Initial release.
- `/uswitch` command: status table, forced next key, `use <label>`, `add` (label + clipboard/typed key, validated against the usage monitor before saving).
- Even-usage rotation with hysteresis: keys within 8 percentage points of each other stay put; beyond that, traffic moves to the least-used key no more often than every 5 minutes.
- Live quota in the Pi status bar (`zai: key-a · 28%/5h · 5%/wk · reset 01:41`), refreshed every 90 seconds from Z.ai's usage monitor.
- Exhaustion failover: a key at ≥95% of its 5-hour window is benched until its reset time.
- Sustained-429 escalation: transient throttling is left to Pi's built-in retry; repeated failures re-poll the quota and rotate if warranted.
- `zswap` CLI (bin/) and state shared with it via `~/.pi/zai-keys/state.json`.
