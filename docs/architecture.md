# Architecture and behavior

The design rationale, the policy, and the verified runtime semantics. For
install and daily use, see the [README](../README.md).

## Core principle: no switching until requests fail

The extension monitors usage but never acts on it proactively. Keys rotate
and providers cross only when requests actually fail with sustained 429s.
The poll refreshes quotas and renders the status bar — nothing else.

This is deliberate: proactive rotation based on usage percentages caused
oscillation, surprise switches, and complex rules that never matched
reality. The simplest correct behavior is: stay on the current key until
it stops working, then switch to one that works.

What's global (shared across sessions on the same provider):
- Key files and the `current` symlink per provider — Pi resolves the key
  per request via `!cat <provider keys>/current`, so all sessions on the
  same provider share the same key. Same model, invisible.

What's per-session:
- The model (Pi owns this: `/model`, `pi.setModel`)
- Cross-provider decisions (only YOUR session switches when YOUR
  provider is dry)
- The 429 escalation (only the session that gets 429s acts)

## Mechanism: per-request key resolution

Pi resolves each provider's API key on **every request** via the `!command`
entries in `~/.pi/agent/models.json` (`!cat <provider keys>/current`).
Commands in models.json run at request time and are not cached, so flipping
the `current` symlink switches **every session on that provider** on its
next request, with no restarts. Within-provider key rotation is therefore
global and invisible — the model doesn't change.

File layout (one store per provider, shared with the `zswap` CLI):

```
~/.pi/zai-keys/  ~/.pi/kimi-keys/
  keys/<label>   one API key per subscription (mode 600)
  current        symlink → keys/<label>
  state.json     rotation state: lastSwitchAt (hysteresis clock) and
                 keys.<label>.deadUntil (bench markers)
```

No global pool state file: each session makes its own cross-provider
decision independently based on its own model.

## The tiered policy

**Within a provider (invisible):** keys within 8 percentage points
(`hysteresisPct`) of each other stay put; at 8 or more, and at least
`minIntervalMs` (5 min) after the last switch, rotation moves to the
least-used key — same model, only prompt-cache cost. An account at its
threshold (95% globally, or its own `max5hPct` cap) is benched until its
window resets.

**Across providers (per-session, exhaustion-driven):** when the session's
provider has no available account, that session crosses to the other
provider's best account and remaps its model via the mapping layer.
Gap-driven crossing is off by default (`crossBalance`) — a model change
mid-conversation is expensive, so it happens at the wall, not on percentage
gaps.

**Cross-back:** the model the user chose is the session's home. After an
exhaustion-driven cross away, the session returns to the home model as soon
as the home provider has an available account again — cooldown-gated
(`crossMinIntervalMs`, 30 min) to avoid flapping. A manual `/model` after
crossing re-homes the session and cancels the automatic return.

**Confirmation rule:** a permanent monitor failure (invalid key, no plan)
benches an account only after two consecutive failures ~90 s apart; a
single one keeps the last-known quota, like a transient hiccup. One flaky
401 no longer forces a cross.

**Transients are not exhaustion:** a monitor failure on the active account
does not switch anything — only a confirmed exhaustion, a confirmed
permanent key failure, or a bench earned earlier moves traffic.

## Model following (per-session)

When a session's provider runs dry, the extension calls `pi.setModel` with
the mapped equivalent for THAT session only. The resolved model is verified
against Pi's model registry before `setModel` is attempted. A session busy
in a multi-turn task finishes that task on the model it started with and
crosses at its first idle poll (verified with live sessions).

## Wiring structure

The policy (rotation.ts) owns which account to pick — pure, clock-free,
pinned by a boundary-value matrix. The wiring (index.ts) owns WHEN to ask
(poll timer, 429 escalation, manual commands) and applies decisions through
two seams:
- `rotateKey` — flips the provider's symlink (global for the provider,
  invisible: same model)
- `crossSession` — sets this session's model to the mapped equivalent
  (per-session: changes the model)

`refreshQuota` is the single fetch+merge+bench path used by the poll and
the escalation.

- `src/monitor.ts` / `src/kimi.ts` — the two usage-API clients (pure
  parsers + never-throwing fetch wrappers; the wire contracts — bare-key vs
  Bearer — are pinned by fetch-stub tests)
- `src/rotation.ts` — the tiered policy: pickTarget/pickNext, bench
  transitions, per-member caps
- `src/pool.ts` — provider registry, account ids, model mapping
- `src/store.ts` — keys/current/state.json: the only fs boundary, with the
  label guard and the atomic swap (pinned by a worker-thread race test)
- `src/index.ts` — extension wiring
- `src/cli.ts` — the zswap CLI (zai store), sharing the store

## Development

```bash
npm test   # node --test src/*.test.ts — 70 tests
```

The extension hot-reloads with `/reload`.

## Notes and caveats

- Multiple concurrent sessions on the same provider share the key symlink;
  the swap is atomic, hysteresis keeps flapping low.
- Sessions on different providers are independent: one session crossing
  does not affect another.
- Switching mid-conversation is safe (history is local); it resets the
  provider-side prompt cache — hence the hysteresis.
- The usage endpoints can themselves rate-limit; poll failures are treated
  as transient and keep the last-known quota.
- Each provider's usage host is one global setting for all its keys.
  Z.ai's default host serves both global and China-bought keys; a Kimi
  global account needs `PI_ULTRASWITCH_KIMI_BASE=https://api.kimi.ai`.
- The `zswap` CLI manages the zai store only; cross-provider switching
  lives in the extension (`/uswitch`).
