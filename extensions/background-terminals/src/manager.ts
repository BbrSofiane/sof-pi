/**
 * TerminalManager — owns the registry of running/settled background
 * terminals, each hosted in a detached Rex terminal block.
 *
 * The manager talks to Rex exclusively through the `RexClient` interface, so
 * it is 100% unit-testable with a mock client. It subscribes to the session
 * event stream (`child_exited`, `process_changed`, `ports_changed`,
 * `block_closed`), buffers early events for blocks whose `start()` is still
 * in flight (the fast-exit race), and settles each terminal exactly once.
 *
 * Closing a terminal captures the final output BEFORE closing the Rex block
 * (closing terminates the process), then marks the entry settled
 * deterministically — a wedged Rex call must not leave a kill hanging.
 *
 * The manager also exposes a synchronous `TerminalReadModel` so the
 * imperative TUI components (which render synchronously) can read snapshots
 * and issue fire-and-forget kills without touching async coordination.
 */

import {
	ConcurrencyLimitError,
	formatExit,
	RexUnavailableError,
	UnknownTerminalError,
	type TerminalSnapshot,
	type TerminalStatus,
	type ListeningPort,
	type OutputView,
} from "./domain.ts";
import type {
	RexClient,
	RexEvent,
	RexEventSubscription,
	RexProcessInfo,
	RexSessionView,
	RexTarget,
} from "./rex-client.ts";

export const MAX_RUNNING = 8;
export const MAX_TRACKED = 32;
const MAX_SETTLED_HISTORY = MAX_TRACKED * 4;
/** Bound on any single Rex call wait during kill/teardown paths. */
const REX_OP_TIMEOUT_MS = 10_000;
/** Settle force-deadline after closeBlock: the block_closed event normally
 * arrives within milliseconds; this covers a lost event. */
const SETTLE_TIMEOUT_MS = 5_000;
const ERROR_TEXT_MAX_LENGTH = 4_096;
/** Default share of the split given to the popped-out terminal (bg_open). */
const DEFAULT_OPEN_RATIO = 0.4;
/** Early-event buffer: events for blocks whose start() is still awaiting
 * createDetachedBlock, keyed by blockId. Bounded so an unrelated event
 * flood cannot grow it without limit. */
const EARLY_EVENTS_PER_BLOCK = 16;
const EARLY_BLOCKS_MAX = 32;

function bounded(text: string) {
	return text.slice(0, ERROR_TEXT_MAX_LENGTH);
}

function boundedError(error: unknown) {
	return bounded(error instanceof Error ? error.message : String(error));
}

function emptyOutput(): OutputView {
	return { text: "", totalBytes: 0 };
}

// --- Internal state -----------------------------------------------------------

/** Mutable snapshot; exposed to readers via the readonly TerminalSnapshot type. */
interface MutableSnapshot extends TerminalSnapshot {
	status: TerminalStatus;
	outputVersion: number;
	placement: TerminalSnapshot["placement"];
	pid?: number;
	settledAt?: number;
	exitCode?: number;
	signal?: string;
	errorText?: string;
	ports: ListeningPort[];
}

interface Entry {
	snapshot: MutableSnapshot;
	/** Set in the same synchronous block that initiates the close, so a
	 * natural exit that already settled keeps its truthful status. */
	killSignaled: boolean;
	/** block_closed observed for this block. Set unconditionally by
	 * onBlockClosed (even post-settle) so open() fails as closed and teardown
	 * never re-closes an already-gone block. */
	closedObserved: boolean;
	/** A natural child exit was observed for this entry (exactly once). */
	naturalExitObserved: boolean;
	/** In-flight killEntry promise; concurrent kill callers share it so
	 * closeBlock is never double-called and no spurious errorText is stamped. */
	killPromise?: Promise<void>;
	settledPromise: Promise<void>;
	settledResolve: () => void;
}

export interface StartOptions {
	readonly command: string;
	readonly title: string;
	readonly cwd: string;
}

export interface KillResult {
	readonly id: string;
	readonly title: string;
	readonly status: TerminalStatus;
	/** True when the entry was still running when this kill began. */
	readonly wasRunning: boolean;
	/** True when this call initiated the termination AND the entry settled as
	 * killed (a natural exit that won the race reports killed: false). */
	readonly killed: boolean;
	/** Final exit rendering ("exit 0", "SIGTERM", ...) captured at settle time,
	 * so reports stay accurate even if the entry is pruned afterwards. */
	readonly exit: string;
}

/** Where bg_open may place the popped-out terminal relative to its anchor. */
export type OpenPosition = "below" | "right" | "left" | "above";

export interface OpenOptions {
	/** Split direction and side; default "below" (stacked under the anchor). */
	readonly position?: OpenPosition;
	/** The popped-out terminal's share of the split, strictly between 0 and 1
	 * (default 0.4). Rex's move_block ratio is the anchor's ("before") share,
	 * so below/right send 1 - ratio and above/left send ratio. */
	readonly ratio?: number;
	/** Focus the popped-out pane. Default false while detached; an
	 * already-placed block is focused unless focus is explicitly false. */
	readonly focus?: boolean;
}

