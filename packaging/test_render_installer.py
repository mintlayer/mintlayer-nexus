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
            for script in (path / 'linux.sh', path / 'mac.sh'):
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

    def test_web_preview_offers_kubo_without_changing_stable_defaults(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp)
            write_installers(path, kubo_preview_tag='v1.0.0-rc5', kubo_core_version='1.4.1')
            source = (path / 'linux.sh').read_text()
            self.assertIn("KUBO_PREVIEW_TAG='v1.0.0-rc5'", source)
            self.assertIn('ML_WEB_GUI_IMAGE=mintlayer/web-gui:1.0.0-rc5', source)
            self.assertIn('ML_NODE_DAEMON_IMAGE=mintlayer/node-daemon:1.4.1', source)
            self.assertIn('image: "${ML_WEB_GUI_IMAGE:-mintlayer/web-gui:latest}"', source)
            self.assertIn('  KUBO_SETUP_AVAILABLE=yes #', source)
            self.assertEqual((path / 'mac.sh').read_text(), source)

    def test_windows_standalone_shares_optional_services_and_kubo_preview(self):
        from render_installer import fragments, render_windows
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp)
            write_installers(path, kubo_preview_tag='v1.0.0-rc6', kubo_core_version='1.4.1')
            raw = (path / 'windows.ps1').read_bytes()
            self.assertTrue(raw.startswith(b'\xef\xbb\xbf'))
            self.assertNotIn(b'\n', raw.replace(b'\r\n', b''))
            windows = raw.decode('utf-8-sig').replace('\r\n', '\n')
            options = fragments(windows)
            linux = fragments(render_linux())
            for key in ('tailscale', 'tailscale-health', 'tailscale-serve', 'kubo', 'lan-caddy'):
                self.assertEqual(options[key], linux[key])
            self.assertNotIn('watchtower', options)
            self.assertIn("$KuboPreviewTag = 'v1.0.0-rc6'", windows)
            self.assertIn('ML_WEB_GUI_IMAGE=mintlayer/web-gui:1.0.0-rc6', windows)
            self.assertIn('ML_NODE_DAEMON_IMAGE=mintlayer/node-daemon:1.4.1', windows)
            self.assertIn("$KuboSetupAvailable = $false", render_windows())

    def test_bitcoin_prompt_requires_a_versioned_public_wallet_image(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp)
            write_installers(path)
            self.assertIn("BITCOIN_SETUP_AVAILABLE=no #", (path / 'linux.sh').read_text())
            self.assertIn('$BitcoinSetupAvailable = $false #', (path / 'windows.ps1').read_text(encoding='utf-8-sig'))
            write_installers(path, bitcoin_tag='1.0.0-rc7')
            for name, enabled, yes in (
                ('linux.sh', 'BITCOIN_SETUP_AVAILABLE=yes #', "confirm ENABLE_BITCOIN 'Enable Bitcoin Core + BTC wallet?' 'Y'"),
                ('mac.sh', 'BITCOIN_SETUP_AVAILABLE=yes #', "confirm ENABLE_BITCOIN 'Enable Bitcoin Core + BTC wallet?' 'Y'"),
                ('windows.ps1', '$BitcoinSetupAvailable = $true #', "Confirm-ML 'Enable Bitcoin Core + BTC wallet?' 'Y'"),
            ):
                source = (path / name).read_text(encoding='utf-8-sig')
                self.assertIn(enabled, source)
                self.assertIn(yes, source)
                self.assertIn('mintlayer/bdk-wallet:1.0.0-rc7', source)
                self.assertIn('${ML_WEB_GUI_IMAGE:-mintlayer/web-gui:1.0.0-rc7}', source)
                self.assertGreaterEqual(source.count('BITCOIN_WALLET_SOCKET:'), 2)
                self.assertNotIn('ghcr.io/mintlayer/web-gui/bdk-wallet:latest', source)
            with self.assertRaises(ValueError):
                write_installers(path, bitcoin_tag='latest')

    def test_rejects_invalid_or_disabled_preview(self):
        with tempfile.TemporaryDirectory() as tmp:
            for tag in ('latest', "v1.0.0-rc5'", 'v1.0.0', 'v1.0.0-rc5\n'):
                with self.subTest(tag=tag), self.assertRaises(ValueError):
                    write_installers(Path(tmp), kubo_preview_tag=tag, kubo_core_version='1.4.1')
            for version in (None, 'latest', '1.4.1\n'):
                with self.subTest(version=version), self.assertRaises(ValueError):
                    write_installers(Path(tmp), kubo_preview_tag='v1.0.0-rc5', kubo_core_version=version)
            with self.assertRaises(ValueError):
                write_installers(Path(tmp), without_kubo=True, kubo_preview_tag='v1.0.0-rc5', kubo_core_version='1.4.1')

    def test_compose_fragments_are_required_once(self):
        for key in ('postgres', 'unknown'):
            with self.subTest(key=key), self.assertRaisesRegex(ValueError, key):
                render_linux(f'# BEGIN installer:{key}\n# END installer:{key}\n' * 2)
