#!/usr/bin/env bash
set -Eeuo pipefail
trap 'status=$?; printf "ERROR: Nexus setup stopped at line %s (exit %s). Review the error above and keep any deployment files for diagnosis.\n" "$LINENO" "$status" >&2; exit "$status"' ERR
trap 'printf "Nexus setup was interrupted. Any completed changes were kept.\n" >&2; exit 130' INT
trap 'printf "Nexus setup was terminated. Any completed changes were kept.\n" >&2; exit 143' TERM

# When run via process substitution (bash <(curl ...)), $0 is /dev/fd/N - a
# PIPE that bash itself reads incrementally. Any child (cp/cat) opening the
# same /dev/fd path shares the pipe offset. Save the unparsed remainder and
# keep the private copy available until the installer and its handoffs exit.
_SELF="$0"
if [[ "$_SELF" == /dev/fd/* || "$_SELF" == /proc/*/fd/* ]]; then
  _tmp=$(mktemp /tmp/mintlayer-install-XXXXXX.sh)
  trap 'rm -f -- "$_tmp"' EXIT
  # The remainder of the pipe is everything bash has not parsed yet - the
  # shebang, `set -euo pipefail` and the `_SELF` assignment below are already
  # consumed and would be missing from the temp file. Restore the prologue.
  {
    printf '%s\n' \
      '#!/usr/bin/env bash' \
      'set -Eeuo pipefail' \
      "$(trap -p ERR INT TERM)" \
      '_SELF="$0"'
    cat -- "$_SELF"
  } > "$_tmp"
  if [[ $(wc -l < "$_tmp") -lt 10 ]]; then
    printf '%s\n' "ERROR: could not recover the installer from the input pipe." \
      "Download it first: curl -fsSL <installer-url> -o install.sh && bash install.sh" >&2
    exit 1
  fi
  if /bin/bash "$_tmp" "$@"; then exit 0; else exit "$?"; fi
fi
case "$_SELF" in /*) ;; *) _SELF="$PWD/$_SELF" ;; esac
DOCKER_HANDOFF=no
if [[ "${1:-}" == --nexus-docker-handoff ]]; then
  DOCKER_HANDOFF=yes
  shift
fi

# ─────────────────────────────────────────────────────────────────────────────
# Mintlayer Web GUI - remote installer
# Served at https://get.mintlayer.org/linux.sh  (also mac.sh)
# Usage: bash <(curl -fsSL https://get.mintlayer.org/linux.sh)
#        bash <(curl -fsSL https://get.mintlayer.org/mac.sh)
#
# Non-interactive (for AI agents / automation):
#   ML_NONINTERACTIVE=1 NETWORK=mainnet \
#     INSTALL_DIR=~/mintlayer WEB_UI_PASSWORD=... \
#     ML_USER_ID=$(id -u) ML_GROUP_ID=$(id -g) \
#     bash <(curl -fsSL https://get.mintlayer.org/linux.sh)
# The web UI password is printed once in the final summary; the TOTP secret is
# written to <INSTALL_DIR>/mintlayer-totp.txt. See agent-prompt.txt.
# ─────────────────────────────────────────────────────────────────────────────

# ── OS detection ──────────────────────────────────────────────────────────────
case "$(uname -s)" in
  Darwin) OS="macos" ;;
  *)      OS="linux" ;;
esac

# ── Colors & symbols ──────────────────────────────────────────────────────────
RESET=$'\033[0m'
BOLD=$'\033[1m'
DIM=$'\033[2m'
CYAN=$'\033[36m'
GREEN=$'\033[32m'
YELLOW=$'\033[33m'
RED=$'\033[31m'
GRAY=$'\033[90m'

step()    { printf "\n${CYAN}◆${RESET} ${BOLD}%s${RESET}\n" "$*"; }
ask()     { printf "${CYAN}◇${RESET} ${BOLD}%s${RESET}\n" "$*"; }
hint()    { printf "${GRAY}│  %s${RESET}\n" "$*"; }
ok()      { printf "${GREEN}◈${RESET} %s\n" "$*"; }
warn()    { printf "${YELLOW}▲${RESET}  %s\n" "$*"; }
err()     { printf "${RED}✗${RESET}  %s\n" "$*" >&2; }
divider() { printf "${GRAY}└─────────────────────────────────────────${RESET}\n"; }

die() {
  err "$*"
  exit 1
}

# ── Non-interactive mode ──────────────────────────────────────────────────────
# ML_NONINTERACTIVE=1 (alias: NONINTERACTIVE=1) skips every prompt. Values are
# taken from the environment with sane defaults:
#   INSTALL_DIR (~/mintlayer)  NETWORK (mainnet)  WEB_UI_PASSWORD (generated)
#   ML_USER_ID / ML_GROUP_ID (host ids, floored to 1000)
# The web UI password is printed once in the final summary; the TOTP secret is
# written to mintlayer-totp.txt in the install directory (never to stdout).
# Intended for AI coding agents and automation - see agent-prompt.txt.
NONINTERACTIVE_MODE="no"
if [[ "${ML_NONINTERACTIVE:-}" == "1" || "${NONINTERACTIVE:-}" == "1" ]]; then
  NONINTERACTIVE_MODE="yes"
fi

prompt() {
  # prompt <var_name> <question> [default]
  local var="$1" question="$2" default="${3:-}"
  if [[ -n "$default" ]]; then
    printf "${CYAN}│${RESET}  ${question} ${GRAY}(${default})${RESET} "
  else
    printf "${CYAN}│${RESET}  ${question} "
  fi
  read -r input
  if [[ -z "$input" && -n "$default" ]]; then
    printf -v "$var" '%s' "$default"
  else
    printf -v "$var" '%s' "$input"
  fi
}

prompt_secret() {
  local var="$1" question="$2"
  printf "${CYAN}│${RESET}  ${question} "
  IFS= read -rs input
  printf '\n'
  printf -v "$var" '%s' "$input"
}

choose() {
  # choose [--default-first] <var_name> <question> <option1> <option2> [...]
  local default_first=no
  if [[ "$1" == --default-first ]]; then default_first=yes; shift; fi
  local var="$1"; shift
  local question="$1"; shift
  local options=("$@")
  printf "${CYAN}│${RESET}\n"
  printf "${CYAN}│${RESET}  %s\n" "$question"
  local i=1
  for opt in "${options[@]}"; do
    printf "${CYAN}│${RESET}    ${GRAY}%d)${RESET} %s\n" "$i" "$opt"
    (( i++ ))
  done
  while true; do
    printf "${CYAN}│${RESET}  ${GRAY}›${RESET} "
    read -r choice
    if [[ -z "$choice" && "$default_first" == yes ]]; then choice=1; fi
    if [[ "$choice" =~ ^[0-9]{1,4}$ ]] && (( 10#$choice >= 1 && 10#$choice <= ${#options[@]} )); then
      printf -v "$var" '%s' "${options[$((10#$choice-1))]}"
      break
    fi
    printf "${CYAN}│${RESET}  ${RED}Please enter a number between 1 and %d${RESET}\n" "${#options[@]}"
  done
}

confirm() {
  # confirm <var_name> <question> <default Y|N>
  local var="$1" question="$2" default="${3:-Y}"
  local hint_str
  if [[ "$default" == "Y" ]]; then hint_str="Y/n"; else hint_str="y/N"; fi
  printf "${CYAN}│${RESET}  %s ${GRAY}[%s]${RESET} " "$question" "$hint_str"
  read -r input
  input="${input:-$default}"
  if [[ "$input" =~ ^[Yy] ]]; then
    printf -v "$var" '%s' "yes"
  else
    printf -v "$var" '%s' "no"
  fi
}

rand_pass() {
  # Generate a 32-char alphanumeric password
  if command -v openssl &>/dev/null; then
    openssl rand -base64 48 | tr -dc 'a-zA-Z0-9' | head -c 32
  else
    # Bounded urandom read: an unbounded 'cat /dev/urandom | tr | head'
    # SIGPIPEs under 'set -o pipefail' (head exits early, the producer
    # dies mid-write, the script aborts). 512 bytes yield ~120 alnum
    # chars, far more than needed, and small enough to fit a pipe buffer.
    head -c 512 /dev/urandom | tr -dc 'a-zA-Z0-9' | head -c 32
  fi
}

# ── Select the location without writing deployment files ──────────────────────
select_install_dir() {
  printf "\n"
  printf "${CYAN}◆${RESET} ${BOLD}Install location${RESET}\n"
  if [[ "$NONINTERACTIVE_MODE" == "yes" ]]; then
    INSTALL_DIR="${INSTALL_DIR:-${HOME}/mintlayer}"
    # No stdin to re-prompt: a whitespace path here must FAIL, not be
    # silently redirected to the default while the log claims otherwise.
    if [[ "$INSTALL_DIR" =~ [[:space:]] ]]; then
      err "INSTALL_DIR must not contain spaces (got: $INSTALL_DIR)"
      exit 1
    fi
    printf "${GRAY}│  Non-interactive: installing to %s${RESET}\n" "$INSTALL_DIR"
  else
    printf "${GRAY}│  Where should Mintlayer Web GUI be installed?${RESET}\n"
    printf "${CYAN}│${RESET}  Directory: ${GRAY}(${HOME}/mintlayer)${RESET} "
    read -r input
    INSTALL_DIR="${input:-${HOME}/mintlayer}"
  fi
  # A path with whitespace completes the install but breaks the
  # feature-enabler's POSIX-sh compose() helper (unquoted -f args) and
  # several .env lines - every Settings toggle would fail while the stack
  # itself works. Same validation style as the domain prompt.
  while [[ -z "$INSTALL_DIR" ]] || [[ "$INSTALL_DIR" =~ [[:space:]] ]]; do
    printf "${CYAN}│${RESET}  ${RED}The install path must not contain spaces${RESET}\n"
    printf "${CYAN}│${RESET}  Directory: ${GRAY}(${HOME}/mintlayer)${RESET} "
    read -r INSTALL_DIR
    INSTALL_DIR="${INSTALL_DIR:-${HOME}/mintlayer}"
  done

  if [[ "${ML_PACKAGED_INSTALL:-}" == "1" ]]; then
    INSTALL_DIR=$(fresh_deployment_path "$INSTALL_DIR")
  elif [[ "$INSTALL_DIR" != /* ]]; then
    INSTALL_DIR="$(pwd -P)/$INSTALL_DIR"
  fi
  divider
}

fresh_deployment_path() {
  [[ ! -e "$1" && ! -L "$1" ]] || die "Packaged setup requires a new directory. Existing installs must be upgraded separately."
  local physical
  physical=$(python3 -c 'import os, sys; print(os.path.realpath(sys.argv[1]), end="")' "$1")
  [[ "$physical" == /* && ! "$physical" =~ [[:space:]] && "$physical" != *:* ]] ||
    die "The physical install path must not contain whitespace or colons."
  [[ ! -e "$physical" && ! -L "$physical" ]] || die "Packaged setup requires a new directory. Existing installs must be upgraded separately."
  printf '%s' "$physical"
}

create_fresh_deployment_directory() {
  python3 - "$1" <<'PY'
import os
import stat
import sys

# The path is physical and absolute. Walk it using directory handles so a
# replacement symlink in a parent cannot redirect directory creation.
parts = sys.argv[1].split('/')[1:]
if not parts or any(part in ('', '.', '..') for part in parts):
    sys.exit('A canonical, new deployment location is required.')
flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
trusted = {0, os.geteuid()}

def verify_parent(fd):
    info = os.fstat(fd)
    # A trusted sticky directory (such as /tmp) protects trusted child names.
    if info.st_uid not in trusted or (info.st_mode & 0o022 and not info.st_mode & stat.S_ISVTX):
        sys.exit('Choose a location whose parent directories are controlled by you or root.')

fd = os.open('/', flags)
try:
    for part in parts[:-1]:
        verify_parent(fd)
        try:
            os.mkdir(part, 0o700, dir_fd=fd)
        except FileExistsError:
            pass
        child = os.open(part, flags, dir_fd=fd)
        os.close(fd)
        fd = child
    verify_parent(fd)
    os.mkdir(parts[-1], 0o700, dir_fd=fd)
except OSError:
    sys.exit('Could not create a new directory at the verified location.')
finally:
    os.close(fd)
PY
}

access_source() {
  cat <<'NEXUS_ACCESS_PY'
# BEGIN installer:access-helper
#!/usr/bin/env python3
"""Discover LAN addresses and report readiness for a saved Nexus deployment."""
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import platform
import re
import shlex
import socket
import ssl
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request

PRIVATE_NETWORKS = tuple(map(ipaddress.ip_network, ('10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16')))
VIRTUAL_INTERFACE = re.compile(r'^(?:lo$|docker|br-|veth|tailscale|tun|tap|utun|wg|virbr|podman|cni|flannel|zt)')
AUTH_LINK = re.compile(r'https://login\.tailscale\.com/a/[A-Za-z0-9]+')
TAILNET_HOST = re.compile(r'(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+ts\.net')
LOCAL_URL = 'http://localhost:4321/setup'


def private_lan(interface):
    return interface.version == 4 and any(interface.network.subnet_of(block) for block in PRIVATE_NETWORKS)


def candidate(rows, name, address, prefix):
    if not re.fullmatch(r'[A-Za-z0-9_.:@-]+', name) or VIRTUAL_INTERFACE.match(name):
        return
    try:
        interface = ipaddress.IPv4Interface(f'{address}/{prefix}')
    except ValueError:
        return
    if private_lan(interface):
        rows.append((name, str(interface.ip), str(interface.network)))


def linux_addresses(interfaces):
    rows = []
    for interface in interfaces:
        if 'UP' not in interface.get('flags', []) or 'POINTOPOINT' in interface['flags']:
            continue
        for address in interface.get('addr_info', []):
            candidate(rows, interface['ifname'], address.get('local'), address.get('prefixlen'))
    return rows


def mac_addresses(ifconfig):
    rows, name = [], ''
    for line in ifconfig.splitlines():
        if line and not line.startswith((' ', '\t')):
            heading = re.match(r'([^:]+): flags=[^<]*<([^>]+)>', line)
            flags = heading[2].split(',') if heading else []
            name = heading[1] if 'UP' in flags and 'POINTOPOINT' not in flags else ''
        elif name and (inet := re.match(r'\s+inet ([0-9.]+) netmask (0x[0-9a-fA-F]{8})\b', line)):
            candidate(rows, name, inet[1], ipaddress.IPv4Address(int(inet[2], 16)))
    return rows


def discover():
    if platform.system() == 'Darwin':
        return mac_addresses(subprocess.check_output(['/sbin/ifconfig'], text=True, timeout=4))
    return linux_addresses(json.loads(subprocess.check_output(['ip', '-j', '-4', 'address', 'show'], timeout=4)))


def assert_lan(address, network, port):
    interface = ipaddress.IPv4Interface(f'{address}/{ipaddress.IPv4Network(network).prefixlen}')
    if not private_lan(interface) or str(interface.network) != network or not 1024 <= int(port) <= 65535:
        raise ValueError('Use a private IPv4 address and an HTTPS port from 1024 to 65535.')


def port_available(address, network, port):
    assert_lan(address, network, port)
    if not any(row[1:] == (address, network) for row in discover()):
        raise ValueError('That IP and network are no longer assigned to this computer.')
    with socket.socket() as probe:
        try:
            probe.bind((address, int(port)))
        except OSError:
            raise ValueError('That address or port is in use. Choose an available port.') from None


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kw):
        return None


def is_listening(url, context=None):
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect(),
                                         urllib.request.HTTPSHandler(context=context))
    try:
        with opener.open(url, timeout=2) as response:
            return 200 <= response.status < 400
    except urllib.error.HTTPError as error:
        return 300 <= error.code < 400
    except (OSError, ValueError):
        return False


def tailnet_url(state, serve):
    if state.get('BackendState') != 'Running':
        return None
    name = ((state.get('Self') or {}).get('DNSName') or '').rstrip('.')
    if not TAILNET_HOST.fullmatch(name) or any((serve.get('AllowFunnel') or {}).values()):
        return None
    listeners = serve.get('TCP') or {}
    web = (serve.get('Web') or {}).get(f'{name}:443') or {}
    handler = (web.get('Handlers') or {}).get('/') or {}
    if listeners.get('443', {}).get('HTTPS') is True and handler.get('Proxy', '').rstrip('/') == 'http://web-gui:4321':
        return f'https://{name}/setup'
    return None


def approval_url(state):
    url = state.get('AuthURL') or ''
    return url if isinstance(url, str) and AUTH_LINK.fullmatch(url) else None


def tailnet_serve_body(wrapped):
    lines = wrapped.splitlines(keepends=True)
    if (len(lines) < 3 or lines[0].strip() != '# BEGIN installer:tailscale-serve' or
            lines[-1].strip() != '# END installer:tailscale-serve'):
        raise ValueError('Expected the installer markers around the Tailscale Serve config.')
    body = ''.join(lines[1:-1])
    if not isinstance(json.loads(body), dict):
        raise ValueError('Expected a JSON object for the Tailscale Serve config.')
    return body


def saved_settings():
    keys = {'NEXUS_ACCESS_MODE', 'NEXUS_LAN_IP', 'NEXUS_LAN_CIDR', 'NEXUS_LAN_PORT', 'DOMAIN', 'TAILSCALE_ENABLED'}
    return dict((key, value) for line in Path('.env').read_text().splitlines()
                for key, sep, value in [line.partition('=')] if sep and key in keys)


def compose_command():
    env = {k: v for k, v in os.environ.items() if not k.startswith('COMPOSE_')}
    saved_host = Path('.nexus-docker-host')
    if saved_host.is_file():
        endpoint = saved_host.read_text().strip()
        if not re.fullmatch(r'unix:///[^\x00\r\n]+', endpoint):
            raise ValueError('The saved Docker endpoint is not a local socket.')
        env.pop('DOCKER_CONTEXT', None)
        env['DOCKER_HOST'] = endpoint
    # Make saved settings win over the shell, including when resuming.
    compose_file = Path('docker-compose.yml').read_text()
    for name in re.findall(r'\$\{([A-Za-z_]\w*)', compose_file):
        env.pop(name, None)
    command = ['docker', 'compose', '--env-file', '.env', '-f', 'docker-compose.yml']
    return command, env


def probe(command, env, *args):
    try:
        return subprocess.check_output([*command, *args], env=env, stderr=subprocess.DEVNULL, timeout=4)
    except (OSError, subprocess.SubprocessError):
        return b''


def status_json(command, env, *args):
    try:
        data = json.loads(probe(command, env, 'exec', '-T', 'tailscale', 'tailscale', *args))
        return data if isinstance(data, dict) else {}
    except ValueError:
        return {}


def tailnet_service_problem(command, env):
    raw = probe(command, env, 'ps', '--all', '--format', 'json', 'tailscale')
    try:
        rows = json.loads(raw)
    except ValueError:
        try:
            rows = [json.loads(line) for line in raw.splitlines()]
        except ValueError:
            rows = []
    if isinstance(rows, dict):
        rows = [rows]
    if not isinstance(rows, list):
        rows = []
    service = next((row for row in rows if isinstance(row, dict) and row.get('Service') == 'tailscale'), {})
    status = str(service.get('State') or '').lower()
    # Inspect only this service. Never display raw logs, which can contain approval URLs.
    logs = probe(command, env, 'logs', '--no-color', '--tail', '30', 'tailscale').decode(errors='replace').lower()
    if 'not able to issue tls certs' in logs or 'https is not enabled' in logs:
        return ('Tailscale cannot issue the Nexus certificate. In the Tailscale admin console, '
                'open DNS and enable HTTPS Certificates.', None)
    if 'failed to read serve config' in logs:
        return ('Tailscale could not read its HTTPS configuration. This is a configuration error, '
                'not another browser approval. Do not reinstall Nexus.', None)
    if status == 'restarting':
        return 'The Tailscale service keeps restarting. Opening another approval link will not fix this.', 'restart'
    if status in ('created', 'dead', 'exited'):
        return 'The Tailscale service stopped before setup finished. Nexus and its files were left in place.', 'start'
    if status == 'running':
        return 'The Tailscale container is running but did not respond to a status check.', 'restart'
    if not probe(['docker'], env, 'info', '--format', '{{.ServerVersion}}'):
        return 'Docker is not responding. Start Docker, then check Tailscale again.', None
    return 'Docker is running, but the Tailscale service did not start for this installation.', 'start'


def restart_tailnet_service(command, env, action):
    args = ('restart', '--no-deps', 'tailscale') if action == 'restart' else ('up', '-d', '--no-deps', 'tailscale')
    try:
        subprocess.run([*command, *args], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                       check=True, timeout=45)
        return True
    except (OSError, subprocess.SubprocessError):
        return False


def wait_tailnet(command, env):
    print('Connecting Nexus to your private Tailscale network.', flush=True)
    interactive = sys.stdin.isatty() and sys.stdout.isatty()
    last_link = ''
    last_message = ''
    tried_recovery = False
    while True:
        deadline = time.monotonic() + (90 if interactive else 0)
        unanswered = 0
        recovery = None
        question = 'Check the Tailscale service again?'
        while True:
            state = status_json(command, env, 'status', '--json', '--peers=false')
            mode = state.get('BackendState')
            unanswered = 0 if mode else unanswered + 1
            if mode == 'Running':
                serve = status_json(command, env, 'serve', 'status', '--json')
                url = tailnet_url(state, serve)
                if url and is_listening(LOCAL_URL):
                    print(f'Private access is ready. Open {url} on a device connected to your Tailscale network.')
                    return True
                if url:
                    message = 'Tailscale is connected. Waiting for the Nexus web UI to respond.'
                    question = 'Check the Nexus web UI again?'
                else:
                    message = ('Tailscale sign-in is complete, but private HTTPS is not ready. '
                               'Check MagicDNS and HTTPS Certificates under DNS in the Tailscale admin console.')
                    question = 'Check private HTTPS again?'
            elif mode == 'NeedsMachineAuth':
                message = ('Browser sign-in is complete. A tailnet admin must approve this Nexus device '
                           'on the Machines page of the Tailscale admin console.')
                question = 'Check whether the admin has approved the device?'
            elif mode == 'NeedsLogin':
                if interactive and (link := approval_url(state)) and link != last_link:
                    label = 'Approval link changed. Use this new link instead' if last_link else 'Open this approval link in your browser'
                    print(f'{label}: {link}', flush=True)
                    if not last_link:
                        print('Sign in and approve this Nexus device. The installer checks for confirmation automatically.', flush=True)
                    last_link = link
                if not interactive:
                    message = 'Browser approval requires an interactive terminal.'
                elif last_link:
                    message = 'Waiting for Tailscale to confirm browser approval of this Nexus device.'
                    question = 'Tailscale has not confirmed browser approval. Check again for up to 90 seconds?'
                else:
                    message = 'Waiting for Tailscale to create a browser approval link.'
                    question = 'Check again for a browser approval link?'
            else:
                message = 'Waiting for the Tailscale service to respond.'
                question = 'Check the Tailscale service again?'
            if message != last_message:
                print(message, flush=True)
                last_message = message
            if unanswered >= 4:
                problem, recovery = tailnet_service_problem(command, env)
                print(problem, flush=True)
                if recovery and not tried_recovery:
                    action = 'Restart' if recovery == 'restart' else 'Start'
                    question = f'{action} only the Tailscale service once (Nexus data stays untouched)?'
                elif tried_recovery:
                    print('The retry did not restore private access. The Nexus stack was left in place.', flush=True)
                    return False
                else:
                    question = 'After resolving this, check the Tailscale service again?'
                break
            if time.monotonic() >= deadline:
                break
            time.sleep(3)
        if not interactive or input(f'{question} [y/N] ').strip().lower() not in ('y', 'yes'):
            return False
        if recovery:
            tried_recovery = True
            if not restart_tailnet_service(command, env, recovery):
                print('Docker could not start the Tailscale service. No other services were changed.', flush=True)
                return False


def export_ca(cert):
    path = Path('nexus-lan-ca.crt')
    if path.is_symlink():
        raise ValueError('The certificate export path is a symlink.')
    try:
        with path.open('xb') as target:
            target.write(cert)
    except FileExistsError:
        if not path.is_file() or path.read_bytes() != cert:
            raise ValueError('The saved certificate differs from the configured gateway. Do not trust it until verified.') from None
    return path.resolve()


def wait_lan(command, env, settings):
    address, network, port = (settings.get(f'NEXUS_LAN_{name}', '') for name in ('IP', 'CIDR', 'PORT'))
    assert_lan(address, network, port)
    if not any(row[1:] == (address, network) for row in discover()):
        raise ValueError('The saved LAN IP is no longer assigned to this computer. Restore that address or reconfigure LAN access.')
    url = f'https://{address}:{port}/setup'
    print('Preparing the local HTTPS certificate…', flush=True)
    # Do not connect without verification or copy Caddy's private keys.
    for _ in range(8 if sys.stdout.isatty() else 1):
        cert = probe(command, env, 'exec', '-T', 'lan-gateway', 'cat', '/data/caddy/pki/authorities/local/root.crt')
        if cert:
            pem = cert.decode('ascii')
            context = ssl.create_default_context(cadata=pem)
            if is_listening(url, context):
                path = export_ca(cert)
                fingerprint = hashlib.sha256(ssl.PEM_cert_to_DER_cert(pem)).hexdigest()
                print(f'Local network access is ready. Open {url} from a device on {network}.')
                print(f'First, copy and trust this certificate on that device: {path}')
                print('Check its SHA-256 fingerprint against this terminal before trusting it:')
                print(':'.join(fingerprint[i:i + 2].upper() for i in range(0, len(fingerprint), 2)))
                print('Then sign in with your password and authenticator code. Do not bypass certificate warnings.')
                return True
        time.sleep(1)
    print('Local HTTPS is not ready. Check the selected LAN address, port, and the local HTTPS service.')
    return False


def repair_tailscale(directory, canonical):
    """Fix only the known malformed config; never replace a custom Serve config."""
    directory = directory.resolve(strict=True)
    user = os.getuid()
    tailnet = directory / 'tailscale'
    if not user or not tailnet.is_dir() or tailnet.is_symlink() or tailnet.stat().st_uid != user:
        raise ValueError('Run the repair as the regular user who owns the Nexus installation.')
    required = ('tailscale/serve-config.json', '.env', '.nexus-docker-host', 'docker-compose.yml')
    for name in required:
        path = directory / name
        if path.is_symlink() or not path.is_file() or path.stat().st_uid != user:
            raise ValueError(f'Expected an installer-owned file at {path}. No changes made.')
    config = tailnet / 'serve-config.json'
    original = config.read_text()
    expected = json.loads(canonical)
    private_proxy = {
        'TCP': {'443': {'HTTPS': True}},
        'Web': {'${TS_CERT_DOMAIN}:443': {'Handlers': {'/': {'Proxy': 'http://web-gui:4321'}}}},
    }
    if expected != private_proxy:
        raise ValueError('Expected the default private Nexus Serve configuration. No changes made.')
    try:
        existing = json.loads(original)
    except ValueError:
        existing = None
    if existing == expected:
        print('The Tailscale Serve file is already valid. No changes made.')
        return True
    try:
        known_broken = json.loads(tailnet_serve_body(original)) == expected
    except ValueError:
        known_broken = False
    if not known_broken:
        raise ValueError('This is not the known installer marker problem. No changes made.')
    old_directory = Path.cwd()
    try:
        os.chdir(directory)
        settings = saved_settings()
        if settings.get('NEXUS_ACCESS_MODE') != 'tailscale' or settings.get('TAILSCALE_ENABLED') != 'true':
            raise ValueError('This deployment does not have installer-managed Tailscale access enabled.')
        command, env = compose_command()
        if not re.fullmatch(rb'[a-f0-9]{12,64}', probe(command, env, 'ps', '--all', '--quiet', 'tailscale').strip()):
            raise ValueError('Could not find this installation’s Tailscale container on its saved Docker engine. No changes made.')
        print('Found the installer’s invalid template markers. This repair changes only the Serve JSON and restarts only Tailscale.')
        if not sys.stdin.isatty() or input('Repair private HTTPS without changing your Tailscale identity or wallet? [y/N] ').strip().lower() not in ('y', 'yes'):
            print('Repair not approved. No changes made.')
            return False
        if config.is_symlink() or config.read_text() != original:
            raise ValueError('The configuration changed while waiting. No changes made; check it before retrying.')
        backup = config.with_suffix('.json.before-marker-repair')
        with backup.open('x') as saved:
            saved.write(original)
        with tempfile.NamedTemporaryFile(mode='w', encoding='utf-8', dir=tailnet, delete=False) as staged:
            pending = Path(staged.name)
            staged.write(canonical)
        try:
            pending.replace(config)
        finally:
            pending.unlink(missing_ok=True)
        if restart_tailnet_service(command, env, 'restart'):
            print(f'HTTPS configuration repaired. Previous file: {backup}')
            print('Only Tailscale was restarted. The existing device identity and Nexus data were preserved.')
            return True
        print(f'HTTPS configuration repaired and backed up at {backup}, but Docker could not restart Tailscale.')
        print(f'Resume private access to check the service: python3 {shlex.quote(str(directory / ".nexus-access.py"))}')
        return False
    finally:
        os.chdir(old_directory)


def run_access(start=False):
    os.chdir(Path(__file__).resolve().parent)
    command, env = compose_command()
    settings = saved_settings()
    mode = settings.get('NEXUS_ACCESS_MODE', 'local')
    started = Path('.nexus-web-started')
    if start and not started.exists():
        if Path('nexus-start.sh').exists():
            raise ValueError('Use the packaged nexus-start.sh to start services safely.')
        if mode == 'lan':
            port_available(*(settings.get(f'NEXUS_LAN_{name}', '') for name in ('IP', 'CIDR', 'PORT')))
        subprocess.run([*command, 'up', '-d'], env=env, check=True)
        started.touch(exist_ok=False)
    try:
        if mode == 'tailscale' and wait_tailnet(command, env):
            return True
        if mode == 'lan' and wait_lan(command, env, settings):
            return True
        if mode in ('local', 'public'):
            domain = settings.get('DOMAIN', '')
            if mode == 'public' and not re.fullmatch(r'[A-Za-z0-9.-]+', domain):
                raise ValueError('The saved public HTTPS name is invalid.')
            url = LOCAL_URL if mode == 'local' else f'https://{domain}/setup'
            for _ in range(8 if sys.stdout.isatty() else 1):
                if is_listening(url):
                    suffix = ' on this computer' if mode == 'local' else ''
                    print(f'Open {url}{suffix} to set up your wallet.')
                    return True
                time.sleep(1)
    except (KeyboardInterrupt, EOFError):
        print('\nStopped waiting. Your deployment was kept.')
    path = shlex.quote(str(Path(__file__).resolve()))
    if mode == 'tailscale':
        print('Tailscale setup is paused. Nexus was not stopped or reinstalled.')
        print(f'To resume Tailscale setup on this machine, paste: python3 {path}')
        print('This checks your existing installation; it does not recreate your wallet or reset approval.')
    else:
        print('Services were left in place. Access has not been confirmed.')
        print(f'Check again from any directory: python3 {path}')
    return False


if __name__ == '__main__':
    try:
        if sys.argv[1:] == ['interfaces']:
            for row in discover():
                print(' '.join(row))
        elif len(sys.argv) == 5 and sys.argv[1] == 'port':
            port_available(*sys.argv[2:])
        elif sys.argv[1:] == ['serve-config']:
            sys.stdout.write(tailnet_serve_body(sys.stdin.read()))
        elif len(sys.argv) == 4 and sys.argv[1] == 'repair-tailscale':
            sys.exit(0 if repair_tailscale(Path(sys.argv[2]), sys.argv[3] + '\n') else 2)
        elif sys.argv[1:] in ([], ['--start']):
            sys.exit(0 if run_access(start=sys.argv[1:] == ['--start']) else 2)
        else:
            raise ValueError('Invalid access helper arguments.')
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        print(f'Access check stopped: {error}', file=sys.stderr)
        sys.exit(1)
# END installer:access-helper
NEXUS_ACCESS_PY
}

access_command() {
  python3 -c "$(access_source)" "$@"
}

tailscale_serve_config() {
  # The renderer retains its marker lines. Feed only the JSON to Tailscale.
  access_command serve-config <<'SERVE_JSON'
# BEGIN installer:tailscale-serve
{
  "TCP": {
    "443": {
      "HTTPS": true
    }
  },
  "Web": {
    "${TS_CERT_DOMAIN}:443": {
      "Handlers": {
        "/": {
          "Proxy": "http://web-gui:4321"
        }
      }
    }
  }
}
# END installer:tailscale-serve
SERVE_JSON
}

# ── Bootstrap: create install dir and write docker-compose.yml ────────────────
bootstrap_remote() {
  if [[ "${ML_PACKAGED_INSTALL:-}" == "1" ]]; then
    NEXUS_PROJECT_NAME=$(python3 -c 'import uuid; print("nexus-" + uuid.uuid4().hex)')
    assert_new_compose_project "$NEXUS_DOCKER_HOST" "$NEXUS_PROJECT_NAME"
    [[ "$(fresh_deployment_path "$INSTALL_DIR")" == "$INSTALL_DIR" ]] ||
      die "The install location changed. Choose a different new directory."
    create_fresh_deployment_directory "$INSTALL_DIR"
  else
    mkdir -p -- "$INSTALL_DIR"
  fi
  cd -P -- "$INSTALL_DIR"
  if [[ "${ML_PACKAGED_INSTALL:-}" == "1" ]]; then
    [[ "$(pwd -P)" == "$INSTALL_DIR" ]] || die 'The install location changed; no deployment files were written.'
    set -o noclobber
    printf '%s\n' "$NEXUS_DOCKER_HOST" > .nexus-docker-host
  else
    INSTALL_DIR=$(pwd -P)
  fi

  if [[ "${ML_PACKAGED_INSTALL:-}" != 1 && -f docker-compose.yml ]]; then
    ok "docker-compose.yml already exists - skipping"
  else
    {
      if [[ "${ML_PACKAGED_INSTALL:-}" == "1" ]]; then
        printf 'name: %s\n\n' "$NEXUS_PROJECT_NAME"
      elif [[ "$ENABLE_BITCOIN" == yes || "$ENABLE_WATCHTOWER" == yes || "$USE_KUBO_PREVIEW" == yes || "$ACCESS_MODE" == lan || "$ACCESS_MODE" == tailscale ]]; then
        printf 'name: nexus-%s\n\n' "$(python3 -c 'import uuid; print(uuid.uuid4().hex)')"
      fi
      cat << 'COMPOSE_EOF'
x-common: &common
  volumes:
    - "./mintlayer-data:/home/mintlayer"
  restart: unless-stopped

x-common-env: &common-env
  ML_USER_ID: "${ML_USER_ID:-1000}"
  ML_GROUP_ID: "${ML_GROUP_ID:-1000}"

# Both mainnet and testnet env vars are set to the same credential values.
# Only the vars matching the active NETWORK are picked up by each daemon.
x-node-rpc-env: &node-rpc-env
  ML_MAINNET_NODE_RPC_USERNAME: "${NODE_RPC_USERNAME}"
  ML_MAINNET_NODE_RPC_PASSWORD: "${NODE_RPC_PASSWORD}"
  ML_TESTNET_NODE_RPC_USERNAME: "${NODE_RPC_USERNAME}"
  ML_TESTNET_NODE_RPC_PASSWORD: "${NODE_RPC_PASSWORD}"

# BEGIN installer:watchtower-targets
x-watchtower-targets: &watchtower-targets
  com.centurylinklabs.watchtower.enable: "${NEXUS_WATCHTOWER_ENABLED:-false}"
  com.centurylinklabs.watchtower.monitor-only: "${NEXUS_WATCHTOWER_MONITOR_ONLY:-true}"
  com.centurylinklabs.watchtower.scope: "nexus-${COMPOSE_PROJECT_NAME}"
# END installer:watchtower-targets

services:
  # ─────────────────────────────────────────
  # Core: Mintlayer full node
  # ─────────────────────────────────────────
  node-daemon:
    <<: *common
    # Opt-in Watchtower can update this container when its configured tag changes.
    # For strict supply-chain pinning, set ML_*_IMAGE env overrides to a
    # digest-pinned ref, e.g. ML_NODE_DAEMON_IMAGE=mintlayer/node-daemon@sha256:<digest>.
    image: "${ML_NODE_DAEMON_IMAGE:-mintlayer/node-daemon:latest}"
    command: "node-daemon ${NETWORK:-mainnet}"
    labels: *watchtower-targets
    environment:
      <<: [*common-env, *node-rpc-env]
      RUST_LOG: "${RUST_LOG:-info}"
      ML_MAINNET_NODE_RPC_BIND_ADDRESS: "0.0.0.0:3030"
      ML_TESTNET_NODE_RPC_BIND_ADDRESS: "0.0.0.0:3030"
    # Uncomment to expose the node RPC to the host
    # ports:
    #   - "3030:3030"

  # ─────────────────────────────────────────
  # Core: Wallet RPC daemon (headless wallet)
  # ─────────────────────────────────────────
  wallet-rpc-daemon:
    <<: *common
    image: "${ML_WALLET_RPC_DAEMON_IMAGE:-mintlayer/wallet-rpc-daemon:latest}"
    command: "${WALLET_RPC_CMD:-wallet-rpc-daemon mainnet}"
    depends_on:
      - node-daemon
    environment:
      <<: *common-env
      RUST_LOG: "${RUST_LOG:-info}"
      # Mainnet
      ML_MAINNET_WALLET_RPC_DAEMON_NODE_RPC_ADDRESS: "node-daemon:3030"
      ML_MAINNET_WALLET_RPC_DAEMON_NODE_RPC_USERNAME: "${NODE_RPC_USERNAME}"
      ML_MAINNET_WALLET_RPC_DAEMON_NODE_RPC_PASSWORD: "${NODE_RPC_PASSWORD}"
      ML_MAINNET_WALLET_RPC_DAEMON_RPC_BIND_ADDRESS: "0.0.0.0:3034"
      ML_MAINNET_WALLET_RPC_DAEMON_RPC_USERNAME: "${WALLET_RPC_USERNAME}"
      ML_MAINNET_WALLET_RPC_DAEMON_RPC_PASSWORD: "${WALLET_RPC_PASSWORD}"
      # Testnet
      ML_TESTNET_WALLET_RPC_DAEMON_NODE_RPC_ADDRESS: "node-daemon:3030"
      ML_TESTNET_WALLET_RPC_DAEMON_NODE_RPC_USERNAME: "${NODE_RPC_USERNAME}"
      ML_TESTNET_WALLET_RPC_DAEMON_NODE_RPC_PASSWORD: "${NODE_RPC_PASSWORD}"
      ML_TESTNET_WALLET_RPC_DAEMON_RPC_BIND_ADDRESS: "0.0.0.0:3034"
      ML_TESTNET_WALLET_RPC_DAEMON_RPC_USERNAME: "${WALLET_RPC_USERNAME}"
      ML_TESTNET_WALLET_RPC_DAEMON_RPC_PASSWORD: "${WALLET_RPC_PASSWORD}"
    restart: on-failure
    # ports:
    #   - "3034:3034"

  # ─────────────────────────────────────────
  # Web GUI (Astro SSR app)
  # ─────────────────────────────────────────
  web-gui:
    # BEGIN installer:kubo-client-networks
    networks: [default, ipfs-private]
    # END installer:kubo-client-networks
    image: "${ML_WEB_GUI_IMAGE:-mintlayer/web-gui:latest}"
    # Run as the invoking host user (same as the repo compose) so the
    # bind-mounted prefs DB and uploads/ stay owned by one uid.
    user: "${ML_USER_ID:-10001}:${ML_GROUP_ID:-10001}"
    depends_on:
      - wallet-rpc-daemon
    volumes:
      # Read-only access to wallet data for file backup download
      - "./mintlayer-data:/app/mintlayer-data:ro"
      # Shared with wallet-rpc-daemon's /home/mintlayer/ so uploaded wallet files
      # are accessible to the daemon at /home/mintlayer/uploads/<filename>
      - "./mintlayer-data/uploads:/app/uploads"
      # Server-side preferences (SQLite) - persists across browsers and restarts
      - "./mintlayer-data/prefs:/app/prefs"
    ports:
      - "127.0.0.1:4321:4321"
    environment:
      WALLET_RPC_URL: "http://wallet-rpc-daemon:3034"
      WALLET_RPC_USERNAME: "${WALLET_RPC_USERNAME}"
      WALLET_RPC_PASSWORD: "${WALLET_RPC_PASSWORD}"
      NODE_RPC_URL: "http://node-daemon:3030"
      NODE_RPC_USERNAME: "${NODE_RPC_USERNAME}"
      NODE_RPC_PASSWORD: "${NODE_RPC_PASSWORD}"
      NETWORK: "${NETWORK:-mainnet}"
      INDEXER_URL: "http://api-web-server:3000"
      PINATA_JWT: "${PINATA_JWT:-}"
      IPFS_PROVIDER: "${IPFS_PROVIDER:-}"
      # BEGIN installer:kubo-client-env
      NEXUS_KUBO_ENABLED: "${NEXUS_KUBO_ENABLED:-false}"
      # END installer:kubo-client-env
      FILEBASE_TOKEN: "${FILEBASE_TOKEN:-}"
      SESSION_SECRET: "${SESSION_SECRET}"
      WALLET_RPC_CMD: "${WALLET_RPC_CMD:-}"
      INDEXER_ENABLED: "${INDEXER_ENABLED:-false}"
      BITCOIN_ENABLED: "${BITCOIN_ENABLED:-false}"
      BITCOIN_NETWORK: "${BITCOIN_NETWORK:-}"
      BITCOIN_WALLET_URL: "http://bdk-wallet:8080"
      BITCOIN_WALLET_USERNAME: "${BITCOIN_WALLET_HTTP_USERNAME:-}"
      BITCOIN_WALLET_PASSWORD: "${BITCOIN_WALLET_HTTP_PASSWORD:-}"
      BITCOIN_EXPLORER_URL: "${BITCOIN_EXPLORER_URL:-}"
      HOST: "0.0.0.0"
      # caddy terminates TLS in the HTTPS flavors, so the app must trust
      # its X-Forwarded-Proto/Host or every form POST fails the CSRF
      # origin check (browser says https, raw socket says http).
      TRUST_PROXY: "true"
      # WebAuthn: empty means the app derives rpId/origin from the
      # proxy-aware request URL (X-Forwarded-* under TRUST_PROXY).
      PASSKEY_RP_ID: "${PASSKEY_RP_ID:-}"
      PASSKEY_ORIGIN: "${PASSKEY_ORIGIN:-}"
      PORT: "4321"
    restart: unless-stopped

  # ─────────────────────────────────────────
  # Optional: wallet-cli  (profile: wallet_cli)
  # Usage: docker compose run --rm wallet-cli
  # ─────────────────────────────────────────
  wallet-cli:
    <<: *common
    image: "${ML_WALLET_CLI_IMAGE:-mintlayer/wallet-cli:latest}"
    command: "wallet-cli"
    depends_on:
      - wallet-rpc-daemon
    environment:
      <<: *common-env
      ML_WALLET_REMOTE_RPC_WALLET_ADDRESS: "wallet-rpc-daemon:3034"
      ML_WALLET_REMOTE_RPC_WALLET_USERNAME: "${WALLET_RPC_USERNAME}"
      ML_WALLET_REMOTE_RPC_WALLET_PASSWORD: "${WALLET_RPC_PASSWORD}"
    profiles:
      - wallet_cli

  # ─────────────────────────────────────────
  # Optional: Indexer stack  (profile: indexer)
  # Start with: docker compose --profile indexer up -d
  # ─────────────────────────────────────────
  # BEGIN installer:postgres
  postgres:
    image: "postgres:16-alpine"
    volumes:
      - "postgres-data:/var/lib/postgresql/data"
    environment:
      POSTGRES_USER: "${POSTGRES_USER:-mintlayer}"
      POSTGRES_PASSWORD: "${POSTGRES_PASSWORD:-}"
      POSTGRES_DB: "${POSTGRES_DB:-mintlayer}"
    profiles:
      - indexer
    restart: unless-stopped

  # END installer:postgres
  api-blockchain-scanner-daemon:
    <<: *common
    image: "${ML_API_SCANNER_IMAGE:-mintlayer/api-blockchain-scanner-daemon:latest}"
    # No baked-in CMD in the runtime image - pass the binary explicitly.
    command: "/usr/bin/api-blockchain-scanner-daemon"
    labels: *watchtower-targets
    depends_on:
      - node-daemon
      - postgres
    environment:
      <<: *common-env
      RUST_LOG: "${RUST_LOG:-info}"
      ML_API_SCANNER_DAEMON_NETWORK: "${NETWORK:-mainnet}"
      ML_API_SCANNER_DAEMON_NODE_RPC_ADDRESS: "node-daemon:3030"
      ML_API_SCANNER_DAEMON_NODE_RPC_USERNAME: "${NODE_RPC_USERNAME}"
      ML_API_SCANNER_DAEMON_NODE_RPC_PASSWORD: "${NODE_RPC_PASSWORD}"
      ML_API_SCANNER_DAEMON_POSTGRES_HOST: "postgres"
      ML_API_SCANNER_DAEMON_POSTGRES_USER: "${POSTGRES_USER:-mintlayer}"
      ML_API_SCANNER_DAEMON_POSTGRES_PASSWORD: "${POSTGRES_PASSWORD:-}"
      ML_API_SCANNER_DAEMON_POSTGRES_DATABASE: "${POSTGRES_DB:-mintlayer}"
    profiles:
      - indexer
    restart: unless-stopped

  api-web-server:
    image: "${ML_API_WEB_SERVER_IMAGE:-mintlayer/api-web-server:latest}"
    # No baked-in CMD in the runtime image - pass the binary explicitly.
    command: "/usr/bin/api-web-server"
    labels: *watchtower-targets
    depends_on:
      - postgres
      - node-daemon
    environment:
      ML_API_WEB_SRV_NETWORK: "${NETWORK:-mainnet}"
      ML_API_WEB_SRV_BIND_ADDRESS: "0.0.0.0:3000"
      ML_API_WEB_SRV_NODE_RPC_ADDRESS: "node-daemon:3030"
      ML_API_WEB_SRV_NODE_RPC_USERNAME: "${NODE_RPC_USERNAME}"
      ML_API_WEB_SRV_NODE_RPC_PASSWORD: "${NODE_RPC_PASSWORD}"
      ML_API_WEB_SRV_POSTGRES_HOST: "postgres"
      ML_API_WEB_SRV_POSTGRES_USER: "${POSTGRES_USER:-mintlayer}"
      ML_API_WEB_SRV_POSTGRES_PASSWORD: "${POSTGRES_PASSWORD:-}"
      ML_API_WEB_SRV_POSTGRES_DATABASE: "${POSTGRES_DB:-mintlayer}"
    profiles:
      - indexer
    restart: unless-stopped

  # ─────────────────────────────────────────
  # Optional: HTTPS via Caddy  (profile: https)
  # Automatically provisions a TLS certificate via Let's Encrypt.
  # Activate with: docker compose --profile https up -d
  # ─────────────────────────────────────────
  caddy:
    image: caddy:alpine
    command: caddy reverse-proxy --from https://${DOMAIN} --to web-gui:4321
    ports:
      - "80:80"
      - "443:443"
    volumes:
      - "caddy-data:/data"
      - "caddy-config:/config"
    depends_on:
      - web-gui
    profiles:
      - https
    restart: unless-stopped

  # ─────────────────────────────────────────
  # Optional: private-LAN HTTPS (profile: lan). Only the Caddy GUI port is bound.
  lan-gateway:
    image: caddy:2-alpine
    environment:
      WEB_GUI_HOST: "${NEXUS_LAN_IP:-127.0.0.1}"
      NEXUS_LAN_CIDR: "${NEXUS_LAN_CIDR:-127.0.0.1/32}"
    ports:
      - "${NEXUS_LAN_IP:-127.0.0.1}:${NEXUS_LAN_PORT:-8443}:443"
    volumes:
      - "./nexus-lan.Caddyfile:/etc/caddy/Caddyfile:ro"
      - "caddy-data:/data"
      - "caddy-config:/config"
    depends_on:
      - web-gui
    profiles: [lan]
    restart: unless-stopped

  # ─────────────────────────────────────────
  # Optional: DuckDNS dynamic DNS updater  (profile: duckdns)
  # Keeps your duckdns.org subdomain pointing at this server's IP.
  # Activate alongside https: docker compose --profile https --profile duckdns up -d
  # ─────────────────────────────────────────
  duckdns:
    image: lscr.io/linuxserver/duckdns:latest
    environment:
      SUBDOMAINS: "${DUCKDNS_SUBDOMAIN:-}"
      TOKEN: "${DUCKDNS_TOKEN:-}"
      TZ: "UTC"
      LOG_FILE: "false"
    profiles:
      - duckdns
    restart: unless-stopped

  # ─────────────────────────────────────────
  # Optional: Bitcoin stack  (profile: bitcoin)
  #
  # Enable by setting BITCOIN_ENABLED=true in .env, generating the BITCOIN_*
  # RPC credentials, then: docker compose --profile bitcoin up -d
  # WARNING: mainnet needs ~700 GB (txindex); testnet ~50 GB; pruned ~15-25 GB.
  # ─────────────────────────────────────────
  bitcoind:
    image: "${BITCOIND_IMAGE:-bitcoin/bitcoin:25}"
    volumes:
      - "bitcoin-chain:/home/bitcoin/.bitcoin"
    command:
      - "-printtoconsole=1"
      - "-chain=${BITCOIN_CORE_CHAIN:-main}"
      - "-rpcbind=0.0.0.0:8332"
      - "-rpcallowip=0.0.0.0/0"
      - "-rpcuser=${BITCOIN_RPC_USERNAME}"
      - "-rpcpassword=${BITCOIN_RPC_PASSWORD}"
      - "-txindex=${BITCOIN_TXINDEX:-1}"
      - "-prune=${BITCOIN_PRUNE:-0}"
      - "-fallbackfee=0.0002"
    profiles:
      - bitcoin
    restart: unless-stopped

  btc-explorer:
    image: "${BTC_EXPLORER_IMAGE:-ghcr.io/mintlayer/web-gui/btc-explorer:latest}"
    depends_on:
      - bitcoind
    environment:
      BTCEXP_BITCOIND_USER: "${BITCOIN_RPC_USERNAME}"
      BTCEXP_BITCOIND_PASSWORD: "${BITCOIN_RPC_PASSWORD}"
      BTCEXP_BITCOIND_HOST: "bitcoind"
      BTCEXP_BITCOIND_PORT: "8332"
      BTCEXP_HOST: "0.0.0.0"
      BTCEXP_PORT: "3002"
      BTCEXP_ADDRESS_API: "none"
    ports:
      - "127.0.0.1:${BITCOIN_EXPLORER_PORT:-3002}:3002"
    profiles:
      - bitcoin-explorer
    restart: unless-stopped

  bdk-wallet:
    image: "${BDK_WALLET_IMAGE:-ghcr.io/mintlayer/web-gui/bdk-wallet:latest}"
    user: "${ML_USER_ID:-1000}:${ML_GROUP_ID:-1000}"
    depends_on:
      - bitcoind
    volumes:
      - "./bitcoin-wallet-data:/data"
    environment:
      BITCOIN_NETWORK: "${BITCOIN_NETWORK:-mainnet}"
      BITCOIN_RPC_URL: "http://bitcoind:8332"
      BITCOIN_RPC_USERNAME: "${BITCOIN_RPC_USERNAME}"
      BITCOIN_RPC_PASSWORD: "${BITCOIN_RPC_PASSWORD}"
      WALLET_HTTP_USERNAME: "${BITCOIN_WALLET_HTTP_USERNAME}"
      WALLET_HTTP_PASSWORD: "${BITCOIN_WALLET_HTTP_PASSWORD}"
      BITCOIN_WALLET_SEED_KEY: "${BITCOIN_WALLET_SEED_KEY:-}"
      DATA_DIR: "/data"
      RUST_LOG: "${RUST_LOG:-info}"
    profiles:
      - bitcoin
    restart: unless-stopped

  # BEGIN installer:tailscale
  tailscale:
    image: "${TAILSCALE_IMAGE:-tailscale/tailscale:stable}"
    hostname: "${TAILSCALE_HOSTNAME:-nexus}"
    # Deliberately NOT watchtower-managed (watchtower runs --label-enable):
    # this sidecar sits on the trust path - TRUST_PROXY=true depends on its
    # XFF-overwriting behavior - so upgrade it deliberately
    # (docker compose pull tailscale). Default tag :stable tracks the
    # Tailscale stable channel (not :latest); override via TAILSCALE_IMAGE.
    depends_on:
      - web-gui
    environment:
      # State must persist, or the node re-authenticates (new tailnet
      # identity) on every restart.
      TS_STATE_DIR: "/state"
      TS_HOSTNAME: "${TAILSCALE_HOSTNAME:-nexus}"
      # Empty = interactive login URL in the logs. A tskey-auth-... here
      # joins headlessly (init.sh stores it in .env, 0600 + gitignored).
      TS_AUTHKEY: "${TS_AUTHKEY:-}"
      # Keep existing state across restarts even when TS_AUTHKEY is rotated.
      TS_AUTH_ONCE: "true"
      # Never adopt tailnet DNS settings: compose service names (web-gui,
      # wallet-rpc-daemon, ...) must keep resolving via Docker's DNS.
      TS_ACCEPT_DNS: "false"
      TS_USERSPACE: "${NEXUS_TS_USERSPACE:-false}"
      # Serves the GUI on the tailnet at ${TS_CERT_DOMAIN}:443 - see
      # ./tailscale/serve-config.json.
      TS_SERVE_CONFIG: "/config/serve-config.json"
      # Optional 'tailscale up' extras, e.g. --advertise-tags=tag:nexus
      # (recommended so a tailnet ACL can scope this device).
      TS_EXTRA_ARGS: "${TS_EXTRA_ARGS:-}"
    volumes:
      - "tailscale-state:/state"
      - "./tailscale:/config:ro"
  # END installer:tailscale
  # BEGIN installer:tailscale-health
    healthcheck:
      # --json exits 0 whenever tailscaled answers, including NeedsLogin;
      # plain status exits 1 ("Logged out.") and would mark the sidecar
      # unhealthy for the whole login-approval window.
      test: ["CMD", "tailscale", "status", "--peers=false", "--json"]
      interval: "30s"
      timeout: "10s"
      retries: "5"
      start_period: "30s"
    profiles: [tailscale]
    restart: unless-stopped
  # END installer:tailscale-health

  # BEGIN installer:watchtower
  watchtower:
    image: ghcr.io/nicholas-fedor/watchtower:1.25.0@sha256:319ead263bd498962c50c15fa7ba829cbbda002ca59a059847e72b3668c7f907
    networks: [watchtower-egress]
    read_only: true
    cap_drop: [ALL]
    security_opt: [no-new-privileges:true]
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock:ro
    command:
      - --monitor-only=${NEXUS_WATCHTOWER_MONITOR_ONLY:-true}
      - --label-enable
      - --enable-lifecycle-hooks=false
      - --scope=nexus-${COMPOSE_PROJECT_NAME}
      - --interval=86400
    labels:
      com.centurylinklabs.watchtower.scope: "nexus-${COMPOSE_PROJECT_NAME}"
      com.centurylinklabs.watchtower.enable: "false"
    profiles: [watchtower]
    restart: unless-stopped
  # END installer:watchtower

  # BEGIN installer:kubo
  kubo:
    image: ipfs/kubo:v0.43.2@sha256:31b965f24ee47e3cb3832a5e3973f5102dd643932a9621a8c2fd7dbe5a0a799b
    # Only the web GUI shares the private RPC/gateway network. The other
    # network gives the IPFS node egress for dialing peers without host ports.
    networks: [ipfs-private, ipfs-egress]
    volumes:
      - kubo-data:/data/ipfs
    environment:
      IPFS_PROFILE: server
    profiles: [kubo]
    restart: unless-stopped
  # END installer:kubo

# BEGIN installer:kubo-networks
networks:
  ipfs-private:
    internal: true
  ipfs-egress:
# END installer:kubo-networks
  # BEGIN installer:watchtower-network
  watchtower-egress:
  # END installer:watchtower-network

volumes:
  # BEGIN installer:kubo-state
  kubo-data:
  # END installer:kubo-state
  postgres-data:
  caddy-data:
  caddy-config:
  bitcoin-chain:
  # BEGIN installer:tailscale-state
  tailscale-state:
  # END installer:tailscale-state
COMPOSE_EOF
    } > docker-compose.yml
    ok "docker-compose.yml written to ${INSTALL_DIR}"
  fi
  (umask 077; set -o noclobber; access_source > .nexus-access.py)
  if [[ "${ML_PACKAGED_INSTALL:-}" != 1 && -n "$ACCESS_DOCKER_HOST" ]]; then
    (umask 077; set -o noclobber; printf '%s\n' "$ACCESS_DOCKER_HOST" > .nexus-docker-host)
  fi
  if [[ "${ML_PACKAGED_INSTALL:-}" == "1" ]]; then
    {
      printf '#!/usr/bin/env bash\nset -euo pipefail\n'
      declare -f die err assert_deployment_env is_local_docker_host docker_at assert_compatible_engine assert_new_compose_project start_fresh_project report_access
      printf 'RED=""; RESET=""\ndir="$(dirname -- "${BASH_SOURCE[0]}")"\nstart_fresh_project "$dir"\nreport_access "$dir" || [[ $? == 2 ]]\n'
    } > nexus-start.sh
    chmod 700 nexus-start.sh
  fi

  printf "${GRAY}└─────────────────────────────────────────${RESET}\n"
}

# ── Docker install instructions ───────────────────────────────────────────────
docker_install_hint() {
  printf "\n"
  if [[ "$OS" == "macos" ]]; then
    printf "${BOLD}  Install Docker Desktop for Mac:${RESET}\n"
    printf "  1. Download from https://docs.docker.com/desktop/install/mac-install/\n"
    printf "  2. Open the .dmg and drag Docker to Applications\n"
    printf "  3. Launch Docker Desktop and wait for the whale icon to stop animating\n"
    printf "  4. Re-run this script\n"
  else
    printf "${BOLD}  Install Docker Engine on Linux:${RESET}\n"
    printf "  Ubuntu/Debian:\n"
    printf "    curl -fsSL https://get.docker.com | sh\n"
    printf "    sudo usermod -aG docker \$USER   # then log out and back in\n"
    printf "\n"
    printf "  Or follow the official guide for your distro:\n"
    printf "  https://docs.docker.com/engine/install/\n"
    printf "\n"
    printf "  After installing, re-run this script.\n"
  fi
  printf "\n"
}

# ── Interactive Linux Docker bootstrap ───────────────────────────────────────
confirm_bootstrap() {
  local answer
  [[ "$NONINTERACTIVE_MODE" == no && "$DOCKER_HANDOFF" == no ]] || return 1
  printf '%s [y/N] ' "$1"
  if ! IFS= read -r answer; then
    err 'Input closed; no permission was granted.'
    return 1
  fi
  case "$answer" in [yY]|[yY][eE][sS]) return 0 ;; *) return 1 ;; esac
}

docker_admin() {
  if [[ $(id -u) == 0 ]]; then "$@"; else sudo -- "$@"; fi
}

require_docker_admin() {
  [[ $(id -u) != 0 ]] || return 0
  if ! command -v sudo >/dev/null || ! sudo -v; then
    die 'Administrator access is required. If you administer this machine, rerun this installer from a root login and choose your regular account. Otherwise ask the administrator to prepare Docker Engine with Compose v2 and grant you access, then rerun setup.'
  fi
}

has_docker_group() {
  local groups
  groups=$(id -nG "$@") || return 1
  [[ " $groups " == *' docker '* ]]
}

grant_docker_group() {
  local account="$1"
  has_docker_group "$account" && return 0
  getent group docker >/dev/null || die 'The Docker group does not exist. Ask the administrator to check the local Docker installation and socket permissions.'
  confirm_bootstrap "Grant '$account' Docker access? Membership in the docker group is equivalent to root access on this machine." ||
    die 'Docker group access was not approved. No group membership was changed.'
  require_docker_admin
  if ! docker_admin /usr/sbin/usermod -aG docker -- "$account" || ! has_docker_group "$account"; then
    die "Could not grant Docker access to '$account'. Ask the administrator to check the docker group and socket permissions, then rerun setup."
  fi
  ok "Granted Docker access to '$account'."
}

install_linux_docker() (
  local installer
  command -v curl >/dev/null || die 'curl is required to download Docker. Ask the administrator to install curl or Docker Engine with Compose v2, then rerun setup.'
  confirm_bootstrap 'Install Docker Engine and Compose v2 from get.docker.com? This adds the Docker package repository, installs system packages, and starts the Docker service.' ||
    die 'Docker installation was not approved. Install Docker Engine with Compose v2 before rerunning setup.'
  require_docker_admin
  installer=$(mktemp) || die 'Could not create a temporary file for the Docker installer. Check free disk space and /tmp permissions.'
  trap 'rm -f -- "$installer"' EXIT
  step 'Installing Docker'
  curl --proto '=https' --proto-redir '=https' -fsSL --connect-timeout 15 --max-time 120 https://get.docker.com -o "$installer" ||
    die 'Could not download the Docker installer. Check network access to get.docker.com and retry.'
  [[ -s "$installer" ]] || die 'Docker returned an empty installer. No system packages were changed.'
  docker_admin /bin/sh -s -- < "$installer" ||
    die 'The Docker installer failed. Review its output above; it may have made partial changes. Ask the administrator to finish or repair the installation, then rerun setup.'
  command -v docker >/dev/null || die 'Docker reported success but the CLI is not on PATH. Check the package installation before retrying.'
  ok 'Docker installed.'
)

require_default_docker_context() {
  local context
  if [[ -n "${DOCKER_CONTEXT:-}" && "$DOCKER_CONTEXT" != default ]] ||
      [[ -n "${DOCKER_HOST:-}" && "$DOCKER_HOST" != unix:///var/run/docker.sock && "$DOCKER_HOST" != unix:///run/docker.sock ]]; then
    die 'Automatic recovery only supports the default local Docker Engine. Check the selected Docker context or DOCKER_HOST and rerun setup.'
  fi
  if command -v docker >/dev/null; then
    context=$(docker context show) || die 'Could not determine the Docker context. Check Docker configuration before retrying.'
    [[ "$context" == default ]] || die 'Automatic recovery will not change a custom Docker context. Select the default local engine or repair the current context before retrying.'
  fi
}

prepare_linux_docker() {
  require_default_docker_context
  command -v docker >/dev/null || install_linux_docker
  if command -v systemctl >/dev/null && [[ $(systemctl show -p LoadState --value docker.service 2>/dev/null) == loaded ]] &&
      ! systemctl is-active --quiet docker.service; then
    confirm_bootstrap 'Start the local Docker service? This can also start existing containers with restart policies.' ||
      die 'Starting Docker was not approved. Start the service when ready and rerun setup.'
    require_docker_admin
    docker_admin systemctl start docker.service || die 'Could not start Docker. Review systemctl status docker.service and journalctl -u docker.service, then retry.'
  fi
}

resume_linux_setup() {
  local uid
  local sudo_flags=(-n)
  uid=$(id -u)
  if ! command -v sudo >/dev/null; then
    die 'Docker access is configured, but sudo is unavailable to refresh this session. Open a fresh login as this user, check docker info, and rerun setup.'
  fi
  if ! sudo -n -H -u "#$uid" -- docker info &>/dev/null; then
    confirm_bootstrap 'Use sudo authentication to start a fresh session as your own user, not as root?' ||
      die 'Open a fresh login as this user, check docker info, and rerun setup. Docker does not need to be reinstalled.'
    sudo_flags=()
    sudo -H -u "#$uid" -- docker info >/dev/null ||
      die 'Could not verify Docker access in a fresh process. Review the error above before retrying.'
  fi
  hint 'Continuing as your user with refreshed Docker group membership…'
  sudo "${sudo_flags[@]}" -H -u "#$uid" -- /bin/bash "$_SELF" --nexus-docker-handoff "$@" ||
    die 'The resumed setup stopped. Review the error above; reconnect and rerun only after resolving it.'
  exit 0
}

as_linux_user() {
  local account="$1"; shift
  # Do not transfer the administrator's Docker context, credentials, or installer overrides.
  env -i PATH=/usr/local/bin:/usr/bin:/bin TERM="${TERM:-dumb}" \
    /usr/sbin/runuser -u "$account" -- "$@"
}

run_staged_linux_wizard() (
  local account="$1" uid="$2" stage
  shift 2
  stage=$(mktemp -d /tmp/nexus-handoff.XXXXXXXX) || die 'Cannot stage the wizard for the regular user. Check /tmp and retry.'
  trap 'rm -f -- "$stage/setup.sh"; rmdir -- "$stage"' EXIT
  # The directory remains root-owned. The payload is readable only by the selected account.
  if ! install -m 400 -o "$uid" -- "$_SELF" "$stage/setup.sh" || ! chmod 711 -- "$stage"; then
    die 'Cannot stage the wizard for the regular user. Sign in as that user and rerun setup.'
  fi
  as_linux_user "$account" /bin/bash -c 'cd -- "$HOME" || { echo "Cannot enter the user home directory." >&2; exit 1; }; exec /bin/bash "$@"' \
    nexus-setup "$stage/setup.sh" --nexus-docker-handoff "$@"
)

linux_root_handoff() {
  local account suggested uid gid
  [[ "$OS" == linux && $(id -u) == 0 && "${ML_PACKAGED_INSTALL:-}" != 1 ]] || return 0
  [[ "$NONINTERACTIVE_MODE" == no && "$DOCKER_HANDOFF" == no ]] ||
    die 'Run Nexus setup as a regular user with access to Docker; unattended setup does not create accounts or install Docker.'
  [[ -x /usr/sbin/runuser ]] || die 'Cannot switch users on this system: runuser is missing. Sign in as a regular user and rerun setup.'
  warn 'Administrator access is used only for prerequisites. Nexus itself will run as a regular user.'
  suggested=${SUDO_USER:-mintlayer}
  [[ "$suggested" != root ]] || suggested=mintlayer
  printf 'Regular account for Nexus [%s]: ' "$suggested"
  IFS= read -r account || die 'Input closed before choosing a regular account. No account was created.'
  account=${account:-$suggested}
  [[ "$account" =~ ^[a-z_][a-z0-9_-]*$ && "$account" != root ]] || die 'Choose a valid regular Linux account name, not root.'
  if ! getent passwd "$account" >/dev/null; then
    [[ -x /usr/sbin/useradd ]] || die 'Cannot create a regular account: useradd is missing. Ask the administrator to create an account and rerun setup.'
    confirm_bootstrap "Create local account '$account' with a home directory and no password or sudo privileges?" ||
      die 'Account creation was not approved. Sign in as an existing regular user and rerun setup.'
    /usr/sbin/useradd --create-home --user-group --shell /bin/bash -- "$account" ||
      die "Could not create '$account'. Check the account and home directory before retrying."
    ok "Created regular account '$account'."
  fi
  uid=$(id -u "$account") && gid=$(id -g "$account") && [[ "$uid" -ge 1000 && "$gid" -ge 1000 ]] ||
    die 'Choose a regular user with a UID and GID of at least 1000.'
  if ! as_linux_user "$account" docker --host unix:///var/run/docker.sock info &>/dev/null; then
    prepare_linux_docker
    if ! as_linux_user "$account" docker --host unix:///var/run/docker.sock info &>/dev/null; then
      [[ -S /var/run/docker.sock && $(stat -c %G /var/run/docker.sock) == docker ]] ||
        die 'The standard Docker socket is not available to the chosen user. Check the Docker service and socket ownership, then rerun setup.'
      grant_docker_group "$account"
      as_linux_user "$account" docker --host unix:///var/run/docker.sock info >/dev/null ||
        die "'$account' still cannot reach Docker. Review the error above and rerun after fixing it."
    fi
  fi
  hint "Continuing setup as '$account'…"
  run_staged_linux_wizard "$account" "$uid" "$@" ||
    die "Setup as '$account' stopped. Review the error above. Any completed prerequisite changes were kept."
  exit 0
}

# ── Prerequisite checks ───────────────────────────────────────────────────────
check_prereqs() {
  if [[ "${ML_PACKAGED_INSTALL:-}" == "1" ]]; then
    command -v docker &>/dev/null || die "Docker Engine with Compose v2 is required. See https://docs.docker.com/engine/install/"
    command -v python3 &>/dev/null || die 'Python 3 is required.'
    NEXUS_DOCKER_HOST=$(local_docker_host)
    assert_compatible_engine "$NEXUS_DOCKER_HOST"
    local uid gid
    uid=$(id -u); gid=$(id -g)
    [[ "$uid" -ge 1000 && "$gid" -ge 1000 && "${ML_USER_ID:-$uid}" == "$uid" && "${ML_GROUP_ID:-$gid}" == "$gid" ]] ||
      die 'Packaged setup requires the app UID and GID to match your login user and group (both at least 1000).'
    return
  fi
  if [[ "$DOCKER_HANDOFF" == yes ]]; then
    require_default_docker_context
    docker info >/dev/null || die 'Docker is not available in the fresh session. Review the error above; setup will not repeat privileged changes.'
  elif ! command -v docker &>/dev/null || ! docker info &>/dev/null; then
    if [[ "$NONINTERACTIVE_MODE" == yes || "$OS" == macos ]]; then
      err 'Docker is missing or the current user cannot reach it.'
      docker_install_hint
      exit 1
    else
      prepare_linux_docker
      if ! docker info &>/dev/null; then
        if [[ ! -S /var/run/docker.sock || $(stat -c %G /var/run/docker.sock) != docker || -w /var/run/docker.sock ]] || has_docker_group; then
          docker info >/dev/null || die 'The current user cannot reach the Docker engine. Review the error above, check the local Docker service and socket, then rerun setup.'
        else
          grant_docker_group "$(id -un)"
          resume_linux_setup "$@"
        fi
      fi
    fi
  fi

  if ! docker compose version &>/dev/null 2>&1 && ! command -v docker-compose &>/dev/null; then
    err "Docker Compose is not available."
    if [[ "$OS" == "macos" ]]; then
      printf "  Docker Compose is bundled with Docker Desktop for Mac.\n"
      printf "  Download Docker Desktop from https://docs.docker.com/desktop/install/mac-install/\n\n"
    else
      printf "  Install with: ${GRAY}sudo apt install docker-compose-plugin${RESET}\n"
      printf "  Or see: https://docs.docker.com/compose/install/\n\n"
    fi
    exit 1
  fi

  command -v python3 &>/dev/null || {
    err "Python 3 is not installed (required for password hashing)."
    if [[ "$OS" == "macos" ]]; then
      printf "  Install with: ${GRAY}brew install python3${RESET}\n"
      printf "  Or download from https://www.python.org/downloads/macos/\n\n"
    else
      printf "  Install with: ${GRAY}sudo apt install python3${RESET}\n\n"
    fi
    exit 1
  }
}

# ── Determine compose command ─────────────────────────────────────────────────
compose_cmd() {
  if docker compose version &>/dev/null 2>&1; then
    echo "docker compose"
  else
    echo "docker-compose"
  fi
}

is_local_docker_host() {
  [[ "$1" == unix:///* && "$1" != *$'\n'* && "$1" != *$'\r'* ]]
}

local_docker_host() {
  local endpoint
  if [[ -n "${DOCKER_HOST:-}" && -z "${DOCKER_CONTEXT:-}" ]]; then
    endpoint=$DOCKER_HOST
  else
    endpoint=$(docker context inspect --format '{{.Endpoints.docker.Host}}')
  fi
  is_local_docker_host "$endpoint" || die 'This setup mode needs a local Docker Unix socket. Select your local Docker context and retry.'
  printf '%s' "$endpoint"
}

docker_at() (
  local endpoint="$1"; shift
  # Pin the local endpoint even if the invoking shell has changed contexts.
  unset DOCKER_CONTEXT DOCKER_HOST DOCKER_TLS DOCKER_TLS_VERIFY DOCKER_CERT_PATH
  docker --host "$endpoint" "$@"
)

assert_compatible_engine() {
  local endpoint="$1" security_options
  docker_at "$endpoint" compose version &>/dev/null || die 'Docker Compose v2 is required.'
  [[ "$(docker_at "$endpoint" info --format '{{.OSType}}')" == linux ]] ||
    die 'Start your local Linux Docker engine and make sure your user can access it.'
  security_options=$(docker_at "$endpoint" info --format '{{json .SecurityOptions}}') || die 'Could not verify Docker user mapping.'
  [[ "$security_options" == '['*']' && "$security_options" != *rootless* && "$security_options" != *userns* ]] ||
    die 'Packaged setup requires rootful Docker without user-namespace remapping so the app can write its bind mounts.'
}

assert_new_compose_project() {
  local endpoint="$1" project="$2" resources volumes name filter="label=com.docker.compose.project=$2"
  resources=$(docker_at "$endpoint" ps --all --quiet --filter "$filter" &&
              docker_at "$endpoint" network ls --quiet --filter "$filter" &&
              docker_at "$endpoint" volume ls --quiet --filter "$filter") || die "Could not verify that the new Docker Compose project is unused."
  [[ -z "$resources" ]] || die "Docker Compose project $project already has resources. No services were started. Leave those resources untouched."
  volumes=$(docker_at "$endpoint" volume ls --quiet) || die 'Could not check reserved Compose volume names.'
  # Check the named volumes in the generated template even if they lack labels.
  while IFS= read -r name; do
    case "$name" in
      "${project}_postgres-data"|"${project}_caddy-data"|"${project}_caddy-config"|"${project}_tailscale-state"|"${project}_kubo-data"|"${project}_bitcoin-chain")
        die "Docker Compose project $project already has a reserved volume. No services were started." ;;
    esac
  done <<< "$volumes"
}

safe_dotenv_credential() {
  [[ "$1" =~ ^[A-Za-z0-9_.:@+/=%~-]+$ ]]
}

assert_deployment_env() {
  # Validate required records without sourcing the file or printing secrets.
  python3 - "$1" <<'PY'
import os
import re
import sys

validators = {
    'NETWORK': r'mainnet|testnet', 'WALLET_RPC_CMD': r'wallet-rpc-daemon (?:mainnet|testnet)',
    'SESSION_SECRET': r'[0-9a-fA-F]{64}', 'BITCOIN_WALLET_SEED_KEY': r'[0-9a-fA-F]{64}',
    'NODE_RPC_USERNAME': r'[A-Za-z0-9_]+', 'WALLET_RPC_USERNAME': r'[A-Za-z0-9_]+',
    'NODE_RPC_PASSWORD': r'[A-Za-z0-9_.:@+/=%~-]{8,}',
    'WALLET_RPC_PASSWORD': r'[A-Za-z0-9_.:@+/=%~-]{8,}',
    'ML_USER_ID': r'[1-9][0-9]{3,9}', 'ML_GROUP_ID': r'[1-9][0-9]{3,9}',
    'INDEXER_ENABLED': r'true|false', 'ENABLE_HTTPS': r'true|false',
    'COMPOSE_PROFILES': r'[a-z,]*', 'DOMAIN': r'[A-Za-z0-9.-]*',
    'TAILSCALE_ENABLED': r'true|false', 'TAILSCALE_HOSTNAME': r'nexus-[a-f0-9]{8}',
    'NEXUS_TS_USERSPACE': r'true', 'NEXUS_KUBO_ENABLED': r'true|false',
    'NEXUS_WATCHTOWER_ENABLED': r'true|false', 'NEXUS_WATCHTOWER_MONITOR_ONLY': r'true|false',
    'NEXUS_ACCESS_MODE': r'local|lan|tailscale|public',
    'NEXUS_LAN_IP': r'[0-9.]*', 'NEXUS_LAN_CIDR': r'[0-9./]*', 'NEXUS_LAN_PORT': r'[0-9]*',
    'DUCKDNS_SUBDOMAIN': r'[A-Za-z0-9-]*', 'DUCKDNS_TOKEN': r'[A-Za-z0-9_.:@+/=%~-]*',
}
settings = {}
with open(sys.argv[1], encoding='utf-8') as file:
    for line in file:
        line = line.rstrip('\r\n')
        if not line.strip() or line.lstrip().startswith('#'):
            continue
        match = re.fullmatch(r'([A-Z][A-Z0-9_]*)=([A-Za-z0-9_.:@+/=%~,-]*|wallet-rpc-daemon (?:mainnet|testnet))', line)
        if not match:
            sys.exit('Unsupported syntax in saved deployment settings.')
        key, value = match.groups()
        if (key.startswith('COMPOSE_') and key != 'COMPOSE_PROFILES') or key in settings:
            sys.exit('Unsupported or repeated deployment setting: ' + key)
        if key in validators and not re.fullmatch(validators[key], value):
            sys.exit('Invalid deployment setting: ' + key)
        settings[key] = value
if not validators.keys() <= settings.keys() or settings['WALLET_RPC_CMD'] != 'wallet-rpc-daemon ' + settings['NETWORK']:
    sys.exit('Required deployment settings are missing or inconsistent.')
profiles = []
if settings['INDEXER_ENABLED'] == 'true':
    if not all(settings.get(key) for key in ('POSTGRES_PASSWORD', 'POSTGRES_USER', 'POSTGRES_DB')):
        sys.exit('Indexer database settings are incomplete.')
    profiles.append('indexer')
bitcoin_enabled = settings.get('BITCOIN_ENABLED', 'false')
if bitcoin_enabled not in ('true', 'false'):
    sys.exit('Invalid Bitcoin enable setting.')
if bitcoin_enabled == 'true':
    chain = 'main' if settings['NETWORK'] == 'mainnet' else 'test'
    if (settings.get('BITCOIN_NETWORK') != settings['NETWORK'] or settings.get('BITCOIN_CORE_CHAIN') != chain or
            (settings.get('BITCOIN_PRUNE'), settings.get('BITCOIN_TXINDEX')) not in (('550', '0'), ('0', '1')) or
            not all(re.fullmatch(r'[A-Za-z0-9_.:@+/=%~-]{8,}', settings.get(key, '')) for key in
                    ('BITCOIN_RPC_PASSWORD', 'BITCOIN_WALLET_HTTP_PASSWORD')) or
            not all(re.fullmatch(r'[A-Za-z0-9_]+', settings.get(key, '')) for key in
                    ('BITCOIN_RPC_USERNAME', 'BITCOIN_WALLET_HTTP_USERNAME'))):
        sys.exit('Saved Bitcoin settings are incomplete or inconsistent.')
    profiles.append('bitcoin')
if settings['ENABLE_HTTPS'] == 'true':
    if not settings['DOMAIN']:
        sys.exit('HTTPS domain is missing.')
    profiles.append('https')
    subdomain = settings['DUCKDNS_SUBDOMAIN']
    if subdomain:
        if not re.fullmatch(r'[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?', subdomain) or not settings['DUCKDNS_TOKEN'] or settings['DOMAIN'] != subdomain + '.duckdns.org':
            sys.exit('DuckDNS settings are inconsistent.')
        profiles.append('duckdns')
if settings['TAILSCALE_ENABLED'] == 'true':
    if settings['ENABLE_HTTPS'] == 'true' or settings.get('TS_AUTHKEY') or settings.get('TS_EXTRA_ARGS'):
        sys.exit('Tailscale setup must use browser approval and cannot also enable public HTTPS.')
    if os.path.islink('tailscale') or os.path.islink('tailscale/serve-config.json') or not os.path.isfile('tailscale/serve-config.json'):
        sys.exit('Tailscale Serve configuration is missing.')
    import json
    try:
        with open('tailscale/serve-config.json', encoding='utf-8') as config:
            if not isinstance(json.load(config), dict):
                raise ValueError('expected an object')
    except ValueError:
        sys.exit('Tailscale Serve config is not valid JSON. Use the current installer’s --repair-tailscale option before starting.')
    profiles.append('tailscale')
access_mode = settings['NEXUS_ACCESS_MODE']
if ((access_mode == 'public') != (settings['ENABLE_HTTPS'] == 'true') or
    (access_mode == 'tailscale') != (settings['TAILSCALE_ENABLED'] == 'true')):
    sys.exit('Saved web access mode does not match its settings.')
if access_mode == 'lan':
    import subprocess
    if os.path.islink('nexus-lan.Caddyfile') or not os.path.isfile('nexus-lan.Caddyfile'):
        sys.exit('Missing LAN HTTPS configuration.')
    check = subprocess.run([sys.executable, '.nexus-access.py', 'port',
                            settings['NEXUS_LAN_IP'], settings['NEXUS_LAN_CIDR'], settings['NEXUS_LAN_PORT']])
    if check.returncode:
        sys.exit('Resolve the LAN address or port before starting this deployment.')
    profiles.append('lan')
if settings['NEXUS_KUBO_ENABLED'] == 'true':
    profiles.append('kubo')
if settings['NEXUS_WATCHTOWER_ENABLED'] == 'true':
    profiles.append('watchtower')
if settings['COMPOSE_PROFILES'] != ','.join(profiles):
    sys.exit('Saved profiles do not match selected features.')
identity = (int(settings['ML_USER_ID']), int(settings['ML_GROUP_ID']))
paths = ['mintlayer-data', 'mintlayer-data/prefs', 'mintlayer-data/uploads', 'mintlayer-data/plugins', 'mintlayer-data/prefs/mintlayer_prefs.sqlite']
if bitcoin_enabled == 'true':
    paths.append('bitcoin-wallet-data')
for path in paths:
    info = os.stat(path, follow_symlinks=False)
    if os.path.islink(path) or (info.st_uid, info.st_gid) != identity:
        sys.exit('Saved Docker identity does not match the deployment files.')
PY
}

start_fresh_project() (
  CDPATH= cd -P -- "$1"
  local endpoint project line variable dir
  dir=$(pwd -P)
  mkdir -m 700 -- .nexus-start-lock || die 'First startup is already running or cannot be locked. Check this deployment before retrying.'
  trap 'rmdir -- .nexus-start-lock' EXIT
  [[ ! -e .nexus-started && ! -L .nexus-started ]] || die 'This deployment has already completed first startup.'
  local db=mintlayer-data/prefs/mintlayer_prefs.sqlite
  [[ -f .env && ! -L .env && -f .nexus-ready && -f docker-compose.yml && -f .nexus-docker-host &&
     -f "$db" && ! -L "$db" && -s "$db" && -w "$db" &&
     -w mintlayer-data/prefs && -w mintlayer-data/uploads && -w mintlayer-data/plugins ]] ||
    die 'Deployment files or writable seeded preferences are missing. Do not start an incomplete setup.'
  assert_deployment_env .env
  IFS= read -r endpoint < .nexus-docker-host
  is_local_docker_host "$endpoint" || die 'The saved Docker endpoint is not a supported local socket.'
  assert_compatible_engine "$endpoint"
  read -r line < docker-compose.yml
  [[ "$line" =~ ^name:\ (nexus-[0-9a-f]{32})$ ]] || die 'Missing or invalid deployment project name.'
  project=${BASH_REMATCH[1]}
  assert_new_compose_project "$endpoint" "$project"
  # Values read from the generated files must beat ambient shell overrides.
  while IFS= read -r variable; do unset "$variable"; done < <(
    { compgen -v COMPOSE_ || true; grep -oE '\$\{[a-zA-Z_][a-zA-Z0-9_]*' docker-compose.yml | cut -c3- || true; }
  )
  local args=(compose --project-name "$project" --project-directory "$dir"
              --file "$dir/docker-compose.yml" --env-file "$dir/.env")
  printf '%s\n' 'Pulling images for this deployment…'
  docker_at "$endpoint" "${args[@]}" pull --quiet || printf '%s\n' 'Image pull failed; trying to start with available images.' >&2
  assert_new_compose_project "$endpoint" "$project"
  printf '%s\n' 'Starting services…'
  docker_at "$endpoint" "${args[@]}" up -d ||
    die 'Startup failed. Keep the deployment files and credentials. Retry this helper only if no resources were created; otherwise inspect the partial project before any manual recovery.'
  (set -o noclobber; : > .nexus-started)
  printf '%s\n' 'Services started.'
)

report_access() (
  cd -P -- "$1"
  if python3 .nexus-access.py; then
    return 0
  elif [[ $? != 2 ]]; then
    printf 'After resolving the reported error, resume access setup: python3 %q\n' "$(pwd -P)/.nexus-access.py"
  fi
  return 2
)

# ─────────────────────────────────────────────────────────────────────────────
# Prereqs and location selection
# ─────────────────────────────────────────────────────────────────────────────
if [[ "${1:-}" == --repair-tailscale ]]; then
  [[ $# == 2 ]] || die 'Usage: bash linux.sh --repair-tailscale /path/to/existing/Nexus'
  serve_config=$(tailscale_serve_config)
  access_command repair-tailscale "$2" "$serve_config"
  exit
fi
linux_root_handoff "$@"
check_prereqs "$@"
select_install_dir

# ─────────────────────────────────────────────────────────────────────────────
# Banner
# ─────────────────────────────────────────────────────────────────────────────
if [[ "$NONINTERACTIVE_MODE" != "yes" && -t 1 && -n "${TERM:-}" ]]; then clear 2>/dev/null || true; fi
printf "\n"
printf "${CYAN}${BOLD}"
printf "  ███╗   ███╗██╗███╗   ██╗████████╗██╗      █████╗ ██╗   ██╗███████╗██████╗ \n"
printf "  ████╗ ████║██║████╗  ██║╚══██╔══╝██║     ██╔══██╗╚██╗ ██╔╝██╔════╝██╔══██╗\n"
printf "  ██╔████╔██║██║██╔██╗ ██║   ██║   ██║     ███████║ ╚████╔╝ █████╗  ██████╔╝\n"
printf "  ██║╚██╔╝██║██║██║╚██╗██║   ██║   ██║     ██╔══██║  ╚██╔╝  ██╔══╝  ██╔══██╗\n"
printf "  ██║ ╚═╝ ██║██║██║ ╚████║   ██║   ███████╗██║  ██║   ██║   ███████╗██║  ██║\n"
printf "  ╚═╝     ╚═╝╚═╝╚═╝  ╚═══╝   ╚═╝   ╚══════╝╚═╝  ╚═╝   ╚═╝   ╚══════╝╚═╝  ╚═╝\n"
printf "${RESET}"
printf "\n"
printf "  ${BOLD}Web GUI Setup${RESET}  ${GRAY}- node + wallet-rpc-daemon + web interface${RESET}\n"
printf "\n"
printf "${GRAY}  This script writes your .env and starts the Docker stack.${RESET}\n"
printf "\n"

# ─────────────────────────────────────────────────────────────────────────────
# Step 1 - Network
# ─────────────────────────────────────────────────────────────────────────────
if [[ "$NONINTERACTIVE_MODE" == "yes" ]]; then
  step "Network"
  NETWORK="${NETWORK:-mainnet}"
  case "$NETWORK" in
    mainnet|testnet) ok "Network: ${NETWORK}" ;;
    *) die "Invalid NETWORK='${NETWORK}'. Must be 'mainnet' or 'testnet'." ;;
  esac
else
step "Network"
hint "mainnet uses real ML tokens; testnet is for experimentation"
hint ""

NETWORK_CHOICE=""
choose NETWORK_CHOICE "Which network?" \
  "mainnet  - real funds" \
  "testnet  - for testing, no real value"

case "$NETWORK_CHOICE" in
  "mainnet  - real funds") NETWORK="mainnet" ;;
  *)                       NETWORK="testnet" ;;
esac
fi

divider

# ─────────────────────────────────────────────────────────────────────────────
# Step 2 - Passwords
# ─────────────────────────────────────────────────────────────────────────────
if [[ "$NONINTERACTIVE_MODE" == "yes" ]]; then
  step "Passwords"
  USE_RANDOM_PASSWORDS="yes"
  NODE_RPC_PASSWORD=$(rand_pass)
  WALLET_RPC_PASSWORD=$(rand_pass)
  ok "Generated random passwords (saved to .env)"
  NODE_RPC_USERNAME="node_user"
  WALLET_RPC_USERNAME="wallet_user"
  divider
else
step "Passwords"
hint "Two internal RPC services need authentication."
hint ""

USE_RANDOM_PASSWORDS="yes"
confirm USE_RANDOM_PASSWORDS "Generate secure random passwords automatically?" "Y"

if [[ "$USE_RANDOM_PASSWORDS" == "yes" ]]; then
  NODE_RPC_PASSWORD=$(rand_pass)
  WALLET_RPC_PASSWORD=$(rand_pass)
  ok "Generated random passwords (saved to .env)"
else
  ask "Node RPC password"
  hint "Used by node-daemon - not exposed outside Docker"
  prompt_secret NODE_RPC_PASSWORD "Password:"
  while [[ ${#NODE_RPC_PASSWORD} -lt 8 ]]; do
    printf "${CYAN}│${RESET}  ${RED}Password must be at least 8 characters${RESET}\n"
    prompt_secret NODE_RPC_PASSWORD "Password:"
  done

  ask "Wallet RPC password"
  hint "Used by wallet-rpc-daemon - not exposed outside Docker"
  prompt_secret WALLET_RPC_PASSWORD "Password:"
  while [[ ${#WALLET_RPC_PASSWORD} -lt 8 ]]; do
    printf "${CYAN}│${RESET}  ${RED}Password must be at least 8 characters${RESET}\n"
    prompt_secret WALLET_RPC_PASSWORD "Password:"
  done
fi

NODE_RPC_USERNAME="node_user"
WALLET_RPC_USERNAME="wallet_user"

divider
fi

# ── Shared credential generation (password hash + TOTP + session secret) ─────
generate_ui_secrets() {
  printf "${CYAN}│${RESET}\n"
  hint "Hashing password (this may take a moment)..."
  # 210k iterations (OWASP floor) + password via env, not argv (process list).
  UI_PASSWORD_HASH=$(UI_PASSWORD="$UI_PASSWORD" python3 -c "
import hashlib, os
password = os.environ['UI_PASSWORD']
salt = os.urandom(32).hex()
key = hashlib.pbkdf2_hmac('sha512', password.encode(), salt.encode(), 210000)
print('pbkdf2:sha512:210000:' + salt + ':' + key.hex(), end='')
")
  ok "Password hashed"

  # Generate TOTP secret (20 random bytes → base32)
  UI_TOTP_SECRET=$(python3 -c "
import os, base64
print(base64.b32encode(os.urandom(20)).decode(), end='')
")

  # Generate session signing secret (urandom fallback: openssl can be
  # absent on minimal hosts and this runs after every question was answered)
  SESSION_SECRET=$(openssl rand -hex 32 2>/dev/null || head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')

  # Construct the otpauth URI
  TOTP_URI="otpauth://totp/Mintlayer%20Nexus?secret=${UI_TOTP_SECRET}&issuer=Mintlayer"

  printf "${CYAN}│${RESET}\n"
  ok "TOTP secret generated"
}

# ─────────────────────────────────────────────────────────────────────────────
# Step 3 - Web UI access (password + TOTP 2FA)
# ─────────────────────────────────────────────────────────────────────────────
if [[ "$NONINTERACTIVE_MODE" == "yes" ]]; then
  step "Web UI access"
  if [[ -n "${WEB_UI_PASSWORD:-}" ]]; then
    UI_PASSWORD="$WEB_UI_PASSWORD"
    if [[ ${#UI_PASSWORD} -lt 8 ]]; then
      die "WEB_UI_PASSWORD is set but shorter than 8 characters."
    fi
    ok "Using WEB_UI_PASSWORD from environment"
  else
    UI_PASSWORD=$(rand_pass)
    ok "Generated random web UI password (printed once in the summary below)"
  fi
  generate_ui_secrets
  hint "TOTP secret will be written to mintlayer-totp.txt (not shown on screen)"
  divider
else
step "Web UI access"
hint "Protect the wallet interface with a password and authenticator app (TOTP 2FA)."
hint ""

ask "Web UI password"
hint "Used to sign in to the wallet web interface."
hint "Choose a strong password - this guards access to your wallet."
UI_PASSWORD=""
UI_PASSWORD_CONFIRM=""
prompt_secret UI_PASSWORD "Password:"
while [[ ${#UI_PASSWORD} -lt 8 ]]; do
  printf "${CYAN}│${RESET}  ${RED}Password must be at least 8 characters${RESET}\n"
  prompt_secret UI_PASSWORD "Password:"
done
prompt_secret UI_PASSWORD_CONFIRM "Confirm password:"
while [[ "$UI_PASSWORD" != "$UI_PASSWORD_CONFIRM" ]]; do
  printf "${CYAN}│${RESET}  ${RED}Passwords do not match, try again${RESET}\n"
  prompt_secret UI_PASSWORD "Password:"
  while [[ ${#UI_PASSWORD} -lt 8 ]]; do
    printf "${CYAN}│${RESET}  ${RED}Password must be at least 8 characters${RESET}\n"
    prompt_secret UI_PASSWORD "Password:"
  done
  prompt_secret UI_PASSWORD_CONFIRM "Confirm password:"
done

generate_ui_secrets

printf "${CYAN}│${RESET}\n"
printf "${CYAN}│${RESET}  ${BOLD}Scan this with Google Authenticator, Authy, or any TOTP app:${RESET}\n"
printf "${CYAN}│${RESET}\n"

# Show QR code if qrencode is available, otherwise offer to install it
if ! command -v qrencode &>/dev/null; then
  printf "${CYAN}│${RESET}  ${DIM}qrencode is not installed - needed to show a scannable QR code.${RESET}\n"
  INSTALL_QRENCODE="no"
  if command -v sudo &>/dev/null && sudo -n true 2>/dev/null; then
    confirm INSTALL_QRENCODE "Install qrencode now (sudo available)?" "Y"
  elif command -v sudo &>/dev/null; then
    confirm INSTALL_QRENCODE "Install qrencode now? (will prompt for sudo password)" "Y"
  fi
  if [[ "$INSTALL_QRENCODE" == "yes" ]]; then
    if command -v apt-get &>/dev/null; then
      sudo apt-get install -y -qq qrencode 2>/dev/null && ok "qrencode installed"
    elif command -v brew &>/dev/null; then
      brew install qrencode -q 2>/dev/null && ok "qrencode installed"
    elif command -v dnf &>/dev/null; then
      sudo dnf install -y -q qrencode 2>/dev/null && ok "qrencode installed"
    elif command -v pacman &>/dev/null; then
      sudo pacman -S --noconfirm qrencode 2>/dev/null && ok "qrencode installed"
    else
      warn "Could not detect package manager - install qrencode manually for a QR code."
    fi
  fi
fi

if command -v qrencode &>/dev/null; then
  echo "$TOTP_URI" | qrencode -t ANSIUTF8 | sed "s/^/${CYAN}│${RESET}  /"
else
  printf "${CYAN}│${RESET}  ${GRAY}%s${RESET}\n" "$TOTP_URI"
fi

printf "${CYAN}│${RESET}\n"
hint "Or enter the secret manually: ${BOLD}${UI_TOTP_SECRET}${RESET}"
printf "${CYAN}│${RESET}\n"
warn "Scan this QR code NOW before continuing - it will not be shown again."
printf "${CYAN}│${RESET}\n"
SCANNED="no"
confirm SCANNED "I have scanned the QR code / saved the TOTP secret" "N"
while [[ "$SCANNED" != "yes" ]]; do
  printf "${CYAN}│${RESET}  ${RED}Please scan the QR code or save the secret before continuing.${RESET}\n"
  printf "${CYAN}│${RESET}\n"
  if command -v qrencode &>/dev/null; then
    echo "$TOTP_URI" | qrencode -t ANSIUTF8 | sed "s/^/${CYAN}│${RESET}  /"
  else
    printf "${CYAN}│${RESET}  ${GRAY}%s${RESET}\n" "$TOTP_URI"
  fi
  printf "${CYAN}│${RESET}\n"
  confirm SCANNED "I have scanned the QR code / saved the TOTP secret" "N"
done
ok "2FA configured"

divider
fi

# ─────────────────────────────────────────────────────────────────────────────
# Step 4 - Web access
# ─────────────────────────────────────────────────────────────────────────────
ACCESS_MODE=local
ACCESS_DOCKER_HOST=''
ENABLE_TAILSCALE=no
HTTPS_SETUP=no
DOMAIN=''
DUCKDNS_SUBDOMAIN=''
DUCKDNS_TOKEN=''
LAN_IP=''
LAN_CIDR=''
LAN_PORT=''
if [[ "$NONINTERACTIVE_MODE" == yes ]]; then
  step 'Web access'
  ok 'Local access only (non-interactive).'
  divider
else
step 'Web access'
ACCESS_CHOICE=''
choose --default-first ACCESS_CHOICE 'Where will you open Nexus? (Enter for this computer only)' \
  'On this computer only' \
  'From another device on my local network (LAN HTTPS)' \
  'From another device on my Tailscale network' \
  'Using a public HTTPS address (domain or DuckDNS)'
case "$ACCESS_CHOICE" in
  *'LAN HTTPS'*) ACCESS_MODE=lan ;;
  *'Tailscale'*) ACCESS_MODE=tailscale ;;
  *'public HTTPS'*) ACCESS_MODE=public ;;
esac
if [[ "$ACCESS_MODE" == lan || "$ACCESS_MODE" == tailscale ]]; then
  if [[ "${ML_PACKAGED_INSTALL:-}" == 1 ]]; then
    ACCESS_DOCKER_HOST=$NEXUS_DOCKER_HOST
  else
    ACCESS_DOCKER_HOST=$(local_docker_host)
  fi
  docker_at "$ACCESS_DOCKER_HOST" compose version >/dev/null || die 'Private access needs Docker Compose v2. Update Docker Compose and run setup again.'
fi

if [[ "$ACCESS_MODE" == public ]]; then
  HTTPS_SETUP=yes
  DOMAIN_TYPE=""
  choose DOMAIN_TYPE "How will you reach this server?" \
    "I have a domain name already pointing at this server's IP" \
    "Set up a free DuckDNS subdomain (e.g. mywallet.duckdns.org)"

  case "$DOMAIN_TYPE" in
    *"domain name"*)
      ask "Domain name"
      hint "e.g. wallet.example.com - DNS must already resolve to this server"
      prompt DOMAIN "Domain:"
      # Whitespace here breaks the caddy --from argument and the .env line.
      while [[ -z "$DOMAIN" ]] || ! [[ "$DOMAIN" =~ ^[A-Za-z0-9.-]+$ ]]; do
        printf "${CYAN}│${RESET}  ${RED}Enter a valid domain (letters, digits, dots, hyphens)${RESET}\n"
        prompt DOMAIN "Domain:"
      done
      ok "Domain: ${DOMAIN}"
      ;;
    *"DuckDNS"*)
      ask "DuckDNS setup"
      hint "1. Go to https://www.duckdns.org and sign in (free, no expiry)"
      hint "2. Create a subdomain, e.g. 'mywallet' → mywallet.duckdns.org"
      hint "3. Copy the token shown at the top of the page"
      printf "${CYAN}│${RESET}\n"
      prompt DUCKDNS_SUBDOMAIN "Subdomain (without .duckdns.org):"
      while [[ ! "$DUCKDNS_SUBDOMAIN" =~ ^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$ ]]; do
        printf "${CYAN}│${RESET}  ${RED}Subdomain cannot be empty${RESET}\n"
        prompt DUCKDNS_SUBDOMAIN "Subdomain:"
      done
      prompt_secret DUCKDNS_TOKEN "DuckDNS token:"
      while [[ -z "$DUCKDNS_TOKEN" ]]; do
        printf "${CYAN}│${RESET}  ${RED}Token cannot be empty${RESET}\n"
        prompt_secret DUCKDNS_TOKEN "DuckDNS token:"
      done
      DOMAIN="${DUCKDNS_SUBDOMAIN}.duckdns.org"
      ok "DuckDNS configured - ${DOMAIN}"
      ;;
  esac

  printf "${CYAN}│${RESET}\n"
  warn "Ensure ports 80 and 443 are open in your firewall / security group."
elif [[ "$ACCESS_MODE" == tailscale ]]; then
  ENABLE_TAILSCALE=yes
  hint 'When Nexus starts, setup will show a browser approval link. Sign into the same tailnet on the device you will use.'
  hint 'Your tailnet needs MagicDNS and HTTPS enabled. No public ports will be opened.'
elif [[ "$ACCESS_MODE" == lan ]]; then
  hint 'Nexus will serve only its web UI on the selected private network. No Tailscale or public domain is needed.'
  hint 'Your other device must trust this Nexus installation’s local certificate once. Use password and TOTP at the IP address.'
  lan_candidates=()
  addresses=$(access_command interfaces) || die 'Could not detect a LAN address. For Linux, install iproute2 before selecting LAN access.'
  while IFS= read -r address; do
    if [[ -n "$address" ]]; then lan_candidates+=("$address"); fi
  done <<< "$addresses"
  [[ ${#lan_candidates[@]} -gt 0 ]] || die 'No active private IPv4 address was found. Connect this computer to your LAN, or choose another access mode on a new run.'
  LAN_CHOICE=''
  choose --default-first LAN_CHOICE 'Choose the network interface and address Nexus should listen on (Enter for the first):' "${lan_candidates[@]}"
  read -r _ LAN_IP LAN_CIDR <<< "$LAN_CHOICE"
  prompt LAN_PORT 'HTTPS port:' '8443'
  while ! access_command port "$LAN_IP" "$LAN_CIDR" "$LAN_PORT"; do
    prompt LAN_PORT 'Choose another HTTPS port:' '8443'
  done
fi

divider
fi

# ─────────────────────────────────────────────────────────────────────────────
# Step 5 - Indexer
# ─────────────────────────────────────────────────────────────────────────────
if [[ "$NONINTERACTIVE_MODE" == "yes" ]]; then
  step "Indexer stack"
  ENABLE_INDEXER="yes"
  USE_RANDOM_PASSWORDS="yes"
  POSTGRES_PASSWORD=$(rand_pass)
  ok "Indexer enabled (default) - random PostgreSQL password generated"
  divider
else
step "Indexer stack"
hint "The indexer adds PostgreSQL + blockchain scanner + REST API."
hint "It enables Token Management and Trading in the web UI."
hint "Requires more disk space and memory."
hint ""
hint "Disable it only if you don't need to issue tokens or trade."
hint "Staking, sending, and receiving work fine without it."
hint ""

ENABLE_INDEXER="yes"
confirm ENABLE_INDEXER "Enable the indexer? (disable only if you don't need Token Management or Trading)" "Y"

POSTGRES_PASSWORD=""
if [[ "$ENABLE_INDEXER" == "yes" ]]; then
  if [[ "$USE_RANDOM_PASSWORDS" == "yes" ]]; then
    POSTGRES_PASSWORD=$(rand_pass)
    ok "Generated random PostgreSQL password (saved to .env)"
  else
    ask "PostgreSQL password"
    prompt_secret POSTGRES_PASSWORD "Password:"
    while [[ ${#POSTGRES_PASSWORD} -lt 8 ]]; do
      printf "${CYAN}│${RESET}  ${RED}Password must be at least 8 characters${RESET}\n"
      prompt_secret POSTGRES_PASSWORD "Password:"
    done
  fi
else
  # Inert while the indexer profile is off, but pre-filled so a later manual
  # `docker compose --profile indexer up -d` works instead of crash-looping
  # postgres (it refuses an empty superuser password).
  POSTGRES_PASSWORD=$(rand_pass)
fi

divider
fi

# ─────────────────────────────────────────────────────────────────────────────
# Step - IPFS Storage (optional)
# ─────────────────────────────────────────────────────────────────────────────
KUBO_PREVIEW_TAG=''
KUBO_PREVIEW_IMAGES=''
USE_KUBO_PREVIEW=no
if [[ "$NONINTERACTIVE_MODE" == "yes" ]]; then
  step "IPFS Storage (optional)"
  SETUP_IPFS="no"
  IPFS_PROVIDER=""
  FILEBASE_TOKEN=""
  PINATA_JWT=""
  ok "Skipped (non-interactive) - configure later in the web UI Settings page"
  divider
else
step "IPFS Storage (optional)"
hint "Enables automatic upload of token/NFT images and metadata to IPFS."
hint "Without this, URLs can still be entered manually - you can configure this"
hint "later in the web UI Settings page."
hint ""

SETUP_IPFS="no"
confirm SETUP_IPFS "Configure IPFS now?" "N"

IPFS_PROVIDER=""
FILEBASE_TOKEN=""
PINATA_JWT=""

if [[ "$SETUP_IPFS" == "yes" ]]; then
  hint "  Filebase - 5 GB free, always public - https://filebase.com"
  hint "  Pinata   - requires paid plan for public files - https://app.pinata.cloud"
  hint ""

  IPFS_CHOICE=""
  ipfs_choices=("Filebase (recommended - 5 GB free, always public)"
                "Pinata (paid account required to make files public)")
  KUBO_SETUP_AVAILABLE=yes # Requires a Nexus image with the local provider.
  if [[ "$KUBO_SETUP_AVAILABLE" == yes ]]; then
    if [[ -n "$KUBO_PREVIEW_TAG" ]]; then
      ipfs_choices+=("Local Kubo (self-hosted; Nexus $KUBO_PREVIEW_TAG prerelease)")
    else
      ipfs_choices+=("Local Kubo (self-hosted, public metadata only)")
    fi
  fi
  choose IPFS_CHOICE "Choose IPFS provider:" "${ipfs_choices[@]}"

  case "$IPFS_CHOICE" in
    *"Kubo"*)
      warn 'An IPFS node is not private storage. Other peers may fetch content you publish.'
      hint 'Local pins use this machine’s disk; back up the volume. Use external pinning if public availability matters.'
      if [[ -n "$KUBO_PREVIEW_TAG" ]]; then
        if docker compose version >/dev/null 2>&1; then
          warn "This option will install and pin the Nexus $KUBO_PREVIEW_TAG prerelease, not the stable images."
          confirm USE_KUBO_PREVIEW 'Install this Nexus prerelease with local Kubo for public metadata?' 'N'
          if [[ "$USE_KUBO_PREVIEW" == yes ]]; then IPFS_PROVIDER=kubo; fi
        else
          warn 'Kubo preview was not enabled: upgrade to Docker Compose v2 for this option.'
        fi
      else
        confirm USE_KUBO 'Store and pin public token/NFT metadata using local Kubo?' 'N'
        if [[ "$USE_KUBO" == yes ]]; then IPFS_PROVIDER=kubo; fi
      fi
      ;;
    *"Filebase"*)
      IPFS_PROVIDER="filebase"
      ask "Filebase API key"
      hint "Find it at https://console.filebase.com/keys - scroll to the bottom"
      hint "for the bucket-specific IPFS API keys (not the S3 access keys at the top)."
      prompt_secret FILEBASE_TOKEN "API key:"
      while [[ -z "$FILEBASE_TOKEN" ]]; do
        printf "${CYAN}│${RESET}  ${RED}API key cannot be empty${RESET}\n"
        prompt_secret FILEBASE_TOKEN "API key:"
      done
      ok "Filebase API key saved"
      ;;
    *"Pinata"*)
      IPFS_PROVIDER="pinata"
      ask "Pinata JWT"
      prompt_secret PINATA_JWT "JWT:"
      while [[ -z "$PINATA_JWT" ]]; do
        printf "${CYAN}│${RESET}  ${RED}JWT cannot be empty${RESET}\n"
        prompt_secret PINATA_JWT "JWT:"
      done
      ok "Pinata JWT saved"
      ;;
  esac
fi

divider
fi

# ─────────────────────────────────────────────────────────────────────────────
# Step - Telegram Notifications (optional)
# ─────────────────────────────────────────────────────────────────────────────
if [[ "$NONINTERACTIVE_MODE" == "yes" ]]; then
  step "Telegram Notifications (optional)"
  SETUP_TELEGRAM="no"
  TELEGRAM_BOT_TOKEN=""
  TELEGRAM_CHAT_ID=""
  ok "Skipped (non-interactive) - configure later in the web UI Settings page"
  divider
else
step "Telegram Notifications (optional)"
hint "Receive wallet alerts (payments, staking rewards, node status) via a Telegram bot."
hint "You can configure this later in the web UI Settings page."
hint ""

SETUP_TELEGRAM="no"
confirm SETUP_TELEGRAM "Configure Telegram notifications now?" "N"

TELEGRAM_BOT_TOKEN=""
TELEGRAM_CHAT_ID=""

if [[ "$SETUP_TELEGRAM" == "yes" ]]; then
  hint "1. Create a bot with @BotFather on Telegram"
  hint "2. Start a chat with your bot and send /start"
  hint "3. Use @userinfobot to get your chat ID"
  hint ""
  ask "Telegram bot token"
  prompt_secret TELEGRAM_BOT_TOKEN "Bot token:"
  while [[ -z "$TELEGRAM_BOT_TOKEN" ]]; do
    printf "${CYAN}│${RESET}  ${RED}Bot token cannot be empty${RESET}\n"
    prompt_secret TELEGRAM_BOT_TOKEN "Bot token:"
  done
  ask "Telegram chat ID"
  prompt TELEGRAM_CHAT_ID "Chat ID:"
  while [[ -z "$TELEGRAM_CHAT_ID" ]]; do
    printf "${CYAN}│${RESET}  ${RED}Chat ID cannot be empty${RESET}\n"
    prompt TELEGRAM_CHAT_ID "Chat ID:"
  done
  ok "Telegram configured"
fi

divider
fi

# ─────────────────────────────────────────────────────────────────────────────
# Step - Bitcoin Core + BTC wallet
# ─────────────────────────────────────────────────────────────────────────────
BITCOIN_SETUP_AVAILABLE=no # requires a published public BDK wallet image
ENABLE_BITCOIN=no
BTC_PRUNED=no
BTC_RPC_PASSWORD=''
BTC_WALLET_PASSWORD=''
if [[ "$NONINTERACTIVE_MODE" != yes && "$BITCOIN_SETUP_AVAILABLE" == yes ]]; then
  step 'Bitcoin Core + BTC wallet'
  hint 'The first Bitcoin sync can take days even in pruned mode. You can skip Bitcoin if you prefer.'
  confirm ENABLE_BITCOIN 'Enable Bitcoin Core + BTC wallet?' 'Y'
  if [[ "$ENABLE_BITCOIN" == yes ]]; then
    if [[ "${ML_PACKAGED_INSTALL:-}" != 1 && -z "$ACCESS_DOCKER_HOST" ]]; then
      ACCESS_DOCKER_HOST=$(local_docker_host)
    fi
    hint 'Pruned mode saves disk space and is suitable for a new wallet.'
    hint 'Choose full mode to rescan an older wallet. Full mainnet needs several hundred GB.'
    confirm BTC_PRUNED 'Use pruned mode?' 'Y'
    BTC_RPC_PASSWORD=$(rand_pass)
    BTC_WALLET_PASSWORD=$(rand_pass)
  fi
  divider
fi

# ─────────────────────────────────────────────────────────────────────────────
# Step - Automatic image updates (optional, Linux only)
# ─────────────────────────────────────────────────────────────────────────────
ENABLE_WATCHTOWER=no
if [[ "$OS" == linux && "$NONINTERACTIVE_MODE" != yes ]]; then
  step 'Automatic image updates (Watchtower)'
  hint 'Check daily and install new images for the node and optional indexer when their current tags change.'
  warn 'Updates restart those services and do not roll back automatically. The wallet, web UI and database are excluded.'
  warn 'Watchtower gets Docker socket access (equivalent to root), even with a read-only mount.'
  confirm ENABLE_WATCHTOWER 'Enable automatic image updates with Watchtower?' 'N'
  if [[ "$ENABLE_WATCHTOWER" == yes ]]; then
    if [[ "${ML_PACKAGED_INSTALL:-}" == 1 ]]; then
      watchtower_endpoint=$NEXUS_DOCKER_HOST
    elif [[ -n "${DOCKER_HOST:-}" && -z "${DOCKER_CONTEXT:-}" ]]; then
      watchtower_endpoint=$DOCKER_HOST
    else
      watchtower_endpoint=$(docker context inspect --format '{{.Endpoints.docker.Host}}' 2>/dev/null) || watchtower_endpoint=''
    fi
    if [[ "$watchtower_endpoint" != unix:///var/run/docker.sock && "$watchtower_endpoint" != unix:///run/docker.sock ]] ||
       [[ ! -S /var/run/docker.sock ]] || ! docker compose version >/dev/null 2>&1; then
      warn 'Watchtower was not enabled: it needs Compose v2 and the standard local Linux Docker socket.'
      ENABLE_WATCHTOWER=no
    else
      hint 'Check results later with docker compose logs watchtower.'
    fi
  fi
  divider
fi

# ─────────────────────────────────────────────────────────────────────────────
# Step 7 - Firewall (optional, Linux only)
# ─────────────────────────────────────────────────────────────────────────────
SETUP_FIREWALL="no"
OPEN_P2P_PORT="no"
if [[ "${NETWORK:-mainnet}" == "mainnet" ]]; then _P2P_PORT=3031; else _P2P_PORT=13031; fi
if [[ "${ML_PACKAGED_INSTALL:-}" == 1 ]]; then
  ok 'Firewall: left unchanged. If needed, configure ports manually without replacing existing rules.'
elif [[ "$NONINTERACTIVE_MODE" == "yes" ]]; then
  ok "Firewall: left unchanged (non-interactive) - the default stack needs zero inbound ports"
elif [[ "$ACCESS_MODE" == lan || "$ACCESS_MODE" == tailscale ]]; then
  ok 'Firewall: left unchanged for private access.'
elif [[ "$OS" == "linux" ]]; then
  step "Firewall"
  hint "A firewall restricts inbound traffic to SSH, HTTP, and HTTPS only."
  hint "All other ports (including direct access to node/wallet RPCs) will be blocked."
  hint ""
  if ! command -v sudo &>/dev/null && ! [ "$(id -u)" -eq 0 ]; then
    hint "Skipping - sudo is not available and not running as root."
  elif ! command -v ufw &>/dev/null && ! command -v firewall-cmd &>/dev/null; then
    hint "Skipping - neither ufw nor firewalld found on this system."
  else
    printf "${CYAN}│${RESET}\n"
    printf "${RED}│${RESET}  ${BOLD}⚠  WARNING - READ CAREFULLY${RESET}\n"
    printf "${RED}│${RESET}\n"
    printf "${RED}│${RESET}  Enabling a firewall will block ALL inbound ports except:\n"
    printf "${RED}│${RESET}    • SSH   (port 22)\n"
    printf "${RED}│${RESET}    • HTTP  (port 80)\n"
    printf "${RED}│${RESET}    • HTTPS (port 443)\n"
    printf "${RED}│${RESET}    • Node P2P (port ${_P2P_PORT}) - optional, see below\n"
    printf "${RED}│${RESET}\n"
    printf "${RED}│${RESET}  ${BOLD}If your SSH session uses a non-standard port you will be locked out.${RESET}\n"
    printf "${RED}│${RESET}  ${BOLD}If you are unsure, answer N and configure the firewall manually.${RESET}\n"
    printf "${CYAN}│${RESET}\n"

    confirm SETUP_FIREWALL "Set up firewall now? (this modifies live network rules)" "N"

    if [[ "$SETUP_FIREWALL" == "yes" ]]; then
      printf "${CYAN}│${RESET}\n"
      hint "If this machine has a public IP, opening the P2P port (${_P2P_PORT}/tcp) allows"
      hint "other nodes to initiate connections to you, improving network health."
      confirm OPEN_P2P_PORT "Open node P2P port ${_P2P_PORT}/tcp for inbound peer connections?" "N"

      printf "${CYAN}│${RESET}\n"
      printf "${CYAN}│${RESET}  ${BOLD}Final confirmation required.${RESET}\n"
      printf "${CYAN}│${RESET}  Type ${BOLD}YES${RESET} (uppercase) to proceed: "
      read -r FIREWALL_CONFIRM
      if [[ "$FIREWALL_CONFIRM" != "YES" ]]; then
        SETUP_FIREWALL="no"
        OPEN_P2P_PORT="no"
        warn "Firewall setup cancelled."
      fi
    fi
  fi
fi

divider

# ─────────────────────────────────────────────────────────────────────────────
# Summary
# ─────────────────────────────────────────────────────────────────────────────
for credential in NODE_RPC_PASSWORD WALLET_RPC_PASSWORD POSTGRES_PASSWORD DUCKDNS_TOKEN; do
  value=${!credential:-}
  if [[ -n "$value" ]] && ! safe_dotenv_credential "$value"; then
    die "$credential cannot be written as a literal Compose value. Use letters, digits, or ._:@+/=%~-. No deployment files were written."
  fi
done
unset value
printf "\n"
step "Summary"
printf "${CYAN}│${RESET}\n"
printf "${CYAN}│${RESET}  %-22s %s\n" "Network:"           "${BOLD}${NETWORK}${RESET}"
printf "${CYAN}│${RESET}  %-22s %s\n" "Passwords:"  "${BOLD}$([ "$USE_RANDOM_PASSWORDS" == "yes" ] && echo "randomly generated" || echo "custom")${RESET}"
printf "${CYAN}│${RESET}  %-22s %s\n" "Web UI auth:"  "${BOLD}password + TOTP 2FA${RESET}"
case "$ACCESS_MODE" in
  lan) access_summary="LAN HTTPS on ${LAN_IP}:${LAN_PORT}" ;;
  tailscale) access_summary='Private Tailscale HTTPS (browser approval after startup)' ;;
  public) access_summary="Public HTTPS at ${DOMAIN}" ;;
  *) access_summary='On this computer only' ;;
esac
printf "${CYAN}│${RESET}  %-22s %s\n" 'Web GUI:' "${BOLD}${access_summary}${RESET}"
printf "${CYAN}│${RESET}  %-22s %s\n" "Indexer:"    "${BOLD}$([ "$ENABLE_INDEXER" == "yes" ] && echo "enabled - Token Management + Trading active" || echo "disabled - Token Management + Trading hidden")${RESET}"
bitcoin_summary=disabled
if [[ "$ENABLE_BITCOIN" == yes ]]; then
  bitcoin_summary="${NETWORK}, $([[ "$BTC_PRUNED" == yes ]] && echo pruned || echo full) node + wallet"
fi
printf "${CYAN}│${RESET}  %-22s %s\n" 'Bitcoin:' "${BOLD}${bitcoin_summary}${RESET}"
printf "${CYAN}│${RESET}  %-22s %s\n" "IPFS storage:" "${BOLD}$([ -n "$IPFS_PROVIDER" ] && echo "$IPFS_PROVIDER" || echo "disabled - configure later in Settings")${RESET}"
printf "${CYAN}│${RESET}  %-22s %s\n" "Telegram:"     "${BOLD}$([ -n "$TELEGRAM_BOT_TOKEN" ] && echo "configured" || echo "disabled - configure later in Settings")${RESET}"
if [[ "$OS" == linux ]]; then
  printf "${CYAN}│${RESET}  %-22s %s\n" "Image updates:" "${BOLD}$([ "$ENABLE_WATCHTOWER" == "yes" ] && echo "automatic (node and indexer)" || echo "manual")${RESET}"
fi
printf "${CYAN}│${RESET}\n"

if [[ "$NONINTERACTIVE_MODE" == "yes" ]]; then
  printf "${CYAN}│${RESET}  ${BOLD}Web UI password: ${RESET}%s\n" "$UI_PASSWORD"
  printf "${CYAN}│${RESET}  %-22s %s\n" "TOTP secret:" "written to $INSTALL_DIR/mintlayer-totp.txt (never shown on screen)"
  printf "${CYAN}│${RESET}\n"
  warn "Save the web UI password now - it is printed only this once."
  printf "${CYAN}│${RESET}\n"
fi

# ─────────────────────────────────────────────────────────────────────────────
# Confirm & write
# ─────────────────────────────────────────────────────────────────────────────
PROCEED="yes"
if [[ "$NONINTERACTIVE_MODE" != "yes" ]]; then
  confirm PROCEED "Write deployment files and continue?" "Y"
fi

if [[ "$PROCEED" != "yes" ]]; then
  printf "\n${YELLOW}Setup cancelled. No deployment files were written. Any separately installed prerequisites remain installed.${RESET}\n\n"
  exit 0
fi

divider

# ─────────────────────────────────────────────────────────────────────────────
# Write .env
# ─────────────────────────────────────────────────────────────────────────────
if [[ "$NONINTERACTIVE_MODE" == "yes" ]]; then
  _raw_uid="${ML_USER_ID:-$(id -u 2>/dev/null || echo "1000")}"
  _raw_gid="${ML_GROUP_ID:-$(id -g 2>/dev/null || echo "1000")}"
  if ! [[ "$_raw_uid" =~ ^[0-9]+$ ]] || ! [[ "$_raw_gid" =~ ^[0-9]+$ ]]; then
    die "ML_USER_ID and ML_GROUP_ID must be positive integers (got '${_raw_uid}' / '${_raw_gid}')."
  fi
else
_raw_uid=$(id -u 2>/dev/null || echo "1000")
fi
if [[ "${ML_PACKAGED_INSTALL:-}" != 1 ]]; then
  if [[ -e "$INSTALL_DIR/.nexus-access.py" || -L "$INSTALL_DIR/.nexus-access.py" ]] ||
     grep -qsxE '(TAILSCALE_ENABLED|NEXUS_KUBO_ENABLED|NEXUS_WATCHTOWER_ENABLED|BITCOIN_ENABLED)=true' "$INSTALL_DIR/.env" ||
     [[ -e "$INSTALL_DIR/bitcoin-wallet-data" || -L "$INSTALL_DIR/bitcoin-wallet-data" ||
        -e "$INSTALL_DIR/bitcoin-data" || -L "$INSTALL_DIR/bitcoin-data" ]] ||
     { [[ "$ACCESS_MODE" == lan || "$ENABLE_TAILSCALE" == yes || "$IPFS_PROVIDER" == kubo || "$ENABLE_WATCHTOWER" == yes || "$ENABLE_BITCOIN" == yes ]] &&
       [[ -e "$INSTALL_DIR/.env" || -L "$INSTALL_DIR/.env" || -e "$INSTALL_DIR/docker-compose.yml" ||
          -L "$INSTALL_DIR/docker-compose.yml" || -e "$INSTALL_DIR/mintlayer-data" || -L "$INSTALL_DIR/mintlayer-data" ]]; }; then
    die 'Choose a new deployment directory. Keep your existing configuration and data; do not rerun setup over them.'
  fi
fi
bootstrap_remote
if [[ "$ACCESS_MODE" == lan ]]; then
  (set -o noclobber; cat > nexus-lan.Caddyfile <<'NEXUS_LAN_CADDY'
# BEGIN installer:lan-caddy
# LAN HTTPS gateway for the web GUI.
#
# Mounted read-only into the caddy container (profile "web"). The site
# address comes from the WEB_GUI_HOST env var (Caddy {$VAR} syntax) - set by
# docker-compose from the value chosen in init.sh, e.g. ml1.local.
#
# `local_certs` makes Caddy act as its own Certificate Authority: it
# generates a root certificate on first start (persisted in the caddy-data
# volume) and issues valid TLS certificates for the configured hostname.
# Browsers warn until the root is imported on the client - download it from
# Settings → HTTPS in the web GUI, which serves it out of the same volume.

{
	local_certs
	default_sni {$WEB_GUI_HOST}
	skip_install_trust
	auto_https disable_redirects
	admin off
	servers {
		protocols h1 h2
	}
}

{$WEB_GUI_HOST} {
	@outside_lan not remote_ip {$NEXUS_LAN_CIDR}
	respond @outside_lan 403
	# Overwrite (not append) X-Forwarded-For: the app trusts the first entry
	# when TRUST_PROXY=true, so an appended attacker-controlled chain would
	# defeat per-IP login rate limiting. Overwriting keeps it honest.
	reverse_proxy web-gui:4321 {
		header_up X-Forwarded-For {client_ip}
	}
}
# END installer:lan-caddy
NEXUS_LAN_CADDY
  )
fi
if [[ "$ENABLE_TAILSCALE" == yes ]]; then
  mkdir -m 700 -- tailscale || die 'Could not create a new Tailscale configuration directory.'
  serve_config=$(tailscale_serve_config)
  (umask 077; set -o noclobber; printf '%s\n' "$serve_config" > tailscale/serve-config.json)
  (set -o noclobber; cat > nexus-tailnet.sh <<'TAILNET_HELPER'
# BEGIN installer:tailscale-enroll
#!/usr/bin/env bash
set -eu
# Compatibility entry point for deployments that saved a separate tailnet helper.
cd -P -- "$(dirname -- "$0")"
exec python3 .nexus-access.py
# END installer:tailscale-enroll
TAILNET_HELPER
  )
fi
if (( _raw_uid < 1000 )); then
  ML_USER_ID=1000
else
  ML_USER_ID=$_raw_uid
fi
if [[ "$NONINTERACTIVE_MODE" != "yes" ]]; then
_raw_gid=$(id -g 2>/dev/null || echo "1000")
fi
if (( _raw_gid < 1000 )); then
  ML_GROUP_ID=1000
else
  ML_GROUP_ID=$_raw_gid
fi

INDEXER_ENABLED=$([ "$ENABLE_INDEXER" == "yes" ] && echo "true" || echo "false")
ENABLE_HTTPS=$([ "$HTTPS_SETUP" == "yes" ] && echo "true" || echo "false")

WALLET_RPC_CMD="wallet-rpc-daemon ${NETWORK}"

# Keep the Bitcoin storage key when re-running the installer.
BITCOIN_WALLET_SEED_KEY=""
if [[ "${ML_PACKAGED_INSTALL:-}" != 1 && -f .env ]]; then
  BITCOIN_WALLET_SEED_KEY=$(awk '/^BITCOIN_WALLET_SEED_KEY=/{sub(/^[^=]*=/, ""); print; exit}' .env)
fi
if [[ -z "$BITCOIN_WALLET_SEED_KEY" ]]; then
  BITCOIN_WALLET_SEED_KEY=$(openssl rand -hex 32 2>/dev/null || head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')
fi
if [[ ! "$BITCOIN_WALLET_SEED_KEY" =~ ^[a-fA-F0-9]{64}$ ]]; then
  err "Invalid BITCOIN_WALLET_SEED_KEY in .env; restore the original key before continuing."
  exit 1
fi

# .env holds SESSION_SECRET + RPC passwords: create it group/world-readonly
# from the start (umask 077), and harden any pre-existing file too.
if [[ "${ML_PACKAGED_INSTALL:-}" != 1 && -f .env ]]; then
  ENV_BACKUP=".env.bak.$(date +%Y%m%d-%H%M%S)"
  cp .env "$ENV_BACKUP" && chmod 600 "$ENV_BACKUP"
  warn "Existing .env detected - old credentials saved to $ENV_BACKUP."
  warn "Re-running setup REGENERATES the password, 2FA secret and RPC credentials; you will be logged out and must re-scan TOTP."
fi
( umask 077 && cat > .env <<EOF
# Generated by init.sh on $(date)
# ─────────────────────────────────────────

# Network: mainnet | testnet
NETWORK=${NETWORK}

# Docker user/group IDs
ML_USER_ID=${ML_USER_ID}
ML_GROUP_ID=${ML_GROUP_ID}

# wallet-rpc-daemon command (network only - wallet files are managed via the web UI)
WALLET_RPC_CMD=${WALLET_RPC_CMD}

# Node RPC credentials
NODE_RPC_USERNAME=${NODE_RPC_USERNAME}
NODE_RPC_PASSWORD=${NODE_RPC_PASSWORD}

# Wallet RPC credentials
WALLET_RPC_USERNAME=${WALLET_RPC_USERNAME}
WALLET_RPC_PASSWORD=${WALLET_RPC_PASSWORD}

# Indexer-dependent features (Token Management, Trading)
INDEXER_ENABLED=${INDEXER_ENABLED}

# Session signing secret (generated by init.sh)
SESSION_SECRET=${SESSION_SECRET}

# Rust log level
RUST_LOG=info

# Indexer stack (only used with --profile indexer)
POSTGRES_USER=mintlayer
POSTGRES_PASSWORD=${POSTGRES_PASSWORD}
POSTGRES_DB=mintlayer

# HTTPS via Caddy (only used with --profile https)
ENABLE_HTTPS=${ENABLE_HTTPS}
DOMAIN=${DOMAIN}
DUCKDNS_SUBDOMAIN=${DUCKDNS_SUBDOMAIN}
DUCKDNS_TOKEN=${DUCKDNS_TOKEN}

# Access mode and LAN binding (profile: lan)
NEXUS_ACCESS_MODE=${ACCESS_MODE}
NEXUS_LAN_IP=${LAN_IP}
NEXUS_LAN_CIDR=${LAN_CIDR}
NEXUS_LAN_PORT=${LAN_PORT}

# Private Tailscale Serve (browser approval only)
TAILSCALE_ENABLED=$([[ "$ENABLE_TAILSCALE" == yes ]] && echo true || echo false)
TAILSCALE_HOSTNAME=nexus-$(python3 -c 'import secrets; print(secrets.token_hex(4))')
NEXUS_TS_USERSPACE=true
NEXUS_KUBO_ENABLED=$([[ "$IPFS_PROVIDER" == kubo ]] && echo true || echo false)
NEXUS_WATCHTOWER_ENABLED=$([[ "$ENABLE_WATCHTOWER" == yes ]] && echo true || echo false)
NEXUS_WATCHTOWER_MONITOR_ONLY=$([[ "$ENABLE_WATCHTOWER" == yes ]] && echo false || echo true)
TS_AUTHKEY=
TS_EXTRA_ARGS=

# WebAuthn (passkeys): defaults derived from the deployment shape. The app
# also honors X-Forwarded-* under TRUST_PROXY, but explicit values remove
# any dependence on header handling. Empty RP_ID/ORIGIN are fine: the app
# falls back to the proxy-aware request origin.
PASSKEY_RP_ID=$([[ "$ACCESS_MODE" == public ]] && echo "$DOMAIN" || echo "")
PASSKEY_ORIGIN=$([[ "$ACCESS_MODE" == public ]] && echo "https://$DOMAIN" || echo "")

# ── Optional Bitcoin stack (profile: bitcoin) ────────────────────────────────
# To enable: set BITCOIN_ENABLED=true, fill in RPC credentials (generate e.g.
# with `openssl rand -base64 24`), then: docker compose --profile bitcoin up -d
# mainnet ~700 GB with txindex / testnet ~50 GB / prune keeps ~15-25 GB.
BITCOIN_ENABLED=$([[ "$ENABLE_BITCOIN" == yes ]] && echo true || echo false)
BITCOIN_NETWORK=${NETWORK}
BITCOIN_CORE_CHAIN=$([ "$NETWORK" = "mainnet" ] && echo main || echo test)
BITCOIN_RPC_USERNAME=bitcoin_user
BITCOIN_RPC_PASSWORD=${BTC_RPC_PASSWORD}
BITCOIN_WALLET_HTTP_USERNAME=nexus_wallet
BITCOIN_WALLET_HTTP_PASSWORD=${BTC_WALLET_PASSWORD}
BITCOIN_WALLET_SEED_KEY=${BITCOIN_WALLET_SEED_KEY}
BITCOIN_TXINDEX=$([[ "$BTC_PRUNED" == yes ]] && echo 0 || echo 1)
BITCOIN_PRUNE=$([[ "$BTC_PRUNED" == yes ]] && echo 550 || echo 0)
BITCOIN_EXPLORER_URL=
EOF
)
chmod 600 .env 2>/dev/null || true

# Persist active compose profiles so later manual `docker compose up -d`
# invocations keep the optional stacks enabled (the --profile flag below is
# one-shot; without this, a bare `up -d` silently drops the indexer stack).
COMPOSE_PROFILES_LIST=""
[[ "$ENABLE_INDEXER" == "yes" ]] && COMPOSE_PROFILES_LIST="indexer"
[[ "$ENABLE_BITCOIN" == yes ]] && COMPOSE_PROFILES_LIST="${COMPOSE_PROFILES_LIST:+$COMPOSE_PROFILES_LIST,}bitcoin"
[[ "$HTTPS_SETUP" == "yes" ]] && COMPOSE_PROFILES_LIST="${COMPOSE_PROFILES_LIST:+$COMPOSE_PROFILES_LIST,}https"
[[ "$HTTPS_SETUP" == "yes" && -n "$DUCKDNS_SUBDOMAIN" ]] && COMPOSE_PROFILES_LIST="$COMPOSE_PROFILES_LIST,duckdns"
[[ "$ENABLE_TAILSCALE" == yes ]] && COMPOSE_PROFILES_LIST="${COMPOSE_PROFILES_LIST:+$COMPOSE_PROFILES_LIST,}tailscale"
[[ "$ACCESS_MODE" == lan ]] && COMPOSE_PROFILES_LIST="${COMPOSE_PROFILES_LIST:+$COMPOSE_PROFILES_LIST,}lan"
[[ "$IPFS_PROVIDER" == kubo ]] && COMPOSE_PROFILES_LIST="${COMPOSE_PROFILES_LIST:+$COMPOSE_PROFILES_LIST,}kubo"
[[ "$ENABLE_WATCHTOWER" == yes ]] && COMPOSE_PROFILES_LIST="${COMPOSE_PROFILES_LIST:+$COMPOSE_PROFILES_LIST,}watchtower"
printf "\nCOMPOSE_PROFILES=%s\n" "$COMPOSE_PROFILES_LIST" >> .env
if [[ "$USE_KUBO_PREVIEW" == yes ]]; then
  printf '\n# Versioned Nexus prerelease images accepted during Kubo setup.\n%s\n' "$KUBO_PREVIEW_IMAGES" >> .env
  # Compose otherwise gives the parent shell precedence over .env values.
  while IFS='=' read -r image_variable _; do unset "$image_variable"; done <<< "$KUBO_PREVIEW_IMAGES"
fi
ok ".env written"

# ── Non-interactive: persist TOTP secret to a file instead of stdout ─────────
if [[ "$NONINTERACTIVE_MODE" == "yes" ]]; then
  (
    umask 077
    cat > mintlayer-totp.txt <<EOF
Mintlayer Web GUI - TOTP 2FA setup (generated $(date))
──────────────────────────────────────────────────────
Before your first login, add this secret to your
authenticator app (Google Authenticator, Authy, …):

  Secret: ${UI_TOTP_SECRET}

Or scan this URI:

  ${TOTP_URI}

This file contains a secret. Delete it after setup:
  $(printf 'rm -- %q' "$INSTALL_DIR/mintlayer-totp.txt")
EOF
  )
  chmod 600 mintlayer-totp.txt 2>/dev/null || true
  ok "TOTP setup file written: $(pwd)/mintlayer-totp.txt"
fi

# ── Write credentials to SQLite via temporary alpine container ───────────────
# Pre-create all bind-mount dirs as the invoking user: docker creates missing
# bind-mount dirs as root, which the containers (running as ML_USER_ID) then
# cannot write (uploads/ receives file uploads; prefs/ holds the SQLite DB).
mkdir -p mintlayer-data/prefs mintlayer-data/plugins mintlayer-data/uploads
if [[ "$ENABLE_BITCOIN" == yes ]]; then
  mkdir -m 700 -- bitcoin-wallet-data || die 'Could not create a fresh Bitcoin wallet directory.'
fi
# sql_json VALUE -> stdout: VALUE as a JSON string literal, safe inside a
# single-quoted SQL literal. The app JSON.parse()s every pref value, so the
# DB must hold '"value"' - quotes included - or login breaks on a fresh
# install. Order matters: backslashes first, then double quotes (both for
# JSON), then single quotes (doubled for SQL).
sql_json() {
  printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' -e "s/'/''/g"
}

# pref_sql KEY VALUE -> a complete INSERT statement storing VALUE as a
# JSON string (quotes included) - getPref() JSON.parses every row.
pref_sql() {
  printf "INSERT OR REPLACE INTO prefs VALUES ('%s', '\"%s\"');\n" "$1" "$(sql_json "$2")"
}
seed_preferences() (
  local dir="$INSTALL_DIR/mintlayer-data/prefs" db tmp
  db="$dir/mintlayer_prefs.sqlite"
  if [[ "${ML_PACKAGED_INSTALL:-}" != 1 ]]; then
    docker run --rm -i -v "$dir:/prefs" alpine sh -c \
      'apk add -q --no-progress sqlite >/dev/null 2>&1 && sqlite3 /prefs/mintlayer_prefs.sqlite && chmod 600 /prefs/mintlayer_prefs.sqlite && chmod 700 /prefs'
    return
  fi
  tmp=$(mktemp "$dir/.nexus-seed-XXXXXXXX") || return 1
  trap 'rm -f -- "$tmp"' EXIT
  docker_at "$NEXUS_DOCKER_HOST" run --rm -i -v "$dir:/prefs" alpine sh -c \
    'apk add -q --no-progress sqlite >/dev/null 2>&1 && sqlite3 "/prefs/$1"' sh "${tmp##*/}" || return 1
  [[ -f "$tmp" && -s "$tmp" ]] || return 1
  # An exclusive hard link publishes the finished DB, never replacing the target.
  python3 -c 'import os,sys; os.link(sys.argv[1], sys.argv[2], follow_symlinks=False)' "$tmp" "$db"
)
{
  echo "CREATE TABLE IF NOT EXISTS prefs (key TEXT PRIMARY KEY, value TEXT NOT NULL);"
  pref_sql 'auth.password_hash' "${UI_PASSWORD_HASH}"
  pref_sql 'auth.totp_secret'   "${UI_TOTP_SECRET}"
  [ -n "$IPFS_PROVIDER"      ] && pref_sql 'ipfs.provider'       "${IPFS_PROVIDER}" || true
  [ -n "$FILEBASE_TOKEN"     ] && pref_sql 'ipfs.filebase_token' "${FILEBASE_TOKEN}" || true
  [ -n "$PINATA_JWT"         ] && pref_sql 'ipfs.pinata_jwt'     "${PINATA_JWT}" || true
  [ -n "$TELEGRAM_BOT_TOKEN" ] && pref_sql 'telegram.bot_token'  "${TELEGRAM_BOT_TOKEN}" || true
  [ -n "$TELEGRAM_CHAT_ID"   ] && pref_sql 'telegram.chat_id'    "${TELEGRAM_CHAT_ID}" || true
} | seed_preferences ||
    die "Could not seed preferences. Preserve $INSTALL_DIR and its credentials; do not rerun setup over it. Resolve the Docker error before starting services, or choose a different new directory if no wallet was created."
