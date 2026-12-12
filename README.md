# sof-pi

Personal pi package — workflows, extensions, skills, prompt templates, and themes primarily for Sofiane.

## Structure

```
sof-pi/
├── extensions/   # .ts / .js extensions
├── agents/       # pi-subagents agent overrides
├── skills/       # SKILL.md folders / top-level .md skills
├── prompts/      # .md prompt templates
├── themes/       # .json themes
└── package.json  # pi manifest
```

## Skills

| Skill | Triggers |
| --- | --- |
| **[weekly-planning](./skills/weekly-planning)** | Sofiane's Monday weekly planning or Friday weekly retro. Reads Notion Projects, Tasks, and Daily Work, uses a calendar screenshot for planning, sets 3 project-anchored objectives, writes Notion Daily Work plans/reviews, maintains the local Tolaria weekly plan/retro note, and includes a Wheel of Life reflection in retros. |
| **[notion-cli](./skills/notion)** | Interact with Notion via the `ntn` CLI — reading/writing pages, querying databases, managing blocks, automating Notion workflows from the terminal. |
| **[google-workspace](./skills/google-workspace)** | Interact with Google Workspace via the `gog` CLI — Gmail, Calendar, Drive, Tasks, Sheets, Docs, Slides, Chat, Contacts, People, Keep, Forms, Meet, Apps Script, and more. |
| **[mise](./skills/mise)** | Manage dev tools, runtime versions, and environment variables with `mise`, and run mise tasks (make-like commands). |
| **[github-cli](./skills/github-cli)** | Interact with GitHub via the `gh` CLI — cloning repos for inspecting dependencies/third-party projects, checking GitHub Actions pipeline logs and statuses, viewing workflow runs, and ad-hoc GitHub API calls. |
| **[stripe-projects](./skills/stripe-projects)** | Use Stripe Projects via the `stripe projects` CLI plugin — initializing projects, browsing the live provider/service catalog, provisioning third-party services, managing environments and credentials, syncing them to `.env`, and inspecting project status. |
| **[cloudflare](./skills/cloudflare)** | Interact with Cloudflare via the `cf` CLI — DNS records, zones, Workers, KV/R2/D1, cache purging, firewall/WAF, Access, tunnels, and account settings. Uses the CLI's agent-first discovery workflow (`cf cli search` → `--help` → `cf schema`) with anonymous search queries. |
| **[fly-io](./skills/fly-io)** | Interact with Fly.io via `flyctl` — making deliberate deploy, targeting, authentication, scaling, storage, networking, and Managed Postgres (MPG) decisions, including resources provisioned through Stripe Projects. |
| **[exe-dev](./skills/exe-dev)** | Deploy and operate persistent exe.dev Linux VMs over SSH — distinguishing the restricted lobby from direct VM access, choosing image/setup strategies, exposing HTTPS safely, sharing access, managing integrations, and automating with the HTTPS API. |
| **[database-query](./skills/database-query)** | Run SQL queries against a relational database from the terminal via the `usql` CLI — Postgres, MySQL/MariaDB, SQLite, SQL Server, Oracle, and other Go `database/sql`-backed databases. Non-interactive/scriptable patterns for embedding database access in automated workflows: run a query and exit (`-c`), execute a query file (`-f`), pipe SQL via stdin, export results as JSON (`-J`) or CSV (`-C`), introspect the schema (`\dt`, `\d`). |
| **[browser](./skills/browser)** | Drive a real headless browser from the terminal with [`rodney`](https://github.com/simonw/rodney) (Go CLI over a persistent headless Chrome via CDP/rod) to check what's on a web page after JS renders — inspect title/text/HTML/attributes, run JS, assert conditions (`exists`/`visible`/`assert`), audit accessibility, and capture screenshots/PDFs. Triggers on "check what's on this page", "screenshot this URL", "open this in a browser and look at it", "is this element on the page", "does the page show X", or "audit accessibility on this page". |
| **[whatsapp](./skills/whatsapp)** | Send a WhatsApp message (text or media) or inspect a [ruwa](https://github.com/oqva-digital/ruwa) WhatsApp instance from the terminal — look up contacts, list chats, list messages, show the pairing QR, pair via phone code, or list sessions. A `uv` inline-script CLI (`httpx`) wraps the ruwa HTTP API so the agent doesn't hand-roll `curl` + bearer headers + session IDs. Config from env (`RUWA_API_ENDPOINT`, `RUWA_API_TOKEN`, optional `RUWA_SESSION`) or CLI flags. Triggers on "send a whatsapp message", "whatsapp", "message someone on whatsapp", "send a photo on whatsapp", "show my whatsapp chats", "find a whatsapp contact", or "pair a whatsapp number". |
| **[background-terminals](./skills/background-terminals)** | Run and manage long-lived shell commands in background terminals hosted by Rex. Use for dev servers, watchers, streaming builds, and other commands that should keep running while the agent continues working; pop a terminal into the layout with bg_open and drive it with bg_send. |

## Prompts

| Prompt | What it does |
| --- | --- |
| **[/writing-feedback](./prompts/writing-feedback.md)** `<draft> [audience / purpose / ask]` | Gets feedback on a draft from one fresh-context subagent (`delegate`) that reads it as the intended recipient. The reviewer never sees the intended ask. It reports the takeaway it got, where it struggled, and at most 3 ranked pointers, each with a concrete fix. It gives no grammar nitpicks and scales effort to the stakes. The main agent then compares that takeaway with the intended ask, filters the pointers, and offers to apply the fixes. Based on [Becoming a Better Writer](https://newsletter.pragmaticengineer.com/p/becoming-a-better-writer). |

## Extensions

### Perplexity (`extensions/perplexity/`)

A narrow **evidence-first v1** with explicit synthesis via the first-party [Perplexity APIs](https://docs.perplexity.ai/), not a full `pi-web-access` compatibility shim:

- **`web_search`** discovers candidate sources/provider snippets using native Search API controls; optional `includeContent` explicitly fetches bounded public pages.
- **`fetch_content`** directly fetches public text/Markdown/static HTML into private, hashed source snapshots — no synthesis fallback, PDF/browser/auth access.
- **`get_search_content`** reads exact stored content by scoped handles without network/model activity; expiry/eviction fails explicitly.
- **`source_check`** assembles exact lexical passages/provenance from deduplicated snapshots and preserves applicable artifact-reuse failures/uninspected gaps, never semantic verdicts/confidence. Explicit discovery exposes its scoped stored-search handle and supplied usage; absent usage stays unknown, and historical reuse performs no network.
- **`perplexity_research`** explicitly requests fast-only Agent API synthesis, labelled separately from inspected evidence and external usage. Dynamic fast remains provider-managed, not a frozen cost/capability guarantee.
- **`/research`** keeps human-driven streamed synthesis outside the main thread. Recap creation is explicit, turn-scoped citations are validated, and an editable approval preview only loads the main editor for manual submission. Rejected (over-limit/invalid) input fails locally before any commit — no fetch or key work, transcript untouched, input kept editable — with an explicit Ctrl+N new-session action from idle/error and Ctrl+R recap guidance when the replay budget is exhausted; streams end at the first authoritative completion regardless of chunk framing.

**Breaking migration:** old synthesized `fetch_content`/searching `get_search_content` arguments fail; use `perplexity_research` for synthesis. All five tools declare machine-readable output schemas. Partial retrieval errors remain visible; no hidden retries/provider fallback. Evidence uses a one-hour private per-session cache (128 records/64 MiB; host 2048 records/512 MiB) with a bounded root-private quota-metadata index so inserts do not rescan other records' payloads (one-time legacy rebuild on first post-upgrade write; safe to delete to force a rebuild). Independent audit children refetch public sources into their own scope.

See [`extensions/perplexity/README.md`](./extensions/perplexity/README.md) for exact schemas, limits, data disclosure, child-loading policy, and validation limitations. The preserved [review proposal](./extensions/perplexity/REVIEW-AND-IMPLEMENTATION-PLAN.md) is historical; its recommended narrow v1 is now implemented, while live provider/quality evaluation remains opt-in.

### Background Terminals (`extensions/background-terminals/`)

Seven LLM tools (`bg_start`, `bg_status`, `bg_list`, `bg_open`, `bg_hide`, `bg_send`, `bg_kill`) for long-running background shell processes — dev servers, watchers, streaming builds. Each terminal runs in a real PTY inside a **detached Rex terminal block**: `bg_start` is fire-and-forget and the model gets exactly one completion notification when a process exits; `bg_open` pops the block into the session layout (split beside an anchor pane, default below at 40%) or focuses it when already open; `bg_hide` detaches a popped-out block back out of the window layout without stopping its process; `bg_send` writes text and control keys (`ctrl+c`, `enter`) to the terminal's stdin; `bg_kill` captures the final output, then closes the block. `bg_status`/`bg_list` report pid, elapsed time, exit status, **listening ports** of the process tree, and output sizes. A `/ps` overlay command opens a two-stage full-screen inspector: a dashboard (navigate, `x` kill, `o` pop out into Rex, `h` hide back to background, live 2s refresh of status/ports) and a read-only detail view with live output polling (~600ms) — press `o` there to pop the terminal out into a live interactive Rex pane or `h` to detach it again. While ≥1 terminal runs, a one-line widget appears above the editor. The extension requires the `rex` CLI; when it is missing or unreachable the user is notified once and the tools stay disabled. The Rex availability check runs lazily on the first `bg_*` tool or `/ps` call — merely starting `pi` (e.g. a short-lived headless `pi --mode rpc` probe launched outside Rex) never creates a Rex session; when pi runs outside Rex, the first `bg_*`/`/ps` call finds or creates a single shared `pi-bg` session, and shutdown aborts any in-flight check so no session is created after it begins. Rex owns and holds the terminal scrollback; tool and completion output shows a concise tail (the full scrollback lives in the /ps viewer). Terminals are session-scoped and stopped during shutdown or reload. Bundled in this package — no separate install needed.

### Learning (`extensions/learning/`)

Project-based learning mode built around ramps to knowledge rather than syllabi. `/learn <concept>` asks for the learner's starting point and timebox, proposes a few tiny projects where the concept becomes necessary, and coaches through short need → attempt → friction → minimum lesson → application → proof cycles. `/learn-status` shows the active ramp and `/learn-stop` exits it. State is persisted on the current pi session branch, and an active ramp appears in the footer. See [`extensions/learning/README.md`](./extensions/learning/README.md) for behavior and examples.

### Factory (`extensions/factory/`)

A minimal, reliable software factory. `/factory <task>` validates the project (trust, clean git baseline, human-authored `.pi/factory.json` config), then launches a bounded asynchronous pipeline through pi-subagents' in-process RPC: **parallel scout research → scout synthesis → plan → implement** (three read-only collectors modeled on `/parallel-research` — external evidence, local code context, and practical tradeoffs — followed by read-only synthesis; single writer, checked acceptance handoff), **deterministic validation** (commands come only from `.pi/factory.json` — never from model output), **three parallel fresh reviewers** (correctness, tests, simplicity) branching only on structured verdicts, **at most one fix pass**, and a final rerun of the trusted checks. Machine-consumed child results all use output schemas; malformed output and unresolved human decisions fail closed (`needs_attention` / `needs_approval`). `/factory-status` shows the latest run as a swimlane waterfall (one bar per lane on a shared time axis) plus run ids, checks, reviewer disposition, and decisions. During an active run a live waterfall widget above the editor tracks sub-stage progress (parallel scout collectors plus synthesis in one scout lane, plan, implement, reviewers, fix) via a 3s status poll; once a run reaches a terminal state the widget shows a compact result card over the chart frozen at the run's true duration (hide it with `/factory-dismiss`; `/factory-status` always shows the full waterfall). Successful children report pi-subagents' `completed` status token; on resume, a restored active run is reconciled once against real run status (a run already in a terminal state is closed out with guidance to rerun `/factory` instead of polling forever), and persisted failure diagnostics keep up to 2000 characters. No commit, push, deploy, or release is ever performed. Deliberate deviation: pi-subagents grants `runs.host` only to its named `run-ci` resource, so the trusted checks run in the extension process from human-authored config instead — same guarantee, no agent in the loop. See [`extensions/factory/README.md`](./extensions/factory/README.md) for the pipeline, config schema, and tests.

### mpl (`extensions/mpl/`)

A codemode-only charting tool (ported from [dmmulroy's `.dotfiles`](https://github.com/dmmulroy/.dotfiles/tree/main/home/.pi/agent/extensions/mpl)) that draws matplotlib-style charts through [`mpl`](https://github.com/ivarvong/mpl), a pixel-exact TypeScript port of matplotlib 3.11. The **`mpl_render`** tool takes a JSON call list (`["plot", [x, y, "o-"], { label: "a" }]`-style Axes/Figure calls, with `sca`/`twinx`/date-tick helpers), renders it to PNG/SVG under `~/.pi/agent/work/charts/<date>/`, and returns the PNG as an image block so codemode can show it with `image()`. Method names are checked against an allow-list of drawing methods and errors name the offending call index. Ships a dark `catppuccin-macchiato` theme (plus mpl's bundled `pro-slate`/`pro-dark`/etc.), a `mpl` tool namespace carrying the full spec reference (`describeNamespace("mpl")`), and date/`$float`/`$transform` value decoding. See [`extensions/mpl/README.md`](./extensions/mpl/README.md) for the spec and tests.

## Agents

### `reviewer` override (`agents/reviewer.md`)

Shadows the builtin pi-subagents `reviewer` for every project where sof-pi is installed (package agents load above builtins). It keeps the builtin review structure and appends the sof-pi **Review Rubric**: flagging discipline, untrusted-input checks, fail-fast error handling, `[P0]–[P3]` priority tags, and the required non-blocking **Human Reviewer Callouts** section. Every `subagent({ agent: "reviewer" })`, `/parallel-review`, and `/review-loop` run therefore applies the same rubric automatically. A project can still override locally by dropping its own `reviewer.md` into the project agents directory.

### Research roles (`agents/researcher.md`, `agents/evidence-auditor.md`)

These package-owned profiles replace the builtin `researcher` and `evidence-auditor` wholesale through package-over-builtin precedence; user/project profiles and settings overrides still win. Their prompts match the local evidence-v1 schemas (no upstream workflow/semantic-verdict assumptions). Researcher retains bounded brief writing/medium thinking; auditor is read-only/high thinking and defaults to fresh context. Both inherit the current model, explicitly disable ambient extensions, and load `../extensions/perplexity/index.ts` relative to their profile file via `subagentOnlyExtensions`, for foreground and background native children. Exact local resolution: `/Users/sofianebebert/workspace/sof-pi/extensions/perplexity/index.ts`; relocated installs resolve under their package root. No synthesis tool is allowlisted for either evidence role. Offline discovery/registry tests verify loading inputs and precedence, not an actual child model run; the installed-discovery smoke is opt-in (`SOF_PI_SUBAGENTS_INTEGRATION=1`) and is skipped with a prerequisite message — never silently counted as verified — when no compatible installed pi-subagents is present.

### `planner` (`agents/planner.md`)

Read-only implementation planner used as the plan stage of the factory build workflow (`/factory`). It has no shell or write tools (`read, grep, find, ls`, high thinking) and returns a structured plan: concrete steps, files expected to change, explicit non-goals, a validation plan drawn only from commands that actually exist in the repository, and any product/architecture/security/scope decisions that require human approval — the factory stops on any unresolved decision instead of assuming.

## Installed Packages

Beyond the extensions bundled in this package, I rely on a couple of npm-installed pi packages that add their own extensions/skills.

### [`@robhowley/pi-openrouter`](https://github.com/robhowley/pi-userland)

Live OpenRouter visibility and environment sync for pi: usage/account TUI overlays, automatic `session_id` tagging, full or free-only model catalog sync, API key management, and local model field overrides. Exposes a set of `/openrouter` commands:

- `/openrouter usage` — spend/usage overlay
- `/openrouter account` — credits, key limits, account health, key toggle UI
- `/openrouter session` — current OpenRouter session_id
- `/openrouter api-key-create` — create an API key (management key required)
- `/openrouter models-sync` / `--free` — sync user-scoped (or free-only) models into pi
- `/openrouter models-status` / `--free` / `--skipped` — show model sync/cache status
- `/openrouter model-override-set|list|clear` — local model field overrides

Install: `pi install npm:@robhowley/pi-openrouter`

### [`pi-subagents`](https://github.com/nicobailon/pi-subagents)

Lets pi delegate work to focused child agents — for code review, scouting, implementation, parallel audits, saved workflows, and background jobs. Supports single-agent delegation, sequential chains, parallel fan-out, async/background runs, forked-context review, and a `/research`-style TUI clarification flow. Plain-language delegation works out of the box (no config or slash commands needed), with builtin agents like `reviewer`, `scout`, and `oracle` ready to go.

Install: `pi install npm:pi-subagents`

## exe.dev workspace

This package includes a version-controlled `mise` control plane for one private, persistent exe.dev VM: `sof-pi-workspace` (`sof-pi-workspace.exe.xyz`), tagged `sof-pi`. It clones only `https://sof-pi.int.exe.xyz/BbrSofiane/sof-pi.git`; the pre-attached tag-scoped `sof-pi` GitHub integration must provide that access.

**Prerequisites:** local `mise`, `ssh` with an identity registered at exe.dev, Python 3, `jq`, `git`, and the pre-attached GitHub integration. First inspect, then explicitly provision:

```bash
mise run workspace:status
mise run workspace:provision
```

`provision` creates the fixed name only when it is absent, polls the control plane until the exact host/tag and explicit private state are verified, then waits for direct SSH and bootstraps. Repeating `create`, `bootstrap`, or `sync` is intended to converge; an unexpected VM tag/host, dirty checkout, or wrong Git origin stops rather than repairing or deleting data. No task exposes a port, makes the VM public, or attaches/detaches integrations.

Only reviewed scalar-string tool versions from the local mise global config's `[tools]` and the explicitly allowlisted `[settings].experimental` boolean are projected to the VM (`workspace:sync`). The mirror is exact on each successful sync: locally removed tools/settings disappear remotely. Tables, lists, URLs, paths, whitespace-bearing specs, credentials/options/hooks, unknown tools, and non-boolean settings are rejected rather than copied. `[env]` is never read into output or copied. SSH keys/config, Pi auth/settings, GitHub/cloud credentials, and API keys are never copied. Every mutable or direct operation verifies an explicit `sharing.public_proxy = false` state and stops on public, missing, or malformed privacy state; `workspace:status` may report such an unsafe VM without connecting to it.

```bash
mise run workspace:sync
mise run workspace:update
mise run workspace:ssh                         # interactive direct SSH
mise run workspace:ssh -- uptime
mise run workspace:pi                          # tmux session: sof-pi-interactive
mise run workspace:job:start -- --id docs-01 --prompt-file ./prompt.md
mise run workspace:job:status -- --id docs-01
mise run workspace:job:logs -- --id docs-01
mise run workspace:job:attach -- --id docs-01
mise run workspace:job:stop -- --id docs-01
```

Jobs have an isolated `pi/<id>` branch and VM-local worktree; they never edit `main` concurrently. Each job branches from the verified canonical checkout's current `HEAD`; run `mise run workspace:update` first when a job needs the latest remote `main`. Bootstrap installs the checked-in VM job helper from that verified checkout, and every job action invokes that installed copy as the sole runtime implementation—the laptop sends only the prompt over stdin. Prompts, logs, and status are private at rest on the VM with restrictive permissions; logs and status stream only to the authenticated invoking SSH client when explicitly requested. Package installation is automated and pins `npm:@robhowley/pi-openrouter@0.13.0` and `npm:pi-subagents@0.35.1`, but Pi provider access needs a separately approved VM-native authentication/integration route; neither interactive nor unattended jobs receive copied credentials.

Deletion is intentionally opt-in and permanently removes the VM disk and all VM-local state. It is never part of another task:

```bash
CONFIRM_DESTROY=sof-pi-workspace mise run workspace:destroy
```

Run offline controller/sanitizer tests with `mise run workspace:test`. The first live bootstrap requires this workflow to be committed and available on the integration clone's `main` branch, because the checked-in job helper is installed only from that verified checkout; after publishing it, rerun `mise run workspace:bootstrap` (or `workspace:update`).

## Design

### Impeccable

[Impeccable](https://github.com/pbakaus/impeccable) ([impeccable.style](https://impeccable.style/docs/)) is the design skill used across projects — a frontend design language with design commands (shape, craft, audit, polish, critique, etc.) and deterministic anti-pattern detection. It's installed as a standalone pi skill (not bundled into this package) so it updates independently via its own CLI.

Install globally so it's available in every project:

```bash
npx impeccable skills install -y --providers=pi --scope=user
```

This writes to `~/.pi/skills/impeccable/`. Reload pi, then run `/impeccable init` in a project to generate its `PRODUCT.md` / `DESIGN.md` context. Update later with `npx impeccable skills update`.

## License

[Apache License 2.0](./LICENSE)
