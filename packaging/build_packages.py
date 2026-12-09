#!/usr/bin/env python3
"""Build release packages from the same installers used by the website."""

from pathlib import Path
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import zipfile

from render_installer import REGISTRY, render_linux, render_windows, with_linux_release_images, with_public_bitcoin_wallet

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
DOCKERHUB_IMAGES = ('web-gui', 'node-daemon', 'wallet-rpc-daemon',
                    'api-blockchain-scanner-daemon', 'api-web-server')
SIDECAR_IMAGES = ('bdk-wallet', 'btc-explorer')
IMAGES = DOCKERHUB_IMAGES + SIDECAR_IMAGES


def validate_version(version):
    if not re.fullmatch(r'(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}(?:-[0-9a-zA-Z]+(?:\.[0-9a-zA-Z]+)*)?', version, re.ASCII):
        raise ValueError('Expected a plain release version such as 1.0.0 or 1.0.0-rc3')


def stage(path, version, *, pin_release=False):
    validate_version(version)
    if pin_release:
        workflow = (ROOT / '.github/workflows/mintlayer-daemons.yml').read_text()
        core_ref = re.search(r'^  ML_CORE_REF: v([0-9]+\.[0-9]+\.[0-9]+)$', workflow, re.MULTILINE)
        if not core_ref:
            raise ValueError('Tagged packages need a versioned Mintlayer Core build')
    for name in ('linux.sh', 'windows.ps1'):
        text = render_linux() if name == 'linux.sh' else render_windows(kubo_available=pin_release)
        for image in DOCKERHUB_IMAGES:
            expected = f'mintlayer/{image}:latest'
            if text.count(expected) != 1:
                raise ValueError(f'{name}: expected exactly one image default for {image}: {expected}')
        for image in SIDECAR_IMAGES:
            expected = f'{REGISTRY}/{image}:latest'
            if text.count(expected) != 1:
                raise ValueError(f'{name}: expected exactly one image default for {image}: {expected}')
        if pin_release:
            text = with_linux_release_images(text, version, core_ref[1])
            text = with_public_bitcoin_wallet(text, version)
        if name.endswith('.ps1'):
            # Windows PowerShell 5.1 needs a BOM to recognise UTF-8 source.
            (path / name).write_text(text, encoding='utf-8-sig', newline='\r\n')
        else:
            (path / name).write_text(text, encoding='utf-8')
    for name in ('mintlayer-nexus', 'mintlayer-nexus.cmd', 'setup.ps1', 'README.txt'):
        shutil.copyfile(HERE / name, path / name)
    (path / 'VERSION').write_text(f'{version}\n', encoding='ascii')
    (path / 'mintlayer-nexus').chmod(0o755)


def build(output, version):
    validate_version(version)
    output.mkdir(parents=True, exist_ok=True)
    if any(output.iterdir()):
        raise ValueError(f'Package output directory must be empty: {output}')
    with tempfile.TemporaryDirectory(prefix='nexus-package-') as temp:
        path = Path(temp)
        tagged = os.environ.get('GITHUB_REF') == f'refs/tags/v{version}'
        stage(path, version, pin_release=tagged)
        # Use the ZIP on published pre-releases, and test the desktop
        # installers on branches. MSI in particular drops SemVer's RC suffix.
        prerelease_tag = '-' in version and tagged
        packagers = ('deb', 'rpm', 'archlinux') if prerelease_tag else ('deb', 'rpm', 'archlinux', 'msi')
        for packager in packagers:
            config = 'nfpm-windows.yaml' if packager == 'msi' else 'nfpm.yaml'
            target = output / f'mintlayer-nexus-{version}-x64.msi' if packager == 'msi' else output
            # Arch expects 1.0.0rc3 to sort before 1.0.0. Pass it as the
            # complete version since nFPM omits a separate prerelease in PKGINFO.
            package_version = version.replace('-', '', 1) if packager == 'archlinux' else version
            env = {**os.environ, 'NEXUS_VERSION': package_version, 'NEXUS_STAGE': str(path)}
            subprocess.run(['nfpm', 'package', '--config', str(HERE / config),
                            '--packager', packager, '--target', str(target)], env=env, check=True)
        if not prerelease_tag:
            subprocess.run(['makensis', '-V2', f'-DNEXUS_VERSION={version}',
                            f'-DNEXUS_FILE_VERSION={version.split("-", 1)[0]}',
                            f'-DNEXUS_PAYLOAD={path}', f'-DNEXUS_OUTPUT={output}',
                            str(HERE / 'windows-setup.nsi')], check=True)
        with tarfile.open(output / f'mintlayer-nexus-{version}-linux.tar.gz', 'w:gz') as archive:
            for name in ('mintlayer-nexus', 'linux.sh', 'VERSION', 'README.txt'):
                archive.add(path / name, arcname=f'mintlayer-nexus-{version}/{name}')
        with zipfile.ZipFile(output / f'mintlayer-nexus-{version}-windows.zip', 'w', zipfile.ZIP_DEFLATED) as archive:
            for name in ('mintlayer-nexus.cmd', 'setup.ps1', 'windows.ps1', 'VERSION', 'README.txt'):
                archive.write(path / name, arcname=f'mintlayer-nexus-{version}/{name}')
    with (output / 'SHA256SUMS').open('x', encoding='ascii') as manifest:
        for artifact in sorted(output.iterdir()):
            if artifact.name != 'SHA256SUMS':
                manifest.write(f'{hashlib.sha256(artifact.read_bytes()).hexdigest()}  {artifact.name}\n')


if __name__ == '__main__':
    if len(sys.argv) != 2:
        sys.exit('Usage: python3 packaging/build_packages.py <output-directory>')
    version = json.loads((ROOT / 'app' / 'package.json').read_text())['version']
    tag = os.environ.get('GITHUB_REF', '')
    if tag.startswith('refs/tags/') and tag != f'refs/tags/v{version}':
        sys.exit(f'Tag {tag} does not match app version {version}')
    if tag == 'refs/tags/v1.0.0' and not re.search(
        r'^  ML_CORE_REF: v1\.5\.0$', (ROOT / '.github/workflows/mintlayer-daemons.yml').read_text(), re.MULTILINE
    ):
        sys.exit('Nexus v1.0.0 packages require Mintlayer Core v1.5.0')
    build(Path(sys.argv[1]).resolve(), version)
