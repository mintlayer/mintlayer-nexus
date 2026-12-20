import hashlib
import io
from pathlib import Path
import tempfile
import unittest

from render_windows_download import render


class WindowsDownloadTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.page = Path(self.temp.name) / 'index.html'
        self.original = (Path(__file__).resolve().parents[1] / 'deploy/index.html').read_text()
        self.page.write_text(self.original)
        self.exe = b'MZ synthetic Tauri NSIS EXE'
        self.zip = b'PK\x03\x04 synthetic Tauri Portable ZIP'
        self.exe_sha = hashlib.sha256(self.exe).hexdigest()
        zip_sha = hashlib.sha256(self.zip).hexdigest()
        self.tag = 'v1.0.0-rc7'
        self.version = '1.0.0-rc7'
        self.exe_name = f'Mintlayer-Nexus-{self.version}-windows-x64-setup.exe'
        self.zip_name = f'Mintlayer-Nexus-{self.version}-windows-x64-portable.zip'
        self.config = f'{self.tag} {self.exe_sha}'
        self.files = {
            self.exe_name: self.exe,
            self.zip_name: self.zip,
            'SHA256SUMS': (f'{self.exe_sha}  {self.exe_name}\n'
                           f'{zip_sha}  {self.zip_name}\n').encode(),
        }
        self.requests = []

    def fetch(self, url, *, timeout):
        self.assertTrue(url.startswith(f'https://github.com/mintlayer/mintlayer-nexus/releases/download/{self.tag}/'))
        self.requests.append(url.rsplit('/', 1)[-1])
        return io.BytesIO(self.files[self.requests[-1]])

    def test_unconfigured_site_keeps_placeholder_without_fetching(self):
        render(self.page, '', download=self.fetch)
        self.assertEqual(self.page.read_text(), self.original)
        self.assertEqual(self.requests, [])
        self.assertNotIn('windows-x64-setup.exe', self.page.read_text())
        self.assertNotIn('windows-x64-portable.zip', self.page.read_text())

    def test_verified_exe_is_a_direct_download_with_same_release_portable_zip_and_checksums(self):
        render(self.page, self.config, download=self.fetch)
        page = self.page.read_text()
        base = f'/releases/download/{self.tag}'
        self.assertIn(f'{base}/{self.exe_name}', page)
        self.assertIn(f'data-approved-tag="{self.tag}"', page)
        self.assertIn(f'{base}/{self.zip_name}', page)
        self.assertIn(f'{base}/SHA256SUMS', page)
        self.assertIn('Get-FileHash', page)
        self.assertNotIn('Docker Desktop', page)
        self.assertEqual(len(self.requests), 3)

    def test_unexpected_exe_fails_closed_even_if_public_manifest_is_unchanged(self):
        self.files[self.exe_name] += b' unexpected'
        with self.assertRaises(ValueError):
            render(self.page, self.config, download=self.fetch)
        self.assertEqual(self.page.read_text(), self.original)
        self.assertNotIn('windows-x64-setup.exe', self.page.read_text())
        self.assertNotIn('windows-x64-portable.zip', self.page.read_text())

    def test_missing_or_ambiguous_manifest_entry_fails_closed(self):
        manifest = self.files['SHA256SUMS']
        for candidate in (manifest.splitlines()[1], manifest + manifest):
            with self.subTest(candidate=candidate):
                self.files['SHA256SUMS'] = candidate
                with self.assertRaises(ValueError):
                    render(self.page, self.config, download=self.fetch)
                self.assertEqual(self.page.read_text(), self.original)
        self.assertEqual(self.requests, ['SHA256SUMS', 'SHA256SUMS'])

    def test_requires_exact_candidate_digest_and_canonical_tag(self):
        for invalid in (f'{self.tag} {"a" * 64}', f'../../wrong {self.exe_sha}', self.tag):
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                render(self.page, invalid, download=self.fetch)
        self.assertEqual(self.page.read_text(), self.original)
        self.assertEqual(self.requests, ['SHA256SUMS'])


if __name__ == '__main__':
    unittest.main()
