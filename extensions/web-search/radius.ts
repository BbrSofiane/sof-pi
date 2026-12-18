/** Bounded first-party Radius Search discovery adapter. No retries or legacy fallback. */
import { performance } from "node:perf_hooks";
import type { Discover, DiscoveryResult } from "./contracts.ts";

export const RADIUS_LIMITS = Object.freeze({
	searchDeadlineMs: 30_000,
	maxBodyBytes: 2 * 1024 * 1024,
	maxRequestBytes: 256 * 1024,
});

const DEFAULT_GATEWAY = "https://radius.pi.dev";
const MAX_QUERY_CHARS = 4000;

export interface RadiusDeps {
	fetch: typeof globalThis.fetch;
	/** Optional credential resolver; consulted before PI_GATEWAY_API_KEY and options.resolveApiKey. */
	apiKey?: () => Promise<string | undefined> | string | undefined;
	/** Optional gateway override; consulted before PI_GATEWAY and the default. */
	gateway?: string | (() => string | undefined);
	/** Optional shorter budgets, principally for deterministic fixture tests. */
	deadlineMs?: number;
	maxBodyBytes?: number;
}

export interface RadiusOptions {
	signal?: AbortSignal;
	numResults?: number;
	resolveApiKey?: () => Promise<string | undefined> | string | undefined;
}

type RequestErrorCode = "request-size-limit" | "invalid-request";
type RequestValidationError = Error & { code: RequestErrorCode };
function requestError(code: RequestErrorCode, message: string): RequestValidationError {
	return Object.assign(new Error(message), { code });
}

function optionsOnly(options: object, keys: string[]): void {
	if (!options || typeof options !== "object" || Array.isArray(options) || Object.keys(options).some((key) => !keys.includes(key))) {
		throw requestError("invalid-request", "Unsupported Radius option");
	}
}

/** Single shared request-size check so every transport path validates identically. */
function encodedRequest(body: object): string {
	const encoded = JSON.stringify(body);
	if (Buffer.byteLength(encoded) > RADIUS_LIMITS.maxRequestBytes) {
		throw requestError("request-size-limit", "Radius request exceeds 256 KiB limit");
	}
	return encoded;
}

// --- Gateway & credential resolution (strictly lazy: per call, never at module load) ---

function invalidGateway(): never {
	// Never echo the configured value: gateway overrides can carry secrets in query strings.
	throw new Error("Invalid Radius gateway (must be an absolute http(s) URL)");
}

function resolveGateway(deps: RadiusDeps): string {
	const raw = typeof deps.gateway === "function" ? deps.gateway() : deps.gateway;
	const candidate = (raw ?? process.env.PI_GATEWAY ?? DEFAULT_GATEWAY).trim();
	const gateway = candidate.replace(/\/+$/, "");
	try {
		const parsed = new URL(gateway);
		if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.username || parsed.password || parsed.search || parsed.hash) invalidGateway();
	} catch { invalidGateway(); }
	return gateway;
}

async function resolveApiKey(deps: RadiusDeps, options: RadiusOptions): Promise<string> {
	const sources: Array<() => Promise<string | undefined> | string | undefined> = [
		() => deps.apiKey?.(),
		() => process.env.PI_GATEWAY_API_KEY,
		() => options.resolveApiKey?.(),
	];
	for (const source of sources) {
		const value = await source();
		if (typeof value === "string" && value.trim()) return value.trim();
	}
	throw new Error("Missing Radius API key (run /login radius or set PI_GATEWAY_API_KEY).");
}

// --- Canonical URL hygiene ---

const TRACKING_PARAMS = new Set(["from", "ref", "fbclid", "gclid", "mc_cid", "mc_eid"]);

/** Canonical dedup form: strip common tracking query parameters. */
export function canonicalizeResultUrl(rawUrl: string): string {
	let url: URL;
	try { url = new URL(rawUrl); } catch { return rawUrl; }
	for (const name of [...url.searchParams.keys()]) {
		const lower = name.toLowerCase();
		if (lower.startsWith("utm_") || TRACKING_PARAMS.has(lower)) url.searchParams.delete(name);
	}
	return url.toString();
}

interface RawHit { title: string; url: string; snippet: string; date?: string }