export interface OpenResult {
	readonly id: string;
	readonly title: string;
	readonly blockId: string;
	/** True when the block was already placed in the session layout. */
	readonly alreadyOpen: boolean;
	/** The effective position (undefined when the block was already open). */
	readonly position?: OpenPosition;
	readonly focused: boolean;
}

export interface HideResult {
	readonly id: string;
	readonly title: string;
	readonly blockId: string;
	/** True when the block was already detached from the session layout. */
	readonly alreadyDetached: boolean;
}

export interface SendOptions {
	/** Raw text written to the terminal's PTY. */
	readonly text?: string;
	/** Key names for `rex send-key` (e.g. "ctrl+c", "up", "enter"). */
	readonly keys?: string[];
	/** Append an enter keypress. */
	readonly pressEnter?: boolean;
}

export interface SendResult {
	readonly id: string;
	readonly title: string;
	readonly bytesSent: number;
	readonly keysSent: string[];
}

// --- Read model ----------------------------------------------------------------

/** Synchronous bridge for the TUI. Snapshots are live objects; do not mutate. */
export interface TerminalReadModel {
	list(): ReadonlyArray<TerminalSnapshot>;
	get(id: string): TerminalSnapshot | undefined;
	size(): number;
	/** Any-change notification (widget, /ps list). */
	subscribe(listener: () => void): () => void;
	/** Per-terminal notification (/ps detail view). */
	subscribeTo(id: string, listener: () => void): () => void;
	/** Fire-and-forget kill (dashboard/detail `x`). Not marked consumed: the
	 * settle still flows back to the model as a follow-up message. */
	requestKill(id: string): void;
	/** Fire-and-forget pop-out/focus (dashboard/detail `o`). Places a detached
	 * terminal's Rex block below the anchor pane (40% of the split, keeping
	 * focus in `/ps` so `o`/`h`/`x` work in place); pressing `o` again on an
	 * already-placed terminal focuses it in Rex. */
	requestOpen(
		id: string,
		onDone?: (message: string, isError?: boolean) => void,
	): void;
	/** Fire-and-forget detach/hide (dashboard/detail `h`). Removes the
	 * terminal's Rex block from the window layout without stopping its
	 * process. */
	requestHide(
		id: string,
		onDone?: (message: string, isError?: boolean) => void,
	): void;
	/** Fire-and-forget best-effort refresh of a running entry's captured
	 * output and ports. Coalesced per id so overlapping UI ticks don't pile
	 * up Rex subprocesses. */
	requestRefresh(id: string): void;
	/**
	 * Register the settle hook. `consumed` is true when an active bg_kill is
	 * collecting the result (so it must not also be delivered as a follow-up).
	 */
	setOnSettled(
		hook: ((snap: TerminalSnapshot, consumed: boolean) => void) | undefined,
	): void;
}

// --- Timeouts ------------------------------------------------------------------

/** Race a promise against a timeout; resolves void either way. The timer is
 * cleared on the happy path so a no-op deadline cannot keep the event loop
 * alive past teardown. NOT unref'd — the timer is the bound guarantee the
 * promise resolves when `p` hangs (e.g. a wedged disposeAll). */
function withTimeoutVoid(p: Promise<unknown>, timeoutMs: number): Promise<void> {
	return new Promise<void>((resolve) => {
		const timer = setTimeout(() => resolve(), timeoutMs);
		p.then(
			() => {
				clearTimeout(timer);
				resolve();
			},
			() => {
				clearTimeout(timer);
				resolve();
			},
		);
	});
}

// --- Implementation --------------------------------------------------------------

export class TerminalManager {
	private readonly client: RexClient;
	private readonly target: RexTarget;
	private readonly entries = new Map<string, Entry>();
	private readonly byBlock = new Map<string, string>();
	/** Events for blocks whose entry is not registered yet (fast-exit race). */
	private readonly earlyEvents = new Map<string, RexEvent[]>();
	/** Small immutable tombstones preserve truthful kill reports if pruning
	 * races the tool boundary after an id was validated. */
	private readonly settledHistory = new Map<
		string,
		Pick<KillResult, "title" | "status" | "exit">
	>();
	/** ids with an in-flight kill() collecting the result (settle → consumed). */
	private readonly killInterest = new Map<string, number>();
	private readonly listeners = new Set<() => void>();
	private readonly idListeners = new Map<string, Set<() => void>>();
	private subscription: RexEventSubscription | undefined;
	/** ids with a coalesced requestRefresh in flight. */
	private readonly inFlightRefreshes = new Set<string>();
	private counter = 0;
	private reserved = 0;
	private disposed = false;
	/** In-flight start() calls; disposeAll awaits them so no Rex block is
	 * orphaned by a start racing shutdown. */
	private readonly activeStarts = new Set<Promise<void>>();
	private onSettled:
		| ((snap: TerminalSnapshot, consumed: boolean) => void)
		| undefined;

	readonly view: TerminalReadModel;

