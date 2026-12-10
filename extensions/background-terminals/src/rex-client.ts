/**
 * Rex client — typed access to the `rex` CLI that hosts background terminal
 * blocks.
 *
 * Every call shells out to the installed `rex` binary. JSON payloads are
 * always passed on stdin (never interpolated into a shell command), each
 * call is bounded by a timeout, and the event stream (`rex events --json`)
 * auto-reconnects with bounded backoff while the subscription is open.
 *
 * The `RexClient` interface is the seam the TerminalManager codes against, so
 * the manager is unit-testable with a mock client.
 */

import { spawn } from "node:child_process";
import * as path from "node:path";
import { createInterface } from "node:readline";
import type { ListeningPort } from "./domain.ts";

// --- Public types -------------------------------------------------------------

/** Which Rex session blocks are created in, plus the anchor for pop-outs. */
export interface RexTarget {
	readonly sessionId: string;
	/** Block to anchor placed/pop-out blocks against (from `rex whoami`). */
	readonly anchorBlockId?: string;
}

export type RexAvailabilityResult =
	| { ok: true; target: RexTarget }
	| { ok: false; reason: string };

/** Terminal process state, from `rex block call ... process`. */
export interface RexProcessInfo {
	lastExit: { exit_code: number; error?: string } | null;
	child?: { pid: number; name?: string } | null;
	foreground?: { pid: number; name?: string } | null;
}

/** One block in the session, from `session.list_blocks`. */
export interface RexBlockInfo {
	blockId: string;
	label: string;
	placement: "detached" | "placed";
	windowId?: string;
}

/** Session layout snapshot, from `session.view`. `blockIds` collects the
 * block ids across each window's layers (bottom to top). */
export interface RexSessionView {
	sessionId: string;
	activeWindowId?: string;
	windows: Array<{
		windowId: string;
		label?: string;
		focusedBlockId?: string;
		blockIds: string[];
	}>;
}

/** Placement argument for `session.move_block`. `direction` splits the anchor
 * pane (horizontal = side by side, vertical = stacked); `side` decides which
 * half the moved block lands in (before = left/top, after = right/bottom);
 * `ratio` is the anchor's ("before") share of the split, strictly > 0 and < 1. */
export interface RexMovePlacement {
	blockId: string;
	anchorBlockId: string;
	direction?: "horizontal" | "vertical";
	side?: "before" | "after";
	ratio?: number;
}

/** Terminal port state, from `rex block call ... ports`. */
export interface RexPortsInfo {
	status: string;
	ports: Array<{ port: number; address: string; protocol: string; pid?: number }>;
	processes: unknown[];
}

/** Session-event stream, narrowed to the block events we consume. */
export type RexEvent =
	| { type: "child_exited"; blockId: string; exitCode?: number; error?: string }
	| {
			type: "process_changed";
			blockId: string;
			pid?: number;
			name?: string;
			generation?: number;
	  }
	| { type: "ports_changed"; blockId: string; ports: ListeningPort[] }
	| { type: "block_closed"; blockId: string };

export interface RexEventSubscription {
	/** Register a listener; returns an unsubscribe function. */
	on(listener: (event: RexEvent) => void): () => void;
	/** Stop streaming and stop reconnecting. Never throws. */
	close(): Promise<void>;
}

/** Rex-backed terminal block operations. All methods may reject with
 * RexUnavailableError / plain Errors; none throw synchronously. */
