# Architecture and behavior

The design rationale, the policy, and the verified runtime semantics. For
install and daily use, see the [README](../README.md). The usage-API research
briefs with full citations: [zai-monitor-api-research.md](zai-monitor-api-research.md),
`~/.pi/ultraswitch/research/kimi-usage-api.md`.

## Mechanism: per-request key resolution

Pi resolves each provider's API key on **every request** via the `!command`
entries in `~/.pi/agent/models.json` (`!cat <provider keys>/current`).
Commands in models.json run at request time and are not cached, so flipping
the `current` symlink switches **every** Pi session — running, new, and
subagents — on its next request, with no restarts. The extension flips those
symlinks; Pi's own 429 retry re-resolves the key, which is what makes
within-provider failover seamless.

File layout (one store per provider, shared with the `zswap` CLI):

```
~/.pi/zai-keys/  ~/.pi/kimi-keys/
  keys/<label>   one API key per subscription (mode 600)
  current        symlink → keys/<label>
  state.json     within-provider rotation state: lastSwitchAt (hysteresis
                 clock) and keys.<label>.deadUntil (bench markers)

~/.pi/ultraswitch/
  config.json    pool config: member caps, provider list, model mappings
  pool.json      active provider + cross-switch clock
```

Usage data — one quota-free GET per account, both undocumented but
first-party (each is the endpoint the vendor's own client and web console
use):

- Z.ai: `GET https://api.z.ai/api/monitor/usage/quota/limit` with the raw
  key in the `authorization` header (no `Bearer` prefix — adding one fails
  auth).
- Kimi: `GET https://api.kimi.com/coding/v1/usages` with
  `Authorization: Bearer <sk-kimi-…>` (required). Two response shapes
  coexist (ratio + legacy counted); both are parsed.

## The tiered policy

**Within a provider (invisible):** keys within 8 percentage points
(`hysteresisPct`) of each other stay put; at 8 or more, and at least
`minIntervalMs` (5 min) after the last switch, rotation moves to the
least-used key — same model, only prompt-cache cost. An account at its
threshold (95% globally, or its own `max5hPct` cap) is benched until its
window resets. Sustained 429s (per-account concurrency, e.g. Z.ai's 1302)
are left to Pi's built-in retry; only repeated failures with no recent
success re-poll the quota and rotate.

**Across providers (exhaustion-driven):** when the active provider has no
available account, the pool crosses to the other provider's best account
and remaps the model via the mapping layer. Gap-driven crossing is off by
default (`crossBalance`) — a model change mid-conversation is expensive, so
it happens at the wall, not on percentage gaps.

**Transients are not exhaustion:** a monitor failure on the active account
does not switch anything — only a confirmed exhaustion, a permanent key
failure, or a bench earned earlier moves traffic. Poll failures keep the
last-known quota.

## Model following and convergence (verified with live sessions)

Each Pi session owns its model, so a cross-provider switch needs every
session to call `pi.setModel` with the mapped equivalent — the extension
does this, idle-guarded:

- An **idle session follows within one poll cycle (≤90 s)** — model, thinking
  level, status bar all move; verified with a live tmux session.
- A session **busy in a multi-turn task finishes that task on the model it
  started with**, untouched, and follows at its first idle poll — verified
  by flipping the pool mid-task and reading the per-turn provider sequence
  from the session file (13/13 turns on the starting model).
- The worst case at a provider wall is a single 429-failed turn before the
  session crosses.
- The resolved model is verified against Pi's model registry before
  `setModel` is attempted.

**User steering:** picking a pool provider's model via Pi's own `/model`
(or Ctrl+P cycling) moves the pool — every session follows the user's
choice, and the extension never reverts it. A deliberate non-pool model
choice (e.g. an Anthropic model) is likewise left alone: the convergence
only follows pool providers.

## Wiring structure

The policy (rotation.ts) owns which account to pick — pure, clock-free,
pinned by a boundary-value matrix. The wiring (index.ts) owns WHEN to ask
(poll timer, 429 escalation, manual commands) and applies every switch
through ONE seam (`switchTo`): symlink, hysteresis clock, pool state,
escalation-counter reset, notify, and re-render always move together.
`refreshQuota` is the single fetch+merge+bench path used by the poll and
the escalation.

- `src/monitor.ts` / `src/kimi.ts` — the two usage-API clients (pure
  parsers + never-throwing fetch wrappers; the wire contracts — bare-key vs
  Bearer — are pinned by fetch-stub tests)
- `src/rotation.ts` — the tiered policy: pickTarget/pickNext, bench
  transitions, per-member caps
- `src/pool.ts` — provider registry, account ids, pool state, model mapping
- `src/store.ts` — keys/current/state.json: the only fs boundary, with the
  label guard and the atomic swap (pinned by a worker-thread race test)
- `src/index.ts` — extension wiring
- `src/cli.ts` — the zswap CLI (zai store), sharing the store

## Development

```bash
npm test   # node --test src/*.test.ts — 70 tests: parsing (both usage
           # APIs), wire contracts, policy matrix, pool state, model
           # mapping, user steering, store, atomic-swap race, and the
           # wiring harness (fake extension API + local HTTP servers for
           # both usage APIs)
```

The extension hot-reloads with `/reload`.

## Notes and caveats

- Multiple concurrent Pi sessions each run their own poll and may rotate;
  the symlink swap and state writes are atomic, hysteresis keeps flapping
  low, and last-write-wins on the state files is benign.
- Switching mid-conversation is safe (history is local); it resets the
  provider-side prompt cache — hence the hysteresis.
- The usage endpoints can themselves rate-limit; poll failures are treated
  as transient and keep the last-known quota.
- Each provider's usage host is one global setting for all its keys.
  Z.ai's default host serves both global and China-bought keys; a Kimi
  global account needs `PI_ULTRASWITCH_KIMI_BASE=https://api.kimi.ai`.
- The `zswap` CLI manages the zai store only; cross-provider switching
  lives in the extension (`/uswitch`).
