import subprocess
import tempfile
import unittest
from pathlib import Path

from render_installer import render_linux, write_installers

ROOT = Path(__file__).resolve().parents[1]


class RenderInstallerTest(unittest.TestCase):
    def test_installer_source_matches_canonical_compose_blocks(self):
        source = (ROOT / 'deploy/linux.sh').read_text()
        self.assertEqual(render_linux(), source)
        self.assertIn('  # BEGIN installer:postgres\n  postgres:', source)
        self.assertIn('- "127.0.0.1:4321:4321"', source)

    def test_download_aliases_are_standalone_and_identical(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp)
            write_installers(path)
            self.assertEqual((path / 'linux.sh').read_bytes(), (path / 'mac.sh').read_bytes())
            for script in path.iterdir():
                self.assertTrue(script.stat().st_mode & 0o100)
                subprocess.run(['bash', '-n', script], check=True)

    def test_can_hide_kubo_for_older_default_images(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp)
            write_installers(path, without_kubo=True)
            source = (path / 'linux.sh').read_text()
            self.assertIn('  KUBO_SETUP_AVAILABLE=no #', source)
            self.assertNotIn('  KUBO_SETUP_AVAILABLE=yes #', source)
            self.assertEqual((path / 'mac.sh').read_text(), source)

    def test_compose_fragments_are_required_once(self):
        for key in ('postgres', 'unknown'):
            with self.subTest(key=key), self.assertRaisesRegex(ValueError, key):
                render_linux(f'# BEGIN installer:{key}\n# END installer:{key}\n' * 2)
