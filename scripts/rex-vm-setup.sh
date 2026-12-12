#!/usr/bin/env bash
# rex-vm-setup.sh — install and configure a Rex personal server on an exe.dev Ubuntu VM.
#
# Usage:
#   rex-vm-setup.sh <vm-hostname> [--channel preview] [--skip-host] [--dry-run]
#
# Replicates the manual setup already performed on two VMs:
#   1. preflight checks on the VM
#   2. install Rex from pkgs.superlogical.com (channel: default "preview")
#   3. work around the installer bug that leaves 'Architectures:' empty in
#      /etc/apt/sources.list.d/rex.sources (which makes apt resolve Ubuntu's
#      unrelated "rex" Perl package instead of the Superlogical one)
#   4. enable tailscaled and bring up tailscale (prints a login URL if needed)
#   5. install a systemd *user* unit for `rex server run`
#   6. enable + start the unit, verify it is active
#   7. run `rex terminfo setup`
#   8. on the local Mac (unless --skip-host): register the VM with the local
#      rex CLI (`hosts add` / `hosts edit --endpoint`) using the tailnet FQDN
#      reported by `tailscale status --json` on the VM.
#
# Idempotent: safe to rerun. Use --dry-run to print the plan without changes.

set -euo pipefail

# ---------------------------------------------------------------- helpers ---

say() { printf '%s\n' "$*" >&2; }
die() { say "ERROR: $*"; exit 1; }

usage() {
  cat >&2 <<USAGE
Usage: $(basename "$0") <vm-hostname> [--channel preview] [--skip-host] [--dry-run]

  <vm-hostname>   VM reachable over SSH, e.g. sof-sandbox.exe.xyz
  --channel       Rex package channel (default: preview)
  --skip-host     skip the local Mac "rex hosts add" step
  --dry-run       print the planned steps without executing them
USAGE
  exit 2
}

run_local() {
  if [[ ${DRY_RUN} -eq 1 ]]; then
    say "[dry-run] local: $*"
  else
    say "+ $*"
    "$@"
  fi
}

# ------------------------------------------------------------------- args ---

VM=""
CHANNEL="preview"
SKIP_HOST=0
DRY_RUN=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --channel)
      [[ $# -ge 2 ]] || die "--channel requires a value"
      CHANNEL="$2"
      shift 2
      ;;
    --skip-host)
      SKIP_HOST=1
      shift
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    -h|--help)
      usage
      ;;
    -*)
      die "unknown option: $1 (see --help)"
      ;;
    *)
      [[ -z ${VM} ]] || die "only one <vm-hostname> may be given (got: '${VM}' and '$1')"
      VM="$1"
      shift
      ;;
  esac
done

[[ -n ${VM} ]] || usage
[[ ${VM} == *.* ]] || die "vm-hostname must look like a FQDN (e.g. sof-sandbox.exe.xyz), got: '${VM}'"

# Local tooling prerequisites.
for cmd in ssh scp; do
  command -v "${cmd}" >/dev/null 2>&1 || die "required command not found locally: ${cmd}"
done

REX_MAC_BIN="/Users/sofianebebert/Library/Application Support/com.superlogical.rex/RexServer/Versions/Current/Rex Server.app/Contents/MacOS/rex"

# Label = first dot-separated component of the VM hostname.
LABEL="${VM%%.*}"

# --------------------------------------------------- remote setup script ---
# Everything below runs on the VM via `ssh "$VM" bash -s`. It is a single-quoted
# heredoc on purpose: NOTHING is expanded by the outer script (an earlier
# attempt broke because `$i` in the systemd unit got expanded through ssh).
read -r -d '' REMOTE_SETUP <<'REMOTE_EOF' || true
set -euo pipefail

# Positional args passed by the outer script: $1=<vm-hostname>, $2=<channel>
VM_HOSTNAME="${1:?missing vm hostname arg}"
REX_CHANNEL="${2:?missing channel arg}"

say() { printf '%s\n' "$*" >&2; }
die() { say "ERROR: $*"; exit 1; }

# --- 1. Preflight ---
say "== Preflight =="
# shellcheck disable=SC1091
. /etc/os-release
case "${ID:-} ${ID_LIKE:-}" in
  *ubuntu*|*debian*) say "OS: ${PRETTY_NAME:-unknown} (Ubuntu-ish, ok)" ;;
  *) die "not an Ubuntu-ish OS (ID='${ID:-}' ID_LIKE='${ID_LIKE:-}')" ;;
esac
ARCH="$(uname -m)"
[[ ${ARCH} == "x86_64" ]] || die "unsupported architecture: ${ARCH} (need x86_64)"
command -v curl >/dev/null 2>&1 || die "curl is not installed"
say "arch: ${ARCH}, curl: ok"

# --- 2. Install Rex ---
say "== Installing Rex (channel: ${REX_CHANNEL}) =="
curl -fsSL https://pkgs.superlogical.com/rex/install.sh | sudo bash -s -- --channel "${REX_CHANNEL}"

