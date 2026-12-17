/** Bounded first-party Search API adapter. No retries or legacy fallback. */

export interface SearchSource { id: string; title: string; url: string }
export interface DiscoveryResult {
	requestId?: string;
	results: Array<SearchSource & { snippet: string; date?: string; lastUpdated?: string }>;
	usage?: unknown;
}
export interface DiscoveryOptions {
	signal?: AbortSignal; numResults?: number; recencyFilter?: "hour" | "day" | "week" | "month" | "year";
	domainFilter?: string[];
}
export const PROVIDER_LIMITS = Object.freeze({
	searchDeadlineMs: 30_000,
	maxBodyBytes: 2 * 1024 * 1024,
	maxRequestBytes: 256 * 1024,
});

export function getPerplexityApiKey(): string {
	const key = process.env.PERPLEXITY_API_KEY;
	if (!key?.trim()) throw new Error("PERPLEXITY_API_KEY is not set.");
	return key;
}

function invalid(): never { throw new Error("Invalid Perplexity response schema"); }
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
	return value == null ? undefined : string(value);
}
function integer(value: unknown, max: number, label: string): number {
	if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > max) {
		throw new Error(`${label} must be an integer from 1 to ${max}`);
	}
	return value as number;
}
function optionsOnly(options: object, keys: string[]): void {
	if (!options || typeof options !== "object" || Array.isArray(options) || Object.keys(options).some((key) => !keys.includes(key))) {
		throw requestError("invalid-request", "Unsupported Perplexity option");
	}
}

function domainFilters(value: unknown): string[] {
	if (!Array.isArray(value) || value.length > 20) throw new Error("domainFilter must contain at most 20 filters");
	const filters = value.map((filter) => {
		if (typeof filter !== "string" || !filter || filter.length > 253 || /[\s?#@\\:]/.test(filter)) {
			throw new Error("Invalid domainFilter format (use a domain, TLD, or domain/path without protocol)");
		}
		const host = filter.replace(/^-/, "").split("/")[0];
		if (!/^(?:\.[a-z]{2,}|[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*)$/i.test(host)) {
			throw new Error("Invalid domainFilter hostname");
		}
		return filter;
	});
	if (filters.some((f) => f.startsWith("-")) && filters.some((f) => !f.startsWith("-"))) {
		throw new Error("domainFilter cannot mix allowlist and denylist modes");
	}
	return filters;
}

export type RequestErrorCode = "request-size-limit" | "invalid-request";
export type RequestValidationError = Error & { code: RequestErrorCode };
function requestError(code: RequestErrorCode, message: string): RequestValidationError {
	return Object.assign(new Error(message), { code });
}

/** Single shared request-size check so every transport path validates identically. */
function encodedRequest(body: object): string {
	const encoded = JSON.stringify(body);
	if (Buffer.byteLength(encoded) > PROVIDER_LIMITS.maxRequestBytes) {
		throw requestError("request-size-limit", "Perplexity request exceeds 256 KiB limit");
	}
	return encoded;
}

/** Injectable transport is instance-local: fixtures never inspect environment credentials. */
export interface PerplexityTransport {
	fetch: typeof globalThis.fetch;
	apiKey?: () => string;
	/** Optional shorter budgets, principally for deterministic fixture tests. */
	deadlineMs?: number;
	maxBodyBytes?: number;
}

function abortError(): DOMException { return new DOMException("Perplexity request cancelled", "AbortError"); }
async function withTransport<T>(deps: PerplexityTransport, endpoint: string, body: object,
	signal: AbortSignal | undefined, deadlineMs: number,
	consume: (response: Response, signal: AbortSignal, wait: <R>(promise: Promise<R>) => Promise<R>, deadline: number) => Promise<T>,
): Promise<T> {
	const encoded = encodedRequest(body);
	if (signal?.aborted) throw abortError();
	const controller = new AbortController();
	let timeout = false;
	const abort = () => controller.abort(abortError());
	signal?.addEventListener("abort", abort, { once: true });
	// One absolute monotonic deadline shared by the timeout timer and the
	// consuming loops: a consume that finishes after the deadline can never
	// report success even when reads never yield to fire the timer.
	const budgetMs = Math.min(deps.deadlineMs ?? deadlineMs, deadlineMs);
	const deadline = performance.now() + budgetMs;
	const timer = setTimeout(() => { timeout = true; controller.abort(new Error("Perplexity request deadline exceeded")); }, budgetMs);
	const wait = async <R>(promise: Promise<R>): Promise<R> => {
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
				headers: { Authorization: `Bearer ${(deps.apiKey ?? getPerplexityApiKey)()}`, "Content-Type": "application/json", Accept: "application/json" },
				body: encoded, signal: controller.signal,
			}));
		} catch {
			if (controller.signal.aborted) throw controller.signal.reason;
			// Never echo raw network errors, request input, headers, or upstream error bodies.
			throw new Error("Perplexity transport failed (check API key and network)");
		}
		if (!res.ok) {
			void res.body?.cancel().catch(() => {});
			throw new Error(`Perplexity API HTTP ${res.status} (upstream diagnostic omitted)`);
		}
		const mime = res.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
		if (mime !== "application/json") {
			void res.body?.cancel().catch(() => {});
			throw new Error("Invalid Perplexity response content type");
		}
		return await consume(res, controller.signal, wait, deadline);
	} catch (error) {
		if (signal?.aborted) throw abortError();
		if (timeout) throw new Error("Perplexity request deadline exceeded");
		throw error;
	} finally { clearTimeout(timer); signal?.removeEventListener("abort", abort); controller.abort(); }
}