/**
 * Collapse duplicate hits pointing to the same canonical URL (keep the
 * first/highest-ranked hit), and drop redundant non-English `?hl=<lang>`
 * locale variants when a bare or English (`hl` absent, `en`, `en-*`) variant
 * of the same page exists anywhere in the result list. Surviving hits keep
 * their ranked order; a later bare/English hit wins over an earlier
 * non-English locale duplicate without reordering the rest.
 */
function dedupeHits(hits: RawHit[]): RawHit[] {
	const parsed = hits.map((hit) => {
		const canonical = new URL(canonicalizeResultUrl(hit.url));
		const hl = canonical.searchParams.get("hl")?.trim().toLowerCase() ?? "";
		const english = hl === "" || hl === "en" || hl.startsWith("en-");
		const base = new URL(canonical.toString());
		base.searchParams.delete("hl");
		base.hash = "";
		return { hit, canonical, baseKey: base.toString(), english };
	});
	const englishBases = new Set(parsed.filter((entry) => entry.english).map((entry) => entry.baseKey));
	const seen = new Set<string>();
	const kept: RawHit[] = [];
	for (const entry of parsed) {
		if (!entry.english && englishBases.has(entry.baseKey)) continue;
		const key = entry.english ? entry.baseKey : entry.canonical.toString();
		if (seen.has(key)) continue;
		seen.add(key);
		kept.push({ ...entry.hit, url: entry.canonical.toString() });
	}
	return kept;
}

// --- Strict response schema validation ---

function invalid(): never { throw new Error("Invalid Radius response schema"); }
function object(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) invalid();
	return value as Record<string, unknown>;
}
function string(value: unknown, nonempty = false): string {
	if (typeof value !== "string" || (nonempty && !value.trim())) invalid();
	return value;
}
function array(value: unknown): unknown[] { if (!Array.isArray(value)) invalid(); return value; }
function sourceUrl(value: unknown): string {
	const text = string(value, true);
	try {
		const url = new URL(text);
		if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) invalid();
	} catch { invalid(); }
	return text;
}
function optionalDate(value: unknown): string | undefined {
	return value == null || value === "" ? undefined : string(value);
}
function resultCount(value: unknown): number {
	if (value === undefined) return 5;
	if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > 10) {
		throw new Error("numResults must be an integer from 1 to 10");
	}
	return value as number;
}

// --- Bounded transport ---

function abortError(): DOMException { return new DOMException("Radius request cancelled", "AbortError"); }
async function withTransport<T>(deps: RadiusDeps, endpoint: string, encoded: string, apiKey: string,
	signal: AbortSignal | undefined, deadlineMs: number,
	consume: (response: Response, wait: <R>(promise: Promise<R>) => Promise<R>) => Promise<T>,
): Promise<T> {
	if (signal?.aborted) throw abortError();
	const controller = new AbortController();
	let timeout = false;
	const abort = () => controller.abort(abortError());
	signal?.addEventListener("abort", abort, { once: true });
	// One absolute monotonic deadline shared by the timeout timer and the
	// consuming loops: a consume that finishes after the deadline can never
	// report success even when reads never yield to fire the timer.
	const budgetMs = Math.min(deps.deadlineMs ?? deadlineMs, deadlineMs);
	const deadlineAt = performance.now() + budgetMs;
	const checkDeadline = () => {
		if (signal?.aborted) throw abortError();
		if (timeout || performance.now() >= deadlineAt) throw new Error("Radius request deadline exceeded");
	};
	const timer = setTimeout(() => { timeout = true; controller.abort(new Error("Radius request deadline exceeded")); }, budgetMs);
	const wait = async <R>(promise: Promise<R>): Promise<R> => {
		checkDeadline();
		controller.signal.throwIfAborted();
		let rejectAbort: () => void = () => {};
		const cancellation = new Promise<never>((_resolve, reject) => {
			rejectAbort = () => reject(controller.signal.reason);
			controller.signal.addEventListener("abort", rejectAbort, { once: true });
		});
		try { return await Promise.race([promise, cancellation]); }
		finally { controller.signal.removeEventListener("abort", rejectAbort); }
	};
	try {
		let res: Response;
		try {
			res = await wait(deps.fetch(endpoint, {
				method: "POST", redirect: "error",
				headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", Accept: "application/json" },
				body: encoded, signal: controller.signal,
			}));
		} catch {
			if (controller.signal.aborted) throw controller.signal.reason;
			// Never echo raw network errors, request input, headers, or upstream error bodies.
			throw new Error("Radius transport failed (check API key and network)");
		}
		if (!res.ok) {
			void res.body?.cancel().catch(() => {});
			throw new Error(`Radius API HTTP ${res.status} (upstream diagnostic omitted)`);
		}
		const mime = res.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
		if (mime !== "application/json") {
			void res.body?.cancel().catch(() => {});
			throw new Error("Invalid Radius response content type");
		}
		const result = await consume(res, wait);
		checkDeadline();
		return result;
	} catch (error) {
		if (signal?.aborted) throw abortError();
		if (timeout || performance.now() >= deadlineAt) throw new Error("Radius request deadline exceeded");
		throw error;
	} finally { clearTimeout(timer); signal?.removeEventListener("abort", abort); controller.abort(); }
}

