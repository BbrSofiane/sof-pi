import { test } from "node:test";
import assert from "node:assert/strict";
import { createPerplexityClient } from "../../extensions/perplexity/perplexity.ts";

const page = { title: "A", url: "https://example.com/a", snippet: "provider excerpt", date: null, last_updated: "2026-01-01" };
const json = (data: unknown) => new Response(JSON.stringify(data), { headers: { "Content-Type": "application/json" } });
const fixture = (data: unknown, extra = {}) => createPerplexityClient({ fetch: async () => json(data), apiKey: () => "fixture-not-a-credential", ...extra });

test("Search uses native count, recency and domain/path filters; preserves metadata", async () => {
	let request: RequestInit | undefined, endpoint: unknown;
	const client = createPerplexityClient({ apiKey: () => "fixture", fetch: async (url, init) => {
		endpoint = url; request = init; return json({ id: "search-fixture", results: [page], usage: { credits: 1 } });
	} });
	const result = await client.discoverPerplexity("topic", { numResults: 3, recencyFilter: "month", domainFilter: ["example.com/docs", ".gov"] });
	assert.equal(endpoint, "https://api.perplexity.ai/search");
	assert.deepEqual(JSON.parse(request!.body as string), { query: "topic", max_results: 3, search_recency_filter: "month", search_domain_filter: ["example.com/docs", ".gov"] });
	assert.equal(request!.redirect, "error");
	assert.equal(result.results[0].lastUpdated, "2026-01-01");
	assert.equal(result.results[0].date, undefined);
	assert.equal(result.results[0].id, "result-1");
	assert.deepEqual(result.usage, { credits: 1 });
});

test("Search maps documented hour recency natively", async () => {
	let sent: any;
	const client = createPerplexityClient({ apiKey: () => "fixture", fetch: async (_url, init) => {
		sent = JSON.parse(init!.body as string); return json({ id: "hour", results: [] });
	} });
	await client.discoverPerplexity("topic", { recencyFilter: "hour" });
	assert.equal(sent.search_recency_filter, "hour");
});

test("invalid request options reject before fetch OR key lookup", async () => {
	let calls = 0;
	const client = createPerplexityClient({ apiKey: () => { calls++; throw Error("must not run"); }, fetch: async () => { calls++; return json({}); } });
	for (const options of [{ numResults: 0 }, { numResults: 21 }, { numResults: 1.5 }, { recencyFilter: "minute" },
		{ domainFilter: ["example.com", "-other.com"] }, { domainFilter: ["https://example.com"] }, { domainFilter: Array(21).fill("example.com") },
		{ domainFilter: ["user@example.com"] }, { domainFilter: ["example.com?token=secret"] }, { surprise: true }]) {
		await assert.rejects(client.discoverPerplexity("topic", options as any));
	}
	await assert.rejects(client.discoverPerplexity(" "));
	assert.equal(calls, 0);
});

test("denylist is native, and valid empty Search is different from malformed envelope", async () => {
	let sent: any;
	const client = createPerplexityClient({ apiKey: () => "fixture", fetch: async (_url, init) => {
		sent = JSON.parse(init!.body as string); return json({ id: "empty", results: [] });
	} });
	assert.deepEqual((await client.discoverPerplexity("topic", { domainFilter: ["-example.com"] })).results, []);
	assert.deepEqual(sent.search_domain_filter, ["-example.com"]);
	for (const data of [{}, { id: "s", results: {} }, { results: [] }, { id: "s", results: [{ ...page, snippet: 7 }] },
		{ id: "s", results: [{ ...page, url: "file:///secret" }] }, { id: "s", results: [{ ...page, date: 7 }] }]) {
		await assert.rejects(fixture(data).discoverPerplexity("topic"), /Invalid Perplexity/);
	}
});

test("transport never exposes HTTP body, status text or raw network diagnostics, never falls back", async () => {
	let calls = 0;
	const client = createPerplexityClient({ apiKey: () => "secret-fixture", fetch: async () => {
		calls++; return new Response("Bearer secret-fixture token=private", { status: 401, statusText: "secret-fixture" });
	} });
	await assert.rejects(client.discoverPerplexity("x"), (error: Error) => /HTTP 401/.test(error.message) && !/secret-fixture|private/.test(error.message));
	assert.equal(calls, 1);
	await assert.rejects(createPerplexityClient({ apiKey: () => "fixture", fetch: async () => { throw Error("https://secret?key=secret-fixture"); } }).discoverPerplexity("x"), /^Error: Perplexity transport failed/);
});

test("deadlines cover fetch and body reads; caller abort stays AbortError", async () => {
	const pending = new Promise<Response>(() => {});
	await assert.rejects(createPerplexityClient({ apiKey: () => "fixture", fetch: async () => pending, deadlineMs: 5 }).discoverPerplexity("x"), /deadline exceeded/);
	const client = createPerplexityClient({ apiKey: () => "fixture", deadlineMs: 5, fetch: async () => new Response(new ReadableStream({ start() {} }), { headers: { "content-type": "application/json" } }) });
	await assert.rejects(client.discoverPerplexity("x"), /deadline exceeded/);
	const controller = new AbortController(); controller.abort(new Error("secret cancellation reason"));
	await assert.rejects(fixture({}).discoverPerplexity("x", { signal: controller.signal }), { name: "AbortError" });
	const during = new AbortController();
	const running = createPerplexityClient({ apiKey: () => "fixture", fetch: async () => pending }).discoverPerplexity("x", { signal: during.signal });
	during.abort(); await assert.rejects(running, { name: "AbortError" });
});

test("JSON bodies and content types are bounded and checked", async () => {
	await assert.rejects(fixture({ id: "s", results: [page] }, { maxBodyBytes: 16 }).discoverPerplexity("x"), /body limit/);
	await assert.rejects(createPerplexityClient({ apiKey: () => "fixture", fetch: async () => new Response("{}") }).discoverPerplexity("x"), /content type/);
	await assert.rejects(createPerplexityClient({ apiKey: () => "fixture", fetch: async () => new Response("not json secret", { headers: { "content-type": "application/json" } }) }).discoverPerplexity("x"), /schema/);
});
