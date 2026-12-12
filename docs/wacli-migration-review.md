# Review: replacing ruwa/exe.dev with wacli

> Research review — 6 September 2026. Compiled from three parallel research passes
> (external evidence, live VM inspection, repo conventions) plus direct source
> verification. Confidence levels noted inline.

## Decision

**Switch from ruwa to wacli — as a hosted backend on the exe.dev VM *and* as a
local CLI for the skill. Retire the `whatsapp.py` wrapper.**

| Component | Today | Target |
|---|---|---|
| VM backend (`bbr-whatsapp.exe.xyz`) | ruwa 0.4.0 (user systemd, `127.0.0.1:8000`) | `wacli daemon` (user systemd) + thin contract-preserving HTTP shim |
| Laptop / pi skill | `skills/whatsapp/scripts/whatsapp.py` (561 lines, uv + httpx → ruwa HTTP API) | direct `wacli` CLI calls, own linked device |
| Remote consumers (Perplexity Computer) | HTTPS → exe.dev TLS → ruwa | unchanged URL + token → shim → wacli |

## Why

- **wacli is actively maintained**: latest release v0.11.0 (May 2026), steady
  changelog, `brew install openclaw/tap/wacli` (macOS and Linux), GitHub release
  tarballs (`wacli_<v>_linux_amd64.tar.gz`). Built on `whatsmeow` (WhatsApp Web
  multi-device protocol) — same unofficial-client class as ruwa, so the ban/ToS
  risk profile is unchanged.
- **Feature headroom** over the current wrapper: FTS5 offline message search,
  reactions, stickers, voice notes, read-only mode (`--read-only` /
  `WACLI_READONLY`), `doctor` diagnostics, named accounts (`--account`), signed
  webhooks, 100 MiB media cap.
- **The wrapper's reason to exist disappears**: ruwa is an HTTP API, which is why
  561 lines of Python wrap it. wacli *is* a CLI with `--json` — the skill can
  document it directly, consistent with every other skill in this repo
  (`gh`, `ntn`, `usql`, `flyctl`).
- **ruwa's upstream is unverifiable**: the repo link in the skill
  (`oqva-digital/ruwa`) is not publicly indexable; health and release cadence
  could not be confirmed. (Caveat: it is not dead — the VM runs 0.4.0 with a
  0.3.5→0.4.0 upgrade trail — so this is a maintenance-simplicity move, not an
  emergency.)

## What wacli covers vs. the current wrapper

| `whatsapp.py` provides | wacli native equivalent |
|---|---|
| `--json` on every command | built-in `--json` |
| phone → JID normalization | accepts `+15551234567` directly |
| send text / replies / quotes / mentions | native send with replies, mentions, reactions |
| `send-media` (incl. HTTP URLs) | `send file --file … --caption …` (URL support unverified; fallback `curl -o` first) |
| `contacts search` + conservative disambiguation | contact resolve + FTS5 search (likely better than push-name matching) |
| `sessions` / session selection | `--account` named accounts |
| `health` | `wacli doctor` |
| `qr` / `pair-phone` | `wacli auth` (QR) / `wacli auth --phone` (phone-code — headless-safe) |
| — (not available) | `--read-only` / `WACLI_READONLY` mode |

Two things move **from code into SKILL.md prose** when the wrapper is deleted:

1. The **"never guess between contact candidates"** rule — currently enforced in
   the Python resolver; must become an explicit, prominent behavioral rule in the
   rewritten skill. This is the one real safety regression to watch.
2. The HTTP error-handling runbook — rewrite around `wacli doctor` symptoms.

## Architecture decision: two linked devices

Research found **no supported way to point the wacli CLI at a remote daemon**,
so the laptop CLI cannot reuse the VM's session. The plan therefore pairs wacli
twice:

- **VM**: `wacli daemon` under user systemd — serves remote consumers 24/7
  (this preserves the "send from anywhere" requirement, e.g. Perplexity
  Computer, which can only speak HTTP).
- **Laptop**: wacli with its own store for the pi skill — zero latency, direct
  CLI calls, no ssh hop.

Cost: two pairings, two stores. WhatsApp officially supports multiple linked
devices, so this is safe; local search history only accumulates while something
syncs locally.

## Live VM inventory (scout-verified)

- `bbr-whatsapp.exe.xyz`: amd64 Debian (exeuntu), 2 vCPU, **4.3 GB disk free
  (82% used)** — the main operational constraint.
- ruwa: `~/.local/bin/ruwa` (v0.4.0), user systemd, binds `127.0.0.1:8000` only.
- Env/secrets: `~/.config/ruwa/ruwa.env` (`RUWA_BIND`, `RUWA_STORE`,
  `RUWA_API_TOKEN`, `RUWA_DB_ENCRYPTION_KEY`).