# The seeding container runs as root; hand the prefs DB back to the ids the
# app actually runs as (ML_USER_ID/ML_GROUP_ID after the >=1000 clamp - the
# raw invoking uid can be below 1000, which the app container can never
# write, and SQLite needs the -wal/-shm siblings).
if [[ "${ML_PACKAGED_INSTALL:-}" == 1 ]]; then
  [[ -w mintlayer-data/prefs && -w mintlayer-data/uploads && -w mintlayer-data/plugins &&
     -w mintlayer-data/prefs/mintlayer_prefs.sqlite ]] || die 'The deployment bind mounts must be writable by your user.'
  : > .nexus-ready
else
  docker run --rm -v "$INSTALL_DIR/mintlayer-data/prefs:/prefs" alpine \
    chown -R "${ML_USER_ID:-1000}:${ML_GROUP_ID:-1000}" /prefs 2>/dev/null || true
fi
ok "Credentials written to mintlayer-data/prefs/mintlayer_prefs.sqlite"

# ── Create data directory ─────────────────────────────────────────────────────
mkdir -p mintlayer-data
ok "mintlayer-data/ directory ready"

# ─────────────────────────────────────────────────────────────────────────────
# Start services?
# ─────────────────────────────────────────────────────────────────────────────
printf "${CYAN}│${RESET}\n"
START="yes"
if [[ "$NONINTERACTIVE_MODE" != "yes" ]]; then
  confirm START "Start services now with docker compose?" "Y"
