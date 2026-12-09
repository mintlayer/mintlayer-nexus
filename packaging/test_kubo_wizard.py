from contextlib import closing
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import tempfile
import unittest

from render_installer import linux_release_images, write_installers


class KuboWizardTest(unittest.TestCase):
    def test_web_preview_requires_consent_and_saves_a_consistent_image_set(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            write_installers(root / 'download', kubo_preview_tag='v1.0.0-rc5', kubo_core_version='1.4.1')
            fixtures = {
                'uname': 'printf "%s\\n" Darwin',
                'qrencode': 'cat >/dev/null',
                'curl': 'exit 91',
                'docker': '''case "$*" in
  "info"|"compose version"|"run --rm -v "*) exit 0 ;;
  "run --rm -i "*)
    python3 -c 'import sqlite3, sys; sqlite3.connect("mintlayer-data/prefs/mintlayer_prefs.sqlite").executescript(sys.stdin.read())'
    exit $? ;;
  "compose --env-file .env -f docker-compose.yml --profile kubo "*)
    [ -z "${ML_WEB_GUI_IMAGE+x}${COMPOSE_PROJECT_NAME+x}${COMPOSE_FILE+x}" ] || exit 92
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
                       ML_WEB_GUI_IMAGE='ignored-for-preview', COMPOSE_PROJECT_NAME='not-this-project',
                       COMPOSE_FILE='not-this-file')
            env.pop('ML_PACKAGED_INSTALL', None)
            for folder, selection, expected_provider in (
                ('accept', ['3', 'y'], 'kubo'),
                ('decline', ['3', 'n'], None),
                ('filebase', ['1', 'synthetic-token'], 'filebase'),
            ):
                with self.subTest(folder=folder):
                    answers = [folder, '2', 'y', 'synthetic-test-password', 'synthetic-test-password',
                               'y', 'n', 'n', 'n', 'y', *selection, 'n', 'y', 'y' if folder == 'accept' else 'n']
                    result = subprocess.run(['bash', root / 'download/mac.sh'], cwd=root, env=env,
                                            input='\n'.join(answers) + '\n', capture_output=True, text=True, timeout=20)
                    self.assertEqual(result.returncode, 0, result.stderr)
                    output = re.sub(r'\x1b\[[0-9;]*m', '', result.stdout)
                    option = '3) Local Kubo (self-hosted; Nexus v1.0.0-rc5 prerelease)'
                    self.assertTrue(option in output, 'The wizard did not show Kubo as option 3')
                    stack = root / folder
                    settings = (stack / '.env').read_text()
                    with closing(sqlite3.connect(stack / 'mintlayer-data/prefs/mintlayer_prefs.sqlite')) as prefs:
                        provider = prefs.execute("select value from prefs where key='ipfs.provider'").fetchone()
                    if expected_provider:
                        self.assertEqual(provider, (f'"{expected_provider}"',))
                    else:
                        self.assertIsNone(provider)
                    if folder == 'accept':
                        self.assertIn('NEXUS_KUBO_ENABLED=true\n', settings)
                        self.assertIn('COMPOSE_PROFILES=kubo\n', settings)
                        for variable, image in linux_release_images('1.0.0-rc5', '1.4.1').items():
                            self.assertIn(f'{variable}={image}\n', settings)
                        self.assertRegex((stack / 'docker-compose.yml').read_text(), r'^name: nexus-[a-f0-9]{32}\n')
                        self.assertIn('--profile kubo up -d', calls.read_text())
                        calls.unlink()
                    else:
                        self.assertIn('NEXUS_KUBO_ENABLED=false\n', settings)
                        self.assertNotIn('ML_WEB_GUI_IMAGE=', settings)
                        self.assertNotIn('ML_NODE_DAEMON_IMAGE=', settings)
                        self.assertFalse(calls.exists())
