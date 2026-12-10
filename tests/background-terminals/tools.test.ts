import { strict as assert } from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";

import bgTerminals, {
	createBackgroundTerminalsExtension,
	type BackgroundTerminalsDeps,
} from "../../extensions/background-terminals/index.ts";
import { TerminalManager } from "../../extensions/background-terminals/src/manager.ts";
import {
	normalizeSessionView,
	type RexClient,
	type RexEvent,
	type RexEventSubscription,
	type RexMovePlacement,
	type RexPortsInfo,
	type RexProcessInfo,
	type RexSessionView,
	type RexTarget,
} from "../../extensions/background-terminals/src/rex-client.ts";

const TARGET: RexTarget = { sessionId: "session:test" };
const TARGET_WITH_ANCHOR: RexTarget = {
	sessionId: "session:test",
	anchorBlockId: "block:anchor",
};

/** Minimal mock of the Rex client (same shape as the manager.test mock). */
class MockRexClient implements RexClient {
	blocks = new Map<
		string,
		{
			blockId: string;
			title: string;
			closed: boolean;
			output: string;
			lastExit: { exit_code: number; error?: string } | null;
			pid?: number;
			ports: RexPortsInfo["ports"];
			placement: "detached" | "placed";
		}
	>();
	blockCounter = 0;
	captureCalls = 0;
	sessionView: unknown = { session_id: "session:test", windows: [] };
	moveCalls: RexMovePlacement[] = [];
	detachCalls: string[] = [];
	focusCalls: string[] = [];
	writes: Array<{ blockId: string; data: string }> = [];
	keyPresses: Array<{ blockId: string; keys: string[] }> = [];

	emit(event: RexEvent) {
		for (const listener of [...this.eventListeners]) listener(event);
	}

	eventListeners = new Set<(event: RexEvent) => void>();

	subscribeEvents(_target: RexTarget): RexEventSubscription {
		return {
			on: (listener) => {
				this.eventListeners.add(listener);
				return () => this.eventListeners.delete(listener);
			},
			close: async () => {
				this.subscriptionClosed = true;
			},
		};
	}
	subscriptionClosed = false;

	async createDetachedBlock(
		_target: RexTarget,
		options: { command: string; title: string; cwd: string },
	) {
		const blockId = `block:${++this.blockCounter}`;
		this.blocks.set(blockId, {
			blockId,
			title: options.title,
			closed: false,
			output: "",
			lastExit: null,
			pid: 100 + this.blockCounter,
			ports: [],
			placement: "detached",
		});
		return { blockId };
	}

	async captureOutput(_target: RexTarget, blockId: string) {
		this.captureCalls++;
		return this.blocks.get(blockId)?.output ?? "";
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
		return { status: "ok", ports: block.ports, processes: [] };
	}

	async closeBlock(_target: RexTarget, blockId: string) {
		const block = this.blocks.get(blockId);
		if (block && !block.closed) {
			block.closed = true;
			this.emit({ type: "block_closed", blockId });
		}
	}

	async listBlocks() {
		return [...this.blocks.values()].map((block) => ({
			blockId: block.blockId,
			label: block.title,
			placement: block.placement,
		}));
	}

