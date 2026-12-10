/**
 * Background terminals — start long-running shell processes the model can
 * inspect and stop. Each terminal is hosted in a detached Rex terminal block
 * (requires the `rex` CLI and its server); Rex owns the PTY and scrollback.
 *
 * Tools (for the LLM):
 * - bg_start: fire-and-forget spawn (command, title, working_dir). Max 8
 *   running at once. The model is notified exactly once when a process exits.
 * - bg_status: peek at one terminal's status + tail-truncated output.
 * - bg_list: list all tracked terminals (running and settled).
 * - bg_kill: stop the terminal's Rex block; returns final state.
 *
 * While ≥1 process runs, a one-line widget above the editor shows
 * "N background terminal(s) running • /ps to view". `/ps` opens a full-screen
 * overlay (list → read-only detail with the merged output stream).
 *
 * The manager is constructed lazily on the first bg_* tool call or /ps (NOT
 * in session_start — merely starting pi, e.g. a short-lived headless
 * `pi --mode rpc` probe, must never create a Rex session) after a Rex
 * availability check (single-flight promise): when Rex is unavailable the
 * user is warned once and tool calls fail with a clear error instead.
 * session_shutdown aborts the in-flight check so no `rex new pi-bg` is spawned
 * after shutdown has begun.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type {
	ExtensionAPI,
	ExtensionContext,
	ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import { getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import { Markdown, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { formatExit, type TerminalSnapshot } from "./src/domain.ts";
import { TerminalManager } from "./src/manager.ts";
import {
	BG_HIDE_PARAMETER_DESCRIPTIONS,
	BG_HIDE_TOOL_DESCRIPTION,
	BG_KILL_PARAMETER_DESCRIPTIONS,
	BG_KILL_TOOL_DESCRIPTION,
	BG_LIST_TOOL_DESCRIPTION,
	BG_OPEN_PARAMETER_DESCRIPTIONS,
	BG_OPEN_TOOL_DESCRIPTION,
	BG_SEND_PARAMETER_DESCRIPTIONS,
	BG_SEND_TOOL_DESCRIPTION,
	BG_START_PARAMETER_DESCRIPTIONS,
	BG_START_PROMPT_GUIDELINES,
	BG_START_PROMPT_SNIPPET,
	BG_START_TOOL_DESCRIPTION,
	BG_STATUS_PARAMETER_DESCRIPTIONS,
	BG_STATUS_TOOL_DESCRIPTION,
	buildHideResult,
	buildKillReport,
	buildOpenResult,
	buildSendResult,
	buildStartResult,
	buildStatusResult,
	buildTerminalResultMessage,
	describeTerminal,
} from "./src/prompt.ts";
import { createDeferredResultDelivery } from "./src/result-delivery.ts";
import {
	checkRexAvailable,
	createCliRexClient,
	type RexAvailabilityResult,
	type RexClient,
} from "./src/rex-client.ts";
import { sanitizeText } from "./src/ui/output-view.ts";
import { openTerminalPicker } from "./src/ui/ps.ts";

const REX_UNAVAILABLE_ERROR =
	"Background terminals require Rex: the `rex` CLI is not installed or its server is unreachable. Install/start Rex and retry.";

const WIDGET_KEY = "background-terminals";

/** Seam for tests: swap the Rex availability check and client construction.
 * All hooks are registered the same way either way. */
export interface BackgroundTerminalsDeps {
	checkRexAvailable?: (signal?: AbortSignal) => Promise<RexAvailabilityResult>;
	createRexClient?: () => RexClient;
}