export interface RexClient {
	/** Create a detached keep-open terminal block running `/bin/sh -c <command>`. */
	createDetachedBlock(
		target: RexTarget,
		options: { command: string; title: string; cwd: string },
	): Promise<{ blockId: string }>;
	/** Full captured output (scrollback) of the block. */
	captureOutput(target: RexTarget, blockId: string): Promise<string>;
	/** Process state (last exit, child/foreground pid). */
	getBlockProcess(target: RexTarget, blockId: string): Promise<RexProcessInfo>;
	/** Listening ports of the block's process tree. */
	getBlockPorts(target: RexTarget, blockId: string): Promise<RexPortsInfo>;
	/** Close the block; terminates its process. */
	closeBlock(target: RexTarget, blockId: string): Promise<void>;
	/** Subscribe to the session event stream (auto-reconnects while open). */
	subscribeEvents(
		target: RexTarget,
		options?: { onReconnect?: () => Promise<void> },
	): RexEventSubscription;
	// --- Layout / input surface ---
	listBlocks(target: RexTarget): Promise<RexBlockInfo[]>;
	getSessionView(target: RexTarget): Promise<RexSessionView>;
	moveBlock(target: RexTarget, placement: RexMovePlacement): Promise<void>;
	detachBlock(target: RexTarget, blockId: string): Promise<void>;
	focusBlock(target: RexTarget, blockId: string): Promise<void>;
	writeBlock(target: RexTarget, blockId: string, data: string): Promise<void>;
	sendKeys(target: RexTarget, blockId: string, keys: string[]): Promise<void>;
}

// --- Event envelope parsing ---------------------------------------------------

/** True iff the value is a non-array object (JSON `object` without null). */
function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Normalize the raw `rex block call ... process` payload (snake_case) into
 * a `RexProcessInfo`. Tolerant of missing/malformed fields. */
export function normalizeProcessInfo(raw: unknown): RexProcessInfo {
	if (!isRecord(raw)) return { lastExit: null, child: null, foreground: null };
	const lastExitRaw = raw.last_exit;
	const lastExit =
		isRecord(lastExitRaw) && typeof lastExitRaw.exit_code === "number"
			? {
					exit_code: lastExitRaw.exit_code,
					...(typeof lastExitRaw.error === "string"
						? { error: lastExitRaw.error }
						: {}),
			  }
			: null;
	const actor = (value: unknown): { pid: number; name?: string } | null =>
		isRecord(value) && typeof value.pid === "number"
			? {
					pid: value.pid,
					...(typeof value.name === "string" ? { name: value.name } : {}),
			  }
			: null;
	return { lastExit, child: actor(raw.child), foreground: actor(raw.foreground) };
}

/** Normalize the raw `session.list_blocks` payload (`{ blocks: [...] }`) into
 * typed `RexBlockInfo` entries. Tolerates a top-level array and skips
 * malformed entries. */
export function normalizeBlockList(raw: unknown): RexBlockInfo[] {
	const list = isRecord(raw) && Array.isArray(raw.blocks) ? raw.blocks : Array.isArray(raw) ? raw : [];
	const blocks: RexBlockInfo[] = [];
	for (const entry of list) {
		if (!isRecord(entry) || typeof entry.block_id !== "string") continue;
		blocks.push({
			blockId: entry.block_id,
			label: typeof entry.label === "string" ? entry.label : "",
			placement: entry.placement === "placed" ? "placed" : "detached",
			...(typeof entry.window_id === "string"
				? { windowId: entry.window_id }
				: {}),
		});
	}
	return blocks;
}

/** Collect the block ids of one raw window across its layers (`block_ids`
 * arrays or `blocks` object lists), deduplicated in encounter order. */
function collectWindowBlockIds(window: Record<string, unknown>): string[] {
	const ids: string[] = [];
	const pushId = (value: unknown) => {
		if (typeof value === "string" && !ids.includes(value)) ids.push(value);
	};
	const pushLayer = (layer: unknown) => {
		if (!isRecord(layer)) return;
		if (Array.isArray(layer.block_ids)) layer.block_ids.forEach(pushId);
		if (Array.isArray(layer.blocks)) {
			for (const block of layer.blocks) {
				if (isRecord(block) && typeof block.block_id === "string") {
					pushId(block.block_id);
				}
			}
		}
	};
	if (Array.isArray(window.layers)) window.layers.forEach(pushLayer);
	if (Array.isArray(window.block_ids)) window.block_ids.forEach(pushId);
	return ids;
}

/** Normalize the raw `session.view` payload into a `RexSessionView`.
 * Tolerant of missing/malformed fields. */
