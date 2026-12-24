import io
import json
import unittest
from pathlib import Path
from urllib.error import HTTPError

from verify_pages_downloads import BASE, verify


class PagesDownloadsTest(unittest.TestCase):
    def setUp(self):
        self.urls = []
        self.tag = 'v1.0.0-rc15'
        self.links = [f'{BASE}/{self.tag}/{file}' for file in ('SHA256SUMS', 'mintlayer-gui.tar.gz', 'desktop.dmg')]
        self.html = ''.join(f'<a href="{url}">Download</a>' for url in self.links)

    def probe(self, url):
        self.urls.append(url)

    def test_checks_every_distinct_url_and_approved_windows_release(self):
        windows = f'{BASE}/v1.0.0-rc14/setup.exe'
        self.assertTrue(verify(self.html * 2 + f'<a href="{windows}">Windows</a>', self.tag, self.probe))
        self.assertCountEqual(self.urls, self.links + [windows])

    def test_unpublished_version_keeps_previous_site(self):
        def missing(url):
            self.assertEqual(url, self.links[0])
            raise HTTPError(url, 404, 'Not found', {}, io.BytesIO())
        self.assertFalse(verify(self.html, self.tag, missing))

    def test_partial_release_and_network_errors_stop_deployment(self):
        for status, target in [(404, self.links[-1]), (503, self.links[0]), (403, self.links[0])]:
            def fail(url):
                if url == target:
                    raise HTTPError(url, status, 'Unavailable', {}, io.BytesIO())
            with self.subTest(status=status), self.assertRaises(HTTPError):
                verify(self.html, self.tag, fail)

    def test_no_matching_release_or_missing_installer_fails_closed(self):
        for html in ('', self.html.replace(self.tag, 'v1.0.0-rc12'), self.html.replace('mintlayer-gui.tar.gz', 'wrong')):
            with self.assertRaises(ValueError):
                verify(html, self.tag, self.probe)

    def test_real_page_lists_current_downloads(self):
        root = Path(__file__).resolve().parents[1]
        tag = 'v' + json.loads((root / 'versions.json').read_text())['nexus']
        html = (root / 'deploy/index.html').read_text()
        self.assertIn(f'/downloads.js?v={tag[1:]}"', html)
        self.assertTrue(verify(html, tag, self.probe))
        self.assertGreaterEqual(len(self.urls), 15)
