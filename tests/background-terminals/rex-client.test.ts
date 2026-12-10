import { strict as assert } from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";

import {
	checkRexAvailable,
	createCliRexClient,
	normalizeBlockList,
	normalizePortsInfo,
	normalizeProcessInfo,
	normalizeSessionView,
	parseRexEventLine,
	type RexEvent,
} from "../../extensions/background-terminals/src/rex-client.ts";

function sessionEvent(event: unknown) {
	return JSON.stringify({ type: "session_event", payload: { session_id: "session:x", event } });
}

function blockEvent(name: string, payload: unknown, creator = "com.superlogical.terminal") {
	return sessionEvent({
		type: "block_event",
		payload: { block_id: "block:1", creator_name: creator, name, payload },
	});
}

describe("parseRexEventLine", () => {
	it("parses child_exited with exit code and optional error", () => {
		const event = parseRexEventLine(
			blockEvent("child_exited", { exit_code: 0 }),
		);
		assert.deepEqual(event, { type: "child_exited", blockId: "block:1", exitCode: 0, error: undefined });

		const failed = parseRexEventLine(
			blockEvent("child_exited", { exit_code: 137, error: "oom" }),
		);
		assert.deepEqual(failed, { type: "child_exited", blockId: "block:1", exitCode: 137, error: "oom" });
	});

	it("parses process_changed with foreground pid and generation", () => {
		const event = parseRexEventLine(
			blockEvent("process_changed", {
				foreground: { pid: 123, name: "node" },
				generation: 2,
			}),
		);
		assert.deepEqual(event, {
			type: "process_changed",
			blockId: "block:1",
			pid: 123,
			name: "node",
			generation: 2,
		});

		const idle = parseRexEventLine(
			blockEvent("process_changed", { foreground: null, generation: 3 }),
		);
		assert.deepEqual(idle, {
			type: "process_changed",
			blockId: "block:1",
			pid: undefined,
			name: undefined,
			generation: 3,
		});
	});

	it("parses ports_changed into ListeningPort list", () => {
		const event = parseRexEventLine(
			blockEvent("ports_changed", {
				status: "ok",
				ports: [
					{ port: 3000, address: "127.0.0.1", protocol: "tcp", pid: 42, first_seen_at: "t" },
					{ port: 5432, address: "::1", protocol: "tcp" },
				],
				processes: [],
			}),
		);
		assert.deepEqual(event, {
			type: "ports_changed",
			blockId: "block:1",
			ports: [
				{ port: 3000, address: "127.0.0.1", protocol: "tcp" },
				{ port: 5432, address: "::1", protocol: "tcp" },
			],
		});
	});

	it("parses block_closed", () => {
		const event = parseRexEventLine(
			sessionEvent({ type: "block_closed", payload: { block_id: "block:7" } }),
		);
		assert.deepEqual(event, { type: "block_closed", blockId: "block:7" });
	});

	it("ignores events from other block creators", () => {
		assert.equal(
			parseRexEventLine(blockEvent("child_exited", { exit_code: 1 }, "com.other.thing")),
			undefined,
		);
	});

	it("ignores malformed and irrelevant lines", () => {
		assert.equal(parseRexEventLine(""), undefined);
		assert.equal(parseRexEventLine("not json"), undefined);
		assert.equal(parseRexEventLine("{}"), undefined);
		assert.equal(parseRexEventLine(JSON.stringify({ type: "other" })), undefined);
		assert.equal(
			parseRexEventLine(sessionEvent({ type: "block_event", payload: {} })),
			undefined,
		);
		assert.equal(
			parseRexEventLine(blockEvent("unknown_event", {})),
			undefined,
		);
		assert.equal(
			parseRexEventLine(
				sessionEvent({ type: "block_closed", payload: {} }),
			),
			undefined,
		);
	});

	it("filters out unrelated events when pumping a mixed stream", () => {
		const lines = [
			"rex: listening for events",
			blockEvent("child_exited", { exit_code: 2 }),
		];
		const events: RexEvent[] = [];
		for (const line of lines) {
			const event = parseRexEventLine(line);
			if (event) events.push(event);
		}
		assert.equal(events.length, 1);
		assert.equal(events[0].type, "child_exited");
	});
});

