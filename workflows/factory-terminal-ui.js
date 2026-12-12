const BRIEF = `You are implementing an agreed terminal-state UI redesign in the repo at /Users/sofianebebert/workspace/sof-pi (extension: extensions/factory/, a pi package extension that runs a pipeline via pi-subagents and renders a live swimlane waterfall widget). Work only in this repo. Do NOT commit or push — the parent reviews and commits.

Read first: extensions/factory/index.ts (especially refreshWidget ~lines 205-230, waterfallStatusLine ~line 93, registerCommand handlers at the bottom, and the reconcile/terminal branches), extensions/factory/src/waterfall.ts (renderWaterfall, axisTicks, chartRows, WaterfallWidget usage), tests/factory/waterfall.test.ts. Match existing style: tabs, pure functions in src/waterfall.ts with unit tests, fail-closed bounded validation in src/state.ts.

Context: after a factory run reaches a terminal state (complete/failed/needs_attention/needs_approval), the widget keeps rendering a decaying chart: refreshWidget passes nowMs = relNow() unconditionally so the time axis grows with wall-clock time (hours later the axis reads 480m and the run is crushed to slivers); tick labels overlap into unreadable digit soup; the failure banner truncates mid-word with no pointer to the full diagnostic; and a finished run keeps occupying the widget forever.

Implement these five changes:

## 1. Freeze the chart on terminal
In refreshWidget (index.ts): only pass live nowMs while state.phase is in ACTIVE_PHASES. For a terminal phase pass nowMs: undefined so renderWaterfall uses maxEnd (the last real span end) as the axis — the chart freezes at the run's true duration permanently. Check the other model-refresh sites (~line 855) and the poll path (~line 224) for the same treatment.

## 2. Overlap-aware, readable tick labels
In renderWaterfall (src/waterfall.ts): when stamping tick labels, skip any label that would overlap the previously stamped one (greedy left-to-right). Always reserve the right edge of the axis for the total duration label (the axis max, e.g. '20m' for a frozen run, or current now for an active one) — draw it last and drop any tick label it would collide with. Update/extend tests in tests/factory/waterfall.test.ts: a wide axis with many ticks must produce non-overlapping labels and a right-edge total.

## 3. Result card replaces the live widget when the run is done
When state.phase is NOT in ACTIVE_PHASES, the widget shows a compact verdict card instead of the waterfall (the full chart stays available via /factory-status, which is unchanged):
- One primary line, colorized by outcome: success → '✓ complete — <run duration> · <N> files changed · checks <pass>/<total>' (omit bits that don't apply); failed → '✗ failed — <run duration> · <first sentence of state.error or the error>'; needs_approval → '! needs approval — <decisions count> decision(s) pending'; needs_attention → '! needs attention — <short reason>'.
- Run duration = max span endMs (use the pure model; add a small helper in src/waterfall.ts, e.g. summarizeRun(model) returning { durationMs, headline } or similar — pure and unit-tested).
- Below the card, optionally render the frozen waterfall in muted color ONLY if it fits (say ≤8 total lines); otherwise card only. Simplest defensible: card + frozen chart dimmed; you decide, but keep it deterministic and tested.
- /factory-status keeps rendering the full waterfall exactly as today.

## 4. Graceful error truncation in the widget
Add a pure helper (src/waterfall.ts or src/state.ts) that truncates the error text for widget display: cut at a word boundary, append '…', and always append a suffix pointer like ' — /factory-status for the full diagnostic' within the width. Never mid-word. Unit-test it.

## 5. /factory-dismiss command
Register a new command 'factory-dismiss' ('Hide the finished factory run widget for this session'). It only works when the phase is NOT active (otherwise notify that a run is in progress). Implementation: an in-memory dismissed flag consulted by refreshWidget/poll so the widget is not updated/cleared (inspect how the widget is created/updated — likely ctx.ui based — and use the cleanest mechanism to hide or blank it). A new /factory run resets the flag. State stays persisted so /factory-status still shows everything.

## Validation
Run: npm test (repo root). All must pass; do not weaken existing assertions. Add tests for every new pure helper and for the render branches (frozen axis, overlap labels, result card, error truncation).

## Docs
Update extensions/factory/README.md 'Live waterfall UX' section (and the root README.md factory paragraph only if needed): frozen axis after terminal, result card, dismiss command. Keep edits tight.

## Deliverable
Final output: concise report — files changed with line ranges, decisions taken, test results (pass counts), gaps.`;

const impl = await runs.run("implement", {
	agent: "worker",
	context: "fresh",
	task: BRIEF,
});

await state.set("phase", "review");
const review = await runs.run("review", {
	agent: "reviewer",
	context: "fresh",
	task: `Review the uncommitted working-tree changes in /Users/sofianebebert/workspace/sof-pi (git diff). They implement a terminal-state UI redesign for the factory extension: (1) chart axis frozen at maxEnd when the run is terminal instead of growing with relNow(); (2) overlap-aware tick labels with a right-edge total; (3) a colorized result card replacing the live widget content for terminal phases, with the full chart still on /factory-status; (4) word-boundary error truncation with a '/factory-status' pointer; (5) a /factory-dismiss command that hides the widget for non-active runs, reset by a new run. Check correctness: the nowMs freezing must not affect active runs; the dismissed flag must not leak across runs or block /factory-status; pure helpers must be unit-tested; existing tests must not be weakened. Run 'npm test' yourself if you have a shell; otherwise say so explicitly. Return a verdict (ok / fix) with concrete findings: file:line, severity, and brief-match assessment. Do not edit files.`,
});

return {
	impl: { runId: impl.runId, ok: impl.ok, report: typeof impl.output === "string" ? impl.output.slice(0, 8000) : impl.output },
	review: { runId: review.runId, ok: review.ok, report: typeof review.output === "string" ? review.output.slice(0, 8000) : review.output },
};
