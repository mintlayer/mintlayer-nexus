#!/usr/bin/env python3
"""Render the standalone installers from shared deployment fragments."""
import argparse
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / 'deploy/linux.sh'
WINDOWS_SOURCE = ROOT / 'deploy/windows.ps1'
WINDOWS_FRAGMENTS = {'kubo-client-networks', 'kubo-client-env', 'kubo', 'kubo-networks', 'kubo-state',
                     'tailscale', 'tailscale-health', 'tailscale-state', 'tailscale-serve', 'lan-caddy'}
REGISTRY = 'ghcr.io/mintlayer/web-gui'
CORE_IMAGES = {
    'ML_NODE_DAEMON_IMAGE': 'node-daemon',
    'ML_WALLET_RPC_DAEMON_IMAGE': 'wallet-rpc-daemon',
    'ML_API_SCANNER_IMAGE': 'api-blockchain-scanner-daemon',
    'ML_API_WEB_SERVER_IMAGE': 'api-web-server',
    'ML_WALLET_CLI_IMAGE': 'wallet-cli',
}
BLOCK = re.compile(
    r'^(?P<start>[ ]*# BEGIN installer:(?P<key>[a-z-]+)\n)'
    r'(?P<body>.*?)^(?P<end>[ ]*# END installer:(?P=key)\n)', re.M | re.S,
)


def fragments(text):
    result = {}
    for match in BLOCK.finditer(text):
        key = match['key']
        if key in result:
            raise ValueError(f'Duplicate installer fragment: {key}')
        result[key] = match['body']
    return result


def shared_fragments():
    shared = fragments((ROOT / 'docker-compose.yml').read_text())
    shared['tailscale-serve'] = (ROOT / 'tailscale/serve-config.json').read_text()
    shared['tailscale-enroll'] = (ROOT / 'tailscale/enroll.sh').read_text()
    shared['access-helper'] = (ROOT / 'deploy/access.py').read_text()
    caddyfile = (ROOT / 'caddy/Caddyfile').read_text()
    marker = '\t# Standalone LAN installer source-network filter'
    if caddyfile.count(marker) != 1 or caddyfile.count('\tlocal_certs\n') != 1:
        raise ValueError('Expected one LAN source-filter marker and one local CA setting in the Caddyfile')
    # TLS clients do not normally send SNI for IP literals.
    globals_ = ('\tlocal_certs\n\tdefault_sni {$WEB_GUI_HOST}\n\tskip_install_trust\n'
                '\tauto_https disable_redirects\n\tadmin off\n\tservers {\n\t\tprotocols h1 h2\n\t}\n')
    shared['lan-caddy'] = caddyfile.replace('\tlocal_certs\n', globals_).replace(marker,
        '\t@outside_lan not remote_ip {$NEXUS_LAN_CIDR}\n\trespond @outside_lan 403')
    return shared


def embed(source, shared):
    embedded = fragments(source)
    unknown = embedded.keys() - shared.keys()
    if unknown:
        raise ValueError(f'Unknown installer fragments: {", ".join(sorted(unknown))}')
    missing = shared.keys() - embedded.keys()
    if missing:
        raise ValueError(f'Missing installer fragments: {", ".join(sorted(missing))}')
    return BLOCK.sub(lambda m: m['start'] + shared[m['key']] + m['end'], source)


def render_linux(source=None):
    return embed(SOURCE.read_text() if source is None else source, shared_fragments())


def render_windows(*, kubo_available=False, preview_tag=None, preview_images=None):
    shared = shared_fragments()
    text = embed(WINDOWS_SOURCE.read_text(encoding='utf-8-sig'), {key: shared[key] for key in WINDOWS_FRAGMENTS})
    if kubo_available:
        text = text.replace('$KuboSetupAvailable = $false #', '$KuboSetupAvailable = $true #')
    if preview_tag:
        text = text.replace("$KuboPreviewTag = ''\n$KuboPreviewImages = ''",
                            f"$KuboPreviewTag = '{preview_tag}'\n$KuboPreviewImages = @'\n{preview_images}\n'@")
    return text


def linux_release_images(version, core_version):
    return {'ML_WEB_GUI_IMAGE': f'mintlayer/web-gui:{version}', **{
        variable: f'mintlayer/{image}:{core_version}' for variable, image in CORE_IMAGES.items()
    }}


def with_linux_release_images(text, version, core_version):
    for variable, image in linux_release_images(version, core_version).items():
        rendered = '${' + variable + ':-' + image + '}'
        text, count = re.subn(r'\$\{' + variable + r':-[^}\n]+\}', lambda _: rendered, text)
        if count != 1:
            raise ValueError(f'Expected one Linux image default for {variable}')
    return text


