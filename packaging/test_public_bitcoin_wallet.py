import json
import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


@unittest.skipUnless(shutil.which('jq') and shutil.which('bash'), 'requires Bash and jq')
class PublicBitcoinWalletTest(unittest.TestCase):
    def test_requires_both_linux_architectures_on_the_versioned_public_image(self):
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp)
            curl = directory / 'curl'
            curl.write_text('''#!/usr/bin/env python3
import os, sys
if 'https://auth.docker.io/token' in sys.argv:
    assert 'scope=repository:mintlayer/bdk-wallet:pull' in sys.argv
    print('{"token":"anonymous-fixture"}')
else:
    assert sys.argv[-1] == 'https://registry-1.docker.io/v2/mintlayer/bdk-wallet/manifests/1.0.0-rc7'
    assert 'Authorization: Bearer anonymous-fixture' in sys.argv
    print(os.environ['FIXTURE_MANIFEST'])
''')
            curl.chmod(0o755)
            for arches, expected in ((['amd64', 'arm64'], True), (['amd64'], False), (['arm64'], False)):
                with self.subTest(arches=arches):
                    manifest = {'manifests': [{'platform': {'os': 'linux', 'architecture': arch}} for arch in arches]}
                    env = {**os.environ, 'PATH': f'{directory}{os.pathsep}{os.environ["PATH"]}',
                           'FIXTURE_MANIFEST': json.dumps(manifest)}
                    cmd = ['bash', ROOT / 'packaging/verify_public_bitcoin_wallet.sh']
                    result = subprocess.run([*cmd, '1.0.0-rc7'], env=env, capture_output=True, timeout=8)
                    self.assertEqual(result.returncode == 0, expected, result.stderr)
                    rejected = subprocess.run([*cmd, 'latest'], env=env, capture_output=True, timeout=8)
                    self.assertNotEqual(rejected.returncode, 0)
