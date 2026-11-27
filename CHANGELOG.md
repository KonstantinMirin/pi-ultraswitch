# Changelog

## [0.1.0] - 2026-11-27

- Initial release: multi-provider, multi-account key rotation for the Pi coding agent (Z.ai GLM + Kimi for Coding).
- `/uswitch` command: status table, forced next key, `use <label>`, `add` (label + clipboard/typed key, validated against the usage monitor before saving).
- Even-usage rotation with hysteresis: keys within 8 percentage points of each other stay put; at 8 or more (and at least 5 minutes after the last switch), traffic moves to the least-used key.
- Live quota in the Pi status bar (`zai: key-a · 28%/5h · 5%/wk · reset 01:41`), refreshed every 90 seconds from Z.ai's usage monitor.
- Exhaustion failover: a key at ≥95% of its 5-hour window is benched until its reset time.
- Per-member 5h caps via `~/.pi/ultraswitch/config.json` (`max5hPct`): an account is benched at its own threshold until the window resets.
- Sustained-429 escalation: transient throttling is left to Pi's built-in retry; repeated failures re-poll the quota and rotate if warranted.
- Kimi usage monitoring: `GET /coding/v1/usages` with Bearer auth, both response shapes parsed (ratio + legacy counted).
- Tiered cross-provider switching: when the active provider runs dry, the pool crosses to the other provider's best account and remaps the model (`pi.setModel`, idle-guarded, verified against Pi's model registry); sessions converge on the pool's active provider within one poll. Gap-driven cross-switching available via `crossBalance` (default off).
- Model mapping layer: bidirectional equivalence pairs (defaults `zai/glm-5.2 ↔ kimi-coding/k3`, `zai/glm-5.3 ↔ kimi-coding/k3.1-pro`) with per-provider fallbacks, configurable in pool config.
- Pool state `~/.pi/ultraswitch/pool.json`: active provider + cross-switch clock; per-provider state.json keeps within-provider rotation state.
- `zswap` CLI (`bin/zswap` → `src/cli.ts`), sharing the key store and the hysteresis clock with the extension — one implementation of every store primitive, atomic swap included.
