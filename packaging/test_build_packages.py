import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from build_packages import DOCKERHUB_IMAGES, REGISTRY, SIDECAR_IMAGES, build, stage, validate_version


class PackageStagingTests(unittest.TestCase):
    def test_version_must_be_a_release_or_prerelease(self):
        for version in ('1.0.0', '1.0.0-rc3'):
            with self.subTest(version=version):
                validate_version(version)
        for version in ('latest', 'v1.0.0', '1.0', '1.0.0\n', '../1.0.0'):
            with self.subTest(version=version), self.assertRaises(ValueError):
                validate_version(version)

    def test_tagged_rc_builds_linux_server_packages_only(self):
        version = '1.0.0-rc7'
        with tempfile.TemporaryDirectory() as temp:
            output = Path(temp)
            packagers_called = []

            def run(args, **kwargs):
                self.assertEqual(args[0], 'nfpm', 'legacy makensis/Windows Docker wrapper must not be invoked')
                pkg = args[args.index('--packager') + 1]
                packagers_called.append(pkg)
                (output / f'mintlayer-nexus-fixture.{pkg}').write_bytes(b'linux-package-fixture')

            with patch.dict(os.environ, GITHUB_REF=f'refs/tags/v{version}'), patch('build_packages.subprocess.run', side_effect=run):
                build(output, version)
            self.assertEqual(packagers_called, ['deb', 'rpm', 'archlinux'])
            self.assertTrue((output / f'mintlayer-nexus-{version}-linux.tar.gz').is_file())
            self.assertFalse((output / f'mintlayer-nexus-{version}-windows.zip').exists())
            self.assertFalse((output / 'mintlayer-nexus-windows-x64-setup.exe').exists())
            self.assertRegex((output / 'SHA256SUMS').read_text(), rf'(?m)^[a-f0-9]{{64}}  mintlayer-nexus-{re.escape(version)}-linux\.tar\.gz$')

    def test_branch_packages_keep_unreleased_images_available(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp)
            stage(path, '1.0.0')
            for name in ('linux.sh', 'windows.ps1'):
                with self.subTest(name=name):
                    installer = (path / name).read_text(encoding='utf-8-sig')
                    for image in DOCKERHUB_IMAGES:
                        self.assertIn(f'mintlayer/{image}:latest', installer)
                    for image in SIDECAR_IMAGES:
                        self.assertIn(f'{REGISTRY}/{image}:latest', installer)
            self.assertFalse((path / '.env').exists())
            self.assertTrue((path / 'windows.ps1').read_bytes().startswith(b'\xef\xbb\xbf#Requires'))

    def test_tagged_packages_use_the_matching_release_images(self):
        expected_core = json.loads((Path(__file__).resolve().parents[1] / 'versions.json').read_text())['mintlayerCore'].lstrip('v')
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp)
            stage(path, '1.0.0-rc5', pin_release=True)
            for name in ('linux.sh', 'windows.ps1'):
                with self.subTest(name=name):
                    source = (path / name).read_text(encoding='utf-8-sig')
                    self.assertIn('mintlayer/web-gui:1.0.0-rc5', source)
                    self.assertNotIn('mintlayer/web-gui:latest', source)
                    for image in DOCKERHUB_IMAGES[1:] + ('wallet-cli',):
                        self.assertIn(f'mintlayer/{image}:{expected_core}', source)
                        self.assertNotIn(f'mintlayer/{image}:latest', source)
                    self.assertIn(f'{REGISTRY}/btc-explorer:latest', source)
                    self.assertIn('mintlayer/bdk-wallet:1.0.0-rc5', source)
                    self.assertNotIn(f'{REGISTRY}/bdk-wallet:latest', source)
            self.assertIn('  KUBO_SETUP_AVAILABLE=yes #', (path / 'linux.sh').read_text())
            self.assertIn('$KuboSetupAvailable = $true #', (path / 'windows.ps1').read_text(encoding='utf-8-sig'))

    def test_portable_linux_reports_version_without_docker(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp)
            stage(path, '1.0.0-rc3')
            result = subprocess.run(['bash', str(path / 'mintlayer-nexus'), '--version'],
                                    check=True, capture_output=True, text=True, cwd=path)
            self.assertEqual(result.stdout.strip(), 'Mintlayer Nexus 1.0.0-rc3')
            self.assertEqual(result.stderr, '')

    @unittest.skipIf(os.geteuid() == 0, 'Packaged setup must run as an unprivileged user')
    def test_packaged_setup_refuses_to_touch_an_existing_stack(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp)
            stage(path, '1.0.0')
            stack = path / 'existing-stack'
            stack.mkdir()
            (stack / '.env').write_text('disposable-test-marker\n')
            (path / 'docker').write_text('''#!/bin/sh
[ "$1" = --host ] && [ "$2" = unix:///test/docker.sock ] || exit 1
shift 2
case "$*" in
"compose version") exit 0;;
"info --format {{.OSType}}") echo linux; exit 0;;
"info --format {{json .SecurityOptions}}") echo '[]'; exit 0;;
esac
exit 1
''')
            (path / 'docker').chmod(0o755)
            result = subprocess.run([str(path / 'mintlayer-nexus'), 'setup'], capture_output=True,
                                    text=True, env={**os.environ, 'PATH': f'{path}:{os.environ["PATH"]}',
                                                    'DOCKER_HOST': 'unix:///test/docker.sock', 'DOCKER_CONTEXT': '',
                                                    'ML_NONINTERACTIVE': '1', 'INSTALL_DIR': str(stack)})
            self.assertEqual(result.returncode, 1)
            self.assertIn('requires a new directory', result.stdout + result.stderr)
            self.assertEqual(list(stack.iterdir()), [stack / '.env'])
            self.assertEqual((stack / '.env').read_text(), 'disposable-test-marker\n')

    @unittest.skipIf(os.geteuid() == 0, 'Packaged setup must run as an unprivileged user')
    def test_cancel_then_install_same_basename_deployments(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp)
            stage(path, '1.0.0')
            for name, contents in {
                'clear': 'exit 0\n',
                'qrencode': 'cat >/dev/null\n',
                'sudo': 'exit 91\n',
                'ufw': 'exit 91\n',
                'xdg-open': 'exit 91\n',
                'curl': 'exit 91\n',
                'docker': '''[ "$1" = --host ] && [ "$2" = unix:///test/docker.sock ] || exit 91
[ -z "${DOCKER_HOST+x}${DOCKER_CONTEXT+x}" ] || exit 92
shift 2
case "$*" in
"info --format {{json .SecurityOptions}}") printf '%s\\n' "${MOCK_SECURITY_OPTIONS:-[]}"; exit 0;;
"info "*) echo linux; exit 0;;
"compose version"|"ps "*|"network ls "*) exit 0;;
"volume ls --quiet") if [ -n "${MOCK_RESERVED_VOLUME:-}" ]; then echo "$MOCK_RESERVED_VOLUME"; fi; exit 0;;
"volume ls "*) if [ -f "${MOCK_RESOURCE_MARKER:-}" ]; then echo fixture-volume; fi; exit 0;;
"run --rm -i "*)
  cat >/dev/null
  for last; do :; done
  case "$last" in .nexus-seed-*) printf 'fixture' > "mintlayer-data/prefs/$last";; *) exit 94;; esac
  if [ "${MOCK_SEED_CONFLICT:-0}" = 1 ]; then
    printf 'preexisting-fixture' > mintlayer-data/prefs/mintlayer_prefs.sqlite
  fi
  exit 0;;
"run --rm -v "*) exit 0;;
"compose "*)
  [ -z "${NETWORK+x}${ML_WEB_GUI_IMAGE+x}${COMPOSE_FILE+x}" ] || exit 93
  if [ -n "${MOCK_RESOURCE_MARKER:-}" ]; then
    for arg; do if [ "$arg" = pull ]; then touch "$MOCK_RESOURCE_MARKER"; fi; done
  fi
  printf '%s\\n' "$@" >> "$DOCKER_ARGS"; exit 0;;
esac
exit 1
''',
            }.items():
                fixture = path / name
                fixture.write_text('#!/bin/sh\n' + contents)
                fixture.chmod(0o755)
            args_file = path / 'docker-args'
            env = {**os.environ, 'PATH': f'{path}:{os.environ["PATH"]}', 'HOME': str(path),
                   'ML_NONINTERACTIVE': '0', 'NONINTERACTIVE': '0', 'DOCKER_ARGS': str(args_file),
                   'DOCKER_HOST': 'unix:///test/docker.sock', 'DOCKER_CONTEXT': '', 'NETWORK': 'mainnet',
                   'ML_WEB_GUI_IMAGE': 'synthetic-override', 'COMPOSE_FILE': 'not-the-saved-deployment.yml'}

            def run(directory, proceed, start='y', tailscale='n', kubo=False, **overrides):
                ipfs = ['y', '3', 'y'] if kubo else ['n']
                access = '3' if tailscale == 'y' else '1'
                answers = [directory, '2', 'y', 'synthetic-test-password', 'synthetic-test-password',
                           'y', access, 'n', *ipfs, 'n', 'n', proceed, start, 'n']
                return subprocess.run(
                    [str(path / 'mintlayer-nexus'), 'setup'], input='\n'.join(answers) + '\n',
                    cwd=path, env={**env, **overrides}, capture_output=True, text=True, timeout=20)

            blocked = run('remote/nexus', 'y', DOCKER_HOST='tcp://127.0.0.1:2375')
            self.assertNotEqual(blocked.returncode, 0)
            self.assertIn('needs a local Docker Unix socket', blocked.stderr)
            self.assertFalse((path / 'remote').exists())
            rootless = run('rootless/nexus', 'y', MOCK_SECURITY_OPTIONS='["name=rootless"]')
            self.assertNotEqual(rootless.returncode, 0)
            self.assertIn('requires rootful Docker', rootless.stderr)
            self.assertFalse((path / 'rootless').exists())
            unsupported = path / 'not:a:bind:source'
            unsupported.mkdir()
            (path / 'alias').symlink_to(unsupported, target_is_directory=True)
            invalid = run('alias/nexus', 'y')
            self.assertNotEqual(invalid.returncode, 0)
            self.assertIn('The physical install path', invalid.stderr)
            self.assertFalse(list(unsupported.iterdir()))
            shared = path / 'shared'
            shared.mkdir()
            shared.chmod(0o777)
            unsafe = run('shared/nexus', 'y')
            self.assertNotEqual(unsafe.returncode, 0)
            self.assertIn('controlled by you or root', unsafe.stderr)
            self.assertFalse(list(shared.iterdir()))

            cancelled = run('first/nexus', 'n')
            self.assertEqual(cancelled.returncode, 0)
            self.assertIn('Setup cancelled', cancelled.stdout)
            self.assertFalse((path / 'first').exists(), 'cancel created a deployment path')
            self.assertFalse(args_file.exists(), 'cancel contacted Compose to start a stack')

            blocked_seed = run('blocked-seed/nexus', 'y', MOCK_SEED_CONFLICT='1')
            self.assertNotEqual(blocked_seed.returncode, 0)
            blocked_stack = path / 'blocked-seed/nexus'
            self.assertFalse((blocked_stack / '.nexus-ready').exists())
            self.assertEqual((blocked_stack / 'mintlayer-data/prefs/mintlayer_prefs.sqlite').read_text(), 'preexisting-fixture')

            kubo = run('kubo/nexus', 'y', start='n', kubo=True)
            self.assertEqual(kubo.returncode, 0, kubo.stderr)
            kubo_stack = path / 'kubo/nexus'
            self.assertIn('COMPOSE_PROFILES=kubo\n', (kubo_stack / '.env').read_text())
            self.assertIn('NEXUS_KUBO_ENABLED=true\n', (kubo_stack / '.env').read_text())
            self.assertFalse(args_file.exists())

            identities = []
            for folder in ('first/nexus', 'second/nexus'):
                deferred = folder.startswith('second/')
                done = run(folder, 'y', start='n' if deferred else 'y', tailscale='y' if deferred else 'n')
                self.assertEqual(done.returncode, 0, done.stderr)
                stack = path / folder
                self.assertEqual((stack / 'nexus-tailnet.sh').exists(), deferred)
                if deferred:
                    self.assertIn('COMPOSE_PROFILES=tailscale\n', (stack / '.env').read_text())
                    generated = json.loads((stack / 'tailscale/serve-config.json').read_text())
                    original = Path(__file__).resolve().parents[1] / 'tailscale/serve-config.json'
                    expected = json.loads(original.read_text())
                    self.assertEqual(generated, expected)
                    self.assertNotIn('AllowFunnel', generated)
                    # Tailscale substitutes the hostname and only reads this JSON after sign-in.
                    joined = (stack / 'tailscale/serve-config.json').read_text().replace('${TS_CERT_DOMAIN}', 'nexus.example.ts.net')
                    self.assertIn('nexus.example.ts.net:443', json.loads(joined)['Web'])
                    self.assertFalse(args_file.exists())
                    helper = ['bash', str(Path(folder) / 'nexus-start.sh')]
                    helper_env = {**env, 'DOCKER_HOST': 'tcp://127.0.0.1:2375', 'CDPATH': str(path / 'first')}
                    lock = stack / '.nexus-start-lock'
                    lock.mkdir()
                    locked = subprocess.run(helper, cwd=path, env=helper_env, capture_output=True, text=True, timeout=20)
                    self.assertNotEqual(locked.returncode, 0)
                    self.assertIn('already running or cannot be locked', locked.stderr)
                    lock.rmdir()
                    env_file = stack / '.env'
                    original = env_file.read_bytes()
                    env_file.write_text('')
                    incomplete = subprocess.run(helper, cwd=path, env=helper_env, capture_output=True, text=True, timeout=20)
                    self.assertNotEqual(incomplete.returncode, 0)
                    self.assertIn('deployment settings are missing', incomplete.stderr)
                    env_file.write_bytes(original + b'\nNETWORK: mainnet\n')
                    alternate = subprocess.run(helper, cwd=path, env=helper_env, capture_output=True, text=True, timeout=20)
                    self.assertNotEqual(alternate.returncode, 0)
                    self.assertIn('Unsupported syntax', alternate.stderr)
                    env_file.write_bytes(re.sub(rb'(?m)^ML_USER_ID=.*$', b'ML_USER_ID=234567', original))
                    mismatched = subprocess.run(helper, cwd=path, env=helper_env, capture_output=True, text=True, timeout=20)
                    self.assertNotEqual(mismatched.returncode, 0)
                    self.assertIn('does not match the deployment', mismatched.stderr)
                    env_file.write_bytes(original)
                    self.assertFalse(args_file.exists())
                    project_name = re.search(r'^name: (nexus-[a-f0-9]{32})$', (stack / 'docker-compose.yml').read_text(), re.M)[1]
                    collision = subprocess.run(helper, cwd=path,
                                               env={**helper_env, 'MOCK_RESERVED_VOLUME': f'{project_name}_caddy-data'},
                                               capture_output=True, text=True, timeout=20)
                    self.assertNotEqual(collision.returncode, 0)
                    self.assertIn('already has a reserved volume', collision.stderr)
                    wrong_engine = subprocess.run(helper, cwd=path, env={**helper_env, 'MOCK_SECURITY_OPTIONS': '["name=userns"]'},
                                                  capture_output=True, text=True, timeout=20)
                    self.assertNotEqual(wrong_engine.returncode, 0)
                    self.assertIn('requires rootful Docker', wrong_engine.stderr)
                    self.assertFalse(args_file.exists())
                    resource_marker = path / 'resource-during-pull'
                    occupied = subprocess.run(helper, cwd=path, env={**helper_env, 'MOCK_RESOURCE_MARKER': str(resource_marker)},
                                              capture_output=True, text=True, timeout=20)
                    self.assertNotEqual(occupied.returncode, 0)
                    self.assertIn('already has resources', occupied.stderr)
                    self.assertNotIn('up', args_file.read_text().splitlines())
                    self.assertFalse((stack / '.nexus-started').exists())
                    args_file.unlink()
                    resource_marker.unlink()
                    resume = subprocess.run(helper, cwd=path, env=helper_env, capture_output=True, text=True, timeout=20)
                    self.assertEqual(resume.returncode, 0, resume.stderr)
                    self.assertIn('Tailscale setup is paused.', resume.stdout)
                    self.assertIn(str(stack / '.nexus-access.py'), resume.stdout)
                    self.assertNotIn('Other useful commands', resume.stdout)
                    self.assertTrue((stack / '.nexus-started').is_file())
                    repeated = subprocess.run(helper, cwd=path, env=helper_env, capture_output=True, text=True, timeout=20)
                    self.assertNotEqual(repeated.returncode, 0)
                    self.assertIn('already completed first startup', repeated.stderr)
                compose = (stack / 'docker-compose.yml').read_text()
                name = re.search(r'^name: (nexus-[a-f0-9]{32})$', compose, flags=re.MULTILINE)
                self.assertIsNotNone(name, 'Compose file does not persist its deployment identity')
                self.assertIn('NETWORK=testnet\n', (stack / '.env').read_text())
                args = args_file.read_text().splitlines()
                for flag, expected in {
                    '--project-name': name[1], '--project-directory': str(stack),
                    '--file': str(stack / 'docker-compose.yml'), '--env-file': str(stack / '.env'),
                }.items():
                    self.assertIn(flag, args)
                    self.assertEqual(args[args.index(flag) + 1], expected)
                args_file.unlink()
                identities.append(name[1])
            self.assertNotEqual(*identities)


if __name__ == '__main__':
    unittest.main()
