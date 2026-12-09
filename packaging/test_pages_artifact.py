import json
import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
NAME = 'github-pages-1234-2'
ARTIFACT_ID = 6543


def artifact(name=NAME, artifact_id=ARTIFACT_ID, expired=False):
    return {'name': name, 'id': artifact_id, 'expired': expired, 'size_in_bytes': 123270}


@unittest.skipUnless(all(shutil.which(tool) for tool in ('jq', 'bash', 'timeout')), 'requires standard Pages runner tools')
class PagesArtifactVisibilityTest(unittest.TestCase):
    def run_wait(self, responses):
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp)
            (directory / 'gh').write_text('''#!/usr/bin/env python3
import json, os, pathlib, sys
assert sys.argv[1:] == ['api', '--method', 'GET',
    'repos/mintlayer/mintlayer-nexus/actions/runs/1234/artifacts',
    '-f', 'name=' + os.environ['PAGES_ARTIFACT_NAME']]
count = pathlib.Path(os.environ['CALLS'])
n = int(count.read_text()) if count.is_file() else 0
responses = json.loads(os.environ['RESPONSES'])
count.write_text(str(n + 1))
response = responses[min(n, len(responses) - 1)]
if response is None:
    sys.exit(1)
print(json.dumps({'artifacts': response}))
''')
            (directory / 'sleep').write_text('#!/bin/sh\nexit 0\n')
            for name in ('gh', 'sleep'):
                (directory / name).chmod(0o755)
            counter = directory / 'calls'
            env = {**os.environ, 'PATH': f'{directory}{os.pathsep}{os.environ["PATH"]}',
                   'GITHUB_REPOSITORY': 'mintlayer/mintlayer-nexus', 'GITHUB_RUN_ID': '1234',
                   'PAGES_ARTIFACT_NAME': NAME, 'PAGES_ARTIFACT_ID': str(ARTIFACT_ID),
                   'RESPONSES': json.dumps(responses), 'CALLS': str(counter)}
            result = subprocess.run(['bash', ROOT / 'packaging/wait_for_pages_artifact.sh'],
                                    env=env, capture_output=True, text=True, timeout=15)
            return result, int(counter.read_text()) if counter.exists() else 0

    def test_waits_for_exact_artifact_even_if_api_is_briefly_unavailable(self):
        result, calls = self.run_wait([[artifact(name='github-pages-1234-1')], None, [artifact()]])
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(calls, 3)
        self.assertIn(str(ARTIFACT_ID), result.stdout)

    def test_refuses_duplicate_name_without_publishing(self):
        result, calls = self.run_wait([[artifact(), artifact(artifact_id=ARTIFACT_ID + 1)]])
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Multiple', result.stderr)
        self.assertEqual(calls, 1)

    def test_retries_are_bounded_and_never_accept_an_expired_or_wrong_artifact(self):
        for missing in ([], [artifact(expired=True)], [artifact(artifact_id=1)]):
            with self.subTest(missing=missing):
                result, calls = self.run_wait([missing])
                self.assertNotEqual(result.returncode, 0)
                self.assertIn('did not become visible', result.stderr)
                self.assertEqual(calls, 5)