	constructor(client: RexClient, target: RexTarget) {
		this.client = client;
		this.target = target;
		const self = this;
		this.view = {
			list: () => [...self.entries.values()].map((entry) => entry.snapshot),
			get: (id) => self.entries.get(id)?.snapshot,
			size: () => self.entries.size,
			subscribe: (listener) => {
				self.listeners.add(listener);
				return () => self.listeners.delete(listener);
			},
			subscribeTo: (id, listener) => {
				let set = self.idListeners.get(id);
				if (!set) {
					set = new Set();
					self.idListeners.set(id, set);
				}
				set.add(listener);
				return () => {
					set!.delete(listener);
					if (set!.size === 0) self.idListeners.delete(id);
				};
			},
			requestKill: (id) => {
				const entry = self.entries.get(id);
				if (!entry || entry.snapshot.status !== "running") return;
				// UI-initiated kills are not "consumed": the killed result still
				// flows back to the model as a follow-up message (subagents
				// precedent).
				self.runCleanup(
					withTimeoutVoid(self.killEntry(entry), REX_OP_TIMEOUT_MS),
				);
			},
			requestOpen: (id, onDone) => {
				const entry = self.entries.get(id);
				if (!entry) {
					onDone?.(
						`Terminal ${id} is no longer tracked and cannot be opened in Rex.`,
						true,
					);
					return;
				}
				self.runCleanup(
					self
						.open(id, {
							position: "below",
							ratio: DEFAULT_OPEN_RATIO,
						})
						.then((result) => {
							onDone?.(
								result.alreadyOpen
									? `Focused ${id} in Rex`
									: `Popped open ${id} in Rex`,
							);
						})
						.catch((error: unknown) => {
							onDone?.(boundedError(error), true);
						}),
				);
			},
			requestHide: (id, onDone) => {
				const entry = self.entries.get(id);
				if (!entry) {
					onDone?.(
						`Terminal ${id} is no longer tracked and cannot be hidden in Rex.`,
						true,
					);
					return;
				}
				self.runCleanup(
					self
						.hide(id)
						.then((result) => {
							onDone?.(
								result.alreadyDetached
									? `${id} is already detached`
									: `Hid ${id} back to background`,
							);
						})
						.catch((error: unknown) => {
							onDone?.(boundedError(error), true);
						}),
				);
			},
			requestRefresh: (id) => {
				self.runCleanup(self.refreshEntryBestEffort(id));
			},
			setOnSettled: (hook) => {
				self.onSettled = hook;
			},
		};
		this.subscription = this.client.subscribeEvents(this.target, {
			// The stream may drop events while it is down; on reconnect, re-list
			// the session's blocks (a missing block was closed out-of-band) and
			// re-probe every tracked running entry's process state.
			onReconnect: async () => {
				let liveBlocks: Set<string> | undefined;
				try {
					const blocks = await self.client.listBlocks(self.target);
					liveBlocks = new Set(blocks.map((block) => block.blockId));
				} catch {
					// Best-effort: fall back to per-entry probes only.
				}
				for (const entry of [...self.entries.values()]) {
					if (entry.snapshot.status !== "running") continue;
					if (liveBlocks && !liveBlocks.has(entry.snapshot.blockId)) {
						self.onBlockClosed(entry);
						continue;
					}
					await self.refreshRunningEntry(entry).catch(() => {});
				}
				self.notify();
			},
		});
		this.subscription.on((event) => this.onEvent(event));
	}

	// --- Notification + cleanup plumbing ----------------------------------

	private notify(id?: string) {
		for (const listener of [...this.listeners]) {
			try {
				listener();
			} catch {
				// A failed widget/render listener must not corrupt lifecycle state.
			}
		}
		if (id) {
			for (const listener of this.idListeners.get(id) ?? []) {
				try {
					listener();
				} catch {
					// Same.
				}
			}
		}
	}

	/** Fire-and-forget a promise; self-removes from cleanupTasks on completion. */
	private readonly cleanupTasks = new Set<Promise<void>>();
	private runCleanup(p: Promise<unknown>): void {
		const tracked = p.then(() => {}, () => {}) as Promise<void>;
		this.cleanupTasks.add(tracked);
		tracked.finally(() => this.cleanupTasks.delete(tracked));
	}

	private awaitCleanup(): Promise<void> {
		return Promise.all([...this.cleanupTasks]).then(() => {});
	}

	// --- Event stream dispatch ---------------------------------------------

