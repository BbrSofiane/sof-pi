---
name: background-terminals
description: Run and manage long-lived shell commands in background terminals hosted by Rex. Use for dev servers, watchers, streaming builds, and other commands that should keep running while the agent continues working; pop a terminal into the layout with bg_open and drive it with bg_send.
---

# Background Terminals

Use `bg_start` for long-running commands; use regular `bash` for quick commands.
The extension requires the `rex` CLI; if it is missing or unreachable the user
is notified once and the tools stay disabled until Rex is running.

## Start

Call `bg_start` with:

- `command`: shell command to run
- `title`: short recognizable label
- `working_dir`: project directory when different from the current directory

Each terminal runs in a real PTY inside a detached Rex terminal block: it
starts invisible, and Rex owns the process, scrollback, and stdin. After
starting, continue useful work instead of polling. The terminal sends one
completion message when it exits.

## Tools

- `bg_start`: fire-and-forget spawn in a detached Rex block (real PTY).
- `bg_status`: peek at one terminal's status and current (tail-truncated) output.
- `bg_list`: inventory all tracked terminals with pid, elapsed time, exit status, ports, and output sizes.
- `bg_open`: pop a terminal's detached block into the session layout, splitting beside an anchor pane; calling it on an already-open terminal focuses it.
- `bg_hide`: detach a popped-out terminal back out of the Rex window layout without stopping its process.
- `bg_send`: write text and/or send key presses (e.g. `ctrl+c`, `enter`) to a running terminal's stdin.
- `bg_kill`: stop one or more terminals; the final output is captured before the block closes, and already-settled ids are reported as such.

## Inspect and stop

- Use `bg_status` only when current output or status is needed.
- Use `bg_list` to inventory all tracked terminals.
- Use `bg_kill` when a process is no longer needed or is stuck; termination continues even if the tool wait is aborted.
- Tell the user they can open `/ps` to inspect live output and listening ports, pop a terminal out into Rex (`o`), hide it back to the background (`h`), and kill terminals (`x`) interactively.

Prefer meaningful titles and avoid starting duplicate servers or watchers. Rex holds the full terminal scrollback: inspect it live in the /ps viewer or pop the terminal out into a live pane with `bg_open`; tool and completion output shows a concise tail. Terminals are session-scoped and are stopped during shutdown or reload.