- Authoritative history store: `~/.local/share/ruwa/ruwa.db` (6.2 GB). A decoy
  244 KB `/home/exedev/data/ruwa.db` also exists — leave it alone.
- **No reverse proxy on the VM** — HTTPS is exe.dev-managed TLS proxying to the
  loopback port. Exposure chain: client → `https://bbr-whatsapp.exe.xyz` →
  exe.dev TLS → `127.0.0.1:8000`.

## Migration plan

**Phase 0 — Protect (VM, ~10 min).** Record ruwa provenance (path, version,
config). Delete nothing. Resolve disk headroom (clean up or resize VM).

**Phase 1 — Install + pair wacli on the VM (~30 min)**
- Install `wacli_<v>_linux_amd64` → `~/.local/bin/wacli` (pin the release).
- `WACLI_STORE_DIR=~/.local/share/wacli wacli auth --phone +44…`; complete on
  the phone; let initial history sync finish.
- Validate: `wacli doctor`, send-to-self, `wacli messages search`.

**Phase 2 — Daemon under user systemd (~30 min)**
- User unit mirroring ruwa's setup: `ExecStart=wacli daemon`,
  `Environment=WACLI_STORE_DIR=…`, `Restart=always`, loopback bind.
- Verify reboot survival and session persistence. Record the daemon's real
  port/auth scheme here (closes the biggest doc gap).

**Phase 3 — Contract-preserving shim for remote consumers (~1–2 h)**
- ~60-line HTTP shim bound to `127.0.0.1:8000` (the port exe.dev already
  proxies), enforcing the existing bearer token, translating the `/v1`
  endpoints (`/health`, sessions, chats, contacts, messages, send, send-media)
  to `wacli --json` calls.
- Result: **zero changes** for Perplexity Computer or any other remote client.
- Verify the exe.dev proxy→8000 mapping first; if it can't be reused, re-map
  once and update the remote endpoint configuration.

**Phase 4 — Parallel-run validation (1–2 weeks)**
- ruwa and wacli-daemon+shim run simultaneously (both are linked devices).
  Route real traffic through the shim; keep ruwa as fallback. Test: text,
  media + caption, reply, read chats, VM reboot, laptop-closed behavior.

**Phase 5 — Laptop wacli + skill rewrite (half day)**
- `brew install openclaw/tap/wacli`; `wacli auth --phone …` (second linked
  device); verify `doctor` / send / search.
- One commit (per `AGENTS.md` README-sync rule):
  - delete `skills/whatsapp/scripts/whatsapp.py`
  - rewrite `skills/whatsapp/SKILL.md` (wacli cheat-sheet, brew setup, the
    contact-disambiguation safety rule, error table around `doctor`)
  - update `README.md:31` skills-table row
  - update/remove `skills/README.md:114–116` (uv/ruwa script paragraph)

**Phase 6 — Decommission ruwa (after the validation window)**
- Stop/disable the ruwa user unit; archive or delete the 6.2 GB store (frees
  the disk pressure); remove `~/.config/ruwa/ruwa.env`.

## Gaps and open questions

1. **wacli daemon port/auth for openclaw/wacli is unverified** — the
   `127.0.0.1:8765` "authenticated JSON API" detail comes from a similarly named
   package's pkg.go.dev page (MelloB1989/wacli), not from openclaw docs.
   Discover empirically via `wacli daemon --help` in Phase 2. The shim design is
   robust to any answer.
2. **exe.dev proxy→port mapping** for `bbr-whatsapp.exe.xyz` unconfirmed —
   verify in Phase 3 before depending on it.
3. **Release version ambiguity** — sources disagree (v0.11.0 vs newer mirror
   uploads); pin whatever `wacli.sh/release.html` shows at install time.
4. **`wacli send file` remote-URL support** unverified; shim can `curl` first.
5. **Local search freshness** — laptop FTS5 history only stays current while a
   local sync runs; one-shot sends work regardless.

## Sources

- wacli site and docs: <https://wacli.sh/> (install, quickstart, auth, release pages)
- Repository: <https://github.com/openclaw/wacli> (README, CHANGELOG, releases)
- whatsmeow (underlying library): <https://github.com/tulir/whatsmeow>
- Live VM inspection: `bbr-whatsapp.exe.xyz` inventory, September 2026 scout pass
- Local repo: `skills/whatsapp/SKILL.md`, `skills/whatsapp/scripts/whatsapp.py`,
  `README.md:31`, `skills/README.md:112–116`, `AGENTS.md`