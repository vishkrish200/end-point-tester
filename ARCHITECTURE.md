# Architecture

## 1. Design Overview

The agent is an **orchestrator + per-endpoint agent** system built around a **dependency graph (DAG)** and a **shared resource store**.

`runAgent()` acts as the orchestrator: it builds a DAG of all endpoints based on their path parameter dependencies, then executes them level-by-level in topological order. Each endpoint is tested by its own `testEndpoint()` agent, which handles path resolution, body construction, API calling, retries, and classification independently. A concurrency limiter caps parallel API calls to avoid rate limiting.

High-level flow:

```
runAgent()
  ├── Step 1: Resolve connectedAccountIds (toolkit slug → ca_xxx mapping)
  ├── Step 2: Build dependency DAG → topological execution levels
  │     └── dag.ts: analyzes what each endpoint needs (path params)
  │         and what it provides (resource IDs from responses)
  └── Step 3: Execute level by level (concurrency capped at 5)
        ├── Level 0: endpoints with no dependencies (e.g. list endpoints)
        │     └── Populate ResourceStore with discovered IDs
        ├── Level 1: endpoints that depend on Level 0 outputs
        │     └── Pull IDs from store, call API, feed new IDs back
        ├── Level N: deeper dependency chains resolved automatically
        └── Final level: unresolvable endpoints probed with dummy IDs
```

Within each `testEndpoint()` call:

```
testEndpoint()
  ├── Resolve path params from ResourceStore ({messageId} → real ID)
  ├── If unresolved → probe with dummy ID to test endpoint existence
  ├── Build minimal request body from parameter definitions
  ├── Call proxyExecute
  ├── Retry 1 (if 404 + HTML body): detect proxy path-doubling, strip prefix, retry
  ├── Retry 2 (if 400/422): drop query params, retry with body-only
  ├── Classify result (2xx → valid, 404 → invalid_endpoint, 403 → insufficient_scopes, etc.)
  └── Extract resource IDs from response → ResourceStore
```

### Files

| File | Role |
|---|---|
| `src/agent.ts` | Orchestrator — resolves account IDs, drives DAG execution, assembles `TestReport` |
| `src/dag.ts` | Dependency graph — builds topological execution levels from endpoint definitions |
| `src/concurrency.ts` | Worker-pool concurrency limiter — caps parallel API calls |
| `src/endpoint-agent.ts` | Per-endpoint agent — path resolution, dummy-ID probing, body building, API call, retries, classification |
| `src/resource-store.ts` | Shared ID store — populated by successful responses, queried by dependent endpoints |
| `src/classifier.ts` | Maps HTTP status codes → `EndpointStatus` + human-readable summaries |
| `src/body-builder.ts` | Constructs minimal valid request bodies from parameter definitions |

---

## 2. Dependency Resolution

Path parameters like `{messageId}` or `{eventId}` cannot be guessed — they must come from real API responses.

**DAG-based strategy (no app-specific logic):**

1. **Analyze each endpoint's needs and provides.** `dag.ts` computes: what resource types an endpoint *needs* (from path params — strip `Id` suffix: `messageId` → `message`) and what it *provides* (inferred from path segments — `/users/me/messages` provides `message`).

2. **Build topological execution levels.** Kahn's algorithm groups endpoints into levels: Level 0 has no dependencies, Level 1's needs are satisfied by Level 0's provides, and so on. Endpoints with unsatisfiable dependencies go into a final probe level.

3. **Execute level by level.** Each level runs concurrently (capped at 5). Successful responses feed IDs into the `ResourceStore` for later levels.

4. **ResourceStore population is generic and thorough.** When any endpoint succeeds, its response is scanned recursively (up to 2 levels deep) for arrays of objects containing ID-like fields (`id`, `_id`, `uuid`, `key`, `slug`). IDs are stored under the singularized array field name (`"messages"` → `"message"`), **and** cross-referenced with the endpoint path — so `{ items: [...] }` from a `/events` path is stored under both `"item"` and `"event"`. This handles APIs like Google that use generic `items` arrays. Single-resource responses (e.g. POST returning `{ id: "..." }`) are also captured. The singularizer handles common English plural patterns (`statuses`, `categories`, `indices`) and knows to leave uncountable words (`data`, `metadata`, `trash`) alone.

