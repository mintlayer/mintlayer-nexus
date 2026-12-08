#!/usr/bin/env bash
set -eu
cd -P -- "$(dirname -- "$0")"
if [[ ! -f .env ]] || ! grep -qx 'TAILSCALE_ENABLED=true' .env; then
  printf '%s\n' 'Tailscale is not enabled for this deployment.' >&2
  exit 1
fi

# Use the saved local engine for native packages. Never start,
# recreate or reconfigure a service from this status/enrollment helper.
python3 - <<'PY'
import json
import os
import re
import subprocess
import time
from pathlib import Path

host_file = Path('.nexus-docker-host')
env = {k: v for k, v in os.environ.items() if not k.startswith('COMPOSE_')}
if host_file.is_file():
    endpoint = host_file.read_text().strip()
    if not re.fullmatch(r'unix:///[A-Za-z0-9./_ -]+', endpoint):
        raise SystemExit('Invalid saved local Docker endpoint.')
    env.pop('DOCKER_CONTEXT', None)
    env['DOCKER_HOST'] = endpoint
compose = ['docker', 'compose', '--env-file', '.env', '-f', 'docker-compose.yml']


def status(*args):
    try:
        result = subprocess.run([*compose, 'exec', '-T', 'tailscale', 'tailscale', *args],
                                capture_output=True, check=True, timeout=5, env=env)
        data = json.loads(result.stdout)
        return data if isinstance(data, dict) else {}
    except (OSError, subprocess.SubprocessError, ValueError):
        return {}


if not os.isatty(1):
    raise SystemExit('Run this helper in your own terminal; it may display a private approval link.')

print('Waiting for Tailscale. Local access remains at http://127.0.0.1:4321/setup.', flush=True)
deadline = time.monotonic() + 180
last_url = ''
unanswered = 0
while time.monotonic() < deadline:
    current = status('status', '--json', '--peers=false')
    if not current:
        unanswered += 1
        if unanswered >= 5:
            break
    else:
        unanswered = 0
    url = current.get('AuthURL', '')
    if isinstance(url, str) and url != last_url and re.fullmatch(r'https://login\.tailscale\.com/a/[A-Za-z0-9]+', url):
        print('Approve this node in your browser: ' + url, flush=True)
        last_url = url
    if current.get('BackendState') == 'Running':
        device = current.get('Self') or {}
        name = str(device.get('DNSName') or '').rstrip('.')
        if re.fullmatch(r'(?:[a-z0-9-]+\.)+ts\.net', name):
            serve = status('serve', 'status', '--json')
            if name + ':443' in (serve.get('Web') or {}) and not any((serve.get('AllowFunnel') or {}).values()):
                print(f'Tailnet GUI: https://{name}/setup', flush=True)
                raise SystemExit(0)
    time.sleep(3)

if unanswered >= 5:
    raise SystemExit('The sidecar did not answer. Check `docker compose ps tailscale`, then retry this helper.')
raise SystemExit('Private access is not ready yet. Check device approval, MagicDNS and HTTPS in your tailnet, then retry this helper. Do not rerun setup.')
PY