	/** Route one session event; untracked blockIds are buffered for the
	 * fast-exit race (start() still awaiting createDetachedBlock). */
	private onEvent(event: RexEvent) {
		const id = this.byBlock.get(event.blockId);
		if (id === undefined) {
			if (this.disposed) return;
			let buffer = this.earlyEvents.get(event.blockId);
			if (!buffer) {
				if (this.earlyEvents.size >= EARLY_BLOCKS_MAX) {
					// Drop the oldest buffered block to stay bounded.
					const oldest = this.earlyEvents.keys().next().value;
					if (oldest !== undefined) this.earlyEvents.delete(oldest);
				}
				buffer = [];
				this.earlyEvents.set(event.blockId, buffer);
			}
			buffer.push(event);
			if (buffer.length > EARLY_EVENTS_PER_BLOCK) buffer.shift();
			return;
		}
		const entry = this.entries.get(id);
		if (!entry) return;
		switch (event.type) {
			case "child_exited":
				this.onChildExited(entry, event.exitCode, event.error);
				break;
			case "process_changed":
				if (event.pid !== undefined) entry.snapshot.pid = event.pid;
				this.notify(entry.snapshot.id);
				break;
			case "ports_changed":
				entry.snapshot.ports = event.ports;
				this.notify(entry.snapshot.id);
				break;
			case "block_closed":
				this.onBlockClosed(entry);
				break;
		}
	}

	/** Natural exit observed: record the code, capture the final output, settle.
	 * Guarded against re-entry so a double delivery (event + probe) cannot
	 * schedule two capture+settle rounds for the same exit. */
	private onChildExited(entry: Entry, exitCode?: number, error?: string) {
		if (entry.naturalExitObserved || entry.snapshot.status !== "running") return;
		entry.naturalExitObserved = true;
		entry.snapshot.exitCode = exitCode;
		if (error) entry.snapshot.errorText ??= bounded(error);
		this.runCleanup(
			(async () => {
				await this.captureInto(entry);
				this.settle(entry);
			})(),
		);
	}

	/** The block was closed from the outside (user closed it in Rex): the
	 * process is gone, so the terminal settles as killed. closedObserved is set
	 * unconditionally (even for already-settled entries) so open() fails as
	 * closed and disposeAll/prune never re-close the block; a natural exit that
	 * is mid-settle (or already settled) keeps its truthful status. */
	private onBlockClosed(entry: Entry) {
		entry.closedObserved = true;
		if (
			entry.snapshot.status !== "running" ||
			entry.naturalExitObserved ||
			entry.killSignaled
		) {
			return;
		}
		this.runCleanup(
			(async () => {
				await this.captureInto(entry).catch(() => {});
				this.settle(entry);
			})(),
		);
	}

	// --- Rex helpers ---------------------------------------------------------

	/** Best-effort output capture: updates the snapshot's output view in place.
	 * A failed capture keeps the previous view (never throws). */
	private async captureInto(entry: Entry): Promise<void> {
		try {
			const text = await this.client.captureOutput(
				this.target,
				entry.snapshot.blockId,
			);
			if (text !== entry.snapshot.output.text) {
				entry.snapshot.output = {
					text,
					totalBytes: Buffer.byteLength(text, "utf8"),
				};
				entry.snapshot.outputVersion++;
			}
		} catch {
			// Keep the previous output view; Rex scrollback may already be gone.
		}
	}

	/** Probe process state for a running entry (reconnect reconciliation and
	 * the fast-exit check): updates pid, applies an already-recorded exit.
	 * Returns true when an already-recorded exit was applied. */
	private async refreshRunningEntry(entry: Entry): Promise<boolean> {
		if (entry.snapshot.status !== "running") return false;
		let proc: RexProcessInfo;
		try {
			proc = await this.client.getBlockProcess(this.target, entry.snapshot.blockId);
		} catch {
			return false;
		}
		if (entry.snapshot.status !== "running") return false;
		const pid = proc.foreground?.pid ?? proc.child?.pid;
		if (pid !== undefined) entry.snapshot.pid = pid;
		if (proc.lastExit) {
			this.onChildExited(entry, proc.lastExit.exit_code, proc.lastExit.error);
			return true;
		}
		return false;
	}

	private async refreshPorts(entry: Entry): Promise<void> {
		if (entry.snapshot.status !== "running") return;
		try {
			const info = await this.client.getBlockPorts(this.target, entry.snapshot.blockId);
			if (entry.snapshot.status !== "running") return;
			entry.snapshot.ports = info.ports.map((port) => ({
				port: port.port,
				address: port.address,
				protocol: port.protocol,
			}));
		} catch {
			// Best-effort; keep the previously observed ports.
		}
	}

	/** Best-effort refresh of one running entry's output + ports, coalesced
	 * per id: overlapping ticks (1s dashboard, 600ms detail, 2s dashboard
	 * ports) share a single in-flight capture instead of stacking Rex calls.
	 * Notifies the entry's listeners only when something actually changed. */
	private async refreshEntryBestEffort(id: string): Promise<void> {
		if (this.inFlightRefreshes.has(id)) return;
		this.inFlightRefreshes.add(id);
		try {
			const entry = this.entries.get(id);
			if (!entry || entry.snapshot.status !== "running") return;
			const prevText = entry.snapshot.output.text;
			const prevPorts = entry.snapshot.ports;
			await this.captureInto(entry);
			await this.refreshPorts(entry);
			const portsChanged =
				prevPorts.length !== entry.snapshot.ports.length ||
				prevPorts.some(
					(port, i) =>
						port.port !== entry.snapshot.ports[i]?.port ||
						port.address !== entry.snapshot.ports[i]?.address ||
						port.protocol !== entry.snapshot.ports[i]?.protocol,
				);
			if (entry.snapshot.output.text !== prevText || portsChanged) {
				this.notify(id);
			}
		} finally {
			this.inFlightRefreshes.delete(id);
		}
	}