**Multi-level dependencies** (e.g. `DELETE /events/{eventId}` needs an eventId that only `POST /events` can create, and `POST /events` is also a Level 0 endpoint) are handled naturally by the DAG — both go into Level 0, and the create endpoint runs first within the concurrency pool, feeding its ID to the store before the delete runs.

**Dummy-ID probing:** If an endpoint's dependencies truly can't be resolved (no provider endpoint exists in the set), it's probed with a dummy ID (`__probe_nonexistent_id__`). The probe response distinguishes:
- **400/422** → endpoint exists but rejected the fake ID format → classify as `valid`
- **403/401** → endpoint exists but lacks permissions → classify as `insufficient_scopes`
- **404** → endpoint likely doesn't exist → classify as `invalid_endpoint`

This eliminates the previous blind spot where unresolvable endpoints were marked `error` without ever being called.

---

## 3. Avoiding False Negatives

The biggest risk is misclassifying a *valid* endpoint as `error` or `invalid_endpoint` because the agent made a bad request. Mitigations:

**Minimal required-only payloads:** `buildBody()` only fills fields marked `required: true`. Optional fields are skipped to avoid surprising the API with values it doesn't expect.

**Type-aware value construction:** `buildFieldValue()` uses the field's `type` and `description` to produce sensible defaults:
- `raw` email fields → a real base64url-encoded RFC 2822 email (required by Gmail's send/draft endpoints)
- Calendar `start`/`end` object fields → `{ dateTime: <future RFC3339>, timeZone: "UTC" }`
- Integers → `1`, booleans → `false`, strings → `"test"` (or specific values for known patterns like `"summary"`, `"timezone"`)

**Proxy path-doubling detection and fix:** Some Composio proxies prepend a base path to the endpoint (e.g. the Google Calendar proxy adds `/calendar/v3`), which causes a path like `/calendar/v3/calendars/primary/events` to be requested as `/calendar/v3/calendar/v3/calendars/primary/events` — a doubled path that 404s. If the first call returns a 404 with an HTML body (Google's error page), the agent parses the actual URL from the `<code>` tag, detects the repeated prefix, strips it, and retries. This turns what would be a false `invalid_endpoint` into a correct `valid`.

**Retry on 400/422:** If the first call returns a bad-request error, the agent retries with no query parameters (keeps body, drops optionals). If the retry is more successful, it uses that result.

**`isMoreSuccessful()` comparison:** Retries only replace the original result if they are genuinely better (e.g. 2xx beats 400, or 404 beats 400 because it's more informative about the endpoint's actual status).

**Dummy-ID probing over silence:** Rather than reporting `error` for endpoints whose path params can't be resolved, the agent probes with a fake ID. A 400 "invalid ID" response tells us the endpoint *exists* — that's a `valid` classification, not an error.

---

## 4. Classification Logic

| HTTP Status | `EndpointStatus` | Reasoning |
|---|---|---|
| 2xx | `valid` | Endpoint exists and responded successfully |
| 404, 405, 501 | `invalid_endpoint` | Endpoint path/method doesn't exist in the API |
| 401, 403 | `insufficient_scopes` | Auth/permission issue, not an endpoint problem |
| 400, 422 | `error` (or `valid` via probe) | Bad request — likely our params, not a missing endpoint |
| 5xx | `error` | Server-side failure |
| No response | `error` | Network/library failure |

For probe requests (dummy ID), classification is adjusted: a 400/422 from a probe indicates the endpoint exists (the API recognized the path but rejected the ID), so it's classified as `valid`.

`response_summary` explains the *why*, not just the status code — e.g. `"404 Not Found — endpoint does not exist in the API: Path: GET /gmail/v1/users/me/folders"` or `"200 — Returned list of messages (14 items) from /gmail/v1/users/me/messages"`.

---

## 5. Tradeoffs

**What I chose and why:**

- **DAG-based execution order** — endpoints run in topological order, so dependencies at any depth are handled naturally. No hardcoded phase count or manual retry passes needed.
- **Concurrency limiter (cap of 5)** — prevents rate limiting on large endpoint sets while still running much faster than sequential. The worker-pool implementation preserves result ordering.
- **Dummy-ID probing** — when real IDs aren't available, probe with a fake ID to learn about endpoint existence. This eliminates blind spots from unresolvable dependencies.
- **ResourceStore as shared state** — simple and sufficient. Only written to after successful responses, so it never contains stale or fake IDs. Append-only design is safe under concurrency.
- **Required-fields-only body construction** — reduces false negatives. Optional fields can introduce unexpected validation errors on APIs we don't know.
- **Proxy path-doubling detection** — rather than hardcoding that Calendar needs `/calendar/v3` stripped, the agent detects the doubling generically from the error response. Works for any proxy with a similar quirk.
- **Connected account resolution at startup** — `run.ts` passes a userId (`"candidate"`) but `proxyExecute` needs the actual `ca_xxx` ID. The agent lists all connected accounts at startup, builds a toolkit→accountId map, and infers which account to use per endpoint from the path prefix. Fully generic.

**Known limitations and what I'd improve with more time:**

- **Body construction is heuristic** — uses field names and descriptions as signals. For novel APIs with unusual naming, it might produce wrong values. A better version would use an LLM to generate values from the description text.
- **Single ID used for path params** — we always pick `ids[0]`. If that ID was trashed/deleted by a prior test, subsequent calls using it might fail. A more robust version would rotate through the pool on failure and retry with the next available ID.
- **Dummy-ID probe ambiguity on 404** — a 404 from a probe could mean "endpoint doesn't exist" or "resource not found with this dummy ID." We lean toward `invalid_endpoint`, which is usually correct but could misclassify a valid endpoint that returns 404 for unknown resource IDs (rare but possible).
- **Available scopes detection** — we return `[]` unless the API explicitly includes scope info in the error response. A better approach would query the Composio connected account metadata for the granted OAuth scopes and compare against `required_scopes`.

---

## 6. Architecture Pattern: Why Orchestrator + DAG + Per-Endpoint Agents

**Why a dependency graph (not rigid phases):**

The previous Phase 1/2/3 approach assumed at most two levels of dependency. The DAG handles arbitrary depth — if endpoint C depends on B which depends on A, all three end up in different levels automatically. No manual retry pass needed.

**Why one agent per endpoint (not a single loop):**

Each endpoint test is independent and can be reasoned about in isolation. Concurrency is natural and safe since endpoint agents don't share mutable state (the ResourceStore is append-only). A single sequential loop would be slower and harder to scale.

**Why an orchestrator (not fully decentralized):**

A fully decentralized design — where each agent independently fetches its own dependencies — would cause redundant API calls (multiple agents all calling `GET /messages` to get a messageId). The orchestrator's level-by-level structure ensures list endpoints run once and their results are shared, which is both efficient and avoids hammering rate limits.

**Why not a pure LLM agent loop:**

A pure LLM agent calling tools in a loop would work but adds latency, cost, and non-determinism. The deterministic DAG approach is faster (completes in ~3.5s for 16 endpoints), cheaper, and easier to debug and explain.

**Scalability:** This pattern scales to thousands of endpoints across hundreds of apps because:
1. It never hardcodes app-specific logic — all resolution is driven by data (parameter names, response shapes, error body content)
2. The DAG automatically handles any dependency depth without manual configuration
3. Concurrency is bounded (5 parallel) regardless of endpoint count — no risk of overwhelming any API
4. The ResourceStore generalizes: it recursively scans responses, recognizes multiple ID field names (`id`, `_id`, `uuid`, `key`, `slug`), cross-references array keys with path segments, and handles varied response shapes (`{ items: [...] }`, `{ data: [...] }`, nested structures)
5. The path-doubling fix, dummy-ID probing, and account resolution work for any Composio-proxied API