fi

if [[ "${ML_PACKAGED_INSTALL:-}" == 1 ]]; then COMPOSE='docker compose'; else COMPOSE=$(compose_cmd); fi
read -r -a compose_args <<< "$COMPOSE"

if [[ "$START" != yes ]]; then
  ok 'Files saved — services not started.'
  if [[ "${ML_PACKAGED_INSTALL:-}" == 1 ]]; then
    printf 'Start Nexus later: bash %q\n' "$INSTALL_DIR/nexus-start.sh"
  else
    printf 'Start Nexus later: python3 %q --start\n' "$INSTALL_DIR/.nexus-access.py"
  fi
  exit 0
fi

if [[ "${ML_PACKAGED_INSTALL:-}" == 1 ]]; then
  start_fresh_project "$INSTALL_DIR"
else
  printf "${CYAN}│${RESET}\n"
  hint "Pulling images and starting containers..."
  printf "${CYAN}│${RESET}\n"

  profiles=()
  if [[ "$ENABLE_INDEXER" == "yes" ]]; then
    profiles+=(--profile indexer)
  fi
  if [[ "$ENABLE_BITCOIN" == yes ]]; then profiles+=(--profile bitcoin); fi
  if [[ "$HTTPS_SETUP" == "yes" ]]; then
    profiles+=(--profile https)
    if [[ -n "$DUCKDNS_SUBDOMAIN" ]]; then
      profiles+=(--profile duckdns)
    fi
  fi

  if [[ "$ENABLE_TAILSCALE" == yes ]]; then profiles+=(--profile tailscale); fi
  if [[ "$ACCESS_MODE" == lan ]]; then profiles+=(--profile lan); fi
  if [[ "$IPFS_PROVIDER" == kubo ]]; then profiles+=(--profile kubo); fi
  if [[ -n "$ACCESS_DOCKER_HOST" ]]; then compose_args=(docker_at "$ACCESS_DOCKER_HOST" compose); fi
  if [[ "$ENABLE_BITCOIN" == yes || "$ENABLE_WATCHTOWER" == yes || "$USE_KUBO_PREVIEW" == yes || -n "$ACCESS_DOCKER_HOST" ]]; then
    unset COMPOSE_PROJECT_NAME COMPOSE_FILE
    compose_args+=(--env-file .env -f docker-compose.yml)
  fi
  if [[ "$ENABLE_WATCHTOWER" == yes ]]; then profiles+=(--profile watchtower); fi
  # The wizard's saved choices, not ambient profiles or enrollment inputs,
  # decide which optional services start.
  while IFS= read -r variable; do unset "$variable"; done < <(
    grep -oE '\$\{(BITCOIN_[A-Za-z0-9_]+|BITCOIND_IMAGE|BDK_WALLET_IMAGE)' docker-compose.yml | cut -c3-
  )
  unset COMPOSE_PROFILES TS_AUTHKEY TS_EXTRA_ARGS NEXUS_TS_USERSPACE TAILSCALE_HOSTNAME TAILSCALE_IMAGE NEXUS_KUBO_ENABLED NEXUS_WATCHTOWER_ENABLED NEXUS_WATCHTOWER_MONITOR_ONLY
  unset NEXUS_LAN_IP NEXUS_LAN_CIDR NEXUS_LAN_PORT
  if ! "${compose_args[@]}" "${profiles[@]}" pull --quiet; then
    warn "Image pull failed - check your network and the registry; continuing with 'up'"
  fi
  "${compose_args[@]}" "${profiles[@]}" up -d ||
    die "Could not start services. Keep the deployment files and credentials. After resolving the error, run $(printf 'python3 %q --start' "$INSTALL_DIR/.nexus-access.py"). Do not rerun setup."

  (set -o noclobber; : > .nexus-web-started)
  ok 'Services started.'
