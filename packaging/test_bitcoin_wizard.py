import os
import subprocess
import tempfile
import unittest
from pathlib import Path

from render_installer import write_installers


class BitcoinWizardTest(unittest.TestCase):
    def test_fresh_download_defaults_to_pruned_bitcoin_but_allows_full_or_off(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            write_installers(root / 'download', bitcoin_tag='1.0.0-rc7')
            fixtures = {
                'uname': 'printf "%s\\n" Darwin',
                'qrencode': 'cat >/dev/null',
                'curl': 'exit 91',
                'docker': '''case "$*" in
  "info"|"compose version"|"run --rm -v "*) exit 0 ;;
  "context inspect "*) printf 'unix:///run/docker.sock\\n'; exit 0 ;;
  "run --rm -i "*)
    python3 -c 'import sqlite3, sys; sqlite3.connect("mintlayer-data/prefs/mintlayer_prefs.sqlite").executescript(sys.stdin.read())'
    exit $? ;;
  "--host unix:///run/docker.sock compose --env-file .env -f docker-compose.yml --profile bitcoin "*)
    [ -z "${BITCOIN_PRUNE+x}${COMPOSE_PROJECT_NAME+x}${COMPOSE_FILE+x}${BDK_WALLET_IMAGE+x}" ] || exit 92
    printf '%s\\n' "$*" >> "$FIXTURE_DOCKER_CALLS"; exit 0 ;;
esac
exit 91''',
            }
            for name, program in fixtures.items():
                command = root / name
                command.write_text('#!/bin/sh\n' + program + '\n')
                command.chmod(0o755)

            calls = root / 'docker.calls'
            env = dict(os.environ, PATH=f'{root}:{os.environ["PATH"]}', HOME=str(root),
                       ML_NONINTERACTIVE='0', NONINTERACTIVE='0', FIXTURE_DOCKER_CALLS=str(calls),
                       BITCOIN_PRUNE='999', COMPOSE_PROJECT_NAME='not-this-project',
                       COMPOSE_FILE='not-this-file', BDK_WALLET_IMAGE='ignored-for-preview')
            for key in ('ML_PACKAGED_INSTALL', 'DOCKER_HOST', 'DOCKER_CONTEXT'):
                env.pop(key, None)
            for folder, choice, mode, start in (
                ('default', ['', ''], ('550', '0'), 'y'),
                ('full', ['y', 'n'], ('0', '1'), 'n'),
                ('decline', ['n'], None, 'n'),
            ):
                with self.subTest(folder=folder):
                    answers = [folder, '2', 'y', 'synthetic-test-password', 'synthetic-test-password',
                               'y', '1', 'n', 'n', 'n', *choice, 'y', start]
                    result = subprocess.run(['bash', root / 'download/mac.sh'], cwd=root, env=env,
                                            input='\n'.join(answers) + '\n', capture_output=True, text=True, timeout=20)
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertIn('Enable Bitcoin Core + BTC wallet?', result.stdout)
                    stack = root / folder
                    settings = dict(line.split('=', 1) for line in (stack / '.env').read_text().splitlines()
                                    if '=' in line and not line.startswith('#'))
                    self.assertEqual(settings['BITCOIN_NETWORK'], 'testnet')
                    self.assertEqual(settings['BITCOIN_CORE_CHAIN'], 'test')
                    self.assertEqual(settings['BITCOIN_ENABLED'], 'true' if mode else 'false')
                    self.assertEqual(settings['COMPOSE_PROFILES'], 'bitcoin' if mode else '')
                    self.assertEqual((stack / 'bitcoin-wallet-data').is_dir(), bool(mode))
                    if mode:
                        self.assertEqual((settings['BITCOIN_PRUNE'], settings['BITCOIN_TXINDEX']), mode)
                        self.assertRegex(settings['BITCOIN_RPC_PASSWORD'], r'^[A-Za-z0-9]{32}$')
                        self.assertRegex(settings['BITCOIN_WALLET_HTTP_PASSWORD'], r'^[A-Za-z0-9]{32}$')
                        self.assertRegex((stack / 'docker-compose.yml').read_text(), r'^name: nexus-[a-f0-9]{32}\n')
                    if start == 'y':
                        self.assertIn('--profile bitcoin up -d', calls.read_text())
                        calls.unlink()
                    else:
                        self.assertFalse(calls.exists())