async function readChunk(reader: ReadableStreamDefaultReader<Uint8Array>, wait: <R>(p: Promise<R>) => Promise<R>) {
	try { return await wait(reader.read()); }
	catch { throw new Error("Radius response transport interrupted"); }
}

async function readJson(res: Response, maxBytes: number, wait: <R>(p: Promise<R>) => Promise<R>): Promise<unknown> {
	if (!res.body) invalid();
	const reader = res.body.getReader();
	const decoder = new TextDecoder("utf-8", { fatal: true });
	let text = "", bytes = 0;
	try {
		for (;;) {
			const chunk = await readChunk(reader, wait);
			if (chunk.done) break;
			bytes += chunk.value.byteLength;
			if (bytes > maxBytes) throw new Error("Radius response body limit exceeded");
			text += decoder.decode(chunk.value, { stream: true });
		}
		text += decoder.decode();
		try { return JSON.parse(text); } catch { invalid(); }
	} finally { void reader.cancel().catch(() => {}); reader.releaseLock(); }
}

export function createRadiusClient(deps: RadiusDeps) {
	for (const value of [deps.deadlineMs, deps.maxBodyBytes]) {
		if (value !== undefined && (!Number.isSafeInteger(value) || value < 1)) throw new Error("Invalid transport budget");
	}
	const maxBody = Math.min(deps.maxBodyBytes ?? RADIUS_LIMITS.maxBodyBytes, RADIUS_LIMITS.maxBodyBytes);
	return {
		async discoverRadius(query: string, options: RadiusOptions = {}): Promise<DiscoveryResult> {
			optionsOnly(options, ["signal", "numResults", "resolveApiKey"]);
			// Preflight (parameters, request size, gateway) always precedes credential resolution and fetch.
			if (typeof query !== "string" || !query.trim() || query.length > MAX_QUERY_CHARS) throw new Error("query must be nonempty and at most 4000 characters");
			const numResults = resultCount(options.numResults);
			const encoded = encodedRequest({ query, max_results: numResults });
			const gateway = resolveGateway(deps);
			const apiKey = await resolveApiKey(deps, options);
			return withTransport(deps, `${gateway}/v1/search`, encoded, apiKey, options.signal, RADIUS_LIMITS.searchDeadlineMs, async (res, wait) => {
				const data = object(await readJson(res, maxBody, wait));
				if (data.kind !== "radius#web_search") invalid();
				const hits: RawHit[] = array(data.results).map((raw) => {
					const item = object(raw);
					const date = optionalDate(item.publishDate);
					return { title: string(item.title), url: sourceUrl(item.url), snippet: string(item.text),
						...(date !== undefined ? { date } : {}) };
				});
				const results = dedupeHits(hits).slice(0, numResults).map((hit, index) => ({ id: `result-${index + 1}`, ...hit }));
				const requestId = typeof data.searchId === "string" && data.searchId.trim() ? data.searchId : undefined;
				// Radius usage telemetry is unreported: leave `usage` undefined rather than fabricate it.
				return { results, ...(requestId !== undefined ? { requestId } : {}) };
			});
		},
	};
}

// Resolve global fetch lazily, not at extension load time. No credential or environment access until a call.
const client = createRadiusClient({ fetch: (input, init) => globalThis.fetch(input, init) });
export const discoverRadius: Discover = client.discoverRadius;
