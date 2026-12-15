const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { detectDevice, recommendedPackage } = require('../deploy/downloads.js');

function device(userAgent, platform = '', extra = {}, high = {}) {
  return detectDevice({ userAgent, platform, ...extra }, high);
}

test('recommends standard distro packages only when the browser identifies the distro', () => {
  for (const [distro, pkg] of [['Ubuntu', 'deb'], ['Debian', 'deb'], ['Fedora', 'rpm'], ['Linux Mint', 'deb'], ['Arch Linux', 'arch'], ['Manjaro', 'arch']]) {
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
  assert.equal(recommendedPackage('linux', device('Windows NT 10.0; Win64; x64')), 'portable');
  assert.equal(recommendedPackage('windows', device('X11; Linux aarch64')), 'windows-exe');
});

test('prefers native client hints to legacy architecture strings, when available', () => {
  const ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)';
  assert.equal(recommendedPackage('windows', device(ua)), 'windows-exe');
  assert.equal(recommendedPackage('windows', device(ua, '', {}, { architecture: 'arm', bitness: '64' })), '');
  assert.equal(device(ua, '', {}, { architecture: 'x86', bitness: '64', wow64: true }).architecture, 'x64');
  assert.equal(device('Macintosh; Intel Mac OS X', 'MacIntel').architecture, '');
  assert.equal(recommendedPackage('macos', device('Macintosh; Intel Mac OS X', 'MacIntel')), '');
  const macArm = device('Macintosh; Intel Mac OS X', 'MacIntel', {}, { architecture: 'arm', bitness: '64' });
  assert.equal(macArm.architecture, 'arm64');
  assert.equal(recommendedPackage('macos', macArm), 'macos-arm64');
  const macIntel = device('Macintosh; Intel Mac OS X', 'MacIntel', {}, { architecture: 'x86', bitness: '64' });
  assert.equal(recommendedPackage('macos', macIntel), 'macos-x64');
});

test('the shipped HTML offers native desktop installers on Windows/macOS and Docker server setup on Linux', () => {
  const html = readFileSync(require.resolve('../deploy/index.html'), 'utf8');
  assert.match(html, /<details\b[^>]+\bid="method-terminal"[^>]*\sopen>/, 'Linux server terminal instructions are open before detection loads');
  const methods = [...html.matchAll(/<details[^>]*id="method-([^" ]+)"[^>]*data-method-os="([^" ]+(?: [^" ]+)*)"/g)];
  for (const [os, order] of [
    ['windows', ['exe', 'agent']],
    ['linux', ['terminal', 'package', 'agent']],
    ['macos', ['package', 'agent']],
  ]) {
    assert.deepEqual(
      methods.filter(([, , platforms]) => platforms === 'any' || platforms.split(' ').includes(os)).map(([, id]) => id),
      order,
    );
  }
  const packages = html.match(/<section[^>]*id="linux-packages"[^>]*>[\s\S]+?<\/section>/)?.[0];
  assert.ok(packages);
  assert.doesNotMatch(packages, /<details|<(?:section|a|div)\b[^>]*\shidden(?:\s|>)/);
  for (const ext of ['deb', 'rpm', 'pkg.tar.zst', 'linux.tar.gz']) {
    assert.ok(packages.includes(`.${ext}"`) || packages.includes(`-${ext}"`), `missing package: ${ext}`);
  }
  assert.doesNotMatch(html, /docs\.docker\.com\/desktop/, 'Windows and macOS must not instruct users to install Docker Desktop');
  assert.match(html, /Mintlayer-Nexus-1\.0\.0-rc8-macos-arm64\.dmg/);
  assert.match(html, /Mintlayer-Nexus-1\.0\.0-rc8-macos-x64\.dmg/);
  assert.match(html, /releases\/download\/v1\.0\.0-rc6\/SHA256SUMS/);
  assert.doesNotMatch(html, /href="https:\/\/github\.com\/[^\"]+\/releases\/(?:latest|tag)[/"]/);
});
