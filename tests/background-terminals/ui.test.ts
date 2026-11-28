import { strict as assert } from "node:assert";
import { describe, it } from "node:test";

import { formatExit, type TerminalSnapshot } from "../../extensions/background-terminals/src/domain.ts";
import { TerminalManager } from "../../extensions/background-terminals/src/manager.ts";
import {
	buildHideResult,
	buildKillReport,
	buildOpenResult,
	buildSendResult,
	buildStartResult,
	buildStatusResult,
	buildTerminalResultMessage,
	describeTerminal,
} from "../../extensions/background-terminals/src/prompt.ts";
import {
	buildOutputLines,
	createOutputLineCache,
	sanitizeText,
} from "../../extensions/background-terminals/src/ui/output-view.ts";
import {
	openTerminalPicker,
	reconcileDashboardSelection,
} from "../../extensions/background-terminals/src/ui/ps.ts";
import type {
	RexClient,
	RexBlockInfo,
	RexEvent,
	RexEventSubscription,
	RexMovePlacement,
	RexPortsInfo,
	RexProcessInfo,
	RexSessionView,
	RexTarget,
} from "../../extensions/background-terminals/src/rex-client.ts";

const TARGET: RexTarget = { sessionId: "session:test" };

function makeSnap(overrides: Partial<TerminalSnapshot> = {}): TerminalSnapshot {
	return {
		id: "bt-1",
		command: "npm run dev",
		title: "dev server",
		cwd: "/tmp",
		blockId: "block:1",
		placement: "detached",
		status: "running",
		createdAt: Date.now(),
		output: { text: "", totalBytes: 0 },
		outputVersion: 0,
		ports: [],
		...overrides,
	};
}

