/**
 * /ps UI — two-stage full-screen overlay over the synchronous
 * TerminalReadModel:
 * - TerminalDashboard: list of all tracked terminals (select, kill, open).
 * - TerminalDetailView: read-only inspector for one terminal — metadata,
 *   merged output view, scrolling, live tail. Read-only preview inside pi:
 *   press `o` to pop the terminal out into a live interactive Rex pane.
 */

import type {
	ExtensionCommandContext,
	KeybindingsManager,
	Theme,
} from "@earendil-works/pi-coding-agent";
import { formatSize } from "@earendil-works/pi-coding-agent";
import type { Component, TUI } from "@earendil-works/pi-tui";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { formatElapsed, formatExit, type TerminalSnapshot } from "../domain.ts";
import type { TerminalReadModel } from "../manager.ts";
import { createOutputLineCache, sanitizeText } from "./output-view.ts";

/** One-line-safe rendering of model-provided text (titles, commands): a
 * newline or control char inside a fixed-height row desyncs the renderer. */
function oneLine(text: string) {
	return sanitizeText(text.replace(/\s+/g, " "));
}

function configuredKeys(
	keybindings: KeybindingsManager,
	binding: Parameters<KeybindingsManager["getKeys"]>[0],
) {
	return keybindings.getKeys(binding).join("/") || "unbound";
}

function statusGlyph(snap: TerminalSnapshot, theme: Theme) {
	switch (snap.status) {
		case "running":
			return theme.fg("warning", "■");
		case "done":
			return theme.fg("success", "■");
		case "failed":
			return theme.fg("error", "■");
		case "killed":
			return theme.fg("muted", "■");
	}
}

function statusWord(snap: TerminalSnapshot, theme: Theme) {
	switch (snap.status) {
		case "running":
			return theme.fg("warning", "running");
		case "done":
			return theme.fg("success", "done");
		case "failed":
			return theme.fg("error", "failed");
		case "killed":
			return theme.fg("muted", "killed");
	}
}

function placementBadge(snap: TerminalSnapshot, theme: Theme) {
	return snap.placement === "placed"
		? theme.fg("accent", "open")
		: theme.fg("dim", "detached");
}

/** ":3000, :5173" — empty string when nothing is listening. */
function portsLabel(snap: TerminalSnapshot) {
	return snap.ports.map((port) => `:${port.port}`).join(", ");
}

/** Transient footer feedback for fire-and-forget actions (`o`); clears
 * after ~3s or on the next keypress. */
class StatusMessage {
	private text?: string;
	private isError = false;
	private timer?: ReturnType<typeof setTimeout>;

	show(text: string, isError: boolean, onShow: () => void) {
		this.text = text;
		this.isError = isError;
		if (this.timer) clearTimeout(this.timer);
		this.timer = setTimeout(() => {
			this.text = undefined;
			this.timer = undefined;
			onShow();
		}, 3000);
		onShow();
	}

	clear() {
		if (this.timer) clearTimeout(this.timer);
		this.timer = undefined;
		this.text = undefined;
	}

	render(theme: Theme): string | undefined {
		if (!this.text) return undefined;
		const text = oneLine(this.text);
		return this.isError
			? theme.fg("error", text)
			: theme.fg("success", text);
	}
}

// --- Entry point ---------------------------------------------------------------

export async function openTerminalPicker(
	ctx: ExtensionCommandContext,
	view: TerminalReadModel,
) {
	const selection: DashboardSelection = { index: 0 };

	while (true) {
		if (view.size() === 0) {
			ctx.ui.notify("No background terminals", "info");
			return;
		}

		const picked = await ctx.ui.custom<string | null>(
			(tui, theme, keybindings, done) =>
				new TerminalDashboard(tui, theme, keybindings, view, selection, done),
			{
				overlay: true,
				overlayOptions: { anchor: "center", width: "100%", maxHeight: "100%" },
			},
		);

		if (!picked) return;
		if (!view.get(picked)) continue;

		await ctx.ui.custom<null>(
			(tui, theme, keybindings, done) =>
				new TerminalDetailView(tui, theme, keybindings, picked, view, done),
			{
				overlay: true,
				overlayOptions: { anchor: "center", width: "100%", maxHeight: "100%" },
			},
		);
		// After leaving the detail view, fall back to the dashboard.
	}
}

// --- Dashboard (fullscreen overlay) ----------------------------------------------

export interface DashboardSelection {
	id?: string;
	index: number;
}

