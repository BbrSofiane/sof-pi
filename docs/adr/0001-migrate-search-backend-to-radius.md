# ADR 0001: Migrate `web_search` Backend from Perplexity to Radius Search

- **Status:** Accepted
- **Date:** 2026-12-17
- **Deciders:** Sofiane Bebert
- **Related:** Commit `50779db` (removal of `perplexity_research` and `/research`); Benchmark Report Artifact [`01ma45wc9ke0y99793fhy07771`](https://radius.earendil.com/artifact/01ma45wc9ke0y99793fhy07771)

---

## Context

`sof-pi` provides four evidence-first web tools (`web_search`, `fetch_content`, `get_search_content`, `source_check`) designed around strict provenance: search returns untrusted `provider-snippet` discovery candidates, while `fetch_content`, `evidence-store`, and `source_check` handle SSRF-hardened direct page retrieval, SHA-256 snapshotting, stored paging, and lexical passage extraction locally.

Previously, discovery was coupled exclusively to Perplexity (`POST https://api.perplexity.ai/search`) via `PERPLEXITY_API_KEY`, alongside `perplexity_research` and `/research` backed by Perplexity's Agent API (`POST /v1/agent`).

### Historical usage evidence

Mining past T3 Code sessions (`statev2.sqlite`, 57 historical searches across 16 threads) and ~70+ Pi/Claude/Codex session logs established how web search is actually used in practice:

1. **`perplexity_research` and `source_check` had 0 historical invocations** (`perplexity_research` and `/research` were subsequently removed in commit `50779db`).
2. **`recencyFilter` and `domainFilter` had 0 historical invocations.** Real agents consistently scope domains via query-embedded `site:` operators (~40% of historical queries) and express recency via prompt tokens (`2026`, `Android 17`, `more recent version`).
3. **Search acts primarily as a URL-discovery stage for `fetch_content`/`WebFetch`** (24 `fetch_content` calls in Pi, 11 `WebFetch` calls in Claude).

Since Pi already uses Radius (`https://radius.pi.dev`) as its default inference provider, moving `web_search` discovery to Radius Search (`POST /v1/search`, powered by Parallel Web Systems) could eliminate a second vendor API key and billing surface—provided search relevance and `site:` adherence match or beat Perplexity.

### A/B benchmark evidence

We built a 10-case, 21-query benchmark drawn directly from real past sessions (API docs, competitive UX, strict `site:` scoping, OS/OSS freshness, exact-phrase error debugging, long-tail vendor lookup, version-pinned docs, and Google OAuth policy verification) and ran 63 live executions (run `7444502d-b4d1-475b-981b-644a30e49b05`, 0 errors) across three arms, followed by a strict blind relevance and snippet-sufficiency evaluation (`0/0/0` provider-name leaks):

| Metric | `radius` (`parallel_zdr_fast`) | `perplexity-standard` | `perplexity-fast` (`search_type: "fast"`) |
|---|---:|---:|---:|
| **Blind Top-3 Relevance (1–5)** | **4.10** (tie #1) | **4.10** (tie #1) | 3.30 |
| **Blind Snippet Sufficiency (1–5)** | 3.10 | **3.20** | 3.10 |
| **Blind Combined Mean** | 3.60 (#2, −0.05) | **3.65** (#1) | 3.20 (#3) |
| **Blind Case Wins** | **5 outright, 1 tie** | 3 outright, 2 ties | 0 outright, 2 ties |
| **Deterministic Recall@3 / @K** | 88% / 88% | **92% / 92%** | 87% / 92% |
| **`site:` Adherence** | **100%** | **100%** | 97% (67% on Gmail) |
| **Canonical Duplicates** | 5 | 5 | 8 |
| **Date Metadata Coverage** | 32% (30% freshness) | **100%** | **100%** |
| **Latency p50 / p95** | 1,099 / 1,183 ms | 779 / 982 ms | **259 / 464 ms** |
| **Run Cost (21 queries)** | **$0.021** (`$0.001`/q) | $0.105 (`$0.005`/q) | **$0.021** (`$0.001`/q) |

Key qualitative findings from the blind review:
- **Radius tied Perplexity Standard on Top-3 Relevance (`4.10`) and won more cases outright (5 vs. 3) at 1/5 the cost.**
- **Radius decisively outperformed Perplexity Fast (`4.10` vs. `3.30`, 5 vs. 0 outright wins)** at the same `$0.001`/query tier; Perplexity Fast suffered from `$discovery/rest`, `sitemap.xml`, Zendesk `.json` API, and GitHub fork pollution.
- **Radius hit 100% `site:` adherence** even on malformed `site.developers.google.com` queries, and was the **only** backend to surface PR #948 on `entire-cli-error` (both Perplexity arms collapsed into 5 tag-pinned copies of `status.go`) and stay 100% English/canonical on `android-google-oauth` (both Perplexity arms leaked `.cn` and non-English mirrors).
- **Observed Radius weaknesses:** ~320 ms higher median latency than Perplexity Standard, 32% `publishDate` coverage (though actual freshness on Android 17 and Ruwa was 100%), occasional `?hl=` locale and path duplicates, and occasional thin/empty excerpts on code/PDF results.

Full unblinded report: [Radius Artifact `01ma45wc9ke0y99793fhy07771`](https://radius.earendil.com/artifact/01ma45wc9ke0y99793fhy07771).

---

## Decision

Migrate `sof-pi`'s `web_search` discovery backend from Perplexity (`POST https://api.perplexity.ai/search`) to **Radius Search (`POST https://radius.pi.dev/v1/search`)**, while preserving `sof-pi`'s entire local evidence pipeline (`web_search`, `fetch_content`, `get_search_content`, `source_check`).

Specific implementation decisions:

1. **Direct REST adapter at the `Discover` seam:** Implement a Radius discovery adapter targeting `POST ${gateway}/v1/search` (`PI_GATEWAY` override, default `https://radius.pi.dev`) plugged into `EvidenceService` (`contracts.ts` `Discover` interface). Keep `source-fetch.ts`, `evidence-store.ts`, `source-check.ts`, and `OperationGate` unchanged.
2. **Unified Radius authentication (lazy, never on load):** Resolve credentials per call with `PI_GATEWAY_API_KEY` taking precedence over Pi's saved `radius` provider key (`ctx.modelRegistry.getApiKeyForProvider("radius")`), matching `@earendil-works/pi-radius`. Do not rely on `skills/radius-api/invoke.js` (which assumes OAuth bearer tokens).
3. **Strict schema alignment (no silent filter drops):** Remove `recencyFilter` and `domainFilter` from `SearchParams` rather than silently ignoring them, upholding `sof-pi`'s no-hidden-degradation contract. Document `site:` and year/recency query tokens in the `web_search` tool description and in `agents/researcher.md` / `agents/evidence-auditor.md`.
4. **Canonical URL hygiene:** Normalize and deduplicate candidate URLs in the discovery layer (stripping common tracking parameters such as `utm_*`/`from` and collapsing redundant non-English `?hl=` locale variants when an English/bare canonical hit exists) before `includeContent` page fetching.
5. **Honest metadata & provenance mapping:** Map Radius `text` → `snippet` and `publishDate` → `date` (omitting `date`/`lastUpdated` when absent). Surface `searchId` as `requestId` where present, and keep `usage` absent (`usageStatus: "unknown"`) rather than fabricating cost telemetry.
6. **No hidden retries or fallback:** Preserve the existing contract—surface HTTP/401/402/403/timeout/schema failures explicitly with zero silent fallback to Perplexity.
7. **Provider-neutral packaging:** Rename `extensions/perplexity/` → `extensions/web-search/` (and `tests/perplexity/` → `tests/web-search/`) and remove `perplexity.ts` / `PERPLEXITY_API_KEY` references across `package.json`, `agents/researcher.md`, `agents/evidence-auditor.md`, and `README.md` in the same change set per `AGENTS.md`.

---

## Alternatives Considered

### 1. Stay on Perplexity Standard (`$0.005`/query)
- **Pros:** Slightly faster p50 (779 ms vs. 1,099 ms), 100% date metadata, native `recencyFilter`/`domainFilter`, marginally richer overview snippets (`3.20` vs. `3.10`).
- **Cons:** 5× higher per-query cost, requires maintaining a separate `PERPLEXITY_API_KEY` and billing account, no Top-3 Relevance edge over Radius (`4.10` vs. `4.10`), and worse mirror/tag-duplicate noise on technical queries.
- **Why rejected:** Paying 5× more and managing a second vendor for effectively tied relevance is not justified.

### 2. Switch to Perplexity Fast (`search_type: "fast"`, `$0.001`/query)
- **Pros:** Lowest latency (259 ms p50), 100% date metadata, same `$0.001`/query price as Radius.
- **Cons:** Significant quality drop (`3.30` vs. `4.10` blind relevance; 0 outright case wins), frequent API/sitemap/fork pollution, and still requires a separate Perplexity API key.
- **Why rejected:** Unacceptable relevance regression at the same price point.

### 3. Replace `sof-pi`'s search extension with Radius MCP (`https://radius.pi.dev/mcp`)
- **Pros:** Zero local extension code to maintain; aligns with `@earendil-works/pi-radius`'s MCP migration notice.
- **Cons:** Exposes only raw search excerpts (~280 chars) and discards `sof-pi`'s SSRF-hardened `fetch_content`, hashed `evidence-store`, `get_search_content` paging, `source_check` lexical audit pipeline, and child-agent evidence contracts.
- **Why rejected:** The local evidence pipeline is the core value of `sof-pi`'s web tools; only the discovery backend needs to change.

### 4. Dual-provider setup with automatic fallback
- **Pros:** Redundancy if Radius search has an outage.
- **Cons:** Violates `sof-pi`'s explicit "no silent fallback" contract, retains two API keys, and doubles adapter/test surface for a single-user setup.
- **Why rejected:** Unnecessary complexity; the `Discover` seam makes swapping or adding a provider later straightforward if needed.

---

## Consequences

### Positive
- Eliminates `PERPLEXITY_API_KEY` and consolidates inference + search onto one Radius credential and bill.
- Cuts per-query search cost by 5× relative to Perplexity Standard (`$0.001` vs. `$0.005`, or `$0` if the org uses non-ZDR `parallel_free_fast`) without losing Top-3 Relevance.
- Simplifies the extension surface (no Perplexity-specific filters or vendor coupling) while keeping all four evidence tools and their snapshot/provenance guarantees intact.

### Tradeoffs & Risks
- **Higher search latency:** ~1.1 s p50 (+320 ms vs. Perplexity Standard). Acceptable because `web_search` is typically followed by direct page fetches and runs with bounded concurrency (3).
- **Sparse date metadata:** Radius omits `publishDate` on ~68% of results. Callers and agent prompts must treat missing `date` as unavailable rather than stale, and rely on page inspection when publication date matters.
- **Single-vendor availability coupling:** Both default inference and web search now depend on `radius.pi.dev`. Mitigated by the clean `Discover` interface, which allows plugging in another backend later without touching the evidence tools.
- **Breaking parameter removal:** Callers passing `recencyFilter` or `domainFilter` will fail schema validation explicitly (`invalid-parameters`). Acceptable because historical telemetry showed 0 real invocations of either parameter.
