#!/usr/bin/env python3
"""Render the standalone Bash installer from shared deployment fragments."""
import argparse
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / 'deploy/linux.sh'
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


def render_linux(source=None):
    if source is None:
        source = SOURCE.read_text()
    shared = fragments((ROOT / 'docker-compose.yml').read_text())
    shared['tailscale-serve'] = (ROOT / 'tailscale/serve-config.json').read_text()
    shared['tailscale-enroll'] = (ROOT / 'tailscale/enroll.sh').read_text()
    embedded = fragments(source)
    unknown = embedded.keys() - shared.keys()
    if unknown:
        raise ValueError(f'Unknown installer fragments: {", ".join(sorted(unknown))}')
    missing = shared.keys() - embedded.keys()
    if missing:
        raise ValueError(f'Missing installer fragments: {", ".join(sorted(missing))}')
    return BLOCK.sub(lambda m: m['start'] + shared[m['key']] + m['end'], source)


def write_installers(directory, *, without_kubo=False):
    text = render_linux()
    if without_kubo:
        text = text.replace('  KUBO_SETUP_AVAILABLE=yes #', '  KUBO_SETUP_AVAILABLE=no #')
    directory.mkdir(parents=True, exist_ok=True)
    for name in ('linux.sh', 'mac.sh'):
        path = directory / name
        path.write_text(text)
        path.chmod(0o755)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('output', type=Path, nargs='?')
    parser.add_argument('--sync', action='store_true', help='refresh the checked-in script')
    parser.add_argument('--without-kubo', action='store_true', help='hide the Kubo option for older app images')
    args = parser.parse_args()
    if args.sync and args.output is None and not args.without_kubo:
        SOURCE.write_text(render_linux())
    elif not args.sync and args.output is not None:
        write_installers(args.output, without_kubo=args.without_kubo)
    else:
        parser.error('specify either --sync or an output directory')
