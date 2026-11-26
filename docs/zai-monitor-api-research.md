# Z.AI / Zhipu GLM Coding Plan — programmatic usage & quota monitoring

Research brief. Compiled from public docs (docs.z.ai, docs.bigmodel.cn), the official ZCode client's own source/docs (github.com/zai-org/ZCode), and community tooling, plus keyless endpoint probes. **No API key from this machine was used** — only keyless existence/auth-error probes and public code/docs. No accounts created.

---

## Verdict

**(a) Usage monitorable via public API: YES — but through an undocumented (first-party-used) monitor API.**
- There is **no documented** usage/quota endpoint in the public API reference (docs.z.ai `openapi.json` and `docs.bigmodel.cn/llms.txt` contain zero usage/billing endpoints — verified by grep).
- There **is** a working, key-authenticated quota API used by Z.ai's own client: `GET /api/monitor/usage/quota/limit`. It is documented only inside the official ZCode repo's internal docs and implemented by ≥6 independent community tools. It returns live 5-hour and weekly window utilization, reset timestamps, plan tier, and MCP-tool quota.

**(b) Best available signal:** poll `GET https://api.z.ai/api/monitor/usage/quota/limit` with `Authorization: <API key>` (bare key, **no Bearer prefix**), per subscription key. Parse `data.limits[]` by `type`+`unit`+`number`; `percentage` = used %, `nextResetTime` = epoch ms reset. Details + poll recipe below.

**(c) The live 429 `{"code":"1302",...}` you observed is a rate/concurrency limit, not quota exhaustion.** Quota exhaustion returns different codes (1308/1310/1316/1317…, all carrying a reset time). Details in §2.

---

## 1. Official API reporting remaining quota / window state

### The endpoint

```http
GET https://api.z.ai/api/monitor/usage/quota/limit          (global)
GET https://open.bigmodel.cn/api/monitor/usage/quota/limit  (China)
GET https://bigmodel.cn/api/monitor/usage/quota/limit       (China, alt host)
authorization: <full API key>        ← bare key, NO "Bearer " prefix
accept: application/json
accept-language: en-US,en
```

