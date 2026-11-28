/**
 * Domain model for background terminals.
 *
 * A "terminal" is one long-running shell process hosted in a detached Rex
 * terminal block (`session.new_block` with
 * flavor `com.superlogical.terminal.shell`). Rex owns the PTY and the
 * scrollback; the manager tracks the block, mirrors its process/port state,
 * and settles the terminal exactly once into a final state.
 */

export type TerminalStatus = "running" | "done" | "failed" | "killed";
// "done"   = exited with code 0
// "failed" = exited non-zero, or a spawn-level runtime error after start
// "killed" = terminated by bg_kill, the /ps UI, session teardown, or a manual
//            close of the Rex block

/** Read-only view over the terminal's merged PTY output (single stream). */
export interface OutputView {
	/** Decoded output text as captured from Rex. */
	readonly text: string;
	/** Total bytes of the captured text (UTF-8). */
	readonly totalBytes: number;
}

/** One TCP/UDP port a terminal's process tree is listening on. */
export interface ListeningPort {
	readonly port: number;
	readonly address: string;
	readonly protocol: string;
}

/** Where the terminal's Rex block lives in the session layout. */
export type BlockPlacement = "detached" | "placed";

export interface TerminalSnapshot {
	readonly id: string;
	/** Exactly the command line the model asked to run. */
	readonly command: string;
	/** Short model-provided name, shown in listings and the UI. */
	readonly title: string;
	/** Resolved absolute cwd the process runs in. */
	readonly cwd: string;
	/** Rex block hosting the terminal's shell process. */
	readonly blockId: string;
	/** "detached" until the block is placed into the session layout (Slice 2). */
	readonly placement: BlockPlacement;
	/** Undefined only if the shell never got a pid assigned. */
	readonly pid?: number;
	readonly status: TerminalStatus;
	/** Date.now() at spawn. */
	readonly createdAt: number;
	/** Date.now() at settle (exit/kill). */
	readonly settledAt?: number;
	/** Set when the process exited via exit code (exactly one of exitCode/signal). */
	readonly exitCode?: number;
	/** Set when the process was terminated by a signal, e.g. "SIGTERM". */
	readonly signal?: string;
	/** Spawn error / kill-escalation notes, bounded. */
	readonly errorText?: string;
	/** Merged PTY output captured from Rex. */
	readonly output: OutputView;
	/** Bumped whenever a capture replaces output.text; lets render caches
	 * invalidate even when totalBytes happens to stay equal. */
	readonly outputVersion: number;
	/** Ports currently listening in the terminal's process tree. */
	readonly ports: ReadonlyArray<ListeningPort>;
}

export function formatElapsed(snap: TerminalSnapshot) {
	const end = snap.settledAt ?? Date.now();
	const totalSeconds = Math.max(0, Math.round((end - snap.createdAt) / 1000));
	const minutes = Math.floor(totalSeconds / 60);
	const seconds = totalSeconds % 60;
	return minutes > 0
		? `${minutes}m${seconds.toString().padStart(2, "0")}s`
		: `${seconds}s`;
}

/** "exit 0", "exit 137", "SIGTERM", "signal", or "running". */
export function formatExit(snap: TerminalSnapshot) {
	if (snap.status === "running") return "running";
	if (snap.signal) return snap.signal;
	if (snap.exitCode !== undefined) {
		// Rex reports exit_code: -1 (error like "signal: interrupt") when the
		// process was terminated by a signal; render the signal, not "exit -1".
		if (snap.exitCode < 0) {
			const error = (snap.errorText ?? "")
				.trim()
				.replace(/\s+/g, " ")
				.slice(0, 40);
			return /^signal:/i.test(error) ? error : "signal";
		}
		return `exit ${snap.exitCode}`;
	}
	return snap.status;
}

// --- Errors -------------------------------------------------------------------

/** Rex (the `rex` CLI or its server) is not installed or not reachable. */
export class RexUnavailableError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "RexUnavailableError";
	}
}

export class ConcurrencyLimitError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ConcurrencyLimitError";
	}
}

export class UnknownTerminalError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "UnknownTerminalError";
	}
}