fi

# ─────────────────────────────────────────────────────────────────────────────
# Apply firewall rules
# ─────────────────────────────────────────────────────────────────────────────
if [[ "${ML_PACKAGED_INSTALL:-}" != 1 && "$SETUP_FIREWALL" == "yes" ]]; then
  printf "${CYAN}│${RESET}\n"
  hint "Applying firewall rules..."

  _sudo=""
  if [ "$(id -u)" -ne 0 ]; then _sudo="sudo"; fi

  if command -v ufw &>/dev/null; then
    $_sudo ufw --force reset          >/dev/null 2>&1
    $_sudo ufw default deny incoming  >/dev/null 2>&1
    $_sudo ufw default allow outgoing >/dev/null 2>&1
    $_sudo ufw allow 22/tcp           >/dev/null 2>&1
    $_sudo ufw allow 80/tcp           >/dev/null 2>&1
    $_sudo ufw allow 443/tcp          >/dev/null 2>&1
    if [[ "$OPEN_P2P_PORT" == "yes" ]]; then
      $_sudo ufw allow ${_P2P_PORT}/tcp >/dev/null 2>&1
    fi
    $_sudo ufw --force enable         >/dev/null 2>&1
    if [[ "$OPEN_P2P_PORT" == "yes" ]]; then
      ok "ufw enabled - SSH (22), HTTP (80), HTTPS (443), P2P (${_P2P_PORT}) allowed"
    else
      ok "ufw enabled - SSH (22), HTTP (80), HTTPS (443) allowed"
    fi
  elif command -v firewall-cmd &>/dev/null; then
    $_sudo firewall-cmd --set-default-zone=drop           >/dev/null 2>&1
    $_sudo firewall-cmd --permanent --add-service=ssh     >/dev/null 2>&1
    $_sudo firewall-cmd --permanent --add-service=http    >/dev/null 2>&1
    $_sudo firewall-cmd --permanent --add-service=https   >/dev/null 2>&1
    if [[ "$OPEN_P2P_PORT" == "yes" ]]; then
      $_sudo firewall-cmd --permanent --add-port=${_P2P_PORT}/tcp >/dev/null 2>&1
    fi
    $_sudo firewall-cmd --reload                          >/dev/null 2>&1
    if [[ "$OPEN_P2P_PORT" == "yes" ]]; then
      ok "firewalld enabled - SSH, HTTP, HTTPS, P2P (${_P2P_PORT}) allowed"
    else
      ok "firewalld enabled - SSH, HTTP, HTTPS allowed"
    fi
  fi