describe("normalizeProcessInfo", () => {
	it("normalizes the snake_case rex process payload into camelCase", () => {
		const info = normalizeProcessInfo({
			last_exit: { exit_code: 3, error: "boom" },
			child: { pid: 42, name: "sh" },
			foreground: { pid: 43, name: "node" },
		});
		assert.deepEqual(info, {
			lastExit: { exit_code: 3, error: "boom" },
			child: { pid: 42, name: "sh" },
			foreground: { pid: 43, name: "node" },
		});
	});

	it("maps a null last_exit to a null lastExit", () => {
		const info = normalizeProcessInfo({ last_exit: null, child: null });
		assert.deepEqual(info, {
			lastExit: null,
			child: null,
			foreground: null,
		});
	});

	it("tolerates missing or malformed fields", () => {
		assert.deepEqual(normalizeProcessInfo({}), {
			lastExit: null,
			child: null,
			foreground: null,
		});
		assert.deepEqual(normalizeProcessInfo(undefined), {
			lastExit: null,
			child: null,
			foreground: null,
		});
		const malformed = normalizeProcessInfo({
			last_exit: { exit_code: "not-a-number" },
			child: { pid: "x", name: "sh" },
			foreground: { pid: 7 },
		});
		assert.deepEqual(malformed, {
			lastExit: null,
			child: null,
			foreground: { pid: 7 },
		});
	});
});

describe("normalizeBlockList", () => {
	it("reads the blocks array out of the session.list_blocks payload", () => {
		const blocks = normalizeBlockList({
			blocks: [
				{
					block_id: "block:1",
					label: "pi bg",
					placement: "placed",
					window_id: "win:1",
				},
				{ block_id: "block:2", label: "hidden", placement: "detached" },
			],
		});
		assert.deepEqual(blocks, [
			{ blockId: "block:1", label: "pi bg", placement: "placed", windowId: "win:1" },
			{ blockId: "block:2", label: "hidden", placement: "detached" },
		]);
	});

	it("tolerates a top-level array, malformed entries, and non-object payloads", () => {
		assert.deepEqual(normalizeBlockList([{ block_id: "b1" }]), [
			{ blockId: "b1", label: "", placement: "detached" },
		]);
		assert.deepEqual(
			normalizeBlockList({ blocks: [null, {}, { nope: 1 }] }),
			[],
		);
		assert.deepEqual(normalizeBlockList(undefined), []);
	});
});

describe("normalizeSessionView", () => {
	it("normalizes windows, collecting block ids across layers", () => {
		const view = normalizeSessionView({
			session_id: "session:1",
			active_window_id: "win:2",
			windows: [
				{
					window_id: "win:1",
					label: "main",
					focused_block_id: "block:a",
					layers: [
						{ block_ids: ["block:a", "block:b"] },
						{ blocks: [{ block_id: "block:c" }] },
					],
				},
				{
					window_id: "win:2",
					focused_block_id: "block:d",
					block_ids: ["block:d", "block:a"],
				},
			],
		});
		assert.deepEqual(view, {
			sessionId: "session:1",
			activeWindowId: "win:2",
			windows: [
				{
					windowId: "win:1",
					label: "main",
					focusedBlockId: "block:a",
					blockIds: ["block:a", "block:b", "block:c"],
				},
				{
					windowId: "win:2",
					focusedBlockId: "block:d",
					blockIds: ["block:d", "block:a"],
				},
			],
		});
	});

	it("tolerates missing windows and malformed payloads", () => {
		assert.deepEqual(normalizeSessionView({ session_id: "s", windows: null }), {
			sessionId: "s",
			windows: [],
		});
		assert.deepEqual(normalizeSessionView(undefined), {
			sessionId: "",
			windows: [],
		});
		assert.deepEqual(
			normalizeSessionView({ windows: [{ window_id: "w" }] }),
			{ sessionId: "", windows: [{ windowId: "w", blockIds: [] }] },
		);
	});
});

