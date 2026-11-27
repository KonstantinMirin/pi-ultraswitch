# pi-ultraswitch

Multi-provider, multi-account key rotation for the
[Pi coding agent](https://github.com/earendil-works/pi-coding-agent): loop
through the usage windows of your Z.AI (GLM) and Kimi (Moonshot) coding-plan
subscriptions — even usage within a provider, automatic crossover with model
remapping when a provider runs dry, live usage in the status bar.

How it works, the tiered policy, and the verified convergence semantics live
in [docs/architecture.md](docs/architecture.md).

## Install

```bash
pi install git:github.com/KonstantinMirin/pi-ultraswitch
# or for development against a checkout:
pi install ~/projects/pi-ultraswitch
```

1. Add the per-provider key commands to `~/.pi/agent/models.json`:

   ```json
   {
     "providers": {
       "zai": { "apiKey": "!cat ~/.pi/zai-keys/current" },
       "kimi-coding": { "apiKey": "!cat ~/.pi/kimi-keys/current" }
     }
   }
   ```

2. Make sure there is **no** stored credential for those providers in
   `~/.pi/agent/auth.json` (a stored credential outranks models.json — run
   `/logout zai` once, and do not `/login` them again).
3. Add keys — see [Managing keys](#managing-keys-and-caps).
4. `/reload` in each running session (new sessions pick everything up).

`zswap` (CLI companion, zai store) needs node with TypeScript type stripping
(≥ 23.6, or 22.6 with `--experimental-strip-types`).

## Usage

- **Status bar** — `⇄ zai/key-a · 28%/5h · 5%/wk · reset 01:41 | kimi-coding 0%/5h`,
  refreshed every 90 s.
- **`/uswitch`** — status table of every account across providers.
  Selecting an account in the menu switches to it.
  - `/uswitch` or `/uswitch status`
  - `/uswitch next` — best available account other than the current one
    (same-provider preferred)
  - `/uswitch use <what>` — pick an account or a model. Both namespaces
    work: a **key label** (`key-a`, `zai-postindustria`, `kimi-main`, or
    `provider/label`) switches the pool account; a **model id**
    (`glm-5.3`, `k3`, or `provider/model`) steers the pool to that model's
    provider AND sets this session's model to it. Bare form:
    `/uswitch glm-5.3` works the same.
  - `/uswitch add [label]` — register a new key (validated against the
    provider's usage API before saving; clipboard option so the key is never
    displayed)
- **`zswap`** — shell CLI for the zai store: `zswap` (cycle), `zswap <label>`,
  `zswap status`.
- **`/model`** — picking a pool provider's model in Pi's own model picker
  *steers the pool*: every session follows your choice; the extension never
  "corrects" it back.

## Model mapping

Which model you land on when the pool crosses providers — bidirectional
pairs, overridable in `~/.pi/ultraswitch/config.json`:

| zai | kimi-coding |
|---|---|
| `glm-5.2` | `k3` |
| `glm-5.3` | `k3.1-pro` |
| `glm-5.2-highspeed` | `kimi-k2.7-code-highspeed` |
| `glm-5.3-flash` | `k3-256k` |

```json
{ "mappings": { "zai/glm-5.2": "kimi-coding/k3" } }
```

Unmapped models fall back to the target provider's default
(`zai/glm-5.2`, `kimi-coding/k3`); the thinking level carries over.

## Managing keys and caps

**Add a key** (per provider):

```bash
mkdir -p ~/.pi/zai-keys/keys
(umask 077; pbpaste > ~/.pi/zai-keys/keys/<label>)     # key from clipboard, mode 600
ln -sfn keys/<label> ~/.pi/zai-keys/current
```

or interactively: `/uswitch add` (pick the provider, paste the key —
validated before saving). Kimi keys live in `~/.pi/kimi-keys/keys/`. Labels
are letters/digits/dot/dash/underscore; the key files are what the
models.json commands resolve on every request.

**Pool config** — `~/.pi/ultraswitch/config.json`:

```json
{
  "version": 1,
  "accounts": { "zai/zai-postindustria": { "max5hPct": 50 } },
  "mappings": { "zai/glm-5.2": "kimi-coding/k3" },
  "crossBalance": false
}
```

- `accounts."<provider>/<label>".max5hPct` — cap how much of that account's
  5-hour window ultraswitch will use (benched at the cap until the window
  resets; `/uswitch` shows `(cap N%)`)
- `mappings` — extra model equivalence pairs (config wins over the defaults)
- `crossBalance` — allow gap-driven cross-provider switches (default `false`:
  crossing happens when the active provider runs dry — see
  [docs/architecture.md](docs/architecture.md))
- `providers` — explicit pool membership/overrides (root, usageBase,
  defaultModel); absent = the default zai + kimi-coding pool

**Environment:** `PI_ULTRASWITCH_ROOT`, `PI_ULTRASWITCH_KIMI_ROOT` (key
stores), `PI_ULTRASWITCH_MONITOR_BASE`, `PI_ULTRASWITCH_KIMI_BASE` (usage
APIs), `PI_ULTRASWITCH_CONFIG` (pool config).

Config edits apply on the next poll — no reloads.
