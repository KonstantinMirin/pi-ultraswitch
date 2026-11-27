# pi-ultraswitch

Multi-provider, multi-account key rotation for the
[Pi coding agent](https://github.com/earendil-works/pi-coding-agent): loop
through the usage windows of your Z.AI (GLM) and Kimi (Moonshot) coding-plan
subscriptions, keep their quota evenly used within a provider, cross over
when a provider runs dry — keeping the equivalent model — and see live
usage in the status bar.

## What it does

- **Status bar** — `⇄ zai/key-a · 28%/5h · 5%/wk · reset 01:41 | kimi-coding 0%/5h`,
  refreshed every 90 seconds from each provider's usage API (one
  quota-free GET per account: Z.ai monitor, Kimi `/usages`).
- **`/uswitch`** — status table of every account across providers; `next`
  switches to the best available account other than the current one
  (same-provider preferred — a forced pick, not a balance operation);
  `use <label>` or a bare `/uswitch <label>` (or `provider/label`) picks
  one, crossing providers when needed; `add` registers a new key against
  the provider's usage API before saving.
- **Even usage within a provider** — keys within 8 percentage points of each
  other stay put; at 8 or more (`hysteresisPct`), and at least `minIntervalMs`
  (5 min) after the last switch, rotation moves to the least-used key, so
  the windows deplete together instead of one hitting the wall. Same-model
  switching is invisible.
- **Tiered cross-provider switching** — when the active provider has no
  available account (all exhausted, benched, or capped), the pool crosses
  to the other provider's best account AND remaps the model via the mapping
  layer — every session lands on the equivalent model within one poll
  cycle. Gap-driven cross-switching is off by default (`crossBalance`),
  because a model change mid-conversation is expensive. Verified with live
  sessions: an idle session follows within ≤90 s (model, thinking level,
  footer); a session busy in a multi-turn task finishes that task on the
  model it started with, untouched, and follows at its first idle poll.
- **Per-member caps** — `~/.pi/ultraswitch/config.json` can cap any
  account's 5-hour window (e.g. `"zai/zai-postindustria":
  { "max5hPct": 50 }`): at the cap the account is benched until the
  window resets, using the same mechanics as exhaustion. Edits apply on
  the next poll, no reload needed.
- **Sustained-429 escalation** — transient 429s (per-account concurrency)
  are left to Pi's built-in backoff retry. Only repeated failures with no
  recent success trigger a quota re-poll and a possible rotation. Reset
  info lives in quota data, not in 429 bodies.

## How it works

Pi resolves each provider's API key on **every request** via the
`!command` entries in `~/.pi/agent/models.json`:

```json
{
  "providers": {
    "zai": { "apiKey": "!cat ~/.pi/zai-keys/current" },
    "kimi-coding": { "apiKey": "!cat ~/.pi/kimi-keys/current" }
  }
}
```

Commands in models.json run at request time and are not cached, so flipping
a `current` symlink switches **every** Pi session — running, new, and
subagents — on its next request, with no restarts. The extension flips
those symlinks; Pi's own 429 retry re-resolves the key, which is what makes
within-provider failover seamless.

Cross-provider switches also move the model: the extension calls
`pi.setModel` with the mapped equivalent (idle-guarded, so a running task
is never disturbed), and each session converges on the pool's active
provider within one poll cycle (≤90 s). The worst case at a provider wall
is a single 429-failed turn before the session crosses.

Key stores, one per provider (`src/cli.ts` and the extension share the same
store implementation):

```
~/.pi/zai-keys/          PI_ULTRASWITCH_ROOT
~/.pi/kimi-keys/         PI_ULTRASWITCH_KIMI_ROOT
  keys/<label>   one API key per subscription (mode 600)
  current        symlink → keys/<label>
  state.json     within-provider rotation state — lastSwitchAt (hysteresis
                 clock) and keys.<label>.deadUntil (bench markers)

~/.pi/ultraswitch/       PI_ULTRASWITCH_CONFIG
  config.json    pool config: member caps, provider list, model mappings
  pool.json      active provider + cross-switch clock
```

Usage data — one quota-free GET per account, both undocumented but
first-party (each is the endpoint the vendor's own client and web console
use; research briefs with sources and the error-code taxonomies live in
the links below):

- Z.ai: `GET https://api.z.ai/api/monitor/usage/quota/limit` with the raw
  key in the `authorization` header (no `Bearer` prefix — adding one fails
  auth). Research:
  [`docs/zai-monitor-api-research.md`](docs/zai-monitor-api-research.md).
- Kimi: `GET https://api.kimi.com/coding/v1/usages` with
  `Authorization: Bearer <sk-kimi-…>` (the Bearer prefix is required).
  Two response shapes coexist; both are parsed.

## The model mapping layer

`~/.pi/ultraswitch/config.json` may define equivalence pairs and
per-provider defaults; built-in defaults cover the common case:

```json
{
  "version": 1,
  "mappings": { "zai/glm-5.2": "kimi-coding/k3" },
  "providers": { "kimi-coding": { "defaultModel": "kimi-coding/k3.1-pro" } }
}
```