export function reconcileDashboardSelection(
	selection: DashboardSelection,
	terminals: ReadonlyArray<Pick<TerminalSnapshot, "id">>,
) {
	const stableIndex = selection.id
		? terminals.findIndex((snap) => snap.id === selection.id)
		: -1;
	selection.index =
		stableIndex >= 0
			? stableIndex
			: Math.min(
					Math.max(0, selection.index),
					Math.max(0, terminals.length - 1),
				);
	selection.id = terminals[selection.index]?.id;
}

class TerminalDashboard implements Component {
	private tui: TUI;
	private theme: Theme;
	private keybindings: KeybindingsManager;
	private view: TerminalReadModel;
	private selection: DashboardSelection;
	private done: (value: string | null) => void;

	private closed = false;
	private ticker: ReturnType<typeof setInterval>;
	/** Ports/status refresh for running entries at 2Hz. */
	private refreshTicker: ReturnType<typeof setInterval>;
	private unsubChange: () => void;
	private status = new StatusMessage();

	constructor(
		tui: TUI,
		theme: Theme,
		keybindings: KeybindingsManager,
		view: TerminalReadModel,
		selection: DashboardSelection,
		done: (value: string | null) => void,
	) {
		this.tui = tui;
		this.theme = theme;
		this.keybindings = keybindings;
		this.view = view;
		this.selection = selection;
		this.done = done;
		// Elapsed times and output sizes tick along at 1Hz.
		this.ticker = setInterval(() => this.tui.requestRender(), 1000);
		// Listening ports/status are event-driven via the manager, but events
		// can be missed; poll running entries while the dashboard is open.
		this.refreshTicker = setInterval(() => {
			for (const snap of this.view.list()) {
				if (snap.status === "running") this.view.requestRefresh(snap.id);
			}
		}, 2000);
		for (const snap of this.view.list()) {
			if (snap.status === "running") this.view.requestRefresh(snap.id);
		}
		this.unsubChange = view.subscribe(() => this.tui.requestRender());
	}

	private terminals(): ReadonlyArray<TerminalSnapshot> {
		return this.view.list();
	}

	private cleanup() {
		if (this.closed) return false;
		this.closed = true;
		clearInterval(this.ticker);
		clearInterval(this.refreshTicker);
		this.status.clear();
		this.unsubChange();
		return true;
	}

	private close(result: string | null) {
		if (this.cleanup()) this.done(result);
	}

	dispose(): void {
		this.cleanup();
	}

	handleInput(data: string): void {
		const terminals = this.terminals();
		reconcileDashboardSelection(this.selection, terminals);
		this.status.clear();

		if (this.keybindings.matches(data, "tui.select.cancel")) {
			this.close(null);
			return;
		}
		if (this.keybindings.matches(data, "tui.select.confirm")) {
			const snap = terminals[this.selection.index];
			if (snap) this.close(snap.id);
			return;
		}
		if (this.keybindings.matches(data, "tui.select.up") || data === "k") {
			if (terminals.length > 0) {
				this.selection.index =
					(this.selection.index - 1 + terminals.length) % terminals.length;
				this.selection.id = terminals[this.selection.index]?.id;
				this.tui.requestRender();
			}
			return;
		}
		if (this.keybindings.matches(data, "tui.select.down") || data === "j") {
			if (terminals.length > 0) {
				this.selection.index = (this.selection.index + 1) % terminals.length;
				this.selection.id = terminals[this.selection.index]?.id;
				this.tui.requestRender();
			}
			return;
		}
		if (data === "x") {
			const snap = terminals[this.selection.index];
			if (snap && snap.status === "running") this.view.requestKill(snap.id);
			return;
		}
		if (data === "o") {
			const snap = terminals[this.selection.index];
			if (snap) {
				this.view.requestOpen(snap.id, (message, isError) => {
					// The overlay may have closed while the open was in flight.
					if (this.closed) return;
					this.status.show(message, isError === true, () =>
						this.tui.requestRender(),
					);
				});
			}
			return;
		}
		if (data === "h") {
			const snap = terminals[this.selection.index];
			if (snap) {
				this.view.requestHide(snap.id, (message, isError) => {
					if (this.closed) return;
					this.status.show(message, isError === true, () =>
						this.tui.requestRender(),
					);
				});
			}
			return;
		}
	}

	private pad(text: string, width: number): string {
		const truncated = truncateToWidth(text, width);
		return truncated + " ".repeat(Math.max(0, width - visibleWidth(truncated)));
	}