	// --- Concurrency + kill interest --------------------------------------

	private runningCount(): number {
		return [...this.entries.values()].filter(
			(e) => e.snapshot.status === "running",
		).length;
	}

	private addKillInterest(ids: ReadonlyArray<string>) {
		for (const id of ids)
			this.killInterest.set(id, (this.killInterest.get(id) ?? 0) + 1);
	}

	private releaseKillInterest(ids: ReadonlyArray<string>) {
		for (const id of ids) {
			const count = (this.killInterest.get(id) ?? 1) - 1;
			if (count <= 0) this.killInterest.delete(id);
			else this.killInterest.set(id, count);
		}
	}

	// --- Settle ------------------------------------------------------------

	/** Single settle path — idempotent. `killSignaled` (or a close without a
	 * natural exit) decides killed vs done/failed; a natural exit keeps its
	 * truthful done/failed status even if block_closed arrives during capture. */
	private settle(entry: Entry) {
		const s = entry.snapshot;
		if (s.status !== "running") return;
		s.settledAt = Date.now();
		s.status =
			entry.killSignaled || (entry.closedObserved && !entry.naturalExitObserved)
				? "killed"
				: s.exitCode === 0
					? "done"
					: "failed";
		this.settledHistory.set(s.id, {
			title: s.title,
			status: s.status,
			exit: formatExit(s),
		});
		while (this.settledHistory.size > MAX_SETTLED_HISTORY) {
			const oldest = this.settledHistory.keys().next().value;
			if (oldest === undefined) break;
			this.settledHistory.delete(oldest);
		}
		// Resolving the settle promise can immediately resume kill waiters,
		// whose ensuring blocks release interest. Snapshot consumption first so
		// the settle hook observes the interest that existed when settlement
		// won.
		const consumed = (this.killInterest.get(s.id) ?? 0) > 0;
		entry.settledResolve();
		this.notify(s.id);
		try {
			// During teardown, don't queue results into a shutting-down session.
			if (!this.disposed) this.onSettled?.(s, consumed);
		} catch {
			// The parent session may be unavailable; settlement stays final.
		}
		this.pruneSettled();
	}

	// --- Pruning -----------------------------------------------------------

	private pruneSettled() {
		if (this.entries.size <= MAX_TRACKED) return;
		const candidates = [...this.entries.values()]
			.filter(
				(e) =>
					e.snapshot.status !== "running" &&
					!this.killInterest.has(e.snapshot.id),
			)
			.sort(
				(a, b) =>
					(a.snapshot.settledAt ?? a.snapshot.createdAt) -
					(b.snapshot.settledAt ?? b.snapshot.createdAt),
			);
		for (const entry of candidates) {
			if (this.entries.size <= MAX_TRACKED) break;
			this.entries.delete(entry.snapshot.id);
			this.byBlock.delete(entry.snapshot.blockId);
			// exit.on_completion: false keeps the block open after the command
			// exits; a pruned keep-open block would leak, so close it here.
			if (!entry.closedObserved) {
				this.runCleanup(
					withTimeoutVoid(
						this.client.closeBlock(this.target, entry.snapshot.blockId),
						REX_OP_TIMEOUT_MS,
					),
				);
			}
		}
	}

	// --- Kill ---------------------------------------------------------------

	/** Coalesce concurrent kill callers (bg_kill, /ps `x`, disposeAll) onto a
	 * single killEntry run: closeBlock is never double-called and no spurious
	 * failure errorText is stamped onto a cleanly killed entry. */
	private killEntry(entry: Entry): Promise<void> {
		if (entry.killPromise) return entry.killPromise;
		if (entry.snapshot.status !== "running") return Promise.resolve();
		entry.killPromise = this.killEntryRunning(entry);
		return entry.killPromise;
	}

	/** The ONE teardown path for a running entry: capture final output BEFORE
	 * closing the block (closing terminates the process and may drop the
	 * scrollback), then close, then settle deterministically. */
	private async killEntryRunning(entry: Entry): Promise<void> {
		if (entry.snapshot.status !== "running") return;
		// Natural-exit race probe: if the process already exited (last_exit
		// recorded) but the event has not been delivered, settle truthfully as
		// done/failed instead of claiming the kill.
		const naturalExit = await this.refreshRunningEntry(entry);
		if (naturalExit || entry.snapshot.status !== "running") {
			await withTimeoutVoid(entry.settledPromise, SETTLE_TIMEOUT_MS);
			return;
		}
		entry.killSignaled = true;
		await this.captureInto(entry);
		try {
			await this.client.closeBlock(this.target, entry.snapshot.blockId);
			// closeBlock resolved cleanly: the block (and its process) is gone.
			// The output was already captured above, so settle immediately —
			// waiting for a block_closed event here would stall teardown for
			// seconds an event that can never arrive (the subscription may even
			// already be closed during disposeAll).
			entry.closedObserved = true;
		} catch {
			entry.snapshot.errorText ??= bounded(
				"closeBlock failed during kill; the Rex block may still be open",
			);
		}
		this.settle(entry);
	}

