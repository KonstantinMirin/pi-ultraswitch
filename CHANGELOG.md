# Changelog

## [0.3.1] - 2026-12-01
# Changelog

## [0.2.1] - 2026-11-30

- Cross away only on true exhaustion (100%, weekly dead, confirmed key
  failure, or 429-confirmed), not at the 95% approaching threshold.
- Check the weekly/monthly quota in availability: an account at 0%/5h but
  100% weekly is dead, not available.

## [0.2.0] - 2026-11-30

- Per-session architecture: no global pool state. Each session owns its
  model; crossing affects only that session. Deleted pool.json,
  convergence, and model steering.
- Cross-back: after an exhaustion-driven cross, the session returns to its
  home model automatically when the home provider recovers
  (cooldown-gated; a manual /model cancels the return).
- Permanent-failure confirmation: an account is benched as dead only
  after two consecutive monitor failures; a single flaky 401 keeps the
  last-known quota.
- `/uswitch use` accepts model ids (e.g. `use glm-5.3`) in addition to key
  labels; the status menu switches on selection; `/model` steering fixes.
- Status bar rounds percentages and shows the whole pool with the active
  account marked.
- Policy constants overridable via `config.policy`.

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