	private borderSegment(width: number, title: string): string {
		const theme = this.theme;
		const label = title
			? ` ${truncateToWidth(title, Math.max(0, width - 3))} `
			: "";
		const labelWidth = visibleWidth(label);
		return (
			theme.fg("border", "─") +
			(label ? theme.fg("text", label) : "") +
			theme.fg("border", "─".repeat(Math.max(0, width - 1 - labelWidth)))
		);
	}

	render(width: number): string[] {
		const theme = this.theme;
		const terminals = this.terminals();
		reconcileDashboardSelection(this.selection, terminals);

		const rows = this.tui.terminal.rows || 30;
		// Render exactly terminal rows - 1 so the overlay covers the header,
		// chat, editor, and extra footer lines while leaving pi's final footer
		// row visible.
		const bodyHeight = Math.max(6, rows - 5);
		const innerWidth = width - 2;

		const lines: string[] = [];

		// Header: title left, count right
		const headerLeft = theme.fg("accent", theme.bold("Background terminals"));
		const headerRight = theme.fg(
			"muted",
			`${terminals.length} terminal${terminals.length === 1 ? "" : "s"}`,
		);
		const headerPad = Math.max(
			1,
			width - visibleWidth(headerLeft) - visibleWidth(headerRight) - 4,
		);
		lines.push(
			truncateToWidth(
				`  ${headerLeft}${" ".repeat(headerPad)}${headerRight}  `,
				width,
			),
		);

		// Top border with panel title
		const running = terminals.filter((s) => s.status === "running").length;
		lines.push(
			theme.fg("border", "╭") +
				this.borderSegment(
					innerWidth,
					`terminals · ${running} running / ${terminals.length}`,
				) +
				theme.fg("border", "╮"),
		);

		// Rows
		const divider = theme.fg("border", "│");
		const rowLines = this.renderRows(terminals, innerWidth, bodyHeight);
		for (let i = 0; i < bodyHeight; i++) {
			lines.push(divider + this.pad(rowLines[i] ?? "", innerWidth) + divider);
		}

		// Bottom border
		lines.push(
			theme.fg("border", "╰") +
				theme.fg("border", "─".repeat(Math.max(0, innerWidth))) +
				theme.fg("border", "╯"),
		);

		// Hints (or transient status feedback from `o`/`h`)
		const hints =
			`${configuredKeys(this.keybindings, "tui.select.up")}/${configuredKeys(this.keybindings, "tui.select.down")}/jk select · ${configuredKeys(this.keybindings, "tui.select.confirm")} inspect · x kill · o open · h hide · ${configuredKeys(this.keybindings, "tui.select.cancel")} close`;
		lines.push(
			truncateToWidth(
				this.status.render(theme) ?? theme.fg("dim", `  ${hints}`),
				width,
			),
		);

		return lines;
	}

	private renderRows(
		terminals: ReadonlyArray<TerminalSnapshot>,
		width: number,
		height: number,
	): string[] {
		const theme = this.theme;
		const out: string[] = [];

		// Scroll window around selection
		let start = 0;
		if (terminals.length > height) {
			start = Math.min(
				Math.max(0, this.selection.index - Math.floor(height / 2)),
				terminals.length - height,
			);
		}
		const visible = terminals.slice(start, start + height);

		for (let i = 0; i < visible.length; i++) {
			const snap = visible[i];
			const index = start + i;
			const isSelected = index === this.selection.index;

			// Left: marker, status square, title, dim id
			const marker = isSelected ? theme.fg("accent", "❯") : " ";
			const title = isSelected
				? theme.fg("accent", oneLine(snap.title))
				: theme.fg("text", oneLine(snap.title));
			const left = ` ${marker} ${statusGlyph(snap, theme)} ${title} ${theme.fg("dim", snap.id)}`;

			// Right: pid · ports · elapsed · exit/status · placement
			const dot = theme.fg("dim", " · ");
			const ports = portsLabel(snap);
			const rightParts = [
				theme.fg("muted", `pid ${snap.pid ?? "?"}`),
				...(ports ? [theme.fg("muted", ports)] : []),
				theme.fg("muted", formatElapsed(snap)),
				snap.status === "running"
					? statusWord(snap, theme)
					: theme.fg("muted", formatExit(snap)),
				placementBadge(snap, theme),
			];
			const right = `${rightParts.join(dot)} `;

			const rightWidth = visibleWidth(right);
			const leftMax = Math.max(0, width - rightWidth - 2);
			const leftTruncated = truncateToWidth(left, leftMax);
			const gap = Math.max(2, width - visibleWidth(leftTruncated) - rightWidth);
			out.push(truncateToWidth(leftTruncated + " ".repeat(gap) + right, width));
		}

		if (start > 0) {
			out[0] = truncateToWidth(theme.fg("dim", `   ... ${start} more`), width);
		}
		if (start + height < terminals.length) {
			out[out.length - 1] = truncateToWidth(
				theme.fg("dim", `   ... ${terminals.length - start - height} more`),
				width,
			);
		}
		return out;
	}

