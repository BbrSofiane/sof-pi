import { test } from "node:test";
import assert from "node:assert/strict";
import { RADIUS_LIMITS, canonicalizeResultUrl, createRadiusClient } from "../../extensions/web-search/radius.ts";

const hit = { title: "A", url: "https://example.com/a", text: "provider excerpt", publishDate: "2026-01-01" };
const json = (data: unknown) => new Response(JSON.stringify(data), { headers: { "Content-Type": "application/json" } });
const envelope = (results: unknown[], extra: Record<string, unknown> = {}) => ({ kind: "radius#web_search", searchId: "search-fixture", results, ...extra });
const fixture = (data: unknown, extra = {}) => createRadiusClient({ fetch: async () => json(data), apiKey: () => "fixture-not-a-credential", ...extra });

/** Set/restore env around an async body so tests never leak state into each other. */
async function withEnv<T>(values: Record<string, string | undefined>, run: () => Promise<T>): Promise<T> {
	const saved = new Map(Object.keys(values).map((key) => [key, process.env[key]]));
	for (const [key, value] of Object.entries(values)) {
		if (value === undefined) delete process.env[key]; else process.env[key] = value;
	}
	try { return await run(); } finally {
		for (const [key, value] of saved) {
			if (value === undefined) delete process.env[key]; else process.env[key] = value;
		}
	}
}

test("RADIUS_LIMITS pin the transport budgets", () => {
	assert.deepEqual({ ...RADIUS_LIMITS }, { searchDeadlineMs: 30_000, maxBodyBytes: 2 * 1024 * 1024, maxRequestBytes: 256 * 1024 });
});

test("Search posts JSON to POST {gateway}/v1/search with bearer auth and native count", async () => {
	let endpoint: unknown, request: RequestInit | undefined;
	const client = createRadiusClient({ apiKey: () => "fixture", gateway: "https://gw.example.com/", fetch: async (url, init) => {
		endpoint = url; request = init; return json(envelope([]));
	} });
	const result = await client.discoverRadius("topic", { numResults: 3 });
	assert.equal(endpoint, "https://gw.example.com/v1/search");
	assert.equal(request!.method, "POST");
	assert.equal(request!.redirect, "error");
	assert.equal((request!.headers as Record<string, string>).Authorization, "Bearer fixture");
	assert.equal((request!.headers as Record<string, string>)["Content-Type"], "application/json");
	assert.deepEqual(JSON.parse(request!.body as string), { query: "topic", max_results: 3 });
	assert.deepEqual(result.results, []);
});

test("Gateway resolution: default, deps.gateway > PI_GATEWAY env, trailing slashes stripped, invalid rejected", async () => {
	await withEnv({ PI_GATEWAY: undefined }, async () => {
		let endpoint = "";
		await createRadiusClient({ apiKey: () => "fixture", fetch: async (url) => { endpoint = String(url); return json(envelope([])); } }).discoverRadius("q");
		assert.equal(endpoint, "https://radius.pi.dev/v1/search");
	});
	await withEnv({ PI_GATEWAY: "https://env-gw.example.net///" }, async () => {
		let endpoint = "";
		await createRadiusClient({ apiKey: () => "fixture", fetch: async (url) => { endpoint = String(url); return json(envelope([])); } }).discoverRadius("q");
		assert.equal(endpoint, "https://env-gw.example.net/v1/search");
	});
	// deps.gateway takes precedence over the environment, function form supported.
	await withEnv({ PI_GATEWAY: "https://env-gw.example.net" }, async () => {
		let endpoint = "";
		await createRadiusClient({ apiKey: () => "fixture", gateway: () => "https://dep-gw.example.org", fetch: async (url) => { endpoint = String(url); return json(envelope([])); } }).discoverRadius("q");
		assert.equal(endpoint, "https://dep-gw.example.org/v1/search");
	});
	await withEnv({ PI_GATEWAY: "ftp://not-http.example.com" }, async () => {
		await assert.rejects(createRadiusClient({ apiKey: () => "fixture", fetch: async () => json(envelope([])) }).discoverRadius("q"), /Invalid Radius gateway/);
	});
	for (const bad of [
		"not a url",
		"https://gw.example.com?token=secret",
		"https://gw.example.com#frag",
		"https://user:pass@gw.example.com",
	]) {
		await assert.rejects(createRadiusClient({ apiKey: () => "fixture", gateway: bad, fetch: async () => json(envelope([])) }).discoverRadius("q"), (error: Error) =>
			/Invalid Radius gateway/.test(error.message) && !/secret|pass|frag/.test(error.message));
	}
});