	async getSessionView(): Promise<RexSessionView> {
		return normalizeSessionView(this.sessionView);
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

	async writeBlock(_target: RexTarget, blockId: string, data: string) {
		this.writes.push({ blockId, data });
	}

	async sendKeys(_target: RexTarget, blockId: string, keys: string[]) {
		this.keyPresses.push({ blockId, keys });
	}
}

async function newRunningTerminal(target = TARGET) {
	const client = new MockRexClient();
	// A configured anchor is only usable as the split anchor when it is placed;
	// give it a window by default (individual tests override sessionView).
	if (target.anchorBlockId) {
		client.sessionView = {
			session_id: target.sessionId,
			active_window_id: "win:1",
			windows: [{ window_id: "win:1", block_ids: [target.anchorBlockId] }],
		};
	}
	const manager = new TerminalManager(client, target);
	const snap = await manager.start({ command: "x", title: "dev server", cwd: "/tmp" });
	return { client, manager, snap };
}

describe("TerminalManager.open()", () => {
	it("maps the 4 positions to Rex move_block with inverted ratio math", async () => {
		// below → vertical/after, anchor keeps 1 - ratio (default 0.4 → 0.6)
		{
			const { client, manager, snap } = await newRunningTerminal(TARGET_WITH_ANCHOR);
			const result = await manager.open(snap.id);
			assert.deepEqual(client.moveCalls, [
				{
					blockId: snap.blockId,
					anchorBlockId: "block:anchor",
					direction: "vertical",
					side: "after",
					ratio: 0.6,
				},
			]);
			assert.equal(client.focusCalls.length, 0, "default focus is false when detached");
			assert.deepEqual(result, {
				id: snap.id,
				title: "dev server",
				blockId: snap.blockId,
				alreadyOpen: false,
				position: "below",
				focused: false,
			});
			assert.equal(manager.view.get(snap.id)?.placement, "placed");
			await manager.disposeAll();
		}
		// right → horizontal/after, anchor keeps 1 - ratio
		{
			const { client, manager, snap } = await newRunningTerminal(TARGET_WITH_ANCHOR);
			const result = await manager.open(snap.id, { position: "right", ratio: 0.3 });
			assert.deepEqual(client.moveCalls, [
				{
					blockId: snap.blockId,
					anchorBlockId: "block:anchor",
					direction: "horizontal",
					side: "after",
					ratio: 0.7,
				},
			]);
			assert.equal(result.position, "right");
			await manager.disposeAll();
		}
		// left → horizontal/before, terminal's ratio passes through
		{
			const { client, manager, snap } = await newRunningTerminal(TARGET_WITH_ANCHOR);
			const result = await manager.open(snap.id, { position: "left", ratio: 0.25 });
			assert.deepEqual(client.moveCalls, [
				{
					blockId: snap.blockId,
					anchorBlockId: "block:anchor",
					direction: "horizontal",
					side: "before",
					ratio: 0.25,
				},
			]);
			assert.equal(result.position, "left");
			await manager.disposeAll();
		}
		// above → vertical/before, terminal's ratio passes through
		{
			const { client, manager, snap } = await newRunningTerminal(TARGET_WITH_ANCHOR);
			const result = await manager.open(snap.id, { position: "above", ratio: 0.9 });
			assert.deepEqual(client.moveCalls, [
				{
					blockId: snap.blockId,
					anchorBlockId: "block:anchor",
					direction: "vertical",
					side: "before",
					ratio: 0.9,
				},
			]);
			assert.equal(result.position, "above");
			await manager.disposeAll();
		}
	});

	it("focus: true focuses the pane after moving; default does not", async () => {
		const { client, manager, snap } = await newRunningTerminal(TARGET_WITH_ANCHOR);
		await manager.open(snap.id, { focus: true });
		assert.deepEqual(client.focusCalls, [snap.blockId]);
		await manager.disposeAll();
	});

	it("an already-placed block is focused without calling moveBlock", async () => {
		const { client, manager, snap } = await newRunningTerminal();
		client.blocks.get(snap.blockId)!.placement = "placed";
		const result = await manager.open(snap.id, { position: "left" });
		assert.equal(client.moveCalls.length, 0, "no moveBlock for an already-placed block");
		assert.deepEqual(client.focusCalls, [snap.blockId], "focused unless focus: false");
		assert.deepEqual(result, {
			id: snap.id,
			title: "dev server",
			blockId: snap.blockId,
			alreadyOpen: true,
			focused: true,
		});
		await manager.disposeAll();
	});

	it("an already-placed block with focus: false is not focused", async () => {
		const { client, manager, snap } = await newRunningTerminal();
		client.blocks.get(snap.blockId)!.placement = "placed";
		const result = await manager.open(snap.id, { focus: false });
		assert.equal(client.focusCalls.length, 0);
		assert.deepEqual(result, {
			id: snap.id,
			title: "dev server",
			blockId: snap.blockId,
			alreadyOpen: true,
			focused: false,
		});
		await manager.disposeAll();
	});

	it("prefers the configured anchor when it is actually placed", async () => {
		const { client, manager, snap } = await newRunningTerminal(TARGET_WITH_ANCHOR);
		client.sessionView = {
			session_id: "session:test",
			active_window_id: "win:1",
			windows: [
				{
					window_id: "win:1",
					focused_block_id: "block:focused",
					block_ids: ["block:anchor", "block:other"],
				},
			],
		};
		await manager.open(snap.id);
		assert.equal(client.moveCalls[0].anchorBlockId, "block:anchor");
		await manager.disposeAll();
	});

	it("falls back to the active window's focusedBlockId when the anchor is absent or not placed", async () => {
		const { client, manager, snap } = await newRunningTerminal(TARGET_WITH_ANCHOR);
		client.sessionView = {
			session_id: "session:test",
			active_window_id: "win:2",
			windows: [
				{
					window_id: "win:1",
					focused_block_id: "block:background-focused",
					block_ids: ["block:background-focused"],
				},
				{
					window_id: "win:2",
					focused_block_id: "block:focused",
					block_ids: ["block:focused"],
				},
			],
		};
		await manager.open(snap.id);
		assert.equal(client.moveCalls[0].anchorBlockId, "block:focused");
		await manager.disposeAll();
	});

	it("throws a clear error when no placed block exists to anchor against", async () => {
		const { client, manager, snap } = await newRunningTerminal(TARGET_WITH_ANCHOR);
		client.sessionView = {
			session_id: "session:test",
			active_window_id: "win:1",
			windows: [{ window_id: "win:1", block_ids: [] }],
		};
		await assert.rejects(
			() => manager.open(snap.id),
			/no placed block to anchor against/i,
		);
		await manager.disposeAll();
	});

	it("throws for unknown ids", async () => {
		const { manager } = await newRunningTerminal();
		await assert.rejects(() => manager.open("bt-404"), /unknown terminal id/i);
		await manager.disposeAll();
	});

	it("throws the closed error for a block closed out-of-band, and marks it closed", async () => {
		const { client, manager, snap } = await newRunningTerminal();
		client.blocks.delete(snap.blockId);
		await assert.rejects(
			() => manager.open(snap.id),
			/is closed and can no longer be opened in rex/i,
		);
		await manager.disposeAll();
	});

	it("throws the closed error when the block was already observed closed", async () => {
		const { client, manager, snap } = await newRunningTerminal();
		client.emit({ type: "block_closed", blockId: snap.blockId });
		await assert.rejects(
			() => manager.open(snap.id),
			/is closed and can no longer be opened in rex/i,
		);
		await manager.disposeAll();
	});

	it("rejects a ratio outside (0, 1)", async () => {
		const { manager, snap, client } = await newRunningTerminal(TARGET_WITH_ANCHOR);
		await assert.rejects(() => manager.open(snap.id, { ratio: 0 }), /strictly between 0 and 1/i);
		await assert.rejects(() => manager.open(snap.id, { ratio: 1 }), /strictly between 0 and 1/i);
		await assert.rejects(
			() => manager.open(snap.id, { ratio: -0.5 }),
			/strictly between 0 and 1/i,
		);
		assert.equal(client.moveCalls.length, 0);
		await manager.disposeAll();
	});
});

describe("TerminalManager.hide()", () => {
	it("detaches a placed block back to the background without stopping it", async () => {
		const { client, manager, snap } = await newRunningTerminal(TARGET_WITH_ANCHOR);
		await manager.open(snap.id);
		assert.equal(manager.view.get(snap.id)?.placement, "placed");

		const result = await manager.hide(snap.id);
		assert.deepEqual(client.detachCalls, [snap.blockId]);
		assert.deepEqual(result, {
			id: snap.id,
			title: "dev server",
			blockId: snap.blockId,
			alreadyDetached: false,
		});
		assert.equal(manager.view.get(snap.id)?.placement, "detached");
		assert.equal(manager.view.get(snap.id)?.status, "running");
		await manager.disposeAll();
	});

	it("returns alreadyDetached without calling detachBlock when already detached", async () => {
		const { client, manager, snap } = await newRunningTerminal();
		const result = await manager.hide(snap.id);
		assert.deepEqual(client.detachCalls, []);
		assert.equal(result.alreadyDetached, true);
		await manager.disposeAll();
	});

	it("throws for unknown or closed terminals", async () => {
		const { client, manager, snap } = await newRunningTerminal();
		await assert.rejects(() => manager.hide("bt-404"), /unknown terminal id/i);
		client.emit({ type: "block_closed", blockId: snap.blockId });
		await assert.rejects(
			() => manager.hide(snap.id),
			/is closed and can no longer be hidden in rex/i,
		);
		await manager.disposeAll();
	});
});

describe("TerminalManager.send()", () => {
	it("sends text, reporting utf-8 byte count", async () => {
		const { client, manager, snap } = await newRunningTerminal();
		const result = await manager.send(snap.id, { text: "ls -la\n" });
		assert.deepEqual(client.writes, [{ blockId: snap.blockId, data: "ls -la\n" }]);
		assert.equal(client.keyPresses.length, 0);
		assert.deepEqual(result, {
			id: snap.id,
			title: "dev server",
			bytesSent: Buffer.byteLength("ls -la\n", "utf8"),
			keysSent: [],
		});
		await manager.disposeAll();
	});

	it("appends an enter keypress for pressEnter", async () => {
		const { client, manager, snap } = await newRunningTerminal();
		const result = await manager.send(snap.id, { text: "echo hi", pressEnter: true });
		assert.deepEqual(client.writes, [{ blockId: snap.blockId, data: "echo hi" }]);
		assert.deepEqual(client.keyPresses, [{ blockId: snap.blockId, keys: ["enter"] }]);
		assert.deepEqual(result.keysSent, ["enter"]);
		await manager.disposeAll();
	});

	it("sends bare keys (e.g. ctrl+c)", async () => {
		const { client, manager, snap } = await newRunningTerminal();
		const result = await manager.send(snap.id, { keys: ["ctrl+c"] });
		assert.equal(client.writes.length, 0);
		assert.deepEqual(client.keyPresses, [{ blockId: snap.blockId, keys: ["ctrl+c"] }]);
		assert.equal(result.bytesSent, 0);
		assert.deepEqual(result.keysSent, ["ctrl+c"]);
		await manager.disposeAll();
	});

	it("sends text + keys together", async () => {
		const { client, manager, snap } = await newRunningTerminal();
		await manager.send(snap.id, { text: "q", keys: ["escape"] });
		assert.deepEqual(client.writes, [{ blockId: snap.blockId, data: "q" }]);
		assert.deepEqual(client.keyPresses, [{ blockId: snap.blockId, keys: ["escape"] }]);
		await manager.disposeAll();
	});

	it("throws when there is nothing to send", async () => {
		const { manager, snap, client } = await newRunningTerminal();
		await assert.rejects(() => manager.send(snap.id, {}), /nothing to send/i);
		await assert.rejects(
			() => manager.send(snap.id, { keys: [] }),
			/nothing to send/i,
		);
		await assert.rejects(
			() => manager.send(snap.id, { keys: [""], text: "" }),
			/nothing to send/i,
		);
		assert.equal(client.writes.length + client.keyPresses.length, 0);
		await manager.disposeAll();
	});

	it("throws for unknown ids", async () => {
		const { manager } = await newRunningTerminal();
		await assert.rejects(() => manager.send("bt-404", { text: "hi" }), /unknown terminal id/i);
		await manager.disposeAll();
	});

	it("throws when the terminal has settled", async () => {
		const { client, manager, snap } = await newRunningTerminal();
		client.emit({ type: "child_exited", blockId: snap.blockId, exitCode: 0 });
		const start = Date.now();
		while (manager.view.get(snap.id)?.status !== "done") {
			if (Date.now() - start > 2_000) throw new Error("did not settle");
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
		await assert.rejects(
			() => manager.send(snap.id, { text: "hi" }),
			/is done and cannot receive input/i,
		);
		await manager.disposeAll();
	});

	it("throws when the terminal's block was closed out-of-band", async () => {
		const { client, manager, snap } = await newRunningTerminal();
		client.emit({ type: "block_closed", blockId: snap.blockId });
		await assert.rejects(
			() => manager.send(snap.id, { text: "hi" }),
			/cannot receive input/i,
		);
		await manager.disposeAll();
	});
});

describe("background-terminals extension registration", () => {
	it("registers the 7 bg_* tools, the message renderer, and the /ps command", () => {
		const tools: Array<{ name: string }> = [];
		const commands: string[] = [];
		const renderers: string[] = [];
		const events: string[] = [];
		const pi = {
			on: (event: string, _handler: unknown) => {
				events.push(event);
			},
			registerTool: (tool: { name: string }) => {
				tools.push(tool);
			},
			registerCommand: (name: string, _cmd: unknown) => {
				commands.push(name);
			},
			registerMessageRenderer: (type: string, _renderer: unknown) => {
				renderers.push(type);
			},
			sendMessage: () => {},
		};
		bgTerminals(pi);
		assert.deepEqual(
			tools.map((tool) => tool.name).sort(),
			["bg_hide", "bg_kill", "bg_list", "bg_open", "bg_send", "bg_start", "bg_status"],
		);
		assert.deepEqual(commands, ["ps"]);
		assert.deepEqual(renderers, ["background-terminal-result"]);
		assert.ok(events.includes("session_start"));
		assert.ok(events.includes("session_shutdown"));
	});
});

// --- End-to-end tool handler tests (mock RexClient via deps injection) -------

async function until(cond: () => boolean, message = "condition not met") {
	const start = Date.now();
	while (!cond()) {
		if (Date.now() - start > 2_000) throw new Error(message);
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

type ToolExecute = (
	toolCallId: string,
	params: unknown,
	signal: unknown,
	onUpdate: unknown,
	ctx: ExtensionContextLike,
) => Promise<unknown>;

interface ExtensionContextLike {
	hasUI: boolean;
	cwd: string;
	isIdle: () => boolean;
	ui: { notify: (message: string, level: string) => void; setWidget: () => void };
}

interface Harness {
	tools: Map<string, ToolExecute>;
	handlers: Map<string, (event: unknown, ctx: ExtensionContextLike) => unknown>;
	sentMessages: Array<{
		message: { customType?: string; details?: Record<string, unknown> };
		options: unknown;
	}>;
	notifications: string[];
	ctx: ExtensionContextLike;
	call(name: string, params: unknown): Promise<unknown>;
	sessionStart(): Promise<void>;
	sessionShutdown(): Promise<void>;
}

function createHarness(deps: BackgroundTerminalsDeps = {}): Harness {
	const tools = new Map<string, ToolExecute>();
	const handlers = new Map<
		string,
		(event: unknown, ctx: ExtensionContextLike) => unknown
	>();
	const sentMessages: Harness["sentMessages"] = [];
	const notifications: string[] = [];
	const ctx: ExtensionContextLike = {
		hasUI: true,
		cwd: "/tmp",
		isIdle: () => true,
		ui: {
			notify: (message: string) => {
				notifications.push(message);
			},
			setWidget: () => {},
		},
	};
	const pi = {
		on(event: string, handler: (event: unknown, ctx: ExtensionContextLike) => unknown) {
			handlers.set(event, handler);
		},
		registerTool(tool: { name: string; execute: ToolExecute }) {
			tools.set(tool.name, tool.execute);
		},
		registerCommand(_name: string, _cmd: unknown) {},
		registerMessageRenderer(_type: string, _renderer: unknown) {},
		sendMessage(
			message: Harness["sentMessages"][number]["message"],
			options: unknown,
		) {
			sentMessages.push({ message, options });
		},
	};
	createBackgroundTerminalsExtension(deps)(pi as never);
	return {
		tools,
		handlers,
		sentMessages,
		notifications,
		ctx,
		call(name: string, params: unknown) {
			const execute = tools.get(name);
			assert.ok(execute, `tool ${name} must be registered`);
			return execute("call-1", params, undefined, undefined, ctx);
		},
		async sessionStart() {
			await handlers.get("session_start")?.(undefined, ctx);
		},
		async sessionShutdown() {
			await handlers.get("session_shutdown")?.(undefined, ctx);
		},
	};
}

function okAvailability(sessionId = TARGET.sessionId) {
	return { ok: true as const, target: { sessionId } };
}

describe("background-terminals tools end-to-end (mock Rex client)", () => {
	it("bg_status captures live output from Rex and reports it", async () => {
		const client = new MockRexClient();
		const harness = createHarness({ createRexClient: () => client });
		await harness.sessionStart();

		const started = (await harness.call("bg_start", {
			command: "npm run dev",
			title: "dev server",
		})) as { details: { id: string } };
		const id = started.details.id;
		assert.match(id, /^bt-\d+$/);

		const blockId = [...client.blocks.keys()][0];
		client.blocks.get(blockId)!.output = "live server logs";
		const status = (await harness.call("bg_status", { id })) as {
			content: Array<{ text: string }>;
			details: Record<string, unknown>;
		};
		assert.match(status.content[0].text, /live server logs/);
		assert.equal(status.details.id, id);
		assert.ok(client.captureCalls >= 1, "bg_status must capture from Rex");
		await harness.sessionShutdown();
	});

	it("bg_status throws UnknownTerminalError for unknown ids", async () => {
		const client = new MockRexClient();
		const harness = createHarness({ createRexClient: () => client });
		await harness.sessionStart();
		await assert.rejects(() => harness.call("bg_status", { id: "bt-404" }), /unknown terminal id/i);
		await harness.sessionShutdown();
	});

	it("natural exit queues exactly one follow-up; bg_kill and bg_status on settled ids do not duplicate it", async () => {
		const client = new MockRexClient();
		const harness = createHarness({ createRexClient: () => client });
		await harness.sessionStart();

		const started = (await harness.call("bg_start", {
			command: "x",
			title: "t",
		})) as { details: { id: string } };
		const id = started.details.id;
		const blockId = [...client.blocks.keys()][0];

		client.emit({ type: "child_exited", blockId, exitCode: 0 });
		await until(() => harness.sentMessages.length === 1, "follow-up not delivered");
		const sent = harness.sentMessages[0];
		assert.equal(sent.message.customType, "background-terminal-result");
		assert.equal(sent.message.details?.id, id);
		assert.equal(sent.message.details?.status, "done");
		assert.equal(sent.message.details?.exit, "exit 0");

		// bg_status on the settled entry returns the settlement itself and
		// consumes the pending follow-up (already delivered — no duplicate).
		await harness.call("bg_status", { id });
		// bg_kill on the already-settled entry reports it without a new result.
		const kill = (await harness.call("bg_kill", { ids: [id] })) as {
			content: Array<{ text: string }>;
		};
		assert.match(kill.content[0].text, /was already done/);
		await new Promise((resolve) => setTimeout(resolve, 30));
		assert.equal(
			harness.sentMessages.length,
			1,
			"tool calls on settled entries must not re-deliver the result",
		);
		await harness.sessionShutdown();
	});

	it("session_shutdown without a prior session_start never checks Rex availability", async () => {
		let checkCalls = 0;
		const harness = createHarness({
			checkRexAvailable: async () => {
				checkCalls++;
				return okAvailability();
			},
		});
		await harness.sessionShutdown();
		assert.equal(checkCalls, 0, "shutdown must not trigger ensureInitialized");
	});

	it("unavailable Rex warns once and retries the check on later calls", async () => {
		let ok = false;
		let checkCalls = 0;
		const client = new MockRexClient();
		const harness = createHarness({
			checkRexAvailable: async () => {
				checkCalls++;
				return ok ? okAvailability() : { ok: false, reason: "rex down" };
			},
			createRexClient: () => client,
		});
		// session_start alone must NOT run the availability check (starting pi
		// must never create a Rex session); the first tool call triggers it.
		await harness.sessionStart();
		assert.equal(checkCalls, 0, "session_start must not check Rex availability");
		assert.equal(harness.notifications.length, 0);

		// Unavailable: every tool fails with the clear error and re-checks.
		await assert.rejects(() => harness.call("bg_list", {}), /require Rex/);
		assert.equal(checkCalls, 1);
		assert.equal(harness.notifications.length, 1, "warned once");
		await assert.rejects(() => harness.call("bg_list", {}), /require Rex/);
		assert.equal(checkCalls, 2, "failed init must not be cached");
		await assert.rejects(() => harness.call("bg_list", {}), /require Rex/);
		assert.equal(checkCalls, 3);
		assert.equal(
			harness.notifications.length,
			1,
			"the user is warned exactly once",
		);

		// Rex comes back: the next call succeeds cleanly.
		ok = true;
		const listing = (await harness.call("bg_list", {})) as {
			content: Array<{ text: string }>;
		};
		assert.match(listing.content[0].text, /No background terminals/);
		assert.equal(harness.notifications.length, 1);
		await harness.sessionShutdown();
	});

	it("session_start does not check Rex availability in UI or headless mode — init is deferred to the first bg_* call", async () => {
		for (const hasUI of [true, false]) {
			let checkCalls = 0;
			const client = new MockRexClient();
			const harness = createHarness({
				checkRexAvailable: async () => {
					checkCalls++;
					return okAvailability();
				},
				createRexClient: () => client,
			});
			harness.ctx.hasUI = hasUI;
			await harness.sessionStart();
			assert.equal(
				checkCalls,
				0,
				`session_start (hasUI=${hasUI}) must not check Rex availability`,
			);
			// The first bg_* tool call initializes lazily.
			const listing = (await harness.call("bg_list", {})) as {
				content: Array<{ text: string }>;
			};
			assert.match(listing.content[0].text, /No background terminals/);
			assert.equal(checkCalls, 1, "first tool call runs the check exactly once");
			// A second call reuses the cached init.
			await harness.call("bg_list", {});
			assert.equal(checkCalls, 1, "successful init is cached (single-flight)");
			await harness.sessionShutdown();
		}
	});

	it("session_shutdown during an in-flight availability check aborts it cleanly and never initializes", async () => {
		let checkCalls = 0;
		let seenSignal: AbortSignal | undefined;
		const client = new MockRexClient();
		const harness = createHarness({
			checkRexAvailable: (signal?: AbortSignal) => {
				checkCalls++;
				seenSignal = signal;
				return new Promise((resolve) => {
					// Simulate a slow check that only resolves once aborted (the
					// real CLI client kills the rex child and rejects on abort).
					signal?.addEventListener(
						"abort",
						() => resolve({ ok: false as const, reason: "aborted" }),
						{ once: true },
					);
				});
			},
			createRexClient: () => client,
		});
		await harness.sessionStart();
		assert.equal(checkCalls, 0, "session_start must not start the check");

		// Start a bg_* call whose availability check stays in flight, then shut
		// the session down while it is running.
		const pendingCall = harness.call("bg_list", {});
		await until(() => checkCalls === 1, "check did not start");
		assert.ok(seenSignal instanceof AbortSignal, "the check receives an AbortSignal");
		await harness.sessionShutdown();
		assert.ok(seenSignal!.aborted, "shutdown aborts the in-flight check");
		await assert.rejects(() => pendingCall, /require Rex/);
		assert.equal(harness.notifications.length, 0, "no warning for an aborted check");

		// After shutdown, tool calls fail immediately without re-checking.
		await assert.rejects(() => harness.call("bg_list", {}), /require Rex/);
		assert.equal(checkCalls, 1, "no new availability check after shutdown");
	});

	it("headless session_start with the real CLI client runs no rex command; the first bg_* call creates exactly one pi-bg session", async () => {
		// Fake `rex` on PATH that logs every invocation and answers:
		// whoami → no bound session (pi launched outside Rex), ls → no
		// sessions, new → a fresh pi-bg session.
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rex-fake-ext-"));
		const logFile = path.join(tmpDir, "rex.log");
		const fakeRex = path.join(tmpDir, "rex");
		fs.writeFileSync(
			fakeRex,
			`#!/bin/sh\necho "$*" >> ${JSON.stringify(logFile)}\ncase "$1" in\n  whoami) echo '{}' ;;\n  ls) echo '[]' ;;\n  new) echo '{"session_id":"session:pi-bg-1"}' ;;\n  *) echo "unexpected: $*" >&2; exit 1 ;;\nesac\n`,
			{ mode: 0o755 },
		);
		const prevPath = process.env.PATH;
		process.env.PATH = `${tmpDir}${path.delimiter}${prevPath ?? ""}`;
		try {
			const readLog = () =>
				fs.existsSync(logFile)
					? fs
							.readFileSync(logFile, "utf8")
							.split("\n")
							.map((line) => line.trim())
							.filter(Boolean)
					: [];
			// No deps: the real checkRexAvailable + createCliRexClient.
			const harness = createHarness();
			harness.ctx.hasUI = false; // headless / `pi --mode rpc` probe
			await harness.sessionStart();
			assert.deepEqual(
				readLog(),
				[],
				"starting pi (even headless) must not run any rex command or create a session",
			);

			const listing = (await harness.call("bg_list", {})) as {
				content: Array<{ text: string }>;
			};
			assert.match(listing.content[0].text, /No background terminals/);
			assert.deepEqual(
				readLog().filter((line) => line.startsWith("new ")),
				["new pi-bg --json"],
				"the first bg_* call creates exactly one pi-bg session",
			);

			// The successful init is cached: further listings spawn no new session.
			await harness.call("bg_list", {});
			assert.deepEqual(
				readLog().filter((line) => line.startsWith("new ")),
				["new pi-bg --json"],
			);
			await harness.sessionShutdown();
			assert.deepEqual(
				readLog().filter((line) => line.startsWith("new ")),
				["new pi-bg --json"],
				"shutdown must not create another session",
			);
		} finally {
			process.env.PATH = prevPath;
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});
});