	invalidate(): void {}
}

// --- Detail view (read-only inspector) --------------------------------------------

const OUTPUT_SCROLL_STEP = 6;

class TerminalDetailView implements Component {
	private tui: TUI;
	private theme: Theme;
	private keybindings: KeybindingsManager;
	private id: string;
	private view: TerminalReadModel;
	private done: (value: null) => void;

	/** Scroll offset in lines from the bottom. 0 = pinned to bottom (live tail). */
	private scrollOffset = 0;
	private lineCache = createOutputLineCache();
	private unsubscribe: () => void;
	private renderTimer?: ReturnType<typeof setTimeout>;
	private ticker: ReturnType<typeof setInterval>;
	/** Live output polling while the view is open (running terminals). */
	private refreshTicker: ReturnType<typeof setInterval>;
	private status = new StatusMessage();
	private closed = false;

	constructor(
		tui: TUI,
		theme: Theme,
		keybindings: KeybindingsManager,
		id: string,
		view: TerminalReadModel,
		done: (value: null) => void,
	) {
		this.tui = tui;
		this.theme = theme;
		this.keybindings = keybindings;
		this.id = id;
		this.view = view;
		this.done = done;
		this.unsubscribe = view.subscribeTo(id, () => this.scheduleRender());
		// Elapsed time in the header ticks along at 1Hz.
		this.ticker = setInterval(() => this.tui.requestRender(), 1000);
		// Live tail: capture output + ports while the terminal is running
		// (no-op for settled entries; coalesced in the manager). requestRefresh
		// is fire-and-forget; results arrive via subscribeTo → scheduleRender.
		view.requestRefresh(id);
		this.refreshTicker = setInterval(
			() => this.view.requestRefresh(this.id),
			600,
		);
	}

	private snap(): TerminalSnapshot | undefined {
		return this.view.get(this.id);
	}

	private scheduleRender() {
		if (this.renderTimer) return;
		// A chatty process emits a chunk per write. Limit terminal repaints so
		// this view cannot starve input handling.
		this.renderTimer = setTimeout(() => {
			this.renderTimer = undefined;
			if (!this.closed) this.tui.requestRender();
		}, 50);
	}

	private cleanup() {
		if (this.closed) return false;
		this.closed = true;
		this.unsubscribe();
		clearInterval(this.ticker);
		clearInterval(this.refreshTicker);
		this.status.clear();
		if (this.renderTimer) clearTimeout(this.renderTimer);
		this.renderTimer = undefined;
		return true;
	}

	private close() {
		if (this.cleanup()) this.done(null);
	}

	dispose(): void {
		this.cleanup();
	}

	handleInput(data: string): void {
		this.status.clear();
		if (this.keybindings.matches(data, "app.interrupt") ||
			this.keybindings.matches(data, "tui.select.cancel")
		) {
			this.close();
			return;
		}
		if (data === "x") {
			const snap = this.snap();
			if (snap?.status === "running") this.view.requestKill(this.id);
			return;
		}
		if (data === "o") {
			this.view.requestOpen(this.id, (message, isError) => {
				// The overlay may have closed while the open was in flight.
				if (this.closed) return;
				this.status.show(message, isError === true, () =>
					this.tui.requestRender(),
				);
			});
			return;
		}
		if (data === "h") {
			this.view.requestHide(this.id, (message, isError) => {
				if (this.closed) return;
				this.status.show(message, isError === true, () =>
					this.tui.requestRender(),
				);
			});
			return;
		}
		if (this.keybindings.matches(data, "tui.editor.cursorUp") || data === "k") {
			this.scrollOffset += OUTPUT_SCROLL_STEP;
			this.tui.requestRender();
			return;
		}
		if (
			this.keybindings.matches(data, "tui.editor.cursorDown") ||
			data === "j"
		) {
			this.scrollOffset = Math.max(0, this.scrollOffset - OUTPUT_SCROLL_STEP);
			this.tui.requestRender();
			return;
		}
		if (this.keybindings.matches(data, "tui.editor.pageUp")) {
			this.scrollOffset += this.viewportHeight();
			this.tui.requestRender();
			return;
		}
		if (this.keybindings.matches(data, "tui.editor.pageDown")) {
			this.scrollOffset = Math.max(
				0,
				this.scrollOffset - this.viewportHeight(),
			);
			this.tui.requestRender();
			return;
		}
		if (data === "g") {
			this.scrollOffset = Number.MAX_SAFE_INTEGER; // clamped to top in render
			this.tui.requestRender();
			return;
		}
		if (data === "G") {
			this.scrollOffset = 0;
			this.tui.requestRender();
			return;
		}
	}

