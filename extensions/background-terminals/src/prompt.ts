/** All model-facing strings for the background-terminals tools. */

import {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	formatSize,
	truncateTail,
} from "@earendil-works/pi-coding-agent";
import { formatElapsed, formatExit, type TerminalSnapshot } from "./domain.ts";
import {
	MAX_RUNNING,
	type HideResult,
	type KillResult,
	type OpenResult,
	type SendResult,
} from "./manager.ts";

/** bg_status output tail. */
export const STATUS_OUTPUT_MAX = 16 * 1024;
/** Completion follow-up output tail. Keep this concise; /ps has the detailed view. */
export const RESULT_OUTPUT_MAX = 8 * 1024;
const STATUS_OUTPUT_MAX_LINES = 400;
const RESULT_OUTPUT_MAX_LINES = 40;

export const BG_START_TOOL_DESCRIPTION =
	"Start a long-running shell command as a background terminal hosted in a detached Rex terminal block (runs sh -c in a real PTY). " +
	"Fire-and-forget: this returns immediately with an id, and you get a message with the final output when the process exits. " +
	"The terminal starts detached (invisible); pop it into the layout with bg_open or write to its stdin with bg_send. " +
	`Terminals are session-scoped: they are stopped when the session ends or reloads. Output shown to you is tail-truncated (${formatSize(STATUS_OUTPUT_MAX)}); the full scrollback lives in the /ps viewer. ` +
	`Max ${MAX_RUNNING} background terminals can run at once.`;

export const BG_START_PROMPT_SNIPPET =
	"Run a long-lived shell command in the background (dev servers, builds, watchers); output is captured and you're notified on exit";

export const BG_START_PROMPT_GUIDELINES = [
	"Use bg_start for commands expected to run long or indefinitely (servers, watch modes, long builds); use the regular bash tool for quick commands.",
	"bg_start terminals start detached with no visible pane: use bg_open to pop one into the layout, bg_hide to tuck it back into the background without stopping it, and bg_send to drive interactive prompts or send keystrokes.",
	"After bg_start, keep working; the exit result arrives automatically. Use bg_status only when you need current output before continuing.",
];

export const BG_START_PARAMETER_DESCRIPTIONS = {
	command:
		"Shell command line to run in the background (executed via sh -c in a real PTY). Use bg_send to drive interactive prompts and bg_open to watch it live.",
	title: "Short human-readable name shown in listings and the UI",
	workingDir: "Working directory (default: current working directory)",
};

export const BG_STATUS_TOOL_DESCRIPTION =
	"Peek at a background terminal's status and current output (tail-truncated) without blocking. If the terminal already exited, this returns its final state.";

export const BG_STATUS_PARAMETER_DESCRIPTIONS = {
	id: 'Terminal id, e.g. "bt-1"',
};

export const BG_LIST_TOOL_DESCRIPTION =
	"List all background terminals (running and settled) with pid, elapsed time, exit status, and output sizes.";

export const BG_KILL_TOOL_DESCRIPTION =
	"Stop one or more running background terminals by closing their Rex terminal block(s) (terminating their processes) after capturing the final output. Returns each terminal's final state; already-settled ids are reported as such.";

export const BG_KILL_PARAMETER_DESCRIPTIONS = {
	ids: 'Terminal ids to stop, e.g. ["bt-1"]',
};

export const BG_OPEN_TOOL_DESCRIPTION =
	"Pop a background terminal's detached Rex block into the session layout, splitting beside an anchor pane (default: below the active pane, terminal gets 40% of the split). " +
	"Calling it on an already-placed terminal brings it into view (focus) instead of moving it.";

export const BG_OPEN_PARAMETER_DESCRIPTIONS = {
	id: 'Terminal id, e.g. "bt-1"',
	position:
		'Where to place the terminal relative to its anchor pane: "below" (default), "above", "right", or "left"',
	ratio:
		"Share of the split given to the terminal (0.1–0.9, default 0.4); the anchor pane keeps the rest",
	focus:
		"Focus the terminal's pane after placing it (default false for a fresh pop-out; an already-placed terminal is focused unless this is explicitly false)",
};

export const BG_HIDE_TOOL_DESCRIPTION =
	"Detach a popped-out background terminal back out of the Rex window layout without stopping its process. The terminal keeps running in the background and can be reopened anytime with bg_open or /ps.";

export const BG_HIDE_PARAMETER_DESCRIPTIONS = {
	id: 'Terminal id, e.g. "bt-1"',
};

export const BG_SEND_TOOL_DESCRIPTION =
	"Write text and/or send key presses to a running background terminal's stdin (real PTY). Use it to answer interactive prompts, send control keys (e.g. ctrl+c), or drive the process. Read the response with bg_status.";

export const BG_SEND_PARAMETER_DESCRIPTIONS = {
	id: 'Terminal id, e.g. "bt-1"',
	text: 'Text to write to the terminal (e.g. "yes" plus press_enter, or a shell command)',
	keys: 'Key names to press, e.g. ["ctrl+c"] or ["up", "enter"]',
	press_enter: "Append an enter keypress after writing (default false)",
};