	// --- Public API -------------------------------------------------------

	async start(options: StartOptions): Promise<TerminalSnapshot> {
		// Reserve synchronously (before any await) so parallel tool calls
		// cannot race past the cap.
		if (this.disposed) {
			throw new RexUnavailableError(
				"Background terminal manager is shutting down.",
			);
		}
		if (this.runningCount() + this.reserved >= MAX_RUNNING) {
			throw new ConcurrencyLimitError(
				`Max ${MAX_RUNNING} background terminals can run concurrently. Stop one with bg_kill before starting another.`,
			);
		}
		this.reserved++;
		// Track the in-flight start so disposeAll can wait for it (the rollback
		// below guarantees no block outlives the manager).
		const run: Promise<TerminalSnapshot> = this.startEntry(options).finally(() => {
			this.reserved--;
			this.activeStarts.delete(run);
			this.notify();
		});
		this.activeStarts.add(run);
		return run;
	}

	private async startEntry(options: StartOptions): Promise<TerminalSnapshot> {
		const id = `bt-${++this.counter}`;
		const created = await this.client.createDetachedBlock(this.target, {
			command: options.command,
			title: options.title,
			cwd: options.cwd,
		});

		let settledResolve!: () => void;
		const settledPromise = new Promise<void>((res) => {
			settledResolve = res;
		});
		const snapshot: MutableSnapshot = {
			id,
			command: options.command,
			title: options.title,
			cwd: options.cwd,
			blockId: created.blockId,
			placement: "detached",
			status: "running",
			createdAt: Date.now(),
			output: emptyOutput(),
			outputVersion: 0,
			ports: [],
		};
		const entry: Entry = {
			snapshot,
			killSignaled: false,
			closedObserved: false,
			naturalExitObserved: false,
			settledPromise,
			settledResolve,
		};

		// disposeAll may have swept the entries map while we were awaiting Rex;
		// an entry added after the sweep would never be torn down. Close the
		// block and fail instead (subagents precedent). The close is awaited so
		// disposeAll (which waits for in-flight starts) can never orphan it.
		if (this.disposed) {
			await withTimeoutVoid(
				this.client
					.closeBlock(this.target, created.blockId)
					.catch(() => {}),
				REX_OP_TIMEOUT_MS,
			);
			throw new RexUnavailableError(
				"Background terminal manager shut down while starting.",
			);
		}
		this.entries.set(id, entry);
		this.byBlock.set(created.blockId, id);
		this.notify(id);

		// Fast-exit race: replay events buffered while createDetachedBlock was
		// in flight, then probe the process state once — an instant exit must
		// never hang as running.
		const buffered = this.earlyEvents.get(created.blockId);
		this.earlyEvents.delete(created.blockId);
		let fastExited = false;
		if (buffered) {
			for (const event of buffered) {
				if (event.type === "child_exited" || event.type === "block_closed") {
					fastExited = true;
				}
				this.onEvent(event);
			}
		}
		const probeExited = await this.refreshRunningEntry(entry);
		if (probeExited || snapshot.status !== "running") fastExited = true;
		if (fastExited) {
			// Await the capture+settle the event handler scheduled so the
			// returned snapshot already reflects the final state.
			await withTimeoutVoid(entry.settledPromise, SETTLE_TIMEOUT_MS);
		}
		return snapshot as TerminalSnapshot;
	}

	async status(id: string): Promise<TerminalSnapshot> {
		const entry = this.requireEntry(id);
		if (entry.snapshot.status === "running") {
			// The block is still open — refresh output, process, and ports from
			// Rex. Every refresh is best-effort: a Rex hiccup must not fail a
			// status peek.
			await this.captureInto(entry);
			const exited = await this.refreshRunningEntry(entry);
			if (exited || entry.snapshot.status !== "running") {
				// The probe detected an exit and scheduled a capture+settle. Await
				// it so status() never returns a half-settled "running" snapshot
				// with exitCode already set (which would miss the follow-up).
				await withTimeoutVoid(entry.settledPromise, SETTLE_TIMEOUT_MS);
			} else {
				await this.refreshPorts(entry);
			}
		}
		return entry.snapshot as TerminalSnapshot;
	}

	/** Require a tracked entry; throws UnknownTerminalError listing known ids. */
	private requireEntry(id: string): Entry {
		const entry = this.entries.get(id);
		if (!entry) {
			const known = [...this.entries.keys()];
			throw new UnknownTerminalError(
				`Unknown terminal id "${id}". Known: ${known.join(", ") || "none"}.`,
			);
		}
		return entry;
	}