async function until(cond: () => boolean, message = "condition not met") {
	const start = Date.now();
	while (!cond()) {
		if (Date.now() - start > 2_000) throw new Error(message);
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

// --- formatExit -----------------------------------------------------------------

describe("formatExit", () => {
	it("renders running", () => {
		assert.equal(formatExit(makeSnap({ status: "running" })), "running");
	});

	it("renders exit codes", () => {
		assert.equal(formatExit(makeSnap({ status: "done", exitCode: 0 })), "exit 0");
		assert.equal(
			formatExit(makeSnap({ status: "failed", exitCode: 1 })),
			"exit 1",
		);
		assert.equal(
			formatExit(makeSnap({ status: "failed", exitCode: 137 })),
			"exit 137",
		);
	});

	it("renders the signal error from Rex instead of exit -1", () => {
		assert.equal(
			formatExit(
				makeSnap({
					status: "killed",
					exitCode: -1,
					errorText: "signal: interrupt",
				}),
			),
			"signal: interrupt",
		);
		assert.equal(
			formatExit(
				makeSnap({ status: "killed", exitCode: -1, errorText: "signal: kill" }),
			),
			"signal: kill",
		);
	});

	it("falls back to 'signal' for exit -1 without a signal: errorText", () => {
		assert.equal(formatExit(makeSnap({ status: "killed", exitCode: -1 })), "signal");
		assert.equal(
			formatExit(
				makeSnap({ status: "killed", exitCode: -1, errorText: "boom" }),
			),
			"signal",
		);
	});

	it("normalizes the signal error (trim, single line, 40 chars)", () => {
		assert.equal(
			formatExit(
				makeSnap({
					status: "killed",
					exitCode: -1,
					errorText: "  signal:\ttorm\nof errors  ",
				}),
			),
			"signal: torm of errors",
		);
		const longError = `signal: ${"x".repeat(60)}`;
		const rendered = formatExit(
			makeSnap({ status: "killed", exitCode: -1, errorText: longError }),
		);
		assert.equal(rendered.length, 40);
	});

	it("keeps the explicit signal field and killed status rendering", () => {
		assert.equal(
			formatExit(makeSnap({ status: "killed", signal: "SIGTERM" })),
			"SIGTERM",
		);
		assert.equal(formatExit(makeSnap({ status: "killed" })), "killed");
	});
});

// --- reconcileDashboardSelection --------------------------------------------------

describe("reconcileDashboardSelection", () => {
	it("keeps the selected id across reorders and pruning", () => {
		const selection = { id: "bt-2", index: 1 };
		reconcileDashboardSelection(selection, [
			{ id: "bt-2" },
			{ id: "bt-1" },
			{ id: "bt-3" },
		]);
		assert.equal(selection.id, "bt-2");
		assert.equal(selection.index, 0);
	});

	it("clamps the index into bounds when the id is gone", () => {
		const selection = { id: "bt-9", index: 7 };
		reconcileDashboardSelection(selection, [{ id: "bt-1" }, { id: "bt-2" }]);
		assert.equal(selection.id, "bt-2");
		assert.equal(selection.index, 1);
	});

	it("handles an empty list", () => {
		const selection = { id: "bt-1", index: 0 };
		reconcileDashboardSelection(selection, []);
		assert.equal(selection.id, undefined);
		assert.equal(selection.index, 0);
	});

	it("keeps a valid clamped index when no id was selected", () => {
		const selection = { id: undefined, index: 1 };
		reconcileDashboardSelection(selection, [{ id: "bt-1" }, { id: "bt-2" }]);
		assert.equal(selection.id, "bt-2");
		assert.equal(selection.index, 1);
	});
});

// --- output-view helpers ----------------------------------------------------------

describe("sanitizeText", () => {
	it("strips OSC, CSI, and stray escape/control sequences", () => {
		assert.equal(
			sanitizeText("\u001b]0;window title\u0007hello\u001b[31m red\u001b[0m"),
			"hello red",
		);
		assert.equal(sanitizeText("a\u0007b\u001b[31mc"), "abc");
		assert.equal(sanitizeText("col\tumn"), "col  umn");
		assert.equal(sanitizeText("plain text"), "plain text");
	});
});

describe("buildOutputLines", () => {
	it("splits, keeps the final carriage-return segment, and wraps", () => {
		const lines = buildOutputLines("loading\u0025…\r\rready\nnext", 80);
		assert.deepEqual(lines, ["ready", "next"]);
	});

	it("wraps long lines at the given width", () => {
		const lines = buildOutputLines("a".repeat(30), 10);
		assert.equal(lines.length, 3);
		assert.deepEqual(lines, ["aaaaaaaaaa", "aaaaaaaaaa", "aaaaaaaaaa"]);
	});

	it("drops the trailing empty line from a trailing newline", () => {
		assert.deepEqual(buildOutputLines("done\n", 80), ["done"]);
	});
});

describe("createOutputLineCache", () => {
	it("caches between renders and invalidates on version change", () => {
		const cache = createOutputLineCache();
		const first = cache.get("one\ntwo", 1, 80);
		assert.equal(cache.get("one\ntwo", 1, 80), first, "same key must reuse");
		const second = cache.get("one\ntwo\nthree", 2, 80);
		assert.notEqual(second, first);
		assert.deepEqual(second, ["one", "two", "three"]);
	});

	it("invalidates when the text changed with the same byte length and version", () => {
		const cache = createOutputLineCache();
		const first = cache.get("aaa\nbbb", 1, 80);
		// Same length, same version number — the text reference must invalidate.
		const second = cache.get("xxx\nyyy", 1, 80);
		assert.deepEqual(second, ["xxx", "yyy"]);
		assert.notEqual(second, first);
	});

	it("rebuilds when the width changes", () => {
		const cache = createOutputLineCache();
		cache.get("a".repeat(30), 1, 10);
		const lines = cache.get("a".repeat(30), 1, 15);
		assert.equal(lines.length, 2);
	});
});

// --- prompt formatters --------------------------------------------------------------

describe("prompt formatters", () => {
	it("buildStartResult names the terminal and the follow-up tools", () => {
		const text = buildStartResult(
			makeSnap({ id: "bt-1", title: "dev server", pid: 4242, cwd: "/tmp" }),
		);
		assert.match(text, /Started background terminal bt-1 "dev server"/);
		assert.match(text, /pid 4242/);
		assert.match(text, /bg_open\(id: "bt-1"\)/);
		assert.match(text, /bg_send/);
		assert.match(text, /bg_status/);
		assert.match(text, /bg_kill/);
		assert.match(text, /bg_list/);
	});

	it("describeTerminal includes ports and placement", () => {
		const text = describeTerminal(
			makeSnap({
				pid: 4242,
				placement: "placed",
				ports: [
					{ port: 3000, address: "127.0.0.1", protocol: "tcp" },
					{ port: 5173, address: "0.0.0.0", protocol: "tcp" },
				],
			}),
		);
		assert.match(text, /bt-1 \[running\] "dev server"/);
		assert.match(text, /pid 4242/);
		assert.match(text, /\bopen\b/);
		assert.match(text, /ports 3000, 5173/);

		const detached = describeTerminal(makeSnap());
		assert.match(detached, /\bdetached\b/);
		assert.ok(!detached.includes("ports"));
	});

	it("buildStatusResult renders the metadata line, errors, and output", () => {
		const text = buildStatusResult(
			makeSnap({
				output: { text: "server up\n", totalBytes: 10 },
				errorText: "warning: deprecation",
				ports: [{ port: 3000, address: "127.0.0.1", protocol: "tcp" }],
			}),
		);
		assert.match(text, /bt-1 \[running\]/);
		assert.match(text, /ports 3000/);
		assert.match(text, /Error: warning: deprecation/);
		assert.match(text, /output:\nserver up/);
	});

	it("buildTerminalResultMessage differentiates killed vs exited", () => {
		const killed = buildTerminalResultMessage(
			makeSnap({ status: "killed", signal: "SIGTERM" }),
		);
		assert.match(killed, /was killed after/);

		const exited = buildTerminalResultMessage(
			makeSnap({ status: "done", exitCode: 0 }),
		);
		assert.match(exited, /exited \(exit 0\)/);
	});

	it("buildKillReport covers killed, natural-exit race, and already settled", () => {
		const report = buildKillReport([
			{ id: "bt-1", title: "dev", status: "killed", wasRunning: true, killed: true, exit: "signal: interrupt" },
			{ id: "bt-2", title: "watch", status: "done", wasRunning: true, killed: false, exit: "exit 0" },
			{ id: "bt-3", title: "build", status: "failed", wasRunning: false, killed: false, exit: "exit 1" },
		]);
		const lines = report.split("\n");
		assert.match(lines[0], /Killed bt-1 "dev" \(signal: interrupt\)\./);
		assert.match(
			lines[1],
			/bt-2 "watch" exited on its own before the kill landed \(exit 0\)\./,
		);
		assert.match(lines[2], /bt-3 "build" was already failed \(exit 1\)\./);
	});

	it("buildOpenResult covers fresh pop-out and already-open focus", () => {
		const fresh = buildOpenResult({
			id: "bt-1",
			title: "dev",
			blockId: "block:1",
			alreadyOpen: false,
			position: "below",
			focused: true,
		});
		assert.match(fresh, /Opened background terminal bt-1 "dev" in Rex \(below its anchor pane, focused\)\./);

		const focused = buildOpenResult({
			id: "bt-1",
			title: "dev",
			blockId: "block:1",
			alreadyOpen: true,
			focused: true,
		});
		assert.match(focused, /already open in Rex; focused it\./);

		const quiet = buildOpenResult({
			id: "bt-1",
			title: "dev",
			blockId: "block:1",
			alreadyOpen: true,
			focused: false,
		});
		assert.match(quiet, /already open in Rex\.$/);
	});

	it("buildSendResult reports bytes and keys", () => {
		const text = buildSendResult({
			id: "bt-1",
			title: "dev",
			bytesSent: 4,
			keysSent: ["enter"],
		});
		assert.match(text, /Sent 4 byte\(s\) of text \+ keys enter to bt-1 "dev"\./);

		const keysOnly = buildSendResult({
			id: "bt-1",
			title: "dev",
			bytesSent: 0,
			keysSent: ["ctrl+c"],
		});
		assert.match(keysOnly, /Sent keys ctrl\+c to bt-1 "dev"\./);
	});
});

// --- read-model: requestRefresh coalescing + requestOpen ----------------------------

interface MockBlock {
	blockId: string;
	closed: boolean;
	output: string;
	lastExit: { exit_code: number; error?: string } | null;
	pid?: number;
	ports: RexPortsInfo["ports"];
	placement: "detached" | "placed";
}

class MockRexClient implements RexClient {
	blocks = new Map<string, MockBlock>();
	blockCounter = 0;
	captureCalls = 0;
	moveCalls: RexMovePlacement[] = [];
	detachCalls: string[] = [];
	focusCalls: string[] = [];
	sessionView: RexSessionView = {
		sessionId: TARGET.sessionId,
		activeWindowId: "win:1",
		windows: [
			{ windowId: "win:1", blockIds: ["block:anchor"], focusedBlockId: "block:anchor" },
		],
	};

	subscribeEvents(_target: RexTarget): RexEventSubscription {
		return {
			on: (_listener: (event: RexEvent) => void) => () => {},
			close: async () => {},
		};
	}

	async createDetachedBlock(
		_target: RexTarget,
		_options: { command: string; title: string; cwd: string },
	) {
		const blockId = `block:${++this.blockCounter}`;
		this.blocks.set(blockId, {
			blockId,
			closed: false,
			output: "",
			lastExit: null,
			ports: [],
			placement: "detached",
		});
		return { blockId };
	}

	async captureOutput(_target: RexTarget, blockId: string) {
		this.captureCalls++;
		const block = this.blocks.get(blockId);
		if (!block || block.closed) throw new Error("capture failed: block closed");
		return block.output;
	}

	async getBlockProcess(_target: RexTarget, blockId: string): Promise<RexProcessInfo> {
		const block = this.blocks.get(blockId);
		if (!block) throw new Error("unknown block");
		return {
			lastExit: block.lastExit,
			child: block.closed ? null : { pid: block.pid ?? 1, name: "sh" },
			foreground: block.closed ? null : { pid: block.pid ?? 1, name: "sh" },
		};
	}

	async getBlockPorts(_target: RexTarget, blockId: string): Promise<RexPortsInfo> {
		const block = this.blocks.get(blockId);
		if (!block) throw new Error("unknown block");
		return { status: "ok", ports: block.ports, processes: [] } as RexPortsInfo;
	}

	async closeBlock(_target: RexTarget, blockId: string) {
		const block = this.blocks.get(blockId);
		if (block) block.closed = true;
	}

	async listBlocks(_target: RexTarget): Promise<RexBlockInfo[]> {
		return [...this.blocks.values()].map((block) => ({
			blockId: block.blockId,
			label: "",
			placement: block.placement,
		}));
	}

	async getSessionView(): Promise<RexSessionView> {
		return this.sessionView;
	}

	async moveBlock(_target: RexTarget, placement: RexMovePlacement) {
		this.moveCalls.push(placement);
		const block = this.blocks.get(placement.blockId);
		if (block) block.placement = "placed";
	}

	async detachBlock(_target: RexTarget, blockId: string) {
		this.detachCalls.push(blockId);
		const block = this.blocks.get(blockId);
		if (block) block.placement = "detached";
	}

	async focusBlock(_target: RexTarget, blockId: string) {
		this.focusCalls.push(blockId);
	}

	async writeBlock() {}
	async sendKeys() {}
}

function newManager(client = new MockRexClient()) {
	return { manager: new TerminalManager(client, TARGET), client };
}

describe("TerminalReadModel.requestRefresh", () => {
	it("refreshes output and ports and notifies only on change", async () => {
		const { manager, client } = newManager();
		const snap = await manager.start({ command: "x", title: "t", cwd: "/tmp" });
		const block = client.blocks.get(snap.blockId)!;

		let notifications = 0;
		manager.view.subscribeTo(snap.id, () => notifications++);

		block.output = "chunk one";
		block.ports = [{ port: 3000, address: "127.0.0.1", protocol: "tcp" }];
		manager.view.requestRefresh(snap.id);
		await until(() => manager.view.get(snap.id)?.output.text === "chunk one");
		await until(() => (manager.view.get(snap.id)?.ports.length ?? 0) === 1);
		assert.ok(notifications >= 1, "a change must notify");
		const notificationsAfterChange = notifications;
		assert.equal(client.captureCalls, 1);

		// Unchanged second refresh: no extra notification.
		manager.view.requestRefresh(snap.id);
		await until(() => client.captureCalls === 2);
		await new Promise((resolve) => setTimeout(resolve, 20));
		assert.equal(notifications, notificationsAfterChange);
		await manager.disposeAll();
	});

	it("coalesces overlapping refreshes into a single Rex capture", async () => {
		const { manager, client } = newManager();
		const snap = await manager.start({ command: "x", title: "t", cwd: "/tmp" });
		const block = client.blocks.get(snap.blockId)!;

		block.output = "v1";
		// Overlapping calls in the same tick share one in-flight capture.
		manager.view.requestRefresh(snap.id);
		manager.view.requestRefresh(snap.id);
		manager.view.requestRefresh(snap.id);
		await until(() => manager.view.get(snap.id)?.output.text === "v1");
		assert.equal(
			client.captureCalls,
			1,
			"overlapping ticks must not pile up captures",
		);

		// After the in-flight refresh completes, a new tick captures again.
		block.output = "v2";
		manager.view.requestRefresh(snap.id);
		await until(() => manager.view.get(snap.id)?.output.text === "v2");
		assert.equal(client.captureCalls, 2);
		await manager.disposeAll();
	});

	it("is a no-op for unknown and settled ids", async () => {
		const { manager, client } = newManager();
		manager.view.requestRefresh("bt-404");
		const snap = await manager.start({ command: "x", title: "t", cwd: "/tmp" });
		const block = client.blocks.get(snap.blockId)!;
		block.output = "last words";
		block.lastExit = { exit_code: 0 };
		// Settle it (via a direct status poll): status() awaits the settle itself,
		// so no polling workaround is needed.
		await manager.status(snap.id);
		assert.equal(manager.view.get(snap.id)?.status, "done");
		const captures = client.captureCalls;
		manager.view.requestRefresh(snap.id);
		await new Promise((resolve) => setTimeout(resolve, 20));
		assert.equal(client.captureCalls, captures);
		await manager.disposeAll();
	});
});

describe("TerminalReadModel.requestOpen", () => {
	it("pops a detached terminal out beside an anchor and focuses it", async () => {
		const { manager, client } = newManager();
		const snap = await manager.start({ command: "x", title: "t", cwd: "/tmp" });

		const messages: Array<{ message: string; isError?: boolean }> = [];
		manager.view.requestOpen(snap.id, (message, isError) =>
			messages.push({ message, isError }),
		);
		await until(() => messages.length === 1);
		assert.equal(messages[0].isError, undefined);
		assert.equal(messages[0].message, `Popped open ${snap.id} in Rex`);
		assert.equal(client.blocks.get(snap.blockId)!.placement, "placed");
		assert.deepEqual(client.focusCalls, [snap.blockId]);
		assert.equal(manager.view.get(snap.id)?.placement, "placed");
		await manager.disposeAll();
	});

	it("focuses an already-placed terminal", async () => {
		const { manager, client } = newManager();
		const snap = await manager.start({ command: "x", title: "t", cwd: "/tmp" });
		client.blocks.get(snap.blockId)!.placement = "placed";

		const messages: Array<{ message: string; isError?: boolean }> = [];
		manager.view.requestOpen(snap.id, (message, isError) =>
			messages.push({ message, isError }),
		);
		await until(() => messages.length === 1);
		assert.equal(messages[0].message, `Focused ${snap.id} in Rex`);
		assert.equal(messages[0].isError, undefined);
		assert.deepEqual(client.moveCalls, [], "already-open must not move");
		await manager.disposeAll();
	});

	it("reports errors with isError: true", async () => {
		const { manager } = newManager();
		const messages: Array<{ message: string; isError?: boolean }> = [];
		manager.view.requestOpen("bt-404", (message, isError) =>
			messages.push({ message, isError }),
		);
		await until(() => messages.length === 1);
		assert.equal(messages[0].isError, true);
		assert.match(messages[0].message, /bt-404/);
		await manager.disposeAll();
	});
});

describe("TerminalReadModel.requestHide & buildHideResult", () => {
	it("detaches a placed terminal and formats hide results", async () => {
		const { manager, client } = newManager();
		const snap = await manager.start({ command: "x", title: "t", cwd: "/tmp" });
		client.blocks.get(snap.blockId)!.placement = "placed";

		const messages: Array<{ message: string; isError?: boolean }> = [];
		manager.view.requestHide(snap.id, (message, isError) =>
			messages.push({ message, isError }),
		);
		await until(() => messages.length === 1);
		assert.equal(messages[0].isError, undefined);
		assert.equal(messages[0].message, `Hid ${snap.id} back to background`);
		assert.deepEqual(client.detachCalls, [snap.blockId]);
		assert.equal(manager.view.get(snap.id)?.placement, "detached");

		assert.match(
			buildHideResult({
				id: "bt-1",
				title: "srv",
				blockId: "block:1",
				alreadyDetached: false,
			}),
			/Hid background terminal bt-1 "srv"/,
		);
		assert.match(
			buildHideResult({
				id: "bt-1",
				title: "srv",
				blockId: "block:1",
				alreadyDetached: true,
			}),
			/already detached/i,
		);
		await manager.disposeAll();
	});
});

describe("openTerminalPicker (/ps overlay)", () => {
	it("opens dashboard, confirms into detail view, pops out with o, hides with h, and cancels cleanly", async () => {
		const { manager, client } = newManager();
		const snap = await manager.start({ command: "echo hi", title: "demo", cwd: "/tmp" });
		client.blocks.get(snap.blockId)!.output = "hi from rex";

		const stubTui = { terminal: { rows: 24 }, requestRender() {} };
		const stubTheme = {
			fg: (_color: string, text: string) => text,
			bold: (text: string) => text,
		};
		const stubKeybindings = {
			matches(data: string, binding: string) {
				if (binding === "tui.select.confirm") return data === "\r";
				if (binding === "tui.select.cancel") return data === "\x1b";
				return false;
			},
			getKeys(binding: string) {
				if (binding === "tui.select.confirm") return ["enter"];
				if (binding === "tui.select.cancel") return ["esc"];
				return [binding];
			},
		};

		let stage = 0;
		const renderedStages: string[] = [];
		const stubCtx = {
			ui: {
				notify() {},
				custom(factory: (tui: unknown, theme: unknown, kb: unknown, done: (v: unknown) => void) => { render(w: number): string[]; handleInput(d: string): void; dispose(): void }) {
					return new Promise((resolve) => {
						const component = factory(stubTui, stubTheme, stubKeybindings, resolve);
						renderedStages.push(component.render(100).join("\n"));
						if (stage === 0) {
							// Dashboard -> confirm opens detail view
							stage++;
							component.handleInput("\r");
						} else if (stage === 1) {
							// Detail view -> 'o' pops out, then esc returns to dashboard
							stage++;
							component.handleInput("o");
							void until(() => client.moveCalls.length === 1).then(() => {
								component.handleInput("h");
								void until(() => client.detachCalls.length === 1).then(() => {
									component.handleInput("\x1b");
								});
							});
						} else {
							// Dashboard -> esc exits picker
							component.handleInput("\x1b");
						}
					});
				},
			},
		};

		await openTerminalPicker(stubCtx as never, manager.view);
		assert.equal(renderedStages.length, 3);
		assert.match(renderedStages[0], /Background terminals/);
		assert.match(renderedStages[1], /demo/);
		assert.equal(client.moveCalls.length, 1);
		assert.equal(client.detachCalls.length, 1);
		assert.equal(client.blocks.get(snap.blockId)!.placement, "detached");
		await manager.disposeAll();
	});
});