# --- 3. KNOWN BUG WORKAROUND ---
# The installer writes /etc/apt/sources.list.d/rex.sources with an EMPTY
# 'Architectures:' field. apt then treats the repo as matching any
# architecture and the Ubuntu "rex" Perl package (1.14-ish) wins the
# candidate check, so the real install fails.
say "== Applying Architectures: workaround =="
if grep -q '^Architectures: *$' /etc/apt/sources.list.d/rex.sources; then
  sudo sed -i 's/^Architectures: *$/Architectures: amd64/' /etc/apt/sources.list.d/rex.sources
  say "patched empty Architectures: field -> amd64"
else
  say "Architectures: field already set, nothing to patch"
fi
sudo apt-get update -y
sudo apt-get install -y rex

# Verify the installed rex is the Superlogical one, NOT Ubuntu's Perl package.
REX_VER="$(dpkg-query -W -f='${Version}' rex)" || die "rex is not installed via dpkg"
say "installed rex version: ${REX_VER}"
case "${REX_VER}" in
  0.*) : ;;                                   # Superlogical packaging, e.g. 0.1.0~preview
  1.1[0-9]*) die "got the Ubuntu Perl 'rex' package (${REX_VER}); Architectures workaround failed" ;;
  1.*) die "unexpected rex version ${REX_VER} (looks like the Perl package)" ;;
  *) die "unexpected rex version ${REX_VER}" ;;
esac

# --- 4. tailscaled ---
say "== Enabling tailscaled =="
sudo systemctl enable --now tailscaled
set +e
TS_OUT="$(sudo tailscale up 2>&1)"
TS_RC=$?
set -e
if [[ ${TS_RC} -ne 0 ]]; then
  if printf '%s' "${TS_OUT}" | grep -q 'already'; then
    say "tailscale up: already logged in / up (rc=${TS_RC}, tolerated)"
  elif LOGIN_URL="$(printf '%s' "${TS_OUT}" | grep -o 'https://login\.tailscale\.com[^ ]*' | head -n1)" && [[ -n ${LOGIN_URL} ]]; then
    say ""
    say "***************************************************************"
    say "TAILSCALE LOGIN REQUIRED. Open this URL to authenticate:"
    say "  ${LOGIN_URL}"
    say "After approving, rerun: rex-vm-setup.sh ${VM_HOSTNAME}"
    say "***************************************************************"
    exit 3
  else
    say "tailscale up failed (rc=${TS_RC}):"
    printf '%s\n' "${TS_OUT}" >&2
    exit 1
  fi
else
  if printf '%s' "${TS_OUT}" | grep -q 'https://login\.tailscale\.com'; then
    LOGIN_URL="$(printf '%s' "${TS_OUT}" | grep -o 'https://login\.tailscale\.com[^ ]*' | head -n1)"
    say ""
    say "***************************************************************"
    say "TAILSCALE LOGIN REQUIRED. Open this URL to authenticate:"
    say "  ${LOGIN_URL}"
    say "After approving, rerun: rex-vm-setup.sh ${VM_HOSTNAME}"
    say "***************************************************************"
    exit 3
  fi
  say "tailscale up: ok"
fi

# --- 5. systemd USER unit (file was scp'd to /tmp/rex.service on the VM) ---
say "== Installing systemd user unit =="
mkdir -p ~/.config/systemd/user
mv /tmp/rex.service ~/.config/systemd/user/rex.service
chmod 644 ~/.config/systemd/user/rex.service

# --- 6. Enable + start ---
say "== Enabling rex.service =="
export XDG_RUNTIME_DIR="/run/user/$(id -u)"
systemctl --user daemon-reload
systemctl --user enable --now rex.service
sleep 1
STATE="$(systemctl --user is-active rex.service || true)"
say "rex.service state: ${STATE}"
if [[ ${STATE} != "active" ]]; then
  systemctl --user status rex.service --no-pager || true
  journalctl --user -u rex.service -n 30 --no-pager || true
  die "rex.service is not active"
fi
say "rex server status:"
rex server status || die "'rex server status' failed"

# --- 7. terminfo ---
say "== rex terminfo setup =="
if TERMINFO_OUT="$(rex terminfo setup 2>&1)"; then
  printf '%s\n' "${TERMINFO_OUT}"
else
  if printf '%s' "${TERMINFO_OUT}" | grep -qi 'already'; then
    say "terminfo already set up (tolerated):"
    printf '%s\n' "${TERMINFO_OUT}"
  else
    printf '%s\n' "${TERMINFO_OUT}" >&2
    die "'rex terminfo setup' failed"
  fi
fi

say "== VM setup complete =="
REMOTE_EOF

# ------------------------------------------------- systemd user unit file ---
# Written locally with a quoted heredoc so `$i` stays literal, then scp'd to
# the VM (never interpolated through an ssh command line).
UNIT_FILE="$(mktemp /tmp/rex.service.XXXXXX)"
trap 'rm -f "${UNIT_FILE}"' EXIT
cat > "${UNIT_FILE}" <<'UNIT_EOF'
[Unit]
Description=Rex personal server
# Wait for tailscaled's LocalAPI socket so the tailnet listener binds on first try
ExecStartPre=/bin/sh -c 'i=0; while [ ! -S /run/tailscale/tailscaled.sock ] && [ $i -lt 30 ]; do i=$((i+1)); sleep 1; done'