async function readChunk(reader: ReadableStreamDefaultReader<Uint8Array>, wait: <R>(p: Promise<R>) => Promise<R>) {
	try { return await wait(reader.read()); }
	catch { throw new Error("Perplexity response transport interrupted"); }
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
			if (bytes > maxBytes) throw new Error("Perplexity response body limit exceeded");
			text += decoder.decode(chunk.value, { stream: true });
		}
		text += decoder.decode();
		try { return JSON.parse(text); } catch { invalid(); }
	} finally { void reader.cancel().catch(() => {}); reader.releaseLock(); }
}

export function createPerplexityClient(deps: PerplexityTransport) {
	for (const value of [deps.deadlineMs, deps.maxBodyBytes]) {
		if (value !== undefined && (!Number.isSafeInteger(value) || value < 1)) throw new Error("Invalid transport budget");
	}
	const maxBody = Math.min(deps.maxBodyBytes ?? PROVIDER_LIMITS.maxBodyBytes, PROVIDER_LIMITS.maxBodyBytes);
	return {
		async discoverPerplexity(query: string, options: DiscoveryOptions = {}): Promise<DiscoveryResult> {
			optionsOnly(options, ["signal", "numResults", "recencyFilter", "domainFilter"]);
			if (typeof query !== "string" || !query.trim() || query.length > 16_384) throw new Error("query must be nonempty and at most 16384 characters");
			const count = integer(options.numResults ?? 5, 20, "numResults");
			if (options.recencyFilter !== undefined && !["hour", "day", "week", "month", "year"].includes(options.recencyFilter)) throw new Error("Unsupported recencyFilter");
			const domains = options.domainFilter === undefined ? undefined : domainFilters(options.domainFilter);
			const body = { query, max_results: count,
				...(options.recencyFilter ? { search_recency_filter: options.recencyFilter } : {}),
				...(domains ? { search_domain_filter: domains } : {}) };
			return withTransport(deps, "https://api.perplexity.ai/search", body, options.signal, PROVIDER_LIMITS.searchDeadlineMs, async (res, _signal, wait) => {
				const data = object(await readJson(res, maxBody, wait));
				const requestId = string(data.id, true);
				const results = array(data.results).map((raw, index) => {
					const item = object(raw);
					const date = optionalDate(item.date), lastUpdated = optionalDate(item.last_updated);
					return { id: `result-${index + 1}`, title: string(item.title), url: sourceUrl(item.url), snippet: string(item.snippet),
						...(date !== undefined ? { date } : {}), ...(lastUpdated !== undefined ? { lastUpdated } : {}) };
				});
				if (results.length > count) invalid();
				return { requestId, results, ...(data.usage !== undefined ? { usage: data.usage } : {}) };
			});
		},
	};
}

// Resolve global fetch lazily, not at extension load time. No credential access until a call.
const client = createPerplexityClient({ fetch: (input, init) => globalThis.fetch(input, init) });
export const discoverPerplexity = client.discoverPerplexity;
