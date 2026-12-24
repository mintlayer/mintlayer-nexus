const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { detectDevice, recommendedPackage, heroCtaFor } = require('../deploy/downloads.js');

function device(userAgent, platform = '', extra = {}, high = {}) {
  return detectDevice({ userAgent, platform, ...extra }, high);
}

test('recommends standard distro desktop packages when the browser identifies the Linux distro', () => {
  for (const [distro, pkg] of [
    ['Ubuntu', 'deb'],
    ['Debian', 'deb'],
    ['Fedora', 'rpm'],
    ['Linux Mint', 'deb'],
    ['Arch Linux', 'appimage'],
    ['Manjaro', 'appimage'],
  ]) {
    const target = device(`Mozilla/5.0 (X11; ${distro}; Linux x86_64)`);
    assert.equal(recommendedPackage('linux', target), pkg, distro);
  }
  assert.equal(recommendedPackage('linux', device('Mozilla/5.0 (X11; Linux x86_64)')), 'portable');
  assert.equal(recommendedPackage('linux', device('Mozilla/5.0 (X11; Linux i686; Fedora)')), '');
});

test('avoids assuming unsupported platforms or matching the wrong target on override', () => {
  for (const ua of ['Linux; Android', 'iPhone; Mac OS X', 'X11; CrOS x86_64', 'Windows Phone; Android']) {
    assert.equal(device(ua, 'Linux').platform, '', ua);
  }
  assert.equal(device('Macintosh; Intel Mac OS X', 'MacIntel', { maxTouchPoints: 5 }).platform, '');
  assert.equal(recommendedPackage('linux', device('Windows NT 10.0; Win64; x64')), '');
  assert.equal(recommendedPackage('windows', device('X11; Linux aarch64')), 'windows-exe');
});

test('prefers native client hints to legacy architecture strings and adapts hero CTA', () => {
  const ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)';
  assert.equal(recommendedPackage('windows', device(ua)), 'windows-exe');
  assert.equal(heroCtaFor('windows', device(ua)).href, '#panel-windows');
  const approved = { href: 'https://example.org/v2/setup.exe', tag: 'v2' };
  assert.equal(heroCtaFor('windows', device(ua), approved).href, approved.href);
  assert.equal(recommendedPackage('windows', device(ua, '', {}, { architecture: 'arm', bitness: '64' })), '');
  assert.equal(device(ua, '', {}, { architecture: 'x86', bitness: '64', wow64: true }).architecture, 'x64');

  const macUnknown = device('Macintosh; Intel Mac OS X', 'MacIntel');
  assert.equal(macUnknown.architecture, '');
  assert.equal(recommendedPackage('macos', macUnknown), '');
  assert.equal(heroCtaFor('macos', macUnknown).href, '#panel-macos');
  for (const [distro, format] of [['Fedora', 'rpm'], ['Ubuntu', 'deb'], ['Arch Linux', 'portable']]) {
    const arm = device(`Linux aarch64 ${distro}`);
    assert.equal(recommendedPackage('linux', arm), `arm64-${format}`);
    assert.match(heroCtaFor('linux', arm).href, /linux-arm64[.-]/);
  }

  const macArm = device('Macintosh; Intel Mac OS X', 'MacIntel', {}, { architecture: 'arm', bitness: '64' });
  assert.equal(macArm.architecture, 'arm64');
  assert.equal(recommendedPackage('macos', macArm), 'macos-arm64');
  assert.match(heroCtaFor('macos', macArm).href, /Mintlayer-Nexus-1\.0\.0-rc15-macos-arm64\.dmg$/);

  const macIntel = device('Macintosh; Intel Mac OS X', 'MacIntel', {}, { architecture: 'x86', bitness: '64' });
  assert.equal(recommendedPackage('macos', macIntel), 'macos-x64');
  assert.match(heroCtaFor('macos', macIntel).href, /Mintlayer-Nexus-1\.0\.0-rc15-macos-x64\.dmg$/);
});

test('the shipped HTML exposes all v1.0.0-rc15 Desktop and Linux Server panels without JavaScript', () => {
  const html = readFileSync(require.resolve('../deploy/index.html'), 'utf8');
  const panels = [...html.matchAll(/<section[^>]*data-os-panel="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(panels, ['windows', 'macos', 'linux', 'linux-server']);

  // No OS panel is hidden in static HTML so non-JS visitors see every download
  assert.doesNotMatch(html, /<section[^>]*data-os-panel="[^"]+"[^>]*\shidden(?:\s|>)/);
  assert.doesNotMatch(html, /docs\.docker\.com\/desktop/, 'Windows and macOS must not prompt for Docker Desktop');

  assert.doesNotMatch(html, /href="[^"]*windows-x64-[^"]+\.(exe|zip)"/);
  for (const expectedAsset of [
    'v1.0.0-rc15/Mintlayer-Nexus-1.0.0-rc15-macos-arm64.dmg',
    'v1.0.0-rc15/Mintlayer-Nexus-1.0.0-rc15-macos-x64.dmg',
    'v1.0.0-rc15/Mintlayer-Nexus-Desktop-1.0.0-rc15-linux-x64.deb',
    'v1.0.0-rc15/Mintlayer-Nexus-Desktop-1.0.0-rc15-linux-x64.rpm',
    'v1.0.0-rc15/Mintlayer-Nexus-Desktop-1.0.0-rc15-linux-x64.AppImage',
    'v1.0.0-rc15/Mintlayer-Nexus-Desktop-1.0.0-rc15-linux-x64-portable.tar.gz',
    'v1.0.0-rc15/mintlayer-nexus_1.0.0.rc15_all.deb',
    'v1.0.0-rc15/mintlayer-nexus-1.0.0.rc15-1.noarch.rpm',
    'v1.0.0-rc15/mintlayer-nexus-1.0.0rc15-1-any.pkg.tar.zst',
    'v1.0.0-rc15/mintlayer-nexus-1.0.0-rc15-linux.tar.gz',
    'v1.0.0-rc15/SHA256SUMS',
  ]) {
    assert.ok(html.includes(expectedAsset), `missing v1.0.0-rc15 asset link: ${expectedAsset}`);
  }
});