- **Auth:** the Coding Plan API key itself (format `<id>.<secret>`), passed raw in the `authorization` header. Official ZCode doc: "authorization header 直接传完整 API Key。不额外拼接 Bearer 前缀" and "不要加 `Bearer` 前缀；该接口加 `Bearer` 会鉴权失败" (adding Bearer **fails** auth). One community tool (openusage) claims `Bearer` works — treat bare-key as the tested default. Source: https://github.com/zai-org/ZCode/blob/HEAD/docs/bigmodel-coding-plan-usage-quota.md and https://github.com/zai-org/ZCode/blob/HEAD/docs/coding-plan-quota-remaining-api.md
- **Both hosts, same key:** "同一个 key 两个 host 都能查" — the same key can be queried on either host; only the `msg` language differs. (ZCode doc, same URL.)
- **Keyless probe (this research, no key):** endpoint is live. Without auth → HTTP **200** + `{"code":1001,"msg":"Authentication parameter not received in Header, unable to authenticate","success":false}`. With a garbage Bearer key → HTTP 200 + `{"code":401,"msg":"token expired or incorrect","success":false}`. **Note: the monitor family returns auth errors as HTTP 200 in a business envelope — check `success`/`code` in the body, not the HTTP status.**
- **No-plan account:** HTTP 200 + `{"code":500,"msg":"当前用户不存在coding plan","success":false}` (pay-as-you-go account queried for a plan; cc-switch's tested handling). Source: https://github.com/farion1231/cc-switch/blob/HEAD/src-tauri/src/services/coding_plan.rs

### Response shape (canonical, from ZCode official docs + magpie sample)

```json
{
  "code": 200,
  "msg": "操作成功",
  "data": {
    "level": "lite",
    "limits": [
      { "type": "TOKENS_LIMIT", "unit": 3, "number": 5,
        "percentage": 1, "nextResetTime": 1778753640304 },
      { "type": "TOKENS_LIMIT", "unit": 6, "number": 1,
        "usage": 500000, "currentValue": 120000, "percentage": 24,
        "nextResetTime": 1744137600000 },
      { "type": "TIME_LIMIT", "unit": 5, "number": 1,
        "usage": 100, "currentValue": 28, "remaining": 72, "percentage": 28,
        "nextResetTime": 1781345721976,
        "usageDetails": [ { "modelCode": "search-prime", "usage": 67 },
                          { "modelCode": "web-reader", "usage": 33 },
                          { "modelCode": "zread", "usage": 0 } ] }
    ]
  },
  "success": true
}
```

Field semantics (ZCode official doc, https://github.com/zai-org/ZCode/blob/HEAD/docs/bigmodel-coding-plan-usage-quota.md):

| Row | Match | Meaning |
|---|---|---|
| `data.level` | — | plan tier: `lite` / `pro` / `max` |
| `TOKENS_LIMIT`, `unit=3`, `number=5` | 5-hour window | `percentage` = **used** % (0–100); remaining = `100 - percentage`. `nextResetTime` epoch **ms**. Newer responses may omit `usage`/`currentValue`/`remaining` for this row — percentage only |
| `TOKENS_LIMIT`, `unit=6` (`number` 1 or 7 both observed) | weekly window | may carry `usage` (total) / `currentValue` (used); absent for legacy plans |
| `TIME_LIMIT`, `unit=5`, `number=1` | monthly MCP-tool quota | `usage`=total calls, `currentValue`=used, `remaining`, per-tool `usageDetails` |
| `unit` codes | — | 3=hours, 5=months, 6=weeks |

- New credits-based plans (post 2026-07-30) return `CREDIT_LIMIT` rows instead of/in addition to `TOKENS_LIMIT` — same parse, values are credits. Sources: cc-switch `coding_plan.rs` (URL above), https://raw.githubusercontent.com/getagentseal/codeburn/HEAD/src/quota/zai-plan.ts
- `nextResetTime` is optional per row; a row may be missing entirely (e.g. legacy plans return only the 5-hour row) — hide, don't index into `limits[]` (ZCode doc).
- Both windows are **rolling**, not wall-clock aligned (docs FAQ: "quota resets 5 hours after consumption"; openusage: "rolling, not aligned to wall-clock"). https://docs.z.ai/devpack/faq.md

### Sibling monitor endpoints (same auth, same envelope)

| Endpoint | Returns |
|---|---|
| `GET <host>/api/monitor/usage/model-usage?startTime=…&endTime=…` | per-model requests, input/output/reasoning/cached tokens, USD cost, time series |
| `GET <host>/api/monitor/usage/tool-usage?startTime=…&endTime=…` | per-tool (web-search/web-reader/zread) call counts |
| `GET <host>/api/monitor/usage/credit-usage/activity` / `usage-detail` | credit grants/spend (personal `type=1`, enterprise `type=3`) |
| `GET <host>/api/monitor/usage/model-performance-day?startTime=…&endTime=…` | daily performance rollup |

- Time params: `yyyy-MM-dd HH:mm:ss`, URL-encoded (ZCode `buildUsageMonitorUrl`; opencode-glm-quota `scripts/query-usage.mjs`). Team plans add `type=2`. Sources: https://github.com/zai-org/ZCode/blob/HEAD/packages/services/src/usage-stats/providers/bigmodelUsageQuotaProvider.ts , https://github.com/guyinwonder168/opencode-glm-quota/blob/HEAD/scripts/query-usage.mjs
- `GET <host>/api/paas/v4/user/credit_grants` — credit grants with `expire_at` (this one lives on the paas family: keyless probe returns HTTP 401 + `{"error":{"code":"1001",...}}`). Source: https://github.com/janekbaraniewski/openusage/blob/HEAD/docs/site/docs/providers/zai.md
- `GET https://api.z.ai/api/coding/paas/v4/models` — plan model catalog; also usable as a **key validity check that spends no quota** (ccLoad does exactly this). Source: https://github.com/caidaoli/ccLoad/blob/HEAD/internal/zaiauth/constants.go

**Official status:** undocumented in the public API reference (absent from https://docs.z.ai/openapi.json and https://docs.bigmodel.cn/llms.txt — verified), but it is the endpoint Z.ai's own ZCode client's usage dashboard is built on ("用量看板"), and ccLoad documents it as "backs Z.ai's own subscription panel and is undocumented, but takes the Coding Plan key". First-party doc: https://github.com/zai-org/ZCode/blob/HEAD/docs/coding-plan-quota-remaining-api.md

---

## 2. Rate-limit / quota-exceeded responses on the coding endpoint

### Error-code table (official, both platforms)

Source: https://docs.z.ai/api-reference/api-code.md and https://docs.bigmodel.cn/cn/faq/api-code.md (identical tables; EN + ZH).

| Code | HTTP | Message (EN) | Meaning |
|---|---|---|---|
| **1113** | 429 | Insufficient balance or no resource package. Please recharge. | pay-as-you-go balance empty |
| **1302** | 429 | Rate limit reached for requests | **request rate / concurrency limit** (see below) |
| **1305** | 429 | The service may be temporarily overloaded, please try again later | **platform-side** overload, not your account |
| **1308** | 429 | Usage limit reached for `{number}` `{unit}`. Your limit will reset at `{next_flush_time}` | window quota exhausted, reset time in message |
| **1309** | 429 | Your GLM Coding Plan package has expired… | plan expired, renewal needed |
| **1310** | 429 | Weekly/Monthly Limit Exhausted. Your limit will reset at `{next_flush_time}` | weekly (or monthly) quota exhausted |
| **1311** | 429 | Your current subscription plan does not yet include access to `{model_name}` | model not covered by tier |
| **1313** | 429 | …usage pattern does not comply with the Fair Usage Policy…request frequency has been limited | risk-control throttle |
| **1316** | 429 | Usage limit reached for the past 5 hours. Insufficient balance for extra usage. Resets at `{next_flush_time}` | 5h quota + no overage (balance) |
| **1317** | 429 | Usage limit reached for the past 7 days. Insufficient balance for extra usage. Resets at `{next_flush_time}` | 7d quota + no overage (balance) |
| **1318–1321** | 429 | …5 hours/7 days… not available due to monthly spend limit… | 5h/7d quota + sub-account/enterprise monthly spend cap |

### What 1302 specifically means

- Official rate-limit page: **1302 = 速率限制**, i.e. the account's **concurrent in-flight request cap** ("并发数指的是：同一时刻正在处理中的请求数量" — concurrency = requests being processed at the same instant) and/or "短时间内请求过于密集" (burst density). Typical causes listed: "当前模型的并发请求数已达到账户上限" (concurrent requests for the model hit the account cap) and "短时间内请求过于密集". Throttling is applied **per account** ("基于账户维度"), not per model permanently. Source: https://docs.bigmodel.cn/cn/api/rate-limit.md
- It is **not** the 5-hour window quota and carries **no reset time**. Quota exhaustion is 1308/1310/1316/1317 with `next_flush_time` in the message.
- For Coding Plan keys the concurrency cap is **tier-based and dynamic** (Max > Pro > Lite, raised off-peak; "GLM Coding Plan 用户按订阅套餐等级统一并发，暂不支持申请调整" — plan users cannot apply for more). Same source.
- Real-world reports treat 1302 as an account-wide wall: magpie's test fixture (from user report #5406) — `{"error":{"code":"1302","message":"[1302][您的账户已达到速率限制，请您控制请求频率][<request id>]}}"` — "Rested and retried, the 429 came back: no moment clears it, so it is a wall." Magpie classifies 1302 as a *rate* failure (retry soon, reduce concurrency) vs 1308/1310/1316/1317 as *quota* failures (rest until the reset time in the message). Sources: https://github.com/yetone/magpie/blob/HEAD/internal/gateway/token_wall_test.go , https://github.com/yetone/magpie/blob/HEAD/internal/gateway/zhipu_window_quota_test.go
- Your observation — 429 `{"code":"1302","message":"Rate limit reached for requests"}` with 3 streams running — is therefore consistent with the per-account concurrency cap (3 concurrent in-flight streams), not with quota exhaustion.

### Body shapes (three observed variants — match `code` at either nesting level)

1. Flat: `{"code":"1302","message":"Rate limit reached for requests"}` — your live observation on `https://api.z.ai/api/coding/paas/v4`.
2. OpenAI-style nested: `{"error":{"code":"1302","message":"…"}}` — documented canonical example (docs api-code pages above; magpie fixtures).
3. Anthropic-style (via `https://api.z.ai/api/anthropic`): `{"type":"error","error":{"type":"rate_limit_error","message":"[1302][…][request id]"}}` — magpie fixtures.

`code` is a **string** in all variants. Some ZCode/Anthropic-path bodies embed `[code][message][request-id]` inside `message` — community tools regex it out.

### Headers

- **No `x-ratelimit-*` headers are documented anywhere** for either platform. The documented error example shows only generic headers (`server: nginx/1.21.6`, `set-cookie: acw_tc=…`). Source: docs api-code pages above.
- **No `Retry-After` is documented.** Reset information arrives **inside the JSON message** (`next_flush_time` / embedded timestamp). Community handling: magpie parses the reset timestamp out of the message text; codeburn defensively reads `Retry-After` if present on the monitor endpoint's own 429. Sources: https://github.com/yetone/magpie/blob/HEAD/internal/gateway/written_reset_test.go , https://github.com/getagentseal/codeburn/blob/HEAD/src/quota/zai.ts
- Envelope quirk: **`/api/monitor/*` and `/api/v1/*` (Responses API) answer refusals as HTTP 200** with `{"code":…,"msg":…,"success":false}`, while the OpenAI/Anthropic inference endpoints answer the same condition as real 401/429 with `{"error":{…}}`. (Keyless probes in this research; magpie `zhipu_envelope.go`: https://github.com/yetone/magpie/blob/HEAD/internal/provider/zhipu_envelope.go )
- Streaming caveat: with SSE, if the API terminates abnormally mid-inference the error codes are **not** returned; the reason appears in `finish_reason` instead. Source: both api-code doc pages.

---

## 3. Plan tiers: windows, weekly limits, concurrency

Current credits-based plans (since 2026-07-30). Source: https://docs.z.ai/devpack/overview.md (≡ https://docs.bigmodel.cn/cn/coding-plan/overview.md)

| Tier | 5-hour credits | Weekly credits | Price |
|---|---|---|---|
| Lite | 2,000 | 10,000 | from $18/mo ("Starting at just 18 USD per month") |
| Pro | 12,000 | 60,000 | — |
| Max | 28,000 | 140,000 | — |

- Credit formula: `(input×inputMult + cachedInput×cachedMult + output×outputMult)/10000`; GLM-5.4 multipliers 4.6/1.1/16, GLM-5.3 6.9/1.7/24, GLM-5.3-Flash 1.15/0.28/4; MCP tools = calls × 1.2. **Off-peak = 50% of standard credits.** Peak hours: Mon–Fri 14:00–18:00 UTC+8. Trial card = 2,000 credits.
- 5-hour credits: "dynamically refreshed; resets 5 hours after consumption". Weekly: 7-day cycle from purchase; upgrade refreshes immediately, renewal does not reset.
- Legacy V2 plans (prompt-based): Lite ~80 prompts/5h, ~400/week; Pro ~400/2,000; Max ~1,600/8,000; peak multipliers per model (GLM-5.4 0.67×/2×, GLM-5.3 1×/3×, Flash 0.2×/0.6×). Source: https://docs.z.ai/devpack/notice/usage-revision.md
- Team plans: per-seat quotas in tokens (Standard seat: GLM-5.4 up to 117M tokens/5h, 585M/week; Premium seat 312M/5h, 1,560M/week). Source: same page.
- **Concurrency:** tier-based, dynamic, Max > Pro > Lite; recommended concurrent projects: Lite 1, Pro 1–2, Max 2+; higher off-peak. Source: https://docs.z.ai/devpack/usage-policy.md + https://docs.bigmodel.cn/cn/api/rate-limit.md . ZCode's own doc adds a tier table (Lite ~120 prompts/5h, MCP 100/mo; Pro ~600, 1,000; Max ~2,400, 4,000; concurrency priority low/med/high) — explicitly "may change". Source: https://github.com/zai-org/ZCode/blob/HEAD/docs/bigmodel-coding-plan-usage-quota.md
- Quota-exhausted behavior: calls **stop** (no fallback to account balance) until the next 5-hour cycle. Source: https://docs.z.ai/devpack/faq.md

---

## 4. Web consoles and their XHR APIs

Console pages (login-required SPAs):

| Console page | What it shows |
|---|---|
| https://z.ai/manage-apikey/subscription | usage statistics / quota progress (5h + weekly) |
| https://z.ai/manage-apikey/rate-limits | your per-model/plan rate limits (the docs "Rate Limits" page now 307-redirects here) |
| https://z.ai/manage-apikey/coding-plan/personal/my-plan | plan overview, risk-control notices |
| https://z.ai/manage-apikey/billing | charge-type token counts, billing history |
| https://www.bigmodel.cn/coding-plan/personal/usage | 用量统计 (usage + remaining quota) |
| https://bigmodel.cn/usercenter/proj-mgmt/rate-limits | per-model rates |
| https://www.bigmodel.cn/finance-center/bill/expensebill/list | expense detail (which package deducted) |

The XHR behind the usage panels is the **monitor family** above (`/api/monitor/usage/quota/limit` etc.), and it accepts the **API key itself** — strictly better than replaying a session cookie. First-party evidence: ZCode's usage dashboard is documented to read exactly this endpoint with the provider's API key; ccLoad: "backs Z.ai's own subscription panel and is undocumented, but takes the Coding Plan key." Sources: https://github.com/zai-org/ZCode/blob/HEAD/docs/coding-plan-quota-remaining-api.md , https://github.com/caidaoli/ccLoad/blob/HEAD/internal/zaiauth/constants.go

Separate session/Business-JWT (OAuth login, not API-key) endpoints exist and are only needed for subscription management / key minting: `/api/biz/subscription/list`, `/api/v1/zcode-plan/billing/{current,balance}` (WAF-protected), `/api/v1/coding-plan/reset/{status,use,opportunity,history/read}` (quota-reset cards). Sources: https://github.com/vibe-coding-labs/zcodeReverseEngineering/blob/HEAD/docs/reference/api-endpoints.md , https://github.com/zai-org/ZCode/blob/HEAD/packages/services/src/usage-stats/providers/bigmodelUsageQuotaProvider.ts

---

## 5. Official key-management API

- **None documented.** No list-keys/key-metadata endpoint in https://docs.z.ai/openapi.json (verified — only chat/images/video/audio/tokenizer/layout/web-search/reader/agents), none in the bigmodel API reference ( https://docs.bigmodel.cn/llms.txt ). Keys are managed in the consoles: https://z.ai/manage-apikey/apikey-list (Standard vs "Personal Coding Plan" tabs), https://bigmodel.cn/apikey/coding-plan-per (personal plan keys), https://bigmodel.cn/apikey/coding-plan-team .
- Since 2026-10-16, standard-API keys and Coding Plan keys are **separate key types** and are billed by key type, not by endpoint. Source: https://docs.z.ai/devpack/notice/api-key-management.md
- Programmatic key *creation* exists only via the ZCode CLI OAuth flow (business API mints a key named `zcode-api-key` after OAuth login) — requires an interactive login, not the API key. Source: https://github.com/caidaoli/ccLoad/blob/HEAD/internal/zaiauth/constants.go
- Key validation without spending quota: `GET https://api.z.ai/api/coding/paas/v4/models` (or `/api/paas/v4/models`) — 401 with `{"error":{"code":"1001",…}}` for a bad key (keyless-probe verified shape). Source: ccLoad constants (URL above).

---

## 6. How to poll it (recommended recipe)

One curl per subscription key (you have two subscriptions → two keys → two polls):

```bash
curl -s "https://api.z.ai/api/monitor/usage/quota/limit" \
  -H "Authorization: $ZAI_KEY" \
  -H "Accept: application/json" \
  -H "Accept-Language: en-US,en"
```

- **Do NOT send `Bearer`.** If bare-key ever 401s, retry once with `Bearer` (openusage reports it works; the official doc says it fails — bare is canonical).
- Parse: `success == true` → `data.level`; for each `limits[]` row: `TOKENS_LIMIT unit=3 number=5` → 5-hour used% ; `TOKENS_LIMIT|CREDIT_LIMIT unit=6` → weekly used% ; `TIME_LIMIT unit=5 number=1` → MCP monthly counts. Remaining = `100 - percentage`. `nextResetTime` = epoch ms.
- Treat **HTTP 200 + `success:false`** as the error path (key refused: `code` 1000–1005 / 401; no plan: `code` 500 + "coding plan" in `msg`).
- **Cadence:** 30 s is what openusage uses in daemon mode; 1–5 min is plenty for a status bar. The monitor endpoint can itself return 429 (codeburn handles that with `Retry-After`-aware backoff) — back off, don't hammer.
- **Two keys, one host:** each subscription's key returns only that subscription's quota. Both `api.z.ai` and `open.bigmodel.cn`/`bigmodel.cn` serve the same path for the same key, so a China-bought key works from the global host too.
- **Proactive gating:** when 5h `percentage` approaches ~90, throttle to fewer concurrent streams; on a 429 with code **1302** drop concurrency (it's rate/concurrency, clears on its own — retry after seconds, not until reset); on **1308/1310/1316/1317** the window is spent — switch to the other subscription's key and respect the reset time in the message.
- Ready-made pollers if you don't want to write one: `cc-switch` (Rust, `query_zhipu`), `openusage` (ccusage-style dashboard, `zai` provider), `glm-quota-line` (Claude Code statusline), `opencode-glm-quota`, `codeburn`, `magpie` (failover pooling).

---

## 7. Fallbacks, ranked

1. **`GET /api/monitor/usage/quota/limit` with the plan API key** (primary; live percentages + reset times; official-client-backed; verified live keyless).
2. **`model-usage` / `tool-usage` / `credit-usage` monitor endpoints** (same auth) for per-model token/cost and per-tool counts — good for local aggregation when you want trend, not just gauges.
3. **Parse 429 bodies at the inference endpoint** (no extra calls): code 1302 → concurrency/rate (retry soon); 1308/1310/1316/1317/1319/1321 → window/weekly exhaustion with reset time embedded in `message`; 1305 → platform overload (retry later); 1113 → balance. This is the only signal that reflects *the moment a request was refused*; magpie proves it's reliable enough to drive failover.
4. **Keyless key-validation probe** `GET /api/coding/paas/v4/models` (401 vs 200) — tells you key validity, nothing about quota.
5. **Console scraping with a session cookie** (z.ai/manage-apikey/subscription, bigmodel.cn/coding-plan/personal/usage) — unnecessary given #1, brittle (login, WAF on some paths like `zcode.z.ai/api/v1/zcode-plan/billing/*`).
6. **Local token accounting** (ccusage-style from your own request logs) — works but can't see the server-side rolling window or peak/off-peak multipliers.

---

## Sources

**Official docs**
- https://docs.z.ai/llms.txt (doc index; no monitor/usage endpoints listed)
- https://docs.z.ai/openapi.json (public API surface; no usage/quota/key endpoints)
- https://docs.z.ai/api-reference/api-code.md (error-code table, error shapes, SSE finish_reason caveat)
- https://docs.bigmodel.cn/cn/faq/api-code.md (ZH error-code table incl. 1302/1308/1310/1313/1316–1321)
- https://docs.bigmodel.cn/cn/api/rate-limit.md (1302 semantics: concurrency, account-level, dynamic tier caps, plan users can't apply for more)
- https://docs.z.ai/devpack/overview.md (tier credits, multipliers, off-peak 50%, peak hours, token-allowance tables)
- https://docs.bigmodel.cn/cn/coding-plan/overview.md (ZH equivalent + 用量统计 console link)
- https://docs.z.ai/devpack/faq.md (5h + weekly mechanism, quota stops at exhaustion, reset cards, 1113 FAQ)
- https://docs.bigmodel.cn/cn/coding-plan/faq.md (ZH equivalent, 用量统计/费用明细 links)
- https://docs.z.ai/devpack/usage-policy.md (concurrency by tier, risk control)
- https://docs.z.ai/devpack/notice/usage-revision.md (credits migration, legacy V2 prompt tables, team seats)
- https://docs.z.ai/devpack/notice/api-key-management.md (key types, billing-by-key-type since 2026-10-16)
- https://docs.z.ai/devpack/quick-start.md (coding endpoints incl. `/api/coding/paas/v4`, `/api/anthropic`, `/api/v1`)
- https://docs.bigmodel.cn/cn/coding-plan/usage-notes.md , https://docs.bigmodel.cn/cn/coding-plan/quick-start.md

**First-party code/docs (Z.ai's own client)**
- https://github.com/zai-org/ZCode/blob/HEAD/docs/bigmodel-coding-plan-usage-quota.md (THE doc: endpoint, bare-key auth incl. Bearer-fails note, response sample, unit semantics, tier table)
- https://github.com/zai-org/ZCode/blob/HEAD/docs/coding-plan-quota-remaining-api.md (card matching rules, percentage inversion)
- https://github.com/zai-org/ZCode/blob/HEAD/packages/services/src/usage-stats/providers/bigmodelUsageQuotaProvider.ts (monitor family usage incl. model-usage/tool-usage/credit-usage params, type=2 team routing, reset-card API paths)

**Community implementations (independent corroboration of the monitor API)**
- https://github.com/farion1231/cc-switch/blob/HEAD/src-tauri/src/services/coding_plan.rs (query_zhipu; unit classification incl. unit=6 number 1/7; no-plan body; no Bearer)
- https://github.com/yetone/magpie/blob/HEAD/internal/provider/planquota.go (sample response, bare-key header, 200-envelope rate limits)
- https://github.com/yetone/magpie/blob/HEAD/internal/gateway/token_wall_test.go and https://github.com/yetone/magpie/blob/HEAD/internal/gateway/zhipu_window_quota_test.go (real 1302/1308/1310 bodies; rate-vs-quota classification)
- https://github.com/yetone/magpie/blob/HEAD/internal/provider/zhipu_envelope.go (monitor 200-envelope vs inference 401/429 mapping)
- https://github.com/janekbaraniewski/openusage/blob/HEAD/docs/site/docs/providers/zai.md (endpoint table, 30 s polling, credit_grants, auth-status mapping)
- https://github.com/guyinwonder168/opencode-glm-quota/blob/HEAD/scripts/query-usage.mjs (model-usage/tool-usage query params)
- https://github.com/getagentseal/codeburn/blob/HEAD/src/quota/zai.ts and https://github.com/getagentseal/codeburn/blob/HEAD/src/quota/zai-plan.ts (bare-key, tolerant decoding of numbers/timestamps)
- https://github.com/jukanntenn/glm-plan-usage/blob/HEAD/specs/api.md and https://github.com/zwen64657/glm-plan-usage2/blob/HEAD/docs/api-research.md (documented response samples)
- https://github.com/caidaoli/ccLoad/blob/HEAD/internal/zaiauth/constants.go (quota URL backs the subscription panel; key minting via OAuth; models endpoints for keyless validation)
- https://github.com/vibe-coding-labs/zcodeReverseEngineering/blob/HEAD/docs/reference/api-endpoints.md (console/XHR endpoint inventory, WAF notes)

**Keyless probes run during this research (no credentials used)**
- `GET https://api.z.ai/api/monitor/usage/quota/limit` (no auth / bad key) → HTTP 200 + envelope errors (see §1)
- `GET https://open.bigmodel.cn/api/monitor/usage/quota/limit` (no auth) → HTTP 200 + ZH envelope error
- `GET https://api.z.ai/api/monitor/usage/{model-usage,tool-usage}` , `/api/biz/subscription/list` (no auth) → HTTP 200 + 1001 envelope
- `GET https://api.z.ai/api/paas/v4/user/credit_grants` , `/api/coding/paas/v4/models` , `/api/paas/v4/models` (no auth) → HTTP 401 + nested `error`

**URLs that could not be fetched / require login or JS**
- https://docs.z.ai/api-reference/rate-limit.md — 307-redirects to https://z.ai/manage-apikey/rate-limits (login-gated console SPA); no static doc content.
- https://z.ai/subscribe — JS SPA; plan prices not statically extractable (only "from $18/month" from docs prose).
- https://z.ai/manage-apikey/{subscription,rate-limits,coding-plan/*,billing,apikey-list} — login required.
- https://www.bigmodel.cn/coding-plan/personal/usage , https://bigmodel.cn/usercenter/* — login required.
- https://open.bigmodel.cn/dev/api — redirects to https://docs.bigmodel.cn (legacy URL).
- No official public spec page exists for `/api/monitor/*` (undocumented by design).

---

## Executive summary (10 lines)

1. Verdict: **yes** — GLM Coding Plan usage is monitorable programmatically, via an undocumented-but-officially-used API.
2. Poll `GET https://api.z.ai/api/monitor/usage/quota/limit` (China: `https://open.bigmodel.cn/...`) with `Authorization: <raw API key>` — **no Bearer prefix**.
3. Response gives plan `level` and `limits[]`: 5-hour used% (`TOKENS_LIMIT unit=3 number=5`), weekly used% (`unit=6`), MCP monthly counts (`TIME_LIMIT unit=5 number=1`), each with epoch-ms `nextResetTime`.
4. Auth errors come as **HTTP 200** + `{"code":…,"msg":…,"success":false}` — check the body, not the status; `percentage` is *used*, remaining = 100 − percentage.
5. It is undocumented in the public API reference but is the exact endpoint Z.ai's own ZCode client's usage dashboard and the web console's subscription panel use; ≥6 community tools (cc-switch, openusage, magpie, codeburn…) depend on it.
6. Your live 429 `{"code":"1302","message":"Rate limit reached for requests"}` = **per-account request-rate/concurrency cap** (tier-based, dynamic, Max>Pro>Lite) — not quota exhaustion.
7. Quota exhaustion returns 429 codes **1308/1310/1316/1317** with the reset time embedded in the message; 1305 = platform overload; 1113 = balance.
8. No `x-ratelimit-*` or documented `Retry-After` headers anywhere — reset info lives in the JSON message; SSE aborts surface via `finish_reason`, not error codes.
9. Two subscriptions = two keys = two polls; a key works on both the global and China monitor hosts; 30 s–5 min polling cadence is community-standard.
10. No public key-management API exists (keys are console-only; standard vs Coding Plan keys are separate types since 2026-10-16); `GET /api/coding/paas/v4/models` is a quota-free key-validity probe.
