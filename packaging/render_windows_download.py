"""Expose the native Windows Tauri desktop installer once GitHub serves the exact approved candidate."""

import hashlib
from http.client import HTTPException
import os
from pathlib import Path
import re
import sys
from urllib.request import urlopen

TEMPLATE = Path(__file__).resolve().parents[1] / 'deploy/windows-download-verified.html'
BASE = 'https://github.com/mintlayer/mintlayer-nexus/releases/download'
PLACEHOLDER = re.compile(r'^ *<!-- BEGIN windows-download -->\n.*?^ *<!-- END windows-download -->\n', re.M | re.S)
CONFIG = re.compile(r'(v(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){2}(?:-rc[1-9][0-9]*)?) ([a-f0-9]{64})')
MAX_ASSET_BYTES = 512 * 1024**2


def exe_filename(version):
    return f'Mintlayer-Nexus-{version}-windows-x64-setup.exe'


def zip_filename(version):
    return f'Mintlayer-Nexus-{version}-windows-x64-portable.zip'


def read_manifest(base, download):
    with download(f'{base}/SHA256SUMS', timeout=20) as body:
        content = body.read(65_537)
    if len(content) > 65_536:
        raise ValueError('Release manifest is too large')
    return content.decode('ascii').splitlines()


def expected_sha(lines, name):
    matches = [line.split('  ', 1)[0] for line in lines if line.endswith('  ' + name)]
    if len(matches) != 1 or not re.fullmatch(r'[a-f0-9]{64}', matches[0]):
        raise ValueError(f'Expected one valid SHA-256 for {name}')
    return matches[0]


def verify_asset(base, filename, expected, magic, download):
    digest = hashlib.sha256()
    with download(f'{base}/{filename}', timeout=20) as body:
        prefix = body.read(len(magic))
        if prefix != magic:
            raise ValueError(f'{filename} is not the expected file format')
        digest.update(prefix)
        size = len(prefix)
        while chunk := body.read(256 * 1024):
            size += len(chunk)
            if size > MAX_ASSET_BYTES:
                raise ValueError(f'{filename} exceeds the download size limit')
            digest.update(chunk)
    if digest.hexdigest() != expected:
        raise ValueError(f'Public bytes do not match SHA-256 for {filename}')


def render(path, config, *, download=urlopen):
    if not config:
        return
    match = CONFIG.fullmatch(config)
    if not match:
        raise ValueError('Expected a release tag and the SHA-256 of the approved EXE')
    tag, approved_sha = match.groups()
    version = tag[1:]
    base = f'{BASE}/{tag}'
    exe_name = exe_filename(version)
    zip_name = zip_filename(version)
    source = path.read_text(encoding='utf-8')
    fragment = TEMPLATE.read_text(encoding='utf-8').format(
        base=base, tag=tag, version=version, channel=' · Prerelease' if '-rc' in tag else '',
    )
    updated, count = PLACEHOLDER.subn(lambda _match: fragment, source)
    if count != 1:
        raise ValueError('Expected exactly one Windows download section')
    lines = read_manifest(base, download)
    if expected_sha(lines, exe_name) != approved_sha:
        raise ValueError('Release manifest does not match the approved Windows EXE')
    zip_sha = expected_sha(lines, zip_name)
    verify_asset(base, exe_name, approved_sha, b'MZ', download)
    verify_asset(base, zip_name, zip_sha, b'PK\x03\x04', download)
    path.write_text(updated, encoding='utf-8')


if __name__ == '__main__':
    try:
        render(Path(sys.argv[1]), os.environ.get('NEXUS_PAGES_WINDOWS_EXE', ''))
    except (ValueError, OSError, HTTPException) as exc:
        print(f'::warning::Windows EXE verification failed; keeping the unverified fallback. {exc}')