describe("normalizePortsInfo", () => {
	it("normalizes the snake_case rex ports payload", () => {
		const info = normalizePortsInfo({
			status: "ok",
			ports: [
				{ port: 3000, address: "127.0.0.1", protocol: "tcp", pid: 42 },
				{ port: 5432, address: "::1", protocol: "udp" },
			],
			processes: [{ pid: 42 }],
		});
		assert.deepEqual(info, {
			status: "ok",
			ports: [
				{ port: 3000, address: "127.0.0.1", protocol: "tcp", pid: 42 },
				{ port: 5432, address: "::1", protocol: "udp" },
			],
			processes: [{ pid: 42 }],
		});
	});

	it("normalizes a null or omitted ports list to an empty array instead of throwing", () => {
		assert.deepEqual(normalizePortsInfo({ status: "ok", ports: null, processes: [] }), {
			status: "ok",
			ports: [],
			processes: [],
		});
		assert.deepEqual(normalizePortsInfo({ status: "ok", processes: [] }), {
			status: "ok",
			ports: [],
			processes: [],
		});
	});

	it("tolerates missing and malformed payloads", () => {
		assert.deepEqual(normalizePortsInfo(null), {
			status: "",
			ports: [],
			processes: [],
		});
		assert.deepEqual(normalizePortsInfo(undefined), {
			status: "",
			ports: [],
			processes: [],
		});
		assert.deepEqual(normalizePortsInfo({ ports: [{ port: "x" }, { port: 1 }] }), {
			status: "",
			ports: [{ port: 1, address: "", protocol: "tcp" }],
			processes: [],
		});
	});
});

describe("CLI error propagation", () => {
	it("rejects promptly with stderr text when the rex CLI exits non-zero", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rex-fake-bin-"));
		const fakeRex = path.join(tmpDir, "rex");
		fs.writeFileSync(
			fakeRex,
			"#!/bin/sh\necho 'block not found' >&2\nexit 1\n",
			{ mode: 0o755 },
		);
		const prevPath = process.env.PATH;
		process.env.PATH = `${tmpDir}${path.delimiter}${prevPath ?? ""}`;
		try {
			const client = createCliRexClient();
			await assert.rejects(
				() => client.captureOutput({ sessionId: "session:1" }, "block:missing"),
				/rex capture failed \(exit code 1\): block not found/,
			);
		} finally {
			process.env.PATH = prevPath;
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});
});

// --- checkRexAvailable against a fake `rex` binary ----------------------------

/** Install a fake `rex` on PATH that logs every invocation ("$*") to a log
 * file, then runs `body(logFile)`. Restores PATH and removes the dir after. */