test("Auth precedence: deps.apiKey > PI_GATEWAY_API_KEY > options.resolveApiKey (sync and async)", async () => {
	const authFor = async (deps: Record<string, unknown>, options: Record<string, unknown>) => {
		let auth = "";
		const client = createRadiusClient({ fetch: async (_url, init) => { auth = (init!.headers as Record<string, string>).Authorization; return json(envelope([])); }, ...deps });
		await client.discoverRadius("q", options);
		return auth;
	};
	await withEnv({ PI_GATEWAY_API_KEY: undefined }, async () => {
		assert.equal(await authFor({ apiKey: () => "  dep-key\n" }, { resolveApiKey: () => "opt-key" }), "Bearer dep-key");
		assert.equal(await authFor({}, { resolveApiKey: () => "opt-key" }), "Bearer opt-key");
		assert.equal(await authFor({}, { resolveApiKey: async () => " opt-async-key\r\n" }), "Bearer opt-async-key");
	});
	await withEnv({ PI_GATEWAY_API_KEY: "env-key" }, async () => {
		assert.equal(await authFor({}, {}), "Bearer env-key");
		assert.equal(await authFor({ apiKey: () => "dep-key" }, { resolveApiKey: () => "opt-key" }), "Bearer dep-key");
	});
	await withEnv({ PI_GATEWAY_API_KEY: undefined }, async () => {
		await assert.rejects(createRadiusClient({ fetch: async () => json(envelope([])) }).discoverRadius("q"),
			{ message: "Missing Radius API key (run /login radius or set PI_GATEWAY_API_KEY)." });
		// Blank credentials count as missing at every precedence tier.
		await assert.rejects(createRadiusClient({ apiKey: () => "   ", fetch: async () => json(envelope([])) }).discoverRadius("q", { resolveApiKey: () => "" }),
			/Missing Radius API key/);
	});
});

test("preflight validation fails with zero credential reads and zero fetches", async () => {
	let calls = 0;
	const client = createRadiusClient({
		apiKey: () => { calls++; return "fixture"; },
		fetch: async () => { calls++; return json(envelope([])); },
	});
	for (const bad of [{ numResults: 0 }, { numResults: 11 }, { numResults: 1.5 }, { numResults: "3" }, { surprise: true }]) {
		await assert.rejects(client.discoverRadius("topic", bad as any));
	}
	await assert.rejects(client.discoverRadius(" "));
	await assert.rejects(client.discoverRadius("x".repeat(4001)));
	assert.equal(calls, 0);
});

test("response normalization maps text->snippet, publishDate->date, searchId->requestId; usage stays undefined", async () => {
	const data = envelope([
		{ title: "A", url: "https://example.com/a", text: "provider excerpt", publishDate: "2026-01-01" },
		{ title: "B", url: "https://example.com/b", text: "no date" },
	], { usage: { credits: 7 } });
	const result = await fixture(data).discoverRadius("topic", { numResults: 2 });
	assert.deepEqual(result, {
		requestId: "search-fixture",
		results: [
			{ id: "result-1", title: "A", url: "https://example.com/a", snippet: "provider excerpt", date: "2026-01-01" },
			{ id: "result-2", title: "B", url: "https://example.com/b", snippet: "no date" },
		],
	});
	assert.equal(result.usage, undefined);
	// Missing or blank searchId leaves requestId unset.
	assert.deepEqual(await fixture({ kind: "radius#web_search", results: [] }).discoverRadius("q"), { results: [] });
	assert.deepEqual(await fixture({ kind: "radius#web_search", searchId: "   ", results: [] }).discoverRadius("q"), { results: [] });
});