export function normalizeSessionView(raw: unknown): RexSessionView {
	if (!isRecord(raw)) return { sessionId: "", windows: [] };
	const windows: RexSessionView["windows"] = [];
	if (Array.isArray(raw.windows)) {
		for (const entry of raw.windows) {
			if (!isRecord(entry) || typeof entry.window_id !== "string") continue;
			windows.push({
				windowId: entry.window_id,
				...(typeof entry.label === "string" && entry.label
					? { label: entry.label }
					: {}),
				...(typeof entry.focused_block_id === "string"
					? { focusedBlockId: entry.focused_block_id }
					: {}),
				blockIds: collectWindowBlockIds(entry),
			});
		}
	}
	return {
		sessionId: typeof raw.session_id === "string" ? raw.session_id : "",
		...(typeof raw.active_window_id === "string"
			? { activeWindowId: raw.active_window_id }
			: {}),
		windows,
	};
}

/** Normalize the raw `rex block call ... ports` payload into a
 * `RexPortsInfo`. Tolerant of missing/malformed fields (a `ports: null` or
 * omitted ports list normalizes to an empty array instead of throwing). */
export function normalizePortsInfo(raw: unknown): RexPortsInfo {
	if (!isRecord(raw)) return { status: "", ports: [], processes: [] };
	const ports: RexPortsInfo["ports"] = [];
	if (Array.isArray(raw.ports)) {
		for (const entry of raw.ports) {
			if (!isRecord(entry) || typeof entry.port !== "number") continue;
			ports.push({
				port: entry.port,
				address: typeof entry.address === "string" ? entry.address : "",
				protocol: typeof entry.protocol === "string" ? entry.protocol : "tcp",
				...(typeof entry.pid === "number" ? { pid: entry.pid } : {}),
			});
		}
	}
	return {
		status: typeof raw.status === "string" ? raw.status : "",
		ports,
		processes: Array.isArray(raw.processes) ? raw.processes : [],
	};
}

function toListeningPorts(value: unknown): ListeningPort[] {
	if (!Array.isArray(value)) return [];
	const ports: ListeningPort[] = [];
	for (const entry of value) {
		if (!isRecord(entry)) continue;
		if (typeof entry.port !== "number") continue;
		ports.push({
			port: entry.port,
			address: typeof entry.address === "string" ? entry.address : "",
			protocol: typeof entry.protocol === "string" ? entry.protocol : "tcp",
		});
	}
	return ports;
}

/**
 * Parse one newline-delimited JSON line from `rex events --json` into a
 * `RexEvent`. Returns undefined for anything that is not a terminal block
 * event we consume (malformed JSON, other creators, unrelated event types).
 */
export function parseRexEventLine(line: string): RexEvent | undefined {
	const trimmed = line.trim();
	if (!trimmed) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(trimmed);
	} catch {
		return undefined;
	}
	if (!isRecord(parsed) || parsed.type !== "session_event") return undefined;
	const sessionPayload = parsed.payload;
	if (!isRecord(sessionPayload)) return undefined;
	const event = sessionPayload.event;
	if (!isRecord(event)) return undefined;

	if (event.type === "block_closed") {
		const payload = event.payload;
		if (!isRecord(payload) || typeof payload.block_id !== "string") return undefined;
		return { type: "block_closed", blockId: payload.block_id };
	}

	if (event.type !== "block_event") return undefined;
	const blockPayload = event.payload;
	if (!isRecord(blockPayload) || typeof blockPayload.block_id !== "string") {
		return undefined;
	}
	// Only the terminal extension's events are terminal events.
	if (blockPayload.creator_name !== "com.superlogical.terminal") return undefined;
	const inner = blockPayload.payload;
	const blockId = blockPayload.block_id;

	switch (blockPayload.name) {
		case "child_exited": {
			if (!isRecord(inner)) return undefined;
			return {
				type: "child_exited",
				blockId,
				exitCode: typeof inner.exit_code === "number" ? inner.exit_code : undefined,
				error: typeof inner.error === "string" ? inner.error : undefined,
			};
		}
		case "process_changed": {
			if (!isRecord(inner)) return undefined;
			const foreground = isRecord(inner.foreground) ? inner.foreground : undefined;
			return {
				type: "process_changed",
				blockId,
				pid: typeof foreground?.pid === "number" ? foreground.pid : undefined,
				name: typeof foreground?.name === "string" ? foreground.name : undefined,
				generation: typeof inner.generation === "number" ? inner.generation : undefined,
			};
		}
		case "ports_changed": {
			if (!isRecord(inner)) return undefined;
			return {
				type: "ports_changed",
				blockId,
				ports: toListeningPorts(inner.ports),
			};
		}
		default:
			return undefined;
	}
}