async function withFakeRex(
	body: (logFile: string) => string,
	fn: (ctx: { logFile: string; readLog: () => string[] }) => Promise<void>,
): Promise<void> {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rex-fake-"));
	const logFile = path.join(tmpDir, "rex.log");
	const fakeRex = path.join(tmpDir, "rex");
	fs.writeFileSync(
		fakeRex,
		`#!/bin/sh\necho "$*" >> ${JSON.stringify(logFile)}\n${body(logFile)}\n`,
		{ mode: 0o755 },
	);
	const prevPath = process.env.PATH;
	process.env.PATH = `${tmpDir}${path.delimiter}${prevPath ?? ""}`;
	try {
		await fn({
			logFile,
			readLog: () =>
				fs.existsSync(logFile)
					? fs
							.readFileSync(logFile, "utf8")
							.split("\n")
							.map((line) => line.trim())
							.filter(Boolean)
					: [],
		});
	} finally {
		process.env.PATH = prevPath;
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
}

describe("checkRexAvailable (fake rex CLI)", () => {
	it("uses the bound session from rex whoami without listing or creating sessions", async () => {
		await withFakeRex(
			() => `case "$1" in
  whoami) echo '{"session_id":"session:bound","block_id":"block:1"}' ;;
  *) echo "unexpected: $*" >&2; exit 1 ;;
esac`,
			async ({ readLog }) => {
				const result = await checkRexAvailable();
				assert.deepEqual(result, {
					ok: true,
					target: { sessionId: "session:bound", anchorBlockId: "block:1" },
				});
				assert.deepEqual(readLog(), ["whoami --json"]);
			},
		);
	});

	it("reuses an existing pi-bg session instead of creating a new one", async () => {
		await withFakeRex(
			() => `case "$1" in
  whoami) echo '{}' ;;
  ls) echo '[{"session_id":"session:existing","label":"pi-bg"}]' ;;
  new) echo '{"session_id":"session:new"}' ;;
esac`,
			async ({ readLog }) => {
				const result = await checkRexAvailable();
				assert.deepEqual(result, {
					ok: true,
					target: { sessionId: "session:existing" },
				});
				assert.ok(
					!readLog().some((line) => line.startsWith("new ")),
					"must not create a session when one already exists",
				);
			},
		);
	});

	it("creates a pi-bg session when rex ls succeeds but lists none", async () => {
		await withFakeRex(
			() => `case "$1" in
  whoami) echo '{}' ;;
  ls) echo '[]' ;;
  new) echo '{"session_id":"session:created"}' ;;
esac`,
			async ({ readLog }) => {
				const result = await checkRexAvailable();
				assert.deepEqual(result, {
					ok: true,
					target: { sessionId: "session:created" },
				});
				assert.deepEqual(
					readLog().filter((line) => line.startsWith("new ")),
					["new pi-bg --json"],
					"exactly one session is created",
				);
			},
		);
	});

	it("propagates a failed rex ls --json and NEVER falls through to rex new", async () => {
		await withFakeRex(
			() => `case "$1" in
  whoami) echo '{}' ;;
  ls) echo 'rex server unreachable' >&2; exit 1 ;;
  new) echo '{"session_id":"session:new"}' ;;
esac`,
			async ({ readLog }) => {
				const result = await checkRexAvailable();
				assert.equal(result.ok, false);
				assert.match(
					(result as { reason: string }).reason,
					/could not find or create a Rex session: rex ls failed \(exit code 1\): rex server unreachable/,
				);
				assert.ok(
					!readLog().some((line) => line.startsWith("new ")),
					"rex new must never run after a failed/killed rex ls (no duplicate pi-bg sessions)",
				);
			},
		);
	});

	it("reports unavailable when rex whoami itself fails", async () => {
		await withFakeRex(
			() => `case "$1" in
  whoami) echo 'boom' >&2; exit 1 ;;
  *) echo "unexpected: $*" >&2; exit 1 ;;
esac`,
			async ({ readLog }) => {
				const result = await checkRexAvailable();
				assert.equal(result.ok, false);
				assert.match(
					(result as { reason: string }).reason,
					/CLI is not installed or its server is unreachable/,
				);
				assert.deepEqual(readLog(), ["whoami --json"]);
			},
		);
	});

	it("aborting the signal kills the in-flight rex ls and never spawns rex new", async () => {
		await withFakeRex(
			(logFile) => `case "$1" in
  whoami) echo '{}' ;;
  ls) echo "ls-start" >> ${JSON.stringify(logFile)}; sleep 30; echo "ls-end" >> ${JSON.stringify(logFile)}; echo '[]' ;;
  new) echo '{"session_id":"session:new"}' ;;
esac`,
			async ({ readLog }) => {
				const controller = new AbortController();
				const start = Date.now();
				const promise = checkRexAvailable(controller.signal);
				setTimeout(() => controller.abort(), 50);
				const result = await promise;
				const elapsed = Date.now() - start;
				assert.equal(result.ok, false);
				assert.equal((result as { reason: string }).reason, "aborted");
				assert.ok(
					elapsed < 5_000,
					`abort must resolve promptly instead of waiting on rex (took ${elapsed}ms)`,
				);
				assert.ok(
					readLog().some((line) => line.startsWith("ls ")),
					"rex ls was started before the abort",
				);
				assert.ok(
					!readLog().some((line) => line.startsWith("new ")),
					"rex new must never run after the abort",
				);
				// Give the killed child a moment: it must never reach the end of
				// its sleeping branch (proof it was killed, not awaited).
				await new Promise((resolve) => setTimeout(resolve, 150));
				assert.ok(
					!readLog().some((line) => line === "ls-end"),
					"the in-flight rex ls child was killed on abort",
				);
			},
		);
	});

	it("returns not-ok immediately when the signal is already aborted", async () => {
		await withFakeRex(
			() => `echo '{"session_id":"session:x"}'`,
			async ({ readLog }) => {
				const controller = new AbortController();
				controller.abort();
				const result = await checkRexAvailable(controller.signal);
				assert.deepEqual(result, { ok: false, reason: "aborted" });
				assert.deepEqual(readLog(), [], "no rex command runs on an aborted signal");
			},
		);
	});
});