test("results are capped at numResults with renumbered ids", async () => {
	const data = envelope([1, 2, 3, 4].map((i) => ({ title: `T${i}`, url: `https://example.com/${i}`, text: `s${i}` })));
	const result = await fixture(data).discoverRadius("q", { numResults: 2 });
	assert.deepEqual(result.results.map((r) => [r.id, r.url]), [["result-1", "https://example.com/1"], ["result-2", "https://example.com/2"]]);
});

test("canonicalizeResultUrl strips tracking query parameters only", () => {
	assert.equal(
		canonicalizeResultUrl("https://example.com/a?utm_source=x&utm_medium=y&id=1&from=z&ref=r&fbclid=f&gclid=g&mc_cid=c&mc_eid=e"),
		"https://example.com/a?id=1",
	);
	assert.equal(canonicalizeResultUrl("https://example.com/a?id=1&hl=fr"), "https://example.com/a?id=1&hl=fr");
	assert.equal(canonicalizeResultUrl("not a url"), "not a url");
});

test("tracking-param duplicates collapse to the first/highest-ranked hit", async () => {
	const data = envelope([
		{ title: "First", url: "https://example.com/page?from=dout.dev&id=keep", text: "1" },
		{ title: "Utm dup", url: "https://example.com/page?utm_source=x&id=keep", text: "2" },
		{ title: "Exact dup", url: "https://example.com/page?id=keep", text: "3" },
	]);
	const result = await fixture(data).discoverRadius("q");
	assert.deepEqual(result.results, [
		{ id: "result-1", title: "First", url: "https://example.com/page?id=keep", snippet: "1" },
	]);
});

test("non-English ?hl= locale duplicates collapse in favor of bare/English hits, order preserved", async () => {
	const data = envelope([
		{ title: "Fr mirror", url: "https://example.com/docs?hl=fr#intro", text: "1" },
		{ title: "Other page", url: "https://example.com/other", text: "2" },
		{ title: "Bare canonical", url: "https://example.com/docs", text: "3" },
		{ title: "En dup", url: "https://example.com/docs?hl=en", text: "4" },
	]);
	const result = await fixture(data).discoverRadius("q");
	assert.deepEqual(result.results, [
		{ id: "result-1", title: "Other page", url: "https://example.com/other", snippet: "2" },
		{ id: "result-2", title: "Bare canonical", url: "https://example.com/docs", snippet: "3" },
	]);
	// Without any bare/English variant the locale hit survives with its canonical URL.
	const frOnly = envelope([{ title: "Fr only", url: "https://example.com/docs?hl=fr", text: "1" }]);
	assert.deepEqual((await fixture(frOnly).discoverRadius("q")).results, [
		{ id: "result-1", title: "Fr only", url: "https://example.com/docs?hl=fr", snippet: "1" },
	]);
});

test("transport never exposes HTTP bodies, status text or raw network diagnostics, never retries", async () => {
	for (const status of [401, 402, 403, 500]) {
		let calls = 0;
		const client = createRadiusClient({ apiKey: () => "secret-fixture", fetch: async () => {
			calls++; return new Response(`Bearer secret-fixture leaked ${status}`, { status, statusText: "secret-fixture" });
		} });
		await assert.rejects(client.discoverRadius("x"), (error: Error) =>
			new RegExp(`Radius API HTTP ${status}`).test(error.message) && !/secret-fixture|leaked/.test(error.message));
		assert.equal(calls, 1);
	}
	let throws = 0;
	await assert.rejects(createRadiusClient({ apiKey: () => "secret-fixture", fetch: async () => {
		throws++; throw Error("https://secret?key=secret-fixture");
	} }).discoverRadius("x"), (error: Error) => error.message.startsWith("Radius transport failed") && !/secret-fixture/.test(error.message));
	assert.equal(throws, 1);
});