Pairs are bidirectional (`zai/glm-5.2 ↔ kimi-coding/k3`, `zai/glm-5.3 ↔
kimi-coding/k3.1-pro`). A cross switch resolves the session's current
model through the pairs; an unmapped model falls back to the target
provider's default. The resolved model is verified against Pi's registry
before `setModel`; the thinking level carries over untouched (Pi clamps
it to the new model's capabilities).

## Install

```bash
pi install git:github.com/KonstantinMirin/pi-ultraswitch
# or, for development against a checkout:
pi install ~/projects/pi-ultraswitch
# or from npm once published:
pi install npm:pi-ultraswitch
```

`zswap` (CLI companion) is a thin launcher: `bin/zswap` runs
`src/cli.ts`, which shares every store primitive — the atomic swap, the
key-set semantics, the label guard, the hysteresis clock — with the
extension. Run it from the repo or symlink `bin/zswap` onto PATH; it
needs node with TypeScript type stripping (≥ 23.6, or 22.6 with
`--experimental-strip-types`).

Then:

1. Make sure the `models.json` apiKey entry from "How it works" is in
   `~/.pi/agent/models.json`, and that there is **no** stored `zai`
   credential in `~/.pi/agent/auth.json` (a stored credential outranks
   models.json — run `/logout zai` once, and do not `/login zai` again).
2. Add keys: `/uswitch add` inside Pi, or from a shell
   `(umask 077; pbpaste > ~/.pi/zai-keys/keys/<label>)` (the subshell keeps
   the key file mode 600).
3. `/reload` in each running session (or restart).

Configuration: `PI_ULTRASWITCH_ROOT` (zai keys, default `~/.pi/zai-keys`),
`PI_ULTRASWITCH_KIMI_ROOT` (kimi keys, default `~/.pi/kimi-keys`),
`PI_ULTRASWITCH_MONITOR_BASE` (zai usage API, default `https://api.z.ai`),
`PI_ULTRASWITCH_KIMI_BASE` (kimi usage API, default `https://api.kimi.com`),
and `PI_ULTRASWITCH_CONFIG` (pool config, default
`~/.pi/ultraswitch/config.json`).

## Per-member caps

`~/.pi/ultraswitch/config.json`:

```json
{
  "version": 1,
  "accounts": {
    "zai/zai-postindustria": { "max5hPct": 50 }
  }
}
```

An account's `max5hPct` replaces the global exhausted threshold (95%)
for that account only: ultraswitch will not route traffic to it beyond
the cap within a window, and `/uswitch` shows `(cap 50%)` next to it.

## Notes and caveats

- Multiple concurrent Pi sessions each run their own poll and may rotate;
  the symlink swap and state writes are atomic, hysteresis keeps flapping
  low, and last-write-wins on the state files is benign.
- Switching mid-conversation is safe (history is local); it only resets
  the provider-side prompt cache — hence the hysteresis. Cross-provider
  switching additionally changes the model; that is why it is tiered
  (exhaustion-driven, long cooldown) rather than gap-driven.
- A running task — which may span many turns — finishes on the model it
  started with; `setModel` is idle-guarded, so the session follows the pool
  at its first idle poll. A 429 mid-task is retried by Pi on the same
  provider; if the provider is dry, the worst case is one failed turn
  before the session crosses. These convergence semantics were verified
  with live tmux sessions (idle follow, mid-task flip, per-turn provider
  sequence in the session file).
- The usage endpoints can themselves rate-limit; poll failures are treated
  as transient and keep the last-known quota.
- Z.ai's 1302 is per-account concurrency: sustained parallel load is a
  legitimate reason to rotate (traffic spreads across accounts), transient
  bursts are not — hence the escalation tiering.
- Each provider's usage host is one global setting for all its keys.
  Z.ai's default host serves both global and China-bought keys; a Kimi
  global account needs `PI_ULTRASWITCH_KIMI_BASE=https://api.kimi.ai`.
- The `zswap` CLI manages the zai store only; cross-provider switching
  lives in the extension (`/uswitch`).

## Development

```bash
npm test   # node --test src/*.test.ts — 66 tests: parsing (both usage
           # APIs), wire contracts, policy matrix, pool state, model
           # mapping, store, atomic-swap race, and the wiring harness
           # (fake extension API + local HTTP servers for both providers)
```

- `src/monitor.ts` / `src/kimi.ts` — the two usage-API clients (pure
  parsers + never-throwing fetch wrappers)
- `src/rotation.ts` — the tiered rotation policy: pickTarget/pickNext,
  bench transitions, per-member caps — pure and clock-free
- `src/pool.ts` — provider registry, account ids, pool state, model mapping
- `src/store.ts` — keys/current/state.json: the only fs boundary, with the
  label guard and the atomic swap
- `src/index.ts` — extension wiring: events, commands, timers; every
  switch flows through one `switchTo` seam
- `src/cli.ts` — the zswap CLI, sharing the store

The extension hot-reloads with `/reload`.