export function createBackgroundTerminalsExtension(
	deps: BackgroundTerminalsDeps = {},
): (pi: ExtensionAPI) => void {
	const checkAvailability = deps.checkRexAvailable ?? checkRexAvailable;
	const createClient = deps.createRexClient ?? createCliRexClient;
	return function backgroundTerminals(pi: ExtensionAPI) {
		let manager: TerminalManager | undefined;
		let sessionContext: ExtensionContext | undefined;
		let ui: ExtensionUIContext | undefined;
		let unsubStatus: (() => void) | undefined;
		const resultDelivery = createDeferredResultDelivery<TerminalSnapshot>();

		/** One-line widget directly above the editor, only while ≥1 is running.
		 * Called on every manager notification (including per-output-chunk), so it
		 * only touches setWidget when the running count actually changes —
		 * replacing the widget factory hundreds of times a second would churn
		 * component creation for no visible difference. */
		let widgetRunning = 0;
		const updateWidget = (mgr: TerminalManager) => {
			if (!ui) return;
			try {
				const running = mgr.view
					.list()
					.filter((snap) => snap.status === "running").length;
				if (running === widgetRunning) return;
				widgetRunning = running;
				if (running === 0) {
					ui.setWidget(WIDGET_KEY, undefined);
					return;
				}
				ui.setWidget(WIDGET_KEY, (_tui, theme) => {
					const line =
						theme.fg("warning", "■ ") +
						theme.fg(
							"text",
							`${running} background terminal${running === 1 ? "" : "s"} running`,
						) +
						theme.fg("dim", " • ") +
						theme.fg("accent", "/ps") +
						theme.fg("dim", " to view");
					return { render: () => [line], invalidate: () => {} };
				});
			} catch {
				// UI may be unavailable (print/RPC modes or teardown).
			}
		};

		const deliverResult = (snap: TerminalSnapshot) => {
			try {
				pi.sendMessage(
					{
						customType: "background-terminal-result",
						content: buildTerminalResultMessage(snap),
						display: true,
						details: {
							id: snap.id,
							title: snap.title,
							status: snap.status,
							exitCode: snap.exitCode,
							signal: snap.signal,
							exit: formatExit(snap),
						},
					},
					// followUp: queued until the agent has no more tool calls — never
					// interrupts a mid-turn stream. triggerTurn: wakes the model
					// immediately iff idle; if busy, the queued follow-up is delivered
					// when the current run settles. Either way exactly one delivery.
					{ deliverAs: "followUp", triggerTurn: true },
				);
				return true;
			} catch (error) {
				// Session may be shutting down, but retain the snapshot so any later
				// agent-settled flush can retry instead of silently dropping it.
				console.error("background-terminals: failed to deliver result", error);
				return false;
			}
		};

		const flushResults = () => {
			for (const snap of resultDelivery.drain()) {
				if (!deliverResult(snap)) resultDelivery.defer(snap);
			}
		};

		const onSettled = (snap: TerminalSnapshot, consumed: boolean) => {
			if (consumed) {
				// An in-flight bg_kill is returning this settlement itself.
				resultDelivery.consume([snap.id]);
				return;
			}
			// Defer a deep-enough copy: the live snapshot's output view keeps
			// mutating (late captures) after settle.
			resultDelivery.defer({
				...snap,
				output: { ...snap.output },
				ports: [...snap.ports],
			});
			if (sessionContext?.isIdle()) flushResults();
		};

		// Construct the manager lazily on the first bg_* tool / /ps call — never
		// in session_start and never in the factory (pi docs warn: do not
		// spawn/start background resources in the factory). Starting pi alone
		// (especially short-lived headless/RPC sessions launched outside Rex)
		// must not touch Rex state: the availability check resolves (or creates)
		// a `pi-bg` session when `rex whoami` has no session_id, so running it
		// eagerly makes every pi probe spawn a duplicate Rex session. The check
		// is a fast local CLI call (~20ms) run once via a single-flight promise;
		// tool calls that race the init await the same promise. When Rex is
		// unavailable the user is warned once, the single-flight promise is
		// cleared so later tool / /ps calls re-check availability, and every
		// bg_* tool fails with a clear error. The session-scoped AbortController
		// is aborted by session_shutdown so an in-flight check is killed and no
		// `rex new pi-bg` runs after shutdown has begun.
		let initPromise: Promise<void> | undefined;
		let shuttingDown = false;
		let warnedUnavailable = false;
		let sessionAbort = new AbortController();
		const ensureInitialized = async (): Promise<TerminalManager | undefined> => {
			if (shuttingDown) return undefined;
			if (!initPromise) {
				initPromise = (async () => {
					const availability = await checkAvailability(sessionAbort.signal);
					if (shuttingDown) {
						// Shutdown began while the check was in flight (the abort made
						// it resolve not-ok): do not warn, do not build a manager.
						initPromise = undefined;
						return;
					}
					if (!availability.ok) {
						// Warn once per session; later calls retry the check.
						if (!warnedUnavailable) {
							warnedUnavailable = true;
							try {
								ui?.notify(
									`Background terminals require Rex (${availability.reason}). Background-terminal tools are disabled until Rex is running.`,
									"warning",
								);
							} catch {
								// UI may be unavailable (print/RPC modes).
							}
						}
						// Uncache the failed init so a later call re-checks Rex.
						initPromise = undefined;
						return;
					}
					manager ??= new TerminalManager(createClient(), availability.target);
					if (shuttingDown) {
						// Init lost the race with session_shutdown: dispose immediately
						// and never wire subscriptions or the widget.
						const orphan = manager;
						manager = undefined;
						void orphan.disposeAll().catch(() => {});
						return;
					}
					manager.view.setOnSettled(onSettled);
					unsubStatus?.();
					unsubStatus = manager.view.subscribe(() => updateWidget(manager!));
					updateWidget(manager);
				})();
			}
			const pending = initPromise;
			await pending.catch(() => {});
			return shuttingDown ? undefined : manager;
		};

		pi.on("session_start", (_event, ctx) => {
			sessionContext = ctx;
			if (ctx.hasUI) ui = ctx.ui;
			shuttingDown = false;
			warnedUnavailable = false;
			sessionAbort = new AbortController();
			// Deliberately NO ensureInitialized() here: merely starting pi —
			// in any mode, but especially headless/RPC sessions launched outside
			// Rex — must not create a `pi-bg` Rex session. Init happens lazily
			// on the first bg_* tool call or /ps, in UI and non-UI sessions
			// alike: no Rex session exists until a bg_* tool or /ps is used.
		});

		// Drain deferred results when the agent settles: together with the
		// isIdle() fast path above and the Map-keyed delivery (drain clears),
		// double delivery is structurally impossible — whoever drains first wins.
		// agent_settled fires once after retries/compaction fully settle (pi >=0.83);
		// runtime-verified available in 0.84.1 (the installed npm type defs lag at 0.80.2
		// and omit it, but jiti loads without type-checking and the 0.84.1 binary emits it).
		// Also hook agent_end as a belt-and-suspenders fallback: flushResults is idempotent
		// (drain clears the map), so a double-fire is a harmless no-op.
		pi.on("agent_settled", flushResults);
		pi.on("agent_end", flushResults);

		// /new, /resume, /fork, /reload, and quit all emit session_shutdown for
		// the old extension instance. Terminal blocks never survive a session
		// transition: disposeAll stops the event stream and closes every open Rex
		// block, each close bounded so a wedged Rex call cannot hang shutdown.
		pi.on("session_shutdown", async () => {
			sessionContext = undefined;
			// NEVER initialize during shutdown: an availability check here could
			// create a manager nobody disposes. Abort the in-flight check first
			// (kills any running `rex` child, and resolveFallbackSession will not
			// spawn `rex new pi-bg` after the abort), then capture the pending
			// init, stop new ones, and dispose whatever exists (including a
			// manager an in-flight init creates while we wait — ensureInitialized
			// checks shuttingDown).
			shuttingDown = true;
			sessionAbort.abort();
			resultDelivery.clear();
			const pending = initPromise;
			initPromise = undefined;
			await pending?.catch(() => {});
			unsubStatus?.();
			unsubStatus = undefined;
			try {
				ui?.setWidget(WIDGET_KEY, undefined);
			} catch {
				// UI may already be gone.
			}
			widgetRunning = 0;
			ui = undefined;
			const m = manager;
			manager = undefined;
			await m?.disposeAll();
		});

		// --- Tools -------------------------------------------------------------

		pi.registerTool({
			name: "bg_start",
			label: "Start Background Terminal",
			description: BG_START_TOOL_DESCRIPTION,
			promptSnippet: BG_START_PROMPT_SNIPPET,
			promptGuidelines: BG_START_PROMPT_GUIDELINES,
			parameters: Type.Object({
				command: Type.String({
					description: BG_START_PARAMETER_DESCRIPTIONS.command,
				}),
				title: Type.String({
					description: BG_START_PARAMETER_DESCRIPTIONS.title,
				}),
				working_dir: Type.Optional(
					Type.String({
						description: BG_START_PARAMETER_DESCRIPTIONS.workingDir,
					}),
				),
			}),
			async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
				const mgr = await ensureInitialized();
				if (!mgr) throw new Error(REX_UNAVAILABLE_ERROR);

				const command = params.command.trim();
				if (!command) throw new Error("command must not be empty.");

				const cwd = path.resolve(ctx.cwd, params.working_dir ?? ".");
				if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
					throw new Error(`working_dir is not a directory: ${cwd}`);
				}

				// Sanitize ANSI/control sequences first, then collapse whitespace (a
				// newline inside a one-line UI row desyncs the TUI renderer) before
				// bounding the length.
				const title =
					sanitizeText(params.title)
						.replace(/\s+/g, " ")
						.trim()
						.slice(0, 80) || "terminal";
				const snap = await mgr.start({ command, title, cwd });

				return {
					content: [{ type: "text", text: buildStartResult(snap) }],
					details: { id: snap.id, title: snap.title, cwd, pid: snap.pid },
				};
			},
		});

		pi.registerTool({
			name: "bg_status",
			label: "Check Background Terminal",
			description: BG_STATUS_TOOL_DESCRIPTION,
			parameters: Type.Object({
				id: Type.String({ description: BG_STATUS_PARAMETER_DESCRIPTIONS.id }),
			}),
			async execute(_toolCallId, params) {
				const mgr = await ensureInitialized();
				if (!mgr) throw new Error(REX_UNAVAILABLE_ERROR);
				// mgr.status() refreshes live output/process/ports from Rex and awaits
				// settlement when the probe detects an exit (throws UnknownTerminalError
				// listing known ids).
				const snap = await mgr.status(params.id);

				// This status is returning the settlement itself; a pending automatic
				// follow-up for the same settle would be a duplicate.
				if (snap.status !== "running") resultDelivery.consume([snap.id]);

				return {
					content: [{ type: "text", text: buildStatusResult(snap) }],
					details: {
						id: snap.id,
						status: snap.status,
						pid: snap.pid,
						exitCode: snap.exitCode,
						signal: snap.signal,
					},
				};
			},
		});

		pi.registerTool({
			name: "bg_list",
			label: "List Background Terminals",
			description: BG_LIST_TOOL_DESCRIPTION,
			parameters: Type.Object({}),
			async execute() {
				const mgr = await ensureInitialized();
				if (!mgr) throw new Error(REX_UNAVAILABLE_ERROR);
				const terminals = mgr.view.list();
				const text =
					terminals.length === 0
						? "No background terminals."
						: terminals.map((snap) => describeTerminal(snap)).join("\n");
				return {
					content: [{ type: "text", text }],
					details: {
						terminals: terminals.map((snap) => ({
							id: snap.id,
							title: snap.title,
							status: snap.status,
							pid: snap.pid,
						})),
					},
				};
			},
		});

		pi.registerTool({
			name: "bg_kill",
			label: "Kill Background Terminals",
			description: BG_KILL_TOOL_DESCRIPTION,
			parameters: Type.Object({
				ids: Type.Array(Type.String(), {
					description: BG_KILL_PARAMETER_DESCRIPTIONS.ids,
				}),
			}),
			async execute(_toolCallId, params, _signal) {
				const mgr = await ensureInitialized();
				if (!mgr) throw new Error(REX_UNAVAILABLE_ERROR);
				const ids = [...new Set(params.ids)];
				if (ids.length === 0)
					throw new Error("Provide at least one terminal id.");

				const known = mgr.view.list().map((snap) => snap.id);
				const unknown = ids.filter((id) => !mgr.view.get(id));
				if (unknown.length > 0) {
					throw new Error(
						`Unknown terminal id(s): ${unknown.join(", ")}. Known: ${known.join(", ") || "none"}.`,
					);
				}

				const report = await mgr.kill(ids);

				// Settlement may have happened before this kill began (or during it,
				// via the killInterest consumed flag). Remove any deferred automatic
				// delivery now that this tool returns the final state itself.
				resultDelivery.consume(ids);

				return {
					content: [{ type: "text", text: buildKillReport(report) }],
					details: {
						results: report.map((entry) => ({
							id: entry.id,
							title: entry.title,
							status: entry.status,
							killed: entry.killed,
						})),
					},
				};
			},
		});

		pi.registerTool({
			name: "bg_open",
			label: "Open Background Terminal",
			description: BG_OPEN_TOOL_DESCRIPTION,
			parameters: Type.Object({
				id: Type.String({ description: BG_OPEN_PARAMETER_DESCRIPTIONS.id }),
				position: Type.Optional(
					Type.Union(
						[
							Type.Literal("below"),
							Type.Literal("right"),
							Type.Literal("left"),
							Type.Literal("above"),
						],
						{ description: BG_OPEN_PARAMETER_DESCRIPTIONS.position },
					),
				),
				ratio: Type.Optional(
					Type.Number({
						minimum: 0.1,
						maximum: 0.9,
						description: BG_OPEN_PARAMETER_DESCRIPTIONS.ratio,
					}),
				),
				focus: Type.Optional(
					Type.Boolean({ description: BG_OPEN_PARAMETER_DESCRIPTIONS.focus }),
				),
			}),
			async execute(_toolCallId, params) {
				const mgr = await ensureInitialized();
				if (!mgr) throw new Error(REX_UNAVAILABLE_ERROR);
				const result = await mgr.open(params.id, {
					position: params.position,
					ratio: params.ratio,
					focus: params.focus,
				});
				return {
					content: [{ type: "text", text: buildOpenResult(result) }],
					details: {
						id: result.id,
						blockId: result.blockId,
						alreadyOpen: result.alreadyOpen,
						position: result.position,
						focused: result.focused,
					},
				};
			},
		});

		pi.registerTool({
			name: "bg_hide",
			label: "Hide Background Terminal",
			description: BG_HIDE_TOOL_DESCRIPTION,
			parameters: Type.Object({
				id: Type.String({ description: BG_HIDE_PARAMETER_DESCRIPTIONS.id }),
			}),
			async execute(_toolCallId, params) {
				const mgr = await ensureInitialized();
				if (!mgr) throw new Error(REX_UNAVAILABLE_ERROR);
				const result = await mgr.hide(params.id);
				return {
					content: [{ type: "text", text: buildHideResult(result) }],
					details: {
						id: result.id,
						blockId: result.blockId,
						alreadyDetached: result.alreadyDetached,
					},
				};
			},
		});

		pi.registerTool({
			name: "bg_send",
			label: "Send Input To Background Terminal",
			description: BG_SEND_TOOL_DESCRIPTION,
			parameters: Type.Object({
				id: Type.String({ description: BG_SEND_PARAMETER_DESCRIPTIONS.id }),
				text: Type.Optional(
					Type.String({ description: BG_SEND_PARAMETER_DESCRIPTIONS.text }),
				),
				keys: Type.Optional(
					Type.Array(Type.String(), {
						description: BG_SEND_PARAMETER_DESCRIPTIONS.keys,
					}),
				),
				press_enter: Type.Optional(
					Type.Boolean({
						description: BG_SEND_PARAMETER_DESCRIPTIONS.press_enter,
					}),
				),
			}),
			async execute(_toolCallId, params) {
				const mgr = await ensureInitialized();
				if (!mgr) throw new Error(REX_UNAVAILABLE_ERROR);
				const result = await mgr.send(params.id, {
					text: params.text,
					keys: params.keys,
					pressEnter: params.press_enter,
				});
				return {
					content: [{ type: "text", text: buildSendResult(result) }],
					details: {
						id: result.id,
						bytesSent: result.bytesSent,
						keysSent: result.keysSent,
					},
				};
			},
		});

		// --- Result message rendering ------------------------------------------

		pi.registerMessageRenderer(
			"background-terminal-result",
			(message, { expanded }, theme) => {
				const details = (message.details ?? {}) as {
					id?: string;
					title?: string;
					status?: string;
					exitCode?: number;
					signal?: string;
					exit?: string;
				};
				const failed = details.status === "failed";
				const killed = details.status === "killed";
				const icon = failed
					? theme.fg("error", "x")
					: killed
						? theme.fg("muted", "■")
						: theme.fg("success", "■");
				const how = killed
					? "killed"
					: (details.exit ??
						(details.signal ?? `exit ${details.exitCode ?? "?"}`));
				// Model-provided title: never let raw ANSI/control sequences reach the
				// TUI header.
				const title = sanitizeText(
					(details.title ?? "").replace(/\s+/g, " ").trim(),
				);
				const header =
					`${icon} ` +
					theme.fg("accent", theme.bold(`terminal ${details.id ?? "?"}`)) +
					theme.fg("muted", ` · ${title} · ${how}`);

				const content =
					typeof message.content === "string" ? message.content : "";
				// Remove only the summary line; the Error line (when present) is part
				// of the actual result and must remain visible. The body carries raw
				// process output — sanitize ANSI/control chars or the transcript smears.
				const body = sanitizeText(
					content.split("\n").slice(1).join("\n").trim(),
				);

				if (expanded) {
					const md = new Markdown(`${body}`, 0, 0, getMarkdownTheme());
					const container = new Text(header, 0, 0);
					return {
						render: (width: number) => [
							...container.render(width),
							...md.render(width),
						],
						invalidate: () => {
							container.invalidate();
							md.invalidate();
						},
					};
				}

				const previewLines = body.split("\n").slice(0, 8);
				let text = header;
				for (const line of previewLines)
					text += `\n${theme.fg("toolOutput", line)}`;
				if (body.split("\n").length > 8)
					text += `\n${theme.fg("dim", "... (ctrl+o to expand)")}`;
				return new Text(text, 0, 0);
			},
		);

		// --- Command ------------------------------------------------------------

		pi.registerCommand("ps", {
			description: "List and inspect background terminals",
			handler: async (_args, ctx) => {
				const mgr = await ensureInitialized();
				if (!mgr) {
					if (ctx.hasUI) ctx.ui.notify(REX_UNAVAILABLE_ERROR, "warning");
					else throw new Error(REX_UNAVAILABLE_ERROR);
					return;
				}
				if (ctx.mode !== "tui") {
					if (ctx.hasUI) {
						const terminals = mgr.view.list();
						ctx.ui.notify(
							terminals.length === 0
								? "No background terminals."
								: terminals
										.map((snap) => describeTerminal(snap))
										.join("\n"),
							"info",
						);
					}
					return;
				}
				if (mgr.view.size() === 0) {
					ctx.ui.notify(
						"No background terminals yet. The agent starts them with bg_start.",
						"info",
					);
					return;
				}
				await openTerminalPicker(ctx, mgr.view);
			},
		});
	};
}

/** Default export: the extension with the real Rex CLI client. */
export default function (pi: ExtensionAPI) {
	createBackgroundTerminalsExtension()(pi);
}