	private viewportHeight(): number {
		const rows = this.tui.terminal.rows || 30;
		// The complete view renders viewport + 8 chrome rows (borders, header,
		// command, tab, hints). rows - 9 makes the overlay ~terminal rows - 1.
		return Math.max(6, rows - 9);
	}

	render(width: number): string[] {
		const theme = this.theme;
		const border = theme.fg("borderAccent", "─".repeat(Math.max(1, width)));
		const lines: string[] = [];
		const snap = this.snap();

		if (!snap) {
			lines.push(border);
			lines.push(theme.fg("dim", `${this.id} is no longer tracked`));
			lines.push(border);
			return lines;
		}

		lines.push(border);
		const ports = portsLabel(snap);
		const header =
			`${statusGlyph(snap, theme)} ` +
			theme.fg("accent", theme.bold(`${snap.id} · ${oneLine(snap.title)}`)) +
			theme.fg(
				"muted",
				` · ${snap.status} · ${formatElapsed(snap)} · pid ${snap.pid ?? "?"}` +
					// Placement + listening ports at a glance.
					(snap.placement === "placed" ? " · open" : " · detached") +
					(ports ? ` · ports ${ports}` : ""),
			) +
			(snap.status !== "running"
				? theme.fg("muted", ` · ${formatExit(snap)}`)
				: "") +
			theme.fg("dim", ` · ${snap.cwd}`);
		lines.push(truncateToWidth(header, width));
		lines.push(
			truncateToWidth(
				theme.fg("dim", "$ ") + theme.fg("text", oneLine(snap.command)),
				width,
			),
		);
		lines.push(border);

		// Output size line (single merged PTY stream; Rex owns the full scrollback).
		lines.push(
			truncateToWidth(
				`  ${theme.fg("dim", `output (${formatSize(snap.output.totalBytes)})`)}`,
				width,
			),
		);

		// Fixed-height output viewport. Notes and scroll status consume rows
		// inside the viewport so streaming/scrolling never changes overlay height.
		const buffer = snap.output;
		// outputVersion is bumped by the manager whenever a capture changes the
		// text, so the cache invalidates even if totalBytes stays equal (e.g.
		// progress lines rewriting the screen in place).
		const output = this.lineCache.get(
			buffer.text,
			snap.outputVersion,
			width - 2,
		);
		const viewport = this.viewportHeight();

		const noteRows: string[] = [];
		if (snap.errorText) {
			noteRows.push(
				truncateToWidth(
					theme.fg("error", `error: ${oneLine(snap.errorText)}`),
					width,
				),
			);
		}

		const body: string[] = [...noteRows];
		const scrollRows = this.scrollOffset > 0 ? 1 : 0;
		const capacity = Math.max(1, viewport - body.length - scrollRows);
		const maxOffset = Math.max(0, output.length - capacity);
		if (this.scrollOffset > maxOffset) this.scrollOffset = maxOffset;

		const end = output.length - this.scrollOffset;
		const visible = output.slice(Math.max(0, end - capacity), end);
		if (visible.length === 0) {
			body.push(theme.fg("dim", "(no output yet)"));
		} else {
			for (const line of visible) {
				body.push(truncateToWidth(`  ${line}`, width));
			}
		}

		if (this.scrollOffset > 0) {
			body.push(
				truncateToWidth(
					theme.fg("dim", `... ${this.scrollOffset} lines below · ↓/pgdn`),
					width,
				),
			);
		}
		while (body.length < viewport) body.push("");
		lines.push(...body.slice(0, viewport));

		lines.push(border);
		const hints =
			`${configuredKeys(this.keybindings, "tui.select.cancel")} back · x kill · o open · h hide · ${configuredKeys(this.keybindings, "tui.editor.cursorUp")}/${configuredKeys(this.keybindings, "tui.editor.cursorDown")}/jk scroll · ${configuredKeys(this.keybindings, "tui.editor.pageUp")}/${configuredKeys(this.keybindings, "tui.editor.pageDown")} page · g/G top/bottom`;
		lines.push(
			truncateToWidth(
				this.status.render(theme) ?? theme.fg("dim", hints),
				width,
			),
		);
		lines.push(border);
		return lines;
	}

	invalidate(): void {}
}