def with_public_bitcoin_wallet(text, version):
    if not re.fullmatch(r'[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?', version):
        raise ValueError('Expected a published Bitcoin wallet image version, not a floating tag')
    private = f'{REGISTRY}/bdk-wallet:latest'
    if text.count(private) != 1:
        raise ValueError('Expected one Bitcoin wallet image default')
    gui = '${ML_WEB_GUI_IMAGE:-mintlayer/web-gui:latest}'
    pinned_gui = '${ML_WEB_GUI_IMAGE:-mintlayer/web-gui:' + version + '}'
    if text.count(gui) + text.count(pinned_gui) != 1:
        raise ValueError('Expected one matching GUI image default for the Bitcoin release')
    return (text.replace(private, f'mintlayer/bdk-wallet:{version}')
            .replace(gui, pinned_gui)
            .replace('BITCOIN_SETUP_AVAILABLE=no #', 'BITCOIN_SETUP_AVAILABLE=yes #')
            .replace('$BitcoinSetupAvailable = $false #', '$BitcoinSetupAvailable = $true #'))


def write_installers(directory, *, without_kubo=False, kubo_preview_tag=None, kubo_core_version=None, bitcoin_tag=None):
    text = render_linux()
    defaults = None
    if without_kubo:
        if kubo_preview_tag is not None:
            raise ValueError('Cannot combine the Kubo preview with --without-kubo')
        text = text.replace('  KUBO_SETUP_AVAILABLE=yes #', '  KUBO_SETUP_AVAILABLE=no #')
    if kubo_preview_tag is not None or kubo_core_version is not None:
        if not re.fullmatch(r'v[0-9]+\.[0-9]+\.[0-9]+-rc[0-9]+', kubo_preview_tag or ''):
            raise ValueError('Expected a Kubo preview tag like v1.0.0-rc5')
        if not re.fullmatch(r'[0-9]+\.[0-9]+\.[0-9]+', kubo_core_version or ''):
            raise ValueError('Expected a published Core version like 1.4.1 for the Kubo preview')
        defaults = '\n'.join(f'{key}={image}' for key, image in
                             linux_release_images(kubo_preview_tag[1:], kubo_core_version).items())
        text = text.replace("KUBO_PREVIEW_TAG=''\nKUBO_PREVIEW_IMAGES=''",
                            f"KUBO_PREVIEW_TAG='{kubo_preview_tag}'\nKUBO_PREVIEW_IMAGES='{defaults}'")
    if bitcoin_tag is not None:
        if kubo_preview_tag and kubo_preview_tag[1:] != bitcoin_tag:
            raise ValueError('Bitcoin and Kubo preview must use the same release')
        text = with_public_bitcoin_wallet(text, bitcoin_tag)
    directory.mkdir(parents=True, exist_ok=True)
    for name in ('linux.sh', 'mac.sh'):
        path = directory / name
        path.write_text(text)
        path.chmod(0o755)
    windows = render_windows(kubo_available=not without_kubo, preview_tag=kubo_preview_tag, preview_images=defaults)
    if bitcoin_tag is not None:
        windows = with_public_bitcoin_wallet(windows, bitcoin_tag)
    (directory / 'windows.ps1').write_text(windows, encoding='utf-8-sig', newline='\r\n')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('output', type=Path, nargs='?')
    parser.add_argument('--sync', action='store_true', help='refresh the checked-in script')
    kubo = parser.add_mutually_exclusive_group()
    kubo.add_argument('--without-kubo', action='store_true', help='hide the Kubo option for older app images')
    kubo.add_argument('--kubo-preview-tag', help='offer Kubo with this published release candidate')
    parser.add_argument('--kubo-core-version', help='public Core image version paired with the preview')
    parser.add_argument('--bitcoin-tag', help='verified public mintlayer/bdk-wallet release version')
    args = parser.parse_args()
    if args.sync and args.output is None and not (args.without_kubo or args.kubo_preview_tag or args.kubo_core_version or args.bitcoin_tag):
        SOURCE.write_text(render_linux())
        WINDOWS_SOURCE.write_text(render_windows(), encoding='utf-8-sig')
    elif not args.sync and args.output is not None:
        write_installers(args.output, without_kubo=args.without_kubo, kubo_preview_tag=args.kubo_preview_tag,
                         kubo_core_version=args.kubo_core_version, bitcoin_tag=args.bitcoin_tag)
    else:
        parser.error('specify either --sync or an output directory')