// --- CLI plumbing ---------------------------------------------------------------

const REX_TIMEOUT_MS = 10_000;
const TERMINAL_BLOCK_FLAVOR = "com.superlogical.terminal.shell";

class RexCliError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "RexCliError";
	}
}

function isEnoent(error: unknown): boolean {
	return isRecord(error) && error.code === "ENOENT";
}

/** True iff `error` is the reason an AbortSignal was aborted with. */
export function isAbortError(error: unknown): boolean {
	return (
		isRecord(error) &&
		(error.name === "AbortError" || error.code === "ABORT_ERR")
	);
}

/** The Error an aborted signal rejects with (DOMException AbortError when
 * available, plain Error otherwise). */
function abortError(signal?: AbortSignal): Error {
	if (signal?.aborted && signal.reason instanceof Error) return signal.reason;
	const error = new Error("The operation was aborted");
	error.name = "AbortError";
	return error;
}

/** Throw the abort reason if the signal has fired. Used to guard each Rex CLI
 * call so an aborted caller never spawns the next `rex` process. */
function throwIfAborted(signal?: AbortSignal): void {
	if (signal?.aborted) throw abortError(signal);
}

interface RunResult {
	stdout: string;
}

/** Run `rex <args>`, optionally writing a JSON payload to stdin. Bounded by a
 * timeout; rejects with a friendly message on ENOENT or non-zero exit. When
 * `signal` aborts, the in-flight `rex` child is killed and the promise rejects
 * promptly with the abort reason (never waits for the timeout). */
function runRex(
	args: string[],
	stdinPayload?: unknown,
	signal?: AbortSignal,
): Promise<RunResult> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(abortError(signal));
			return;
		}
		let child;
		try {
			child = spawn("rex", args, {
				stdio: [
					stdinPayload === undefined ? "ignore" : "pipe",
					"pipe",
					"pipe",
				],
				timeout: REX_TIMEOUT_MS,
			});
		} catch (error) {
			reject(error);
			return;
		}

		const stdout: Buffer[] = [];
		const stderr: Buffer[] = [];
		let settled = false;
		const cleanup = () => {
			if (signal) signal.removeEventListener("abort", onAbort);
		};
		const settleResolve = (result: RunResult) => {
			if (settled) return;
			settled = true;
			cleanup();
			resolve(result);
		};
		const fail = (error: unknown) => {
			if (settled) return;
			settled = true;
			cleanup();
			reject(error);
		};
		const onAbort = () => {
			// Kill the in-flight rex child so an aborted check (e.g.
			// session_shutdown) never waits on it, then reject promptly. Destroy
			// the stdio pipes too: an orphaned grandchild holding the write end
			// would otherwise keep the 'close' event (and the pipes) pending.
			try {
				child.stdout?.destroy();
				child.stderr?.destroy();
			} catch {
				// Streams may already be gone.
			}
			try {
				child.kill("SIGKILL");
			} catch {
				// Already gone.
			}
			fail(abortError(signal));
		};
		signal?.addEventListener("abort", onAbort, { once: true });

		child.once("error", (error) => {
			fail(
				isEnoent(error)
					? new RexCliError(
							"Rex CLI not found: the `rex` executable is not installed or not on PATH.",
						)
					: error,
			);
			try {
				child.kill();
			} catch {
				// Already gone.
			}
		});
		child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk));
		child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
		child.once("close", (code, closeSignal) => {
			if (settled) return;
			const stderrText = Buffer.concat(stderr).toString("utf8").trim();
			if (code === 0) {
				settleResolve({ stdout: Buffer.concat(stdout).toString("utf8") });
				return;
			}
			const how =
				closeSignal !== null ? `killed by ${closeSignal}` : `exit code ${code ?? "?"}`;
			fail(
				new RexCliError(
					`rex ${args[0]} failed (${how})${stderrText ? `: ${stderrText}` : ""}`,
				),
			);
		});

		if (stdinPayload !== undefined && child.stdin) {
			child.stdin.once("error", () => {
				// EPIPE when rex exits before reading all stdin; the close handler
				// reports the real failure.
			});
			child.stdin.end(JSON.stringify(stdinPayload), "utf8");
		}
	});
}

