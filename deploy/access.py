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