fi

divider

# ─────────────────────────────────────────────────────────────────────────────
# Report access before offering unrelated desktop or operational commands.
# ─────────────────────────────────────────────────────────────────────────────
if ! report_access "$INSTALL_DIR"; then exit 0; fi

# ─────────────────────────────────────────────────────────────────────────────
# Desktop shortcut (Linux only, skip on headless servers)
# ─────────────────────────────────────────────────────────────────────────────
if [[ "$OS" == linux && "$ACCESS_MODE" == local && "$NONINTERACTIVE_MODE" != yes && -n "${DISPLAY:-${WAYLAND_DISPLAY:-}}" ]] && command -v xdg-open &>/dev/null; then
  _create_shortcut="no"
  confirm _create_shortcut "Create a desktop shortcut in your app launcher?" "Y"

  if [[ "$_create_shortcut" == "yes" ]]; then
    _icon_dir="$HOME/.local/share/icons"
    _app_dir="$HOME/.local/share/applications"
    mkdir -p "$_icon_dir" "$_app_dir"

    # Download the Mintlayer SVG icon (best quality for Linux desktops)
    _shortcut_id='mintlayer-web-gui'
    if [[ "${ML_PACKAGED_INSTALL:-}" == 1 ]]; then _shortcut_id+="-$NEXUS_PROJECT_NAME"; fi
    _icon_path="$_icon_dir/$_shortcut_id.svg"
    if command -v curl &>/dev/null; then
      curl -fsSL https://get.mintlayer.org/apple-touch-icon.svg -o "$_icon_path" 2>/dev/null || true
    fi
    [[ ! -f "$_icon_path" ]] && _icon_name="applications-internet" || _icon_name="mintlayer"

    _gui_url="http://localhost:4321"
    [[ "$HTTPS_SETUP" == "yes" && -n "$DOMAIN" ]] && _gui_url="https://${DOMAIN}"

    cat > "$_app_dir/$_shortcut_id.desktop" <<EOF
