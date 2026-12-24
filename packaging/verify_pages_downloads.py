"""Do not replace a working download site with links to private release assets."""

import json
import os
from pathlib import Path
import re
import sys
from urllib.error import HTTPError
from urllib.request import Request, urlopen

BASE = 'https://github.com/mintlayer/mintlayer-nexus/releases/download'
LINK = re.compile(r'href=["\'](' + re.escape(BASE) + r'/[^"\']+)["\']')


def public_download(url):
    # Deliberately anonymous: a maintainer token can see drafts that users cannot.
    with urlopen(Request(url, method='HEAD'), timeout=20) as response:
        if response.status != 200:
            raise ValueError(f'Download not available: {url} (HTTP {response.status})')


def verify(html, tag, probe=public_download):
    urls = set(LINK.findall(html))
    manifest = f'{BASE}/{tag}/SHA256SUMS'
    if not {manifest, f'{BASE}/{tag}/mintlayer-gui.tar.gz'} <= urls:
        raise ValueError(f'Missing required links for {tag}')
    for url in [manifest, *sorted(urls - {manifest})]:
        try:
            probe(url)
        except HTTPError as error:
            error.close()
            if url == manifest and error.code == 404:
                return False
            raise
    return True


if __name__ == '__main__':
    site = Path(sys.argv[1])
    version = json.loads(Path('versions.json').read_text())['nexus']
    ready = verify((site / 'index.html').read_text(), 'v' + version)
    if not ready:
        print(f'::notice::v{version} is not public yet. Keeping the previous Pages deployment.')
    if 'GITHUB_OUTPUT' in os.environ:
        with open(os.environ['GITHUB_OUTPUT'], 'a') as output:
            print(f'ready={str(ready).lower()}', file=output)
    elif not ready:
        sys.exit(1)