	/** Resolve which placed block the popped-out terminal should split beside:
	 * the configured anchor when it is actually placed, else the focused block
	 * of the active (or first) window, else the first placed block. Throws when
	 * no other block is placed anywhere in the session. */
	private async resolveAnchor(excludeBlockId: string): Promise<string> {
		// A failed inspection is NOT the same as "no visible pane": propagate it
		// (with context) instead of masking it as an anchor-resolution failure.
		let sessionView: RexSessionView;
		try {
			sessionView = await this.client.getSessionView(this.target);
		} catch (error) {
			throw new Error(
				`Failed to inspect Rex session view: ${boundedError(error)}`,
			);
		}
		const placedIds = new Set<string>();
		let firstPlaced: string | undefined;
		let focused: string | undefined;
		{
			for (const window of sessionView.windows) {
				for (const blockId of window.blockIds) {
					placedIds.add(blockId);
					// The block being popped out must never anchor against itself.
					if (blockId !== excludeBlockId) firstPlaced ??= blockId;
				}
				focused ??= window.focusedBlockId;
			}
			// Prefer the active window's focused block over an earlier window's.
			const active = sessionView.windows.find(
				(window) => window.windowId === sessionView.activeWindowId,
			);
			focused = active?.focusedBlockId ?? focused;
		}
		const anchor = this.target.anchorBlockId;
		if (anchor && anchor !== excludeBlockId && placedIds.has(anchor)) return anchor;
		if (focused && focused !== excludeBlockId) return focused;
		if (firstPlaced && firstPlaced !== excludeBlockId) return firstPlaced;
		throw new Error(
			`No placed block to anchor against: Rex session ${this.target.sessionId} has no visible window/pane to split beside. Open a Rex window first, then retry bg_open.`,
		);
	}

	/** Place the terminal's Rex block into the session layout (pop it open
	 * beside a placed anchor pane), or focus it when it is already placed. */
	async open(id: string, options?: OpenOptions): Promise<OpenResult> {
		const entry = this.requireEntry(id);
		const closedError = () =>
			new Error(
				`Terminal ${id} ("${entry.snapshot.title}") is closed and can no longer be opened in Rex.`,
			);
		if (entry.closedObserved) throw closedError();

		const position: OpenPosition = options?.position ?? "below";
		const paneRatio = options?.ratio ?? DEFAULT_OPEN_RATIO;
		if (!(paneRatio > 0 && paneRatio < 1)) {
			throw new Error(
				`ratio must be strictly between 0 and 1 (got ${options?.ratio}).`,
			);
		}

		// Verify actual current placement best-effort; a block missing from Rex
		// was closed out-of-band and can never be opened again.
		let placement = entry.snapshot.placement;
		let missing = false;
		try {
			const blocks = await this.client.listBlocks(this.target);
			const info = blocks.find((block) => block.blockId === entry.snapshot.blockId);
			if (info) placement = info.placement;
			else missing = true;
		} catch {
			// Rex hiccup: fall back to the snapshot's last known placement.
		}
		if (missing) {
			entry.closedObserved = true;
			throw closedError();
		}

		if (placement === "placed") {
			entry.snapshot.placement = "placed";
			const focused = options?.focus !== false;
			if (focused) {
				await this.client.focusBlock(this.target, entry.snapshot.blockId);
			}
			this.notify(id);
			return { id, title: entry.snapshot.title, blockId: entry.snapshot.blockId, alreadyOpen: true, focused };
		}

		const anchorBlockId = await this.resolveAnchor(entry.snapshot.blockId);
		const horizontal = position === "left" || position === "right";
		const after = position === "below" || position === "right";
		await this.client.moveBlock(this.target, {
			blockId: entry.snapshot.blockId,
			anchorBlockId,
			direction: horizontal ? "horizontal" : "vertical",
			side: after ? "after" : "before",
			// Rex's ratio is the anchor's ("before") share of the split.
			ratio: after ? 1 - paneRatio : paneRatio,
		});
		entry.snapshot.placement = "placed";
		const focused = options?.focus === true;
		if (focused) {
			await this.client.focusBlock(this.target, entry.snapshot.blockId);
		}
		this.notify(id);
		return { id, title: entry.snapshot.title, blockId: entry.snapshot.blockId, alreadyOpen: false, position, focused };
	}

	/** Detach a placed terminal block out of its Rex window without closing
	 * it: the process keeps running in the background and can be popped back
	 * open later with open(). */
	async hide(id: string): Promise<HideResult> {
		const entry = this.requireEntry(id);
		const closedError = () =>
			new Error(
				`Terminal ${id} ("${entry.snapshot.title}") is closed and can no longer be hidden in Rex.`,
			);
		if (entry.closedObserved) throw closedError();

		let placement = entry.snapshot.placement;
		let missing = false;
		try {
			const blocks = await this.client.listBlocks(this.target);
			const info = blocks.find((block) => block.blockId === entry.snapshot.blockId);
			if (info) placement = info.placement;
			else missing = true;
		} catch {
			// Rex hiccup: fall back to the snapshot's last known placement.
		}
		if (missing) {
			entry.closedObserved = true;
			throw closedError();
		}

		if (placement === "detached") {
			entry.snapshot.placement = "detached";
			this.notify(id);
			return {
				id,
				title: entry.snapshot.title,
				blockId: entry.snapshot.blockId,
				alreadyDetached: true,
			};
		}

		await this.client.detachBlock(this.target, entry.snapshot.blockId);
		entry.snapshot.placement = "detached";
		this.notify(id);
		return {
			id,
			title: entry.snapshot.title,
			blockId: entry.snapshot.blockId,
			alreadyDetached: false,
		};
	}