[Desktop Entry]
Version=1.0
Name=Mintlayer Web GUI
Comment=Mintlayer wallet interface
Exec=xdg-open ${_gui_url}
Icon=${_icon_name}
Terminal=false
Type=Application
Categories=Finance;
EOF

    update-desktop-database "$_app_dir" 2>/dev/null || true
    ok "Shortcut created - look for Mintlayer Web GUI in your app launcher"
  fi
fi

divider

# ─────────────────────────────────────────────────────────────────────────────
# Optional operational commands (access instructions were printed above).
# ─────────────────────────────────────────────────────────────────────────────
if [[  "${ML_PACKAGED_INSTALL:-}" != 1 ]]; then
  printf "  ${DIM}Other useful commands:${RESET}\n"
  printf "  ${GRAY}${COMPOSE} logs -f wallet-rpc-daemon   # watch wallet daemon logs${RESET}\n"
  printf "  ${GRAY}${COMPOSE} run --rm wallet-cli         # interactive CLI${RESET}\n"
  printf "  ${GRAY}${COMPOSE} down                        # stop everything${RESET}\n"
fi
printf "\n"
printf "  ${DIM}Note: mainnet sync takes hours on first run.${RESET}\n"
printf "  ${DIM}Balance and history appear once the node is fully synced.${RESET}\n"
printf "\n"
