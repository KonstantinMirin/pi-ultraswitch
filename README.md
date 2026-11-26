# pi-ultraswitch

GLM Coding Plan multi-account key rotation for the
[Pi coding agent](https://github.com/earendil-works/pi-coding-agent): loop
through N Z.AI subscriptions, keep their quota evenly used, see live usage
in the status bar, and fail over automatically when a window runs out.

## What it does

- **Status bar** — `zai: key-a · 28%/5h · 5%/wk · reset 01:41`, refreshed
  every 90 seconds from Z.ai's usage monitor (one quota-free GET per key).
- **`/uswitch`** — status table of all keys; `next` forces the best
  available key; `use <label>` picks one; `add` registers a new
  subscription (label + key, validated against the monitor before saving;
  clipboard via `pbpaste` so the key is never displayed).
- **Even usage** — when the active key is `hysteresisPct` (8) points more
  used than the least-used key and at least `minIntervalMs` (5 min) has
  passed since the last switch, rotation moves to the least-used key, so
  the windows deplete together instead of one hitting the wall.
- **Exhaustion failover** — a key at ≥95% of its 5-hour window is benched
  until its reset time and traffic moves immediately.
- **Sustained-429 escalation** — transient 429s (Z.ai code 1302:
  per-account concurrency) are left to Pi's built-in backoff retry. Only
  repeated failures with no recent success trigger a quota re-poll and a
  possible rotation. Reset info lives in quota data, not in 429 bodies.

## How it works

Pi resolves the `zai` provider's API key on **every request** via the
`!command` in `~/.pi/agent/models.json`:

```json
{ "providers": { "zai": { "apiKey": "!cat ~/.pi/zai-keys/current" } } }
```

Commands in models.json run at request time and are not cached, so flipping
the `current` symlink switches **every** Pi session — running, new, and
subagents — on its next request, with no restarts. The extension flips that
symlink; Pi's own 429 retry re-resolves the key, which is what makes the
failover seamless.

Key files (shared with the `zswap` CLI in `bin/`):

```
~/.pi/zai-keys/          (override with PI_ULTRASWITCH_ROOT)
  keys/<label>   one API key per subscription (mode 600)
  current        symlink → keys/<label>
  state.json     rotation state (atomic writes, shared by all sessions)
```

Usage data comes from `GET https://api.z.ai/api/monitor/usage/quota/limit`
with the raw key in the `authorization` header (no `Bearer` prefix —
adding one fails auth). The endpoint is undocumented in the public API
reference but is what Z.ai's own ZCode client and web console use; the
research brief with sources and the full error-code taxonomy lives in
[`docs/zai-monitor-api-research.md`](docs/zai-monitor-api-research.md).

## Install

```bash
pi install git:github.com/KonstantinMirin/pi-ultraswitch
# or, for development against a checkout:
pi install ~/projects/pi-ultraswitch
# or from npm once published:
pi install npm:pi-ultraswitch
```

`zswap` (optional CLI companion) is in `bin/` — copy it anywhere on PATH.

Then:

1. Make sure the `models.json` apiKey entry from "How it works" is in
   `~/.pi/agent/models.json`, and that there is **no** stored `zai`
   credential in `~/.pi/agent/auth.json` (a stored credential outranks
   models.json — run `/logout zai` once, and do not `/login zai` again).
2. Add keys: `/uswitch add` inside Pi, or
   `pbpaste > ~/.pi/zai-keys/keys/<label>` from a shell.
3. `/reload` in each running session (or restart).

Configuration: `PI_ULTRASWITCH_ROOT` (keys directory, default
`~/.pi/zai-keys`) and `PI_ULTRASWITCH_MONITOR_BASE`
(default `https://api.z.ai`, which also serves China-bought keys).

## Notes and caveats

- Multiple concurrent Pi sessions each run their own poll and may rotate;
  the symlink swap and state writes are atomic, hysteresis keeps flapping
  low, and last-write-wins on state.json is benign.
- Switching mid-conversation is safe (history is local); it only resets
  the provider-side prompt cache — hence the hysteresis.
- The monitor endpoint can itself rate-limit; poll failures are treated as
  transient and keep the last-known quota.
- Z.ai's 1302 is per-account concurrency: sustained parallel load is a
  legitimate reason to rotate (traffic spreads across accounts), transient
  bursts are not — hence the escalation tiering.
- One monitor host is hardcoded (`https://api.z.ai`); both global and
  China keys work on it.
- All keys must target the same endpoint; a China-endpoint provider would
  need a separate models.json provider entry.

## Development

```bash
npm test        # node --test src/*.test.ts — pure logic: parsing, policy, store
```

- `src/monitor.ts` — monitor API client + response parsing (pure parse +
  fetch wrapper)
- `src/rotation.ts` — the rotation policy, pure and clock-free
- `src/store.ts` — keys/current/state.json file operations
- `src/index.ts` — extension wiring: events, commands, timers

The extension hot-reloads with `/reload`.