export function buildOpenResult(result: OpenResult) {
	if (result.alreadyOpen) {
		return result.focused
			? `Terminal ${result.id} "${result.title}" is already open in Rex; focused it.`
			: `Terminal ${result.id} "${result.title}" is already open in Rex.`;
	}
	return (
		`Opened background terminal ${result.id} "${result.title}" in Rex (${result.position} its anchor pane${result.focused ? ", focused" : ""}). ` +
		`Use bg_hide(id: "${result.id}") to tuck it back into the background without stopping it, bg_send to write to it, or bg_status(id: "${result.id}") to peek at its output.`
	);
}

export function buildHideResult(result: HideResult) {
	if (result.alreadyDetached) {
		return `Terminal ${result.id} "${result.title}" is already detached in the background.`;
	}
	return `Hid background terminal ${result.id} "${result.title}" back into the background (still running; use bg_open(id: "${result.id}") or /ps to show it again).`;
}

export function buildSendResult(result: SendResult) {
	const parts: string[] = [];
	if (result.bytesSent > 0) parts.push(`${result.bytesSent} byte(s) of text`);
	if (result.keysSent.length > 0) parts.push(`keys ${result.keysSent.join(" ")}`);
	return `Sent ${parts.join(" + ")} to ${result.id} "${result.title}". Use bg_status(id: "${result.id}") to read its output.`;
}

export function buildStartResult(snap: TerminalSnapshot) {
	return (
		`Started background terminal ${snap.id} "${snap.title}" (pid ${snap.pid ?? "?"}, ${snap.cwd}).\n` +
		`It runs in a real PTY in the background, detached from the layout. You'll get a message when it exits; ` +
		`use bg_open(id: "${snap.id}") to pop it open, bg_send to write to it, bg_status to peek, bg_kill to stop it, bg_list to see all.`
	);
}

/** One metadata line: `bt-1 [running] "dev server" (pid 12345, 3m12s, exit -, open, /path, output 4 kB)`. */
export function describeTerminal(snap: TerminalSnapshot) {
	const details = [
		`pid ${snap.pid ?? "?"}`,
		formatElapsed(snap),
		snap.status === "running" ? "exit -" : formatExit(snap),
		snap.placement === "placed" ? "open" : "detached",
		snap.cwd,
		`output ${formatSize(snap.output.totalBytes)}`,
	];
	if (snap.ports.length > 0) {
		details.push(`ports ${snap.ports.map((p) => p.port).join(", ")}`);
	}
	return `${snap.id} [${snap.status}] "${snap.title}" (${details.join(", ")})`;
}

/** Tail-truncated output section with a pointer at the full view. */
function outputSection(
	label: string,
	view: TerminalSnapshot["output"],
	maxBytes: number,
	maxLines: number,
) {
	if (view.totalBytes === 0) return `${label}: (empty)`;
	const truncation = truncateTail(view.text, {
		maxBytes: Math.min(maxBytes, DEFAULT_MAX_BYTES),
		maxLines: Math.min(maxLines, DEFAULT_MAX_LINES),
	});
	let text = `${label}:\n${truncation.content}`;
	if (truncation.truncated) {
		text += `\n[${label} truncated: showing last ${formatSize(truncation.outputBytes)} of ${formatSize(view.totalBytes)}. Full output in the /ps viewer]`;
	}
	return text;
}

export function buildStatusResult(snap: TerminalSnapshot) {
	let text = describeTerminal(snap);
	if (snap.errorText) text += `\nError: ${snap.errorText}`;
	text += `\n\n${outputSection("output", snap.output, STATUS_OUTPUT_MAX, STATUS_OUTPUT_MAX_LINES)}`;
	return text;
}

/** The async completion follow-up injected into the model's context. */
export function buildTerminalResultMessage(snap: TerminalSnapshot) {
	const how =
		snap.status === "killed" ? "was killed" : `exited (${formatExit(snap)})`;
	let text = `Background terminal ${snap.id} "${snap.title}" ${how} after ${formatElapsed(snap)}.`;
	if (snap.errorText) text += `\nError: ${snap.errorText}`;
	text += `\n\n${outputSection("output", snap.output, RESULT_OUTPUT_MAX, RESULT_OUTPUT_MAX_LINES)}`;
	return text;
}

export function buildKillReport(results: ReadonlyArray<KillResult>) {
	return results
		.map((entry) => {
			if (entry.killed) {
				return `Killed ${entry.id} "${entry.title}" (${entry.exit}).`;
			}
			if (entry.wasRunning) {
				// The natural exit won the race with the kill signal.
				return `${entry.id} "${entry.title}" exited on its own before the kill landed (${entry.exit}).`;
			}
			return `${entry.id} "${entry.title}" was already ${entry.status} (${entry.exit}).`;
		})
		.join("\n");
}