test("content types are checked; JSON bodies and schemas are strictly validated", async () => {
	await assert.rejects(createRadiusClient({ apiKey: () => "fixture", fetch: async () => new Response("{}") }).discoverRadius("x"), /content type/);
	await assert.rejects(
		createRadiusClient({ apiKey: () => "fixture", fetch: async () => new Response("not json secret-fixture", { headers: { "content-type": "application/json" } }) }).discoverRadius("x"),
		(error: Error) => /Invalid Radius response/.test(error.message) && !/secret-fixture/.test(error.message),
	);
	for (const data of [
		{},
		{ kind: "other", results: [] },
		{ kind: "radius#web_search" },
		{ kind: "radius#web_search", results: {} },
		{ kind: "radius#web_search", results: [42] },
		{ kind: "radius#web_search", results: [{ ...hit, title: 7 }] },
		{ kind: "radius#web_search", results: [{ ...hit, url: "file:///secret" }] },
		{ kind: "radius#web_search", results: [{ ...hit, url: "https://user:pass@example.com/a" }] },
		{ kind: "radius#web_search", results: [{ ...hit, text: null }] },
		{ kind: "radius#web_search", results: [{ ...hit, publishDate: 7 }] },
	]) {
		await assert.rejects(fixture(data).discoverRadius("x"), /Invalid Radius response/);
	}
});

test("bodies are bounded; deadlines cover fetch and reads; caller abort stays AbortError", async () => {
	await assert.rejects(fixture(envelope([hit]), { maxBodyBytes: 16 }).discoverRadius("x"), /body limit/);
	const pending = new Promise<Response>(() => {});
	await assert.rejects(createRadiusClient({ apiKey: () => "fixture", fetch: async () => pending, deadlineMs: 5 }).discoverRadius("x"), /deadline exceeded/);
	const hanging = createRadiusClient({ apiKey: () => "fixture", deadlineMs: 5, fetch: async () => new Response(new ReadableStream({ start() {} }), { headers: { "content-type": "application/json" } }) });
	await assert.rejects(hanging.discoverRadius("x"), /deadline exceeded/);
	// Pre-aborted caller signal: our own AbortError, never the caller's secret reason.
	const controller = new AbortController(); controller.abort(new Error("secret cancellation reason"));
	await assert.rejects(fixture(envelope([])).discoverRadius("x", { signal: controller.signal }), { name: "AbortError" });
	// Abort mid-flight: exactly one fetch, no retry.
	let calls = 0;
	const during = new AbortController();
	const running = createRadiusClient({ apiKey: () => "fixture", fetch: async () => { calls++; return pending; } }).discoverRadius("x", { signal: during.signal });
	// Let the call reach the transport before aborting mid-flight.
	await new Promise((resolve) => setImmediate(resolve));
	during.abort();
	await assert.rejects(running, { name: "AbortError" });
	assert.equal(calls, 1);
	// Monotonic deadline: even when a buffered microtask stream never yields to fire setTimeout,
	// work that exceeds budgetMs must still fail with deadline exceeded.
	const payload = new TextEncoder().encode(JSON.stringify(envelope([hit])));
	const slowMicrotask = createRadiusClient({
		apiKey: () => "fixture",
		deadlineMs: 5,
		fetch: async () => new Response(new ReadableStream({
			pull(streamController) {
				const end = performance.now() + 10;
				while (performance.now() < end) { /* burn CPU synchronously without yielding to macrotask timer */ }
				streamController.enqueue(payload);
				streamController.close();
			},
		}), { headers: { "content-type": "application/json" } }),
	});
	await assert.rejects(slowMicrotask.discoverRadius("x"), /deadline exceeded/);
});

test("invalid transport budgets are rejected at client creation", () => {
	assert.throws(() => createRadiusClient({ fetch: async () => new Response("{}"), deadlineMs: 0 }), /Invalid transport budget/);
	assert.throws(() => createRadiusClient({ fetch: async () => new Response("{}"), maxBodyBytes: -1 }), /Invalid transport budget/);
});