	/** Write text and/or send key presses to a running terminal's PTY. */
	async send(id: string, options: SendOptions): Promise<SendResult> {
		const entry = this.requireEntry(id);
		if (entry.snapshot.status !== "running" || entry.closedObserved) {
			throw new Error(
				`Terminal ${id} is ${entry.snapshot.status} and cannot receive input.`,
			);
		}
		const text = typeof options.text === "string" ? options.text : "";
		const keys = (options.keys ?? []).filter(
			(key) => typeof key === "string" && key.length > 0,
		);
		const allKeys = [...keys, ...(options.pressEnter ? ["enter"] : [])];
		if (text.length === 0 && allKeys.length === 0) {
			throw new Error(
				"Nothing to send: provide non-empty text, a non-empty keys array, or press_enter: true.",
			);
		}
		if (text.length > 0) {
			await this.client.writeBlock(this.target, entry.snapshot.blockId, text);
		}
		if (allKeys.length > 0) {
			await this.client.sendKeys(this.target, entry.snapshot.blockId, allKeys);
		}
		this.notify(id);
		return {
			id,
			title: entry.snapshot.title,
			bytesSent: text.length > 0 ? Buffer.byteLength(text, "utf8") : 0,
			keysSent: allKeys,
		};
	}

	/** Kill running terminals; resolves only after they have settled. */
	async kill(ids: ReadonlyArray<string>): Promise<ReadonlyArray<KillResult>> {
		const unique = [...new Set(ids)];
		const byId = new Map(
			unique
				.map((id) => this.entries.get(id))
				.filter((entry): entry is Entry => entry !== undefined)
				.map((entry) => [entry.snapshot.id, entry]),
		);
		// Validate all known first (UnknownTerminalError listing known ids).
		const unknown = unique.filter((id) => !byId.has(id));
		if (unknown.length > 0) {
			const known = [...this.entries.keys()];
			throw new UnknownTerminalError(
				`Unknown terminal id(s): ${unknown.join(", ")}. Known: ${known.join(", ") || "none"}.`,
			);
		}
		const running = [...byId.values()].filter(
			(entry) => entry.snapshot.status === "running",
		);
		const runningIds = running.map((entry) => entry.snapshot.id);
		// Mark consumed before signaling so this kill's settlements are not
		// ALSO queued as automatic follow-up messages to the model.
		this.addKillInterest(runningIds);
		try {
			await Promise.all(running.map((entry) => this.killEntry(entry)));
			// Capture the report BEFORE the ensuring below releases interest and
			// prunes — a just-settled entry must not vanish out from under it.
			return unique.map((id): KillResult => {
				const snapshot = byId.get(id)?.snapshot;
				const history = this.settledHistory.get(id);
				const status = snapshot?.status ?? history?.status ?? "killed";
				const wasRunning = runningIds.includes(id);
				return {
					id,
					title: snapshot?.title ?? history?.title ?? "?",
					status,
					wasRunning,
					// A natural exit can win the race with our close; report what
					// actually happened rather than claiming the kill did it.
					killed: wasRunning && status === "killed",
					exit: snapshot
						? formatExit(snapshot)
						: (history?.exit ?? "unknown"),
				};
			});
		} finally {
			this.releaseKillInterest(runningIds);
			this.pruneSettled();
		}
	}

	list(): TerminalSnapshot[] {
		return [...this.entries.values()].map((e) => e.snapshot);
	}

	async disposeAll(): Promise<void> {
		this.disposed = true;
		// Let in-flight start() calls finish first: each either rolls its block
		// back (this.disposed) or registers an entry that the sweep below tears
		// down — no Rex block is orphaned either way.
		await withTimeoutVoid(
			Promise.all([...this.activeStarts]),
			REX_OP_TIMEOUT_MS,
		);
		if (this.subscription) {
			const subscription = this.subscription;
			this.subscription = undefined;
			await withTimeoutVoid(subscription.close(), REX_OP_TIMEOUT_MS);
		}
		const all = [...this.entries.values()];
		this.entries.clear();
		this.byBlock.clear();
		await Promise.all(
			all.map((entry) =>
				entry.snapshot.status === "running"
					? withTimeoutVoid(this.killEntry(entry), REX_OP_TIMEOUT_MS)
					: // Settled entries keep their block open (exit.on_completion:
						// false) — close it so teardown doesn't leak blocks, unless
						// the block was already observed closed.
						entry.closedObserved
						? Promise.resolve()
						: withTimeoutVoid(
								this.client
									.closeBlock(this.target, entry.snapshot.blockId)
									.catch(() => {}),
								REX_OP_TIMEOUT_MS,
							),
			),
		);
		await withTimeoutVoid(this.awaitCleanup(), REX_OP_TIMEOUT_MS);
		this.notify();
	}
}