[Service]
ExecStart=/usr/bin/rex server run --extra-listen tailnet://:7297
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
UNIT_EOF

# ------------------------------------------------------------ plan / run ---

say "rex-vm-setup: vm=${VM} channel=${CHANNEL} skip-host=${SKIP_HOST} dry-run=${DRY_RUN}"
say "Plan:"
say "  1. SSH preflight on ${VM} (Ubuntu-ish, x86_64, curl)"
say "  2. Install Rex via https://pkgs.superlogical.com/rex/install.sh (channel: ${CHANNEL})"
say "  3. Fix empty 'Architectures:' in /etc/apt/sources.list.d/rex.sources, apt-get update + install rex, verify Superlogical version"
say "  4. systemctl enable --now tailscaled; sudo tailscale up (print login URL if needed)"
say "  5. Install ~/.config/systemd/user/rex.service (tailnet listener on :7297)"
say "  6. systemctl --user daemon-reload + enable --now rex.service, verify active + 'rex server status'"
say "  7. rex terminfo setup"
if [[ ${SKIP_HOST} -eq 1 ]]; then
  say "  8. SKIP local host registration (--skip-host)"
else
  say "  8. Local: register host '${LABEL}' -> http://<tailscale-FQDN>:7297 (hosts add/edit), verify with hosts check + rex -S ${LABEL} server status"
fi

# --- 1-7 on the VM ---
REMOTE_TMP="$(mktemp /tmp/rex-remote.XXXXXX)"
trap 'rm -f "${UNIT_FILE}" "${REMOTE_TMP}"' EXIT
printf '%s\n' "${REMOTE_SETUP}" > "${REMOTE_TMP}"

if [[ ${DRY_RUN} -eq 1 ]]; then
  say "--- dry-run: unit file that would be scp'd to ${VM}:/tmp/rex.service ---"
  cat "${UNIT_FILE}" >&2
  say "--- dry-run: remote script that would run on ${VM} ---"
  cat "${REMOTE_TMP}" >&2
  if [[ ${SKIP_HOST} -ne 1 ]]; then
    say "--- dry-run: local host registration ---"
    say "  ssh ${VM} tailscale status --json  # read Self.DNSName (strip trailing dot)"
    say "  '${REX_MAC_BIN}' hosts add-or-edit '${LABEL}' 'http://<fqdn>:7297'"
    say "  '${REX_MAC_BIN}' hosts check  &&  rex -S ${LABEL} server status"
  fi
  say "dry-run complete: no changes made."
  exit 0
fi

say "== Running VM setup on ${VM} =="
scp -q "${UNIT_FILE}" "${VM}:/tmp/rex.service"
ssh "${VM}" 'bash -s' "${VM}" "${CHANNEL}" < "${REMOTE_TMP}"

# --- 8. Local Mac side ---
if [[ ${SKIP_HOST} -ne 1 ]]; then
  say "== Local host registration (${LABEL}) =="
  [[ -x ${REX_MAC_BIN} ]] || die "local rex CLI not found or not executable: ${REX_MAC_BIN}"

  say "deriving tailnet FQDN from ${VM} via tailscale status --json"
  TS_JSON="$(ssh "${VM}" tailscale status --json)"
  if command -v python3 >/dev/null 2>&1; then
    FQDN="$(printf '%s' "${TS_JSON}" | python3 -c 'import sys,json; print(json.load(sys.stdin)["Self"]["DNSName"].rstrip("."))')"
  else
    # Fallback: first DNSName after the "Self": block.
    FQDN="$(printf '%s' "${TS_JSON}" | sed -n '/"Self":/,/}/p' | grep -o '"DNSName": *"[^"]*"' | head -n1 | sed -E 's/.*"([^"]+)"$/\1/; s/\.$//')"
  fi
  [[ -n ${FQDN} ]] || die "could not read Self.DNSName from tailscale status on ${VM}"
  say "tailnet FQDN: ${FQDN}"
  ENDPOINT="http://${FQDN}:7297"

  if "${REX_MAC_BIN}" hosts 2>/dev/null | grep -q -- "${LABEL}"; then
    say "host '${LABEL}' already exists -> hosts edit --endpoint ${ENDPOINT}"
    "${REX_MAC_BIN}" hosts edit --endpoint "${ENDPOINT}"
  else
    say "host '${LABEL}' not present -> hosts add ${LABEL} ${ENDPOINT}"
    "${REX_MAC_BIN}" hosts add "${LABEL}" "${ENDPOINT}"
  fi

  say "verifying reachability with 'hosts check':"
  "${REX_MAC_BIN}" hosts check || die "hosts check reported the host is not reachable"

  say "verifying 'rex -S ${LABEL} server status':"
  "${REX_MAC_BIN}" -S "${LABEL}" server status || die "rex -S ${LABEL} server status failed"
  say "expected output: 'you: sofiane@bebert.co over tailscale'"
fi

say "Done: ${VM} is set up (label: ${LABEL})."