async function runRexJson<T>(
	args: string[],
	stdinPayload?: unknown,
	signal?: AbortSignal,
): Promise<T> {
	const { stdout } = await runRex(args, stdinPayload, signal);
	try {
		return JSON.parse(stdout) as T;
	} catch {
		throw new RexCliError(`rex ${args[0]} did not return valid JSON output`);
	}
}

// --- Session resolution ---------------------------------------------------------

interface WhoamiOutput {
	session_id?: string;
	block_id?: string;
}

interface RexLsSession {
	session_id?: string;
	id?: string;
	label?: string;
	name?: string;
}

/** Find (prefer label "pi-bg") or create a session when `rex whoami` reports
 * none — i.e. pi was launched outside Rex. A failed/killed `rex ls --json`
 * propagates (never treated as an empty list): falling through to `rex new`
 * on a swallowed error is exactly how duplicate `pi-bg` sessions get created
 * when a short-lived pi is SIGTERMed mid-check. Aborting `signal` rejects
 * before any `rex new` is spawned. */
async function resolveFallbackSession(signal?: AbortSignal): Promise<RexTarget> {
	throwIfAborted(signal);
	const sessions = await runRexJson<unknown>(["ls", "--json"], undefined, signal);
	const list: RexLsSession[] = Array.isArray(sessions)
		? (sessions as RexLsSession[])
		: isRecord(sessions) && Array.isArray(sessions.sessions)
			? (sessions.sessions as RexLsSession[])
			: [];
	const sessionIdOf = (entry: RexLsSession) =>
		typeof entry.session_id === "string"
			? entry.session_id
			: typeof entry.id === "string"
				? entry.id
				: undefined;
	const piBg = list.find((entry) => entry.label === "pi-bg" || entry.name === "pi-bg");
	const existing = piBg ?? list[0];
	if (existing) {
		const sessionId = sessionIdOf(existing);
		if (sessionId) return { sessionId };
	}
	// Never create a session after the caller was aborted (e.g. pi is shutting
	// down while this check was in flight).
	throwIfAborted(signal);
	const created = await runRexJson<{ session_id?: string }>(
		["new", "pi-bg", "--json"],
		undefined,
		signal,
	);
	if (!created.session_id) {
		throw new RexCliError("rex new did not return a session_id");
	}
	return { sessionId: created.session_id };
}

/** Check that Rex is installed and reachable, and resolve which session the
 * background terminals should live in. Never throws. When `signal` aborts,
 * in-flight `rex` children are killed and the result is `{ ok: false }` with
 * an aborted reason — no session is created. */
export async function checkRexAvailable(
	signal?: AbortSignal,
): Promise<RexAvailabilityResult> {
	if (signal?.aborted) return { ok: false, reason: "aborted" };
	let whoami: WhoamiOutput;
	try {
		whoami = await runRexJson<WhoamiOutput>(["whoami", "--json"], undefined, signal);
	} catch (error) {
		if (isAbortError(error)) return { ok: false, reason: "aborted" };
		if (isEnoent(error) || error instanceof RexCliError) {
			return {
				ok: false,
				reason:
					"the `rex` CLI is not installed or its server is unreachable — install Rex and make sure it is running",
			};
		}
		return {
			ok: false,
			reason: `rex whoami failed: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
	if (typeof whoami.session_id === "string" && whoami.session_id) {
		return {
			ok: true,
			target: {
				sessionId: whoami.session_id,
				anchorBlockId:
					typeof whoami.block_id === "string" ? whoami.block_id : undefined,
			},
		};
	}
	// Inside a plain terminal: rex works, but no session is bound to this env.
	throwIfAborted(signal);
	try {
		return { ok: true, target: await resolveFallbackSession(signal) };
	} catch (error) {
		if (isAbortError(error)) return { ok: false, reason: "aborted" };
		return {
			ok: false,
			reason: `could not find or create a Rex session: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
}

// --- CLI client -----------------------------------------------------------------

/** Result of `session.new_block` for a terminal block. */
interface NewBlockResult {
	block_id?: string;
}

export function createCliRexClient(): RexClient {
	/** `rex api call -s <sessionId> <method> [- | {}]` */
	const apiCall = (sessionId: string, method: string, params?: unknown) =>
		params === undefined
			? runRexJson<unknown>(["api", "call", "-s", sessionId, method, "{}"])
			: runRexJson<unknown>(["api", "call", "-s", sessionId, method, "-"], params);

	/** `rex block call -s <sessionId> -b <blockId> <subcommand> [-]` */
	const blockCall = (
		sessionId: string,
		blockId: string,
		subcommand: string,
		params?: unknown,
	) =>
		params === undefined
			? runRexJson<unknown>([
					"block",
					"call",
					"-s",
					sessionId,
					"-b",
					blockId,
					subcommand,
				])
			: runRexJson<unknown>(
					["block", "call", "-s", sessionId, "-b", blockId, subcommand, "-"],
					params,
				);

	const client: RexClient = {
		async createDetachedBlock(target, options) {
			const pathPrepend = [
				...new Set(
					(process.env.PATH ?? "")
						.split(path.delimiter)
						.filter((entry) => entry.length > 0),
				),
			];
			const result = (await apiCall(target.sessionId, "session.new_block", {
				flavor: TERMINAL_BLOCK_FLAVOR,
				label: options.title,
				options: {
					command: ["/bin/sh", "-c", options.command],
					cwd: options.cwd,
					...(pathPrepend.length > 0 ? { path_prepend: pathPrepend } : {}),
					// Keep the block open after the command exits so the final output
					// can be captured before the block is closed.
					exit: { on_completion: false },
				},
			})) as NewBlockResult;
			if (!result.block_id) {
				throw new RexCliError("session.new_block did not return a block_id");
			}
			return { blockId: result.block_id };
		},

		async captureOutput(target, blockId) {
			const { stdout } = await runRex([
				"capture",
				"-s",
				target.sessionId,
				"-b",
				blockId,
				"--trim",
				"--unwrap",
			]);
			return stdout;
		},

		async getBlockProcess(target, blockId) {
			return normalizeProcessInfo(
				await blockCall(target.sessionId, blockId, "process"),
			);
		},

		async getBlockPorts(target, blockId) {
			return normalizePortsInfo(
				await blockCall(target.sessionId, blockId, "ports"),
			);
		},

		async closeBlock(target, blockId) {
			await apiCall(target.sessionId, "block.close", { block_id: blockId });
		},

		subscribeEvents(target, options) {
			return subscribeCliEvents(target, options);
		},

		async listBlocks(target) {
			return normalizeBlockList(
				await apiCall(target.sessionId, "session.list_blocks"),
			);
		},

		async getSessionView(target) {
			return normalizeSessionView(
				await apiCall(target.sessionId, "session.view"),
			);
		},

		async moveBlock(target, placement) {
			await apiCall(target.sessionId, "session.move_block", {
				block_id: placement.blockId,
				...(placement.anchorBlockId !== undefined
					? { anchor_block_id: placement.anchorBlockId }
					: {}),
				...(placement.direction !== undefined ? { direction: placement.direction } : {}),
				...(placement.side !== undefined ? { side: placement.side } : {}),
				...(placement.ratio !== undefined ? { ratio: placement.ratio } : {}),
			});
		},

		async detachBlock(target, blockId) {
			await apiCall(target.sessionId, "session.detach_block", {
				block_id: blockId,
			});
		},

		async focusBlock(target, blockId) {
			await apiCall(target.sessionId, "session.focus_block", { block_id: blockId });
		},

		async writeBlock(target, blockId, data) {
			await blockCall(target.sessionId, blockId, "write", { data });
		},

		async sendKeys(target, blockId, keys) {
			await runRex([
				"send-key",
				"-s",
				target.sessionId,
				"-b",
				blockId,
				"--",
				...keys,
			]);
		},
	};
	return client;
}

// --- Event stream (reconnecting) ---------------------------------------------------

const EVENT_RECONNECT_BASE_MS = 250;
const EVENT_RECONNECT_MAX_MS = 5_000;

/** Spawn `rex events -s <sessionId> --json` and fan parsed block events out to
 * listeners. Reconnects with bounded backoff while the subscription is open;
 * never throws from stderr noise or teardown. */
function subscribeCliEvents(
	target: RexTarget,
	options?: { onReconnect?: () => Promise<void> },
): RexEventSubscription {
	const listeners = new Set<(event: RexEvent) => void>();
	let disposed = false;
	let child: ReturnType<typeof spawn> | undefined;
	let activeReadline: ReturnType<typeof createInterface> | undefined;
	let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
	let reconnectAttempt = 0;
	let closePromise: Promise<void> | undefined;

	const clearTimer = () => {
		if (reconnectTimer !== undefined) {
			clearTimeout(reconnectTimer);
			reconnectTimer = undefined;
		}
	};

	const dispatch = (event: RexEvent) => {
		if (disposed) return;
		for (const listener of [...listeners]) {
			try {
				listener(event);
			} catch {
				// A broken listener must not break the event pump.
			}
		}
	};

	const spawnOnce = () => {
		if (disposed) return;
		try {
			child = spawn("rex", ["events", "-s", target.sessionId, "--json"], {
				stdio: ["ignore", "pipe", "pipe"],
			});
		} catch {
			// spawn can throw synchronously (rare); schedule a retry.
			scheduleReconnect();
			return;
		}
		const current = child;
		// Swallow stderr noise; rex events writes diagnostics there.
		current.stderr?.resume();
		current.once("error", () => {
			// ENOENT etc. — 'close' still follows and drives the reconnect loop.
		});

		// Never fall back to process.stdin: reading pi's own stdin would corrupt
		// the TUI. Treat a missing pipe as a failed spawn and retry.
		if (!current.stdout) {
			try {
				current.kill();
			} catch {
				// Already gone.
			}
			scheduleReconnect();
			return;
		}

		const readline = createInterface({ input: current.stdout });
		activeReadline = readline;
		readline.on("line", (line) => {
			if (disposed) return;
			// A delivered line proves the stream is healthy again.
			reconnectAttempt = 0;
			const event = parseRexEventLine(line);
			if (event) dispatch(event);
		});
		readline.once("close", () => {
			readline.close();
		});

		current.once("close", () => {
			readline.close();
			if (disposed || child !== current) return;
			scheduleReconnect();
		});
	};

	const scheduleReconnect = () => {
		if (disposed) return;
		clearTimer();
		const delay = Math.min(
			EVENT_RECONNECT_BASE_MS * 2 ** reconnectAttempt,
			EVENT_RECONNECT_MAX_MS,
		);
		reconnectAttempt++;
		reconnectTimer = setTimeout(() => {
			reconnectTimer = undefined;
			if (disposed) return;
			spawnOnce();
			void options?.onReconnect?.().catch(() => {
				// Reconciliation is best-effort.
			});
		}, delay);
	};

	spawnOnce();

	return {
		on(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		close() {
			closePromise ??= new Promise<void>((resolve) => {
				disposed = true;
				clearTimer();
				listeners.clear();
				try {
					activeReadline?.close();
				} catch {
					// Already closed.
				}
				try {
					child?.stdout?.destroy();
					child?.stderr?.destroy();
				} catch {
					// Streams may already be gone.
				}
				try {
					child?.kill();
				} catch {
					// Already gone.
				}
				// Resolve on next tick even if the child is a zombie: teardown must
				// never hang on the event stream.
				setTimeout(resolve, 0);
			});
			return closePromise;
		},
	};
}
