# scripts/

Utility scripts for provisioning.

## rex-vm-setup.sh

Installs and configures a **Rex personal server** on an exe.dev Ubuntu VM
(replicates the manual setup already performed on two VMs). Safe to rerun.

### Usage

```sh
scripts/rex-vm-setup.sh <vm-hostname> [--channel preview] [--skip-host] [--dry-run]
```

- `<vm-hostname>` — VM reachable via SSH, e.g. `sof-sandbox.exe.xyz`
  (SSH access is already configured via exe.dev keys).
- `--channel` — Rex package channel, default `preview`.
- `--skip-host` — skip registering the VM with the local Mac rex CLI.
- `--dry-run` — print the planned steps (and the exact unit file / remote
  script) without changing anything.

### What it does

1. **Preflight** (on the VM over SSH): Ubuntu-ish OS, `x86_64`, `curl`.
2. **Install Rex**: `curl -fsSL https://pkgs.superlogical.com/rex/install.sh | sudo bash -s -- --channel <channel>`.
3. **Known-bug workaround** (critical, see below): fix the empty
   `Architectures:` field, `apt-get update`, `apt-get install -y rex`, and
   verify `dpkg -l rex` reports a Superlogical version (e.g. `0.1.0~preview`)
   — *not* the Ubuntu Perl package (`1.14`-ish).
4. **tailscale**: `systemctl enable --now tailscaled`, then `tailscale up`.
   "Already logged in" is tolerated; if a `https://login.tailscale.com/...`
   URL is printed, the script surfaces it clearly and exits (rerun after
   authenticating in the browser).
5. **systemd user unit**: installs `~/.config/systemd/user/rex.service`
   (generated locally and `scp`'d so `$i` in the unit is **not** expanded by
   the outer script) that runs `rex server run --extra-listen tailnet://:7297`
   with an `ExecStartPre` loop waiting up to 30s for
   `/run/tailscale/tailscaled.sock`.
6. **Start**: `XDG_RUNTIME_DIR=/run/user/$(id -u)` then
   `systemctl --user daemon-reload` and
   `systemctl --user enable --now rex.service`; verifies the unit is active
   and `rex server status` works.
7. **terminfo**: `rex terminfo setup` (tolerates already-set-up output).
8. **Local Mac host registration** (unless `--skip-host`): derives the
   tailnet FQDN from `ssh <vm> tailscale status --json` (`Self.DNSName`,
   trailing dot stripped — never hardcoded), then runs
   `"<rex app>/Contents/MacOS/rex" hosts add "<label>" "http://<fqdn>:7297"`
   where `<label>` is the first dot-separated component of the VM hostname
   (e.g. `canoe-and-zebra` from `canoe-and-zebra.exe.xyz`). If the label
   already exists, `hosts edit --endpoint` is used instead. Verifies with
   `hosts check` and `rex -S <label> server status`
   (expect `you: sofiane@bebert.co over tailscale`).

### The `Architectures:` bug

The upstream installer writes `/etc/apt/sources.list.d/rex.sources` with an
**empty** `Architectures:` field:

```
Architectures:
```

apt then treats the Rex repo as matching every architecture, and the
unrelated Ubuntu `rex` Perl package (version `1.14`-ish) wins the candidate
check, so installing `rex` fails / installs the wrong package. The script
patches it with:

```sh
sudo sed -i 's/^Architectures: *$/Architectures: amd64/' /etc/apt/sources.list.d/rex.sources
sudo apt-get update
sudo apt-get install -y rex
```

and then asserts the installed version is a Superlogical one (`0.x`), failing
loudly if it resolved to the Perl package.

### Notes

- Requires passwordless `sudo` on the VM (the exe.dev default).
- If tailscale needs interactive login, the script prints the URL and exits
  with code 3; finish the browser flow and rerun the script (it is idempotent).
- The script never runs `ssh`/`scp` in `--dry-run` mode.
