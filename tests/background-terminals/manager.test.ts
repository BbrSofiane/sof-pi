import { strict as assert } from "node:assert";
import { describe, it } from "node:test";

import type {
	TerminalSnapshot,
} from "../../extensions/background-terminals/src/domain.ts";
import {
	MAX_RUNNING,
	MAX_TRACKED,
	TerminalManager,
} from "../../extensions/background-terminals/src/manager.ts";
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

interface MockBlock {
	blockId: string;
	command: string;
	title: string;
	cwd: string;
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
	createCalls: Array<{ command: string; title: string; cwd: string }> = [];
	/** Ordered record of capture/close calls per block, to prove kill captures
	 * final output BEFORE closing the block. */
	opsLog: string[] = [];
	/** Hook that runs inside createDetachedBlock before it resolves (the
	 * fast-exit race: events can fire before the caller knows the blockId). */
	onCreated?: (block: MockBlock) => void;
	/** Hook awaited inside captureOutput (gates capture-then-settle races). */
	onCapture?: (blockId: string) => Promise<void> | void;
	captureFailures = 0;
	/** Raw session.view payload served by getSessionView. */
	sessionView: unknown = { session_id: TARGET.sessionId, windows: [] };
	moveCalls: RexMovePlacement[] = [];
	focusCalls: string[] = [];
	writes: Array<{ blockId: string; data: string }> = [];
	keyPresses: Array<{ blockId: string; keys: string[] }> = [];

	eventListeners = new Set<(event: RexEvent) => void>();
	onReconnect?: () => Promise<void>;
	subscriptionClosed = false;

	emit(event: RexEvent) {
		for (const listener of [...this.eventListeners]) listener(event);
	}

	subscribeEvents(
		_target: RexTarget,
		options?: { onReconnect?: () => Promise<void> },
	): RexEventSubscription {
		this.onReconnect = options?.onReconnect;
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

	async createDetachedBlock(
		_target: RexTarget,
		options: { command: string; title: string; cwd: string },
	) {
		this.createCalls.push(options);
		const blockId = `block:${++this.blockCounter}`;
		this.blocks.set(blockId, {
			blockId,
			command: options.command,
			title: options.title,
			cwd: options.cwd,
			closed: false,
			output: "",
			lastExit: null,
			ports: [],
			placement: "detached",
		});
		const block = this.blocks.get(blockId)!;
		if (this.onCreated) await this.onCreated(block);
		return { blockId };
	}

	async captureOutput(_target: RexTarget, blockId: string) {
		this.opsLog.push(`capture:${blockId}`);
		if (this.onCapture) await this.onCapture(blockId);
		const block = this.blocks.get(blockId);
		if (!block || block.closed) {
			this.captureFailures++;
			throw new Error("capture failed: block closed");
		}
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
		return { status: "ok", ports: block.ports, processes: [] };
	}

	async closeBlock(_target: RexTarget, blockId: string) {
		this.opsLog.push(`close:${blockId}`);
		const block = this.blocks.get(blockId);
		if (block && !block.closed) {
			block.closed = true;
			// Rex emits block_closed when a block is closed.
			this.emit({ type: "block_closed", blockId });
		}
	}

	async listBlocks(): Promise<RexBlockInfo[]> {
		return [...this.blocks.values()].map((block) => ({
			blockId: block.blockId,
			label: block.title,
			placement: block.placement,
		}));
	}
	async getSessionView(): Promise<RexSessionView> {
		return this.sessionView as RexSessionView;
	}
	async moveBlock(_target: RexTarget, placement: RexMovePlacement) {
		this.moveCalls.push(placement);
		const block = this.blocks.get(placement.blockId);
		if (block) block.placement = "placed";
	}
	async detachBlock(_target: RexTarget, blockId: string) {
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

interface SettleCall {
	snap: TerminalSnapshot;
	consumed: boolean;
}

function newManager(client = new MockRexClient()) {
	const manager = new TerminalManager(client, TARGET);
	const settles: SettleCall[] = [];
	manager.view.setOnSettled((snap, consumed) => {
		settles.push({ snap, consumed });
	});
	return { manager, client, settles };
}

async function until(cond: () => boolean, message = "condition not met") {
	const start = Date.now();
	while (!cond()) {
		if (Date.now() - start > 2_000) throw new Error(message);
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

describe("TerminalManager", () => {
	it("start() creates a detached block and returns a running snapshot", async () => {
		const { manager, client } = newManager();
		const snap = await manager.start({
			command: "sleep 100",
			title: "dev server",
			cwd: "/tmp",
		});
		assert.equal(snap.status, "running");
		assert.equal(snap.placement, "detached");
		assert.match(snap.blockId, /^block:\d+$/);
		assert.equal(snap.output.text, "");
		assert.deepEqual(client.createCalls, [
			{ command: "sleep 100", title: "dev server", cwd: "/tmp" },
		]);
		assert.equal(manager.view.size(), 1);
		await manager.disposeAll();
	});

	it("start() updates pid and ports from process_changed / ports_changed events", async () => {
		const { manager, client } = newManager();
		const snap = await manager.start({ command: "npm dev", title: "t", cwd: "/tmp" });
		client.emit({
			type: "process_changed",
			blockId: snap.blockId,
			pid: 4242,
			name: "node",
			generation: 1,
		});
		client.emit({
			type: "ports_changed",
			blockId: snap.blockId,
			ports: [{ port: 3000, address: "127.0.0.1", protocol: "tcp" }],
		});
		await until(() => manager.view.get(snap.id)?.pid === 4242, "pid not updated");
		await until(
			() => (manager.view.get(snap.id)?.ports.length ?? 0) === 1,
			"ports not updated",
		);
		assert.deepEqual(manager.view.get(snap.id)?.ports, [
			{ port: 3000, address: "127.0.0.1", protocol: "tcp" },
		]);
		await manager.disposeAll();
	});

	it("start() enforces MAX_RUNNING", async () => {
		const { manager } = newManager();
		for (let i = 0; i < MAX_RUNNING; i++) {
			await manager.start({ command: `sleep ${i}`, title: `t${i}`, cwd: "/tmp" });
		}
		await assert.rejects(
			() => manager.start({ command: "sleep 9", title: "t9", cwd: "/tmp" }),
			/max 8 background terminals/i,
		);
		await manager.disposeAll();
	});

	it("fast exit race: child_exited buffered before createDetachedBlock resolves", async () => {
		const { manager, client, settles } = newManager();
		client.onCreated = (block) => {
			block.output = "instant death";
			// Fires before start() knows the blockId → must be buffered.
			client.emit({ type: "child_exited", blockId: block.blockId, exitCode: 0 });
		};
		const snap = await manager.start({ command: "false", title: "t", cwd: "/tmp" });
		assert.equal(snap.status, "done");
		assert.equal(snap.exitCode, 0);
		assert.equal(snap.output.text, "instant death");
		assert.equal(settles.length, 1);
		assert.equal(settles[0].consumed, false);
		await manager.disposeAll();
	});

	it("fast exit race: last_exit already set on the initial getBlockProcess probe", async () => {
		const { manager, client, settles } = newManager();
		client.onCreated = (block) => {
			block.output = "crashed early";
			block.lastExit = { exit_code: 3, error: "boom" };
		};
		const snap = await manager.start({ command: "x", title: "t", cwd: "/tmp" });
		assert.equal(snap.status, "failed");
		assert.equal(snap.exitCode, 3);
		assert.equal(snap.errorText, "boom");
		assert.equal(snap.output.text, "crashed early");
		assert.equal(settles.length, 1);
		await manager.disposeAll();
	});

	it("natural exit via child_exited captures final output before settling and differentiates done vs failed", async () => {
		for (const [exitCode, expected] of [
			[0, "done"],
			[137, "failed"],
		] as const) {
			const { manager, client, settles } = newManager();
			const snap = await manager.start({ command: "x", title: "t", cwd: "/tmp" });
			client.blocks.get(snap.blockId)!.output = "final logs";
			client.emit({
				type: "child_exited",
				blockId: snap.blockId,
				exitCode,
			});
			await until(
				() => manager.view.get(snap.id)?.status === expected,
				`did not settle as ${expected}`,
			);
			assert.equal(settles.length, 1, "onSettled invoked exactly once");
			assert.equal(settles[0].consumed, false);
			assert.equal(settles[0].snap.output.text, "final logs");
			assert.equal(settles[0].snap.exitCode, exitCode);
			await manager.disposeAll();
		}
	});

	it("manual close via block_closed while running settles as killed and invokes onSettled", async () => {
		const { manager, client, settles } = newManager();
		const snap = await manager.start({ command: "x", title: "t", cwd: "/tmp" });
		client.blocks.get(snap.blockId)!.closed = true;
		client.emit({ type: "block_closed", blockId: snap.blockId });
		await until(
			() => manager.view.get(snap.id)?.status === "killed",
			"did not settle as killed",
		);
		assert.equal(settles.length, 1);
		assert.equal(settles[0].consumed, false);
		await manager.disposeAll();
	});

	it("status(id) refreshes output, pid and ports from Rex while open, and returns cached output when closed", async () => {
		const { manager, client } = newManager();
		const snap = await manager.start({ command: "x", title: "t", cwd: "/tmp" });
		const block = client.blocks.get(snap.blockId)!;
		block.output = "progress so far";
		block.pid = 777;
		block.ports = [{ port: 4000, address: "127.0.0.1", protocol: "tcp" }];
		const refreshed = await manager.status(snap.id);
		assert.equal(refreshed.output.text, "progress so far");
		assert.equal(refreshed.pid, 777);
		assert.deepEqual(refreshed.ports, [
			{ port: 4000, address: "127.0.0.1", protocol: "tcp" },
		]);

		// Settle via natural exit, then close the block (the natural exit leaves
		// it open) and make Rex's scrollback unavailable, to prove status()
		// serves the cached output instead of capturing.
		client.emit({ type: "child_exited", blockId: snap.blockId, exitCode: 0 });
		await until(() => manager.view.get(snap.id)?.status === "done");
		block.closed = true;
		block.output = "scrollback gone";
		const capturesBefore = client.opsLog.filter((op) => op.startsWith("capture:")).length;
		const cached = await manager.status(snap.id);
		assert.equal(cached.output.text, "progress so far");
		assert.equal(
			client.opsLog.filter((op) => op.startsWith("capture:")).length,
			capturesBefore,
			"status() must not capture when the block is settled",
		);
		await manager.disposeAll();
	});

	it("kill() captures final output BEFORE closing the block, marks the settle consumed, and reports truthfully", async () => {
		const { manager, client, settles } = newManager();
		const snap = await manager.start({ command: "x", title: "t", cwd: "/tmp" });
		client.blocks.get(snap.blockId)!.output = "final output";

		const report = await manager.kill([snap.id]);
		assert.equal(report.length, 1);
		assert.equal(report[0].wasRunning, true);
		assert.equal(report[0].killed, true);
		assert.equal(report[0].status, "killed");
		assert.equal(manager.view.get(snap.id)?.status, "killed");
		assert.equal(manager.view.get(snap.id)?.output.text, "final output");
		assert.equal(
			client.blocks.get(snap.blockId)!.closed,
			true,
			"kill must close the Rex block",
		);
		const captureIndex = client.opsLog.indexOf(`capture:${snap.blockId}`);
		const closeIndex = client.opsLog.indexOf(`close:${snap.blockId}`);
		assert.ok(captureIndex !== -1 && closeIndex !== -1);
		assert.ok(captureIndex < closeIndex, "capture must precede closeBlock");
		assert.equal(settles.length, 1);
		assert.equal(settles[0].consumed, true, "kill marks the settle consumed");
	});

	it("kill() reports already-settled ids as not killed", async () => {
		const { manager, client } = newManager();
		const snap = await manager.start({ command: "x", title: "t", cwd: "/tmp" });
		client.emit({ type: "child_exited", blockId: snap.blockId, exitCode: 0 });
		await until(() => manager.view.get(snap.id)?.status === "done");

		const report = await manager.kill([snap.id]);
		assert.equal(report[0].wasRunning, false);
		assert.equal(report[0].killed, false);
		assert.equal(report[0].status, "done");
		assert.equal(report[0].exit, "exit 0");
		await manager.disposeAll();
	});

	it("kill() handles the natural-exit race truthfully (probe sees last_exit before closing)", async () => {
		const { manager, client } = newManager();
		const snap = await manager.start({ command: "x", title: "t", cwd: "/tmp" });
		// The process exited naturally but the event has not been delivered.
		const block = client.blocks.get(snap.blockId)!;
		block.output = "natural exit logs";
		block.lastExit = { exit_code: 0 };

		const report = await manager.kill([snap.id]);
		assert.equal(report[0].wasRunning, true);
		assert.equal(report[0].killed, false, "natural exit must not claim the kill");
		assert.equal(report[0].status, "done");
		assert.equal(manager.view.get(snap.id)?.output.text, "natural exit logs");
		await manager.disposeAll();
	});

	it("view.requestKill() kills without marking the settle consumed", async () => {
		const { manager, settles } = newManager();
		const snap = await manager.start({ command: "x", title: "t", cwd: "/tmp" });
		manager.view.requestKill(snap.id);
		await until(() => manager.view.get(snap.id)?.status === "killed");
		assert.equal(settles.length, 1);
		assert.equal(settles[0].consumed, false, "UI kills are not consumed");
		await manager.disposeAll();
	});

	it("prunes settled entries beyond MAX_TRACKED and closes pruned keep-open blocks", async () => {
		const { manager, client } = newManager();
		// 5 rounds × MAX_RUNNING naturally-exited terminals (blocks stay open).
		for (let round = 0; round < 5; round++) {
			const snaps: TerminalSnapshot[] = [];
			for (let i = 0; i < MAX_RUNNING; i++) {
				snaps.push(
					await manager.start({ command: `x`, title: `r${round}t${i}`, cwd: "/tmp" }),
				);
			}
			for (const snap of snaps) {
				client.emit({ type: "child_exited", blockId: snap.blockId, exitCode: 0 });
			}
			await until(
				() =>
					snaps.every(
						(snap) => manager.view.get(snap.id)?.status !== "running",
					),
				`round ${round} did not settle`,
			);
		}
		assert.equal(manager.view.size(), MAX_TRACKED);
		// The 8 oldest entries (round 0) were pruned; their keep-open blocks were
		// closed so the manager doesn't leak exit.on_completion: false blocks.
		for (let i = 1; i <= MAX_RUNNING; i++) {
			assert.ok(
				client.opsLog.includes(`close:block:${i}`),
				`pruned keep-open block:${i} must be closed`,
			);
		}
		await manager.disposeAll();
	});

	it("disposeAll() stops the event stream and closes all open blocks", async () => {
		const { manager, client } = newManager();
		const running = await manager.start({ command: "a", title: "a", cwd: "/tmp" });
		const running2 = await manager.start({ command: "b", title: "b", cwd: "/tmp" });
		const settled = await manager.start({ command: "c", title: "c", cwd: "/tmp" });
		client.emit({ type: "child_exited", blockId: settled.blockId, exitCode: 1 });
		await until(() => manager.view.get(settled.id)?.status === "failed");

		await manager.disposeAll();
		assert.equal(client.subscriptionClosed, true, "event stream must be closed");
		for (const snap of [running, running2, settled]) {
			assert.equal(
				client.blocks.get(snap.blockId)!.closed,
				true,
				"every open block must be closed on teardown",
			);
			assert.equal(manager.view.get(snap.id), undefined);
		}
		await assert.rejects(
			() => manager.start({ command: "d", title: "d", cwd: "/tmp" }),
			/shutting down/i,
		);
	});

	it("status() throws UnknownTerminalError for unknown ids", async () => {
		const { manager } = newManager();
		await assert.rejects(
			() => manager.status("bt-404"),
			/unknown terminal id/i,
		);
		await manager.disposeAll();
	});

	it("status() awaits settlement when the process probe detects an exit (never half-settled running with exitCode)", async () => {
		const { manager, client } = newManager();
		const snap = await manager.start({ command: "x", title: "t", cwd: "/tmp" });
		// The process exited but the child_exited event has not been delivered.
		const block = client.blocks.get(snap.blockId)!;
		block.output = "late logs";
		block.lastExit = { exit_code: 2, error: "boom" };

		// No polling needed: status() itself awaits the capture+settle.
		const result = await manager.status(snap.id);
		assert.equal(result.status, "failed");
		assert.equal(result.exitCode, 2);
		assert.equal(result.errorText, "boom");
		assert.equal(result.output.text, "late logs");
		await manager.disposeAll();
	});

	it("block_closed arriving during the natural-exit capture preserves done/failed status", async () => {
		const { manager, client, settles } = newManager();
		const snap = await manager.start({ command: "x", title: "t", cwd: "/tmp" });
		let releaseCapture: () => void = () => {};
		const captureStarted = new Promise<void>((resolve) => {
			releaseCapture = resolve;
		});
		let releaseGate: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			releaseGate = resolve;
		});
		client.onCapture = () => {
			releaseCapture();
			return gate;
		};
		client.blocks.get(snap.blockId)!.output = "final logs";
		client.emit({ type: "child_exited", blockId: snap.blockId, exitCode: 0 });
		await captureStarted;
		// Rex closes the block while the natural-exit capture is in flight: the
		// entry must keep its truthful natural status, not be marked killed.
		client.emit({ type: "block_closed", blockId: snap.blockId });
		releaseGate();
		await until(
			() => manager.view.get(snap.id)?.status === "done",
			"did not settle as done",
		);
		assert.equal(settles.length, 1);
		assert.equal(settles[0].snap.status, "done");
		assert.equal(settles[0].snap.exitCode, 0);
		await manager.disposeAll();
	});

	it("block_closed after settle marks the entry closed: open() fails and disposeAll() skips closeBlock", async () => {
		const { manager, client } = newManager();
		const snap = await manager.start({ command: "x", title: "t", cwd: "/tmp" });
		client.emit({ type: "child_exited", blockId: snap.blockId, exitCode: 0 });
		await until(() => manager.view.get(snap.id)?.status === "done");
		// Rex reports the block closed AFTER the settle (out-of-band close).
		client.blocks.get(snap.blockId)!.closed = true;
		client.emit({ type: "block_closed", blockId: snap.blockId });

		await assert.rejects(
			() => manager.open(snap.id),
			/is closed and can no longer be opened in rex/i,
		);

		const closeOps = () =>
			client.opsLog.filter((op) => op === `close:${snap.blockId}`).length;
		assert.equal(closeOps(), 0);
		await manager.disposeAll();
		assert.equal(
			closeOps(),
			0,
			"disposeAll must not re-close an already-closed block",
		);
	});

	it("concurrent kill() calls coalesce into a single closeBlock without spurious errorText", async () => {
		const { manager, client } = newManager();
		const snap = await manager.start({ command: "x", title: "t", cwd: "/tmp" });
		client.blocks.get(snap.blockId)!.output = "final output";

		const [reportA, reportB] = await Promise.all([
			manager.kill([snap.id]),
			manager.kill([snap.id]),
		]);
		assert.equal(reportA[0].killed, true);
		assert.equal(reportB[0].killed, true);
		assert.equal(reportA[0].status, "killed");
		assert.equal(manager.view.get(snap.id)?.status, "killed");
		assert.equal(
			manager.view.get(snap.id)?.errorText,
			undefined,
			"a clean kill must not carry a failure errorText",
		);
		assert.equal(
			client.opsLog.filter((op) => op === `close:${snap.blockId}`).length,
			1,
			"closeBlock must be called exactly once",
		);
	});

	it("disposeAll() waits for an in-flight start() and its rollback closeBlock", async () => {
		const { manager, client } = newManager();
		let releaseCreate: () => void = () => {};
		const createGate = new Promise<void>((resolve) => {
			releaseCreate = resolve;
		});
		client.onCreated = async () => {
			await createGate;
		};

		const startPromise = manager.start({ command: "x", title: "t", cwd: "/tmp" });
		const disposePromise = manager.disposeAll();
		const outcome = await Promise.race([
			disposePromise.then(() => "disposed" as const),
			new Promise<"pending">((resolve) => setTimeout(() => resolve("pending"), 50)),
		]);
		assert.equal(outcome, "pending", "disposeAll must wait for the in-flight start");

		releaseCreate();
		await assert.rejects(() => startPromise, /shut down while starting/i);
		await disposePromise;
		const blockId = [...client.blocks.keys()][0];
		assert.equal(
			client.blocks.get(blockId)!.closed,
			true,
			"the rollback must close the just-created block",
		);
	});

	it("resolveAnchor propagates getSessionView failures instead of masking them", async () => {
		const { manager, client } = newManager();
		const snap = await manager.start({ command: "x", title: "t", cwd: "/tmp" });
		client.getSessionView = async () => {
			throw new Error("rex socket down");
		};
		await assert.rejects(
			() => manager.open(snap.id),
			/Failed to inspect Rex session view: rex socket down/,
		);
		await manager.disposeAll();
	});

	it("onReconnect settles running entries whose block vanished from the session", async () => {
		const { manager, client, settles } = newManager();
		const snap = await manager.start({ command: "x", title: "t", cwd: "/tmp" });
		client.blocks.delete(snap.blockId);

		await client.onReconnect?.();
		await until(
			() => manager.view.get(snap.id)?.status === "killed",
			"did not settle as killed after reconnect",
		);
		assert.equal(settles.length, 1);
		await manager.disposeAll();
	});
});
