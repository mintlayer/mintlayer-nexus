(() => {
  'use strict';

  const RELEASE_VER = '1.0.0-rc12';
  const RELEASE_BASE = `https://github.com/mintlayer/mintlayer-nexus/releases/download/v${RELEASE_VER}`;

  function detectDevice(browser, high = {}) {
    const ua = (browser.userAgent || '').toLowerCase();
    const hints = browser.userAgentData;
    const system = (hints?.platform || browser.platform || '').toLowerCase();
    if (hints?.mobile || /android|iphone|ipad|ipod|windows phone|cros/.test(ua) ||
        system === 'chrome os' || (system.startsWith('mac') && browser.maxTouchPoints > 1)) {
      return { platform: '', architecture: '', distro: '' };
    }

    let platform = '';
    if (system.startsWith('win') || ua.includes('windows')) platform = 'windows';
    else if (system.startsWith('mac') || ua.includes('mac os')) platform = 'macos';
    else if (system.startsWith('linux') || /\blinux\b/.test(ua)) platform = 'linux';

    let architecture = '';
    if (high.architecture === 'arm' && high.bitness === '64') architecture = 'arm64';
    else if (high.architecture === 'arm' && high.bitness === '32') architecture = 'arm';
    else if ((high.architecture === 'x86' && high.bitness === '64') || high.wow64) architecture = 'x64';
    else if (high.architecture === 'x86' && high.bitness === '32') architecture = 'x86';
    // Apple Silicon browsers can report Intel in their legacy UA. Do not use it on macOS.
    else if (!high.architecture && platform && platform !== 'macos') {
      if (/\b(?:aarch64|arm64)\b/.test(ua)) architecture = 'arm64';
      else if (/\b(?:x86_64|amd64|x64|wow64|win64)\b/.test(ua)) architecture = 'x64';
      else if (/\b(?:i[3-6]86|x86)\b/.test(ua)) architecture = 'x86';
      else if (/\barmv[5-8]l\b/.test(ua)) architecture = 'arm';
    }

    let distro = '';
    if (platform === 'linux') {
      for (const [pattern, name] of [
        [/\b(?:ubuntu|debian|linux mint|pop!_os|kubuntu|xubuntu|lubuntu)\b/, 'deb'],
        [/\b(?:fedora|red hat|rhel|rocky linux|almalinux|centos)\b/, 'rpm'],
        [/\b(?:arch linux|omarchy|manjaro|endeavouros)\b/, 'appimage'],
      ]) {
        if (pattern.test(ua)) { distro = name; break; }
      }
    }
    return { platform, architecture, distro };
  }

  function recommendedPackage(platform, detected) {
    // The selected OS may be the remote host rather than the device browsing this page.
    const samePlatform = platform === detected.platform;
    const architecture = samePlatform ? detected.architecture : '';
    if (architecture === 'x86' || architecture === 'arm') return '';
    if (platform === 'windows') return architecture === 'arm64' ? '' : 'windows-exe';
    if (platform === 'macos') {
      if (architecture === 'arm64') return 'macos-arm64';
      if (architecture === 'x64') return 'macos-x64';
      return '';
    }
    if (platform === 'linux') return (samePlatform && detected.distro) || 'portable';
    return '';
  }

  function heroCtaFor(platform, detected) {
    const rec = recommendedPackage(platform, detected);
    if (platform === 'macos') {
      if (rec === 'macos-x64') {
        return {
          href: `${RELEASE_BASE}/Mintlayer-Nexus-${RELEASE_VER}-macos-x64.dmg`,
          label: 'Download for macOS (Intel)',
          sub: `v${RELEASE_VER} · Signed & Apple Notarized (.dmg)`,
        };
      }
      return {
        href: `${RELEASE_BASE}/Mintlayer-Nexus-${RELEASE_VER}-macos-arm64.dmg`,
        label: 'Download for macOS',
        sub: `v${RELEASE_VER} · Apple Silicon (.dmg) · Signed & Notarized`,
      };
    }
    if (platform === 'linux') {
      const map = {
        deb: { file: `Mintlayer-Nexus-Desktop-${RELEASE_VER}-linux-x64.deb`, sub: `v${RELEASE_VER} · Debian / Ubuntu Desktop (.deb)` },
        rpm: { file: `Mintlayer-Nexus-Desktop-${RELEASE_VER}-linux-x64.rpm`, sub: `v${RELEASE_VER} · Fedora / RHEL Desktop (.rpm)` },
        appimage: { file: `Mintlayer-Nexus-Desktop-${RELEASE_VER}-linux-x64.AppImage`, sub: `v${RELEASE_VER} · Universal Linux Desktop (.AppImage)` },
        portable: { file: `Mintlayer-Nexus-Desktop-${RELEASE_VER}-linux-x64-portable.tar.gz`, sub: `v${RELEASE_VER} · Linux Desktop (.tar.gz)` },
      };
      const pick = map[rec] || map.appimage;
      return {
        href: `${RELEASE_BASE}/${pick.file}`,
        label: 'Download for Linux Desktop',
        sub: pick.sub,
      };
    }
    if (platform === 'linux-server') {
      return {
        href: '#panel-linux-server',
        label: 'Install on Linux Server',
        sub: `v${RELEASE_VER} · One-line Docker Compose setup`,
      };
    }
    return {
      href: `${RELEASE_BASE}/Mintlayer-Nexus-${RELEASE_VER}-windows-x64-setup.exe`,
      label: 'Download for Windows x64',
      sub: `v${RELEASE_VER} · Native Desktop Installer (.exe)`,
    };
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { detectDevice, recommendedPackage, heroCtaFor };
    return;
  }

  const picker = document.getElementById('platform-picker');
  const buttons = picker ? [...picker.querySelectorAll('[data-platform]')] : [];
  const panels = [...document.querySelectorAll('[data-os-panel]')];
  const packages = [...document.querySelectorAll('[data-package]')];
  const status = document.getElementById('platform-status');
  const heroBtn = document.getElementById('hero-primary-cta');
  const heroLabel = document.getElementById('hero-cta-label');
  const heroSub = document.getElementById('hero-cta-sub');
  const names = {
    windows: 'Windows Desktop',
    macos: 'macOS Desktop',
    linux: 'Linux Desktop',
    'linux-server': 'Linux Server (Docker Compose)',
  };

  let detected = detectDevice(navigator);
  let selected = detected.platform || 'windows';

  function render() {
    for (const button of buttons) {
      button.setAttribute('aria-pressed', String(button.dataset.platform === selected));
    }
    for (const panel of panels) {
      panel.hidden = panel.dataset.osPanel !== selected;
    }

    const recommendation = recommendedPackage(selected, detected);
    const recommended = packages.find((card) => card.dataset.package === recommendation);
    for (const card of packages) {
      const suggested = card === recommended;
      const badge = card.querySelector('[data-recommended]');
      if (badge) badge.hidden = !suggested;
      card.classList.toggle('recommended-package', suggested);
    }

    const cta = heroCtaFor(selected, detected);
    if (heroBtn && heroLabel && heroSub) {
      heroBtn.href = cta.href;
      heroLabel.textContent = cta.label;
      heroSub.textContent = cta.sub;
    }

    const architecture = selected === detected.platform ? detected.architecture : '';
    if (status) {
      if (selected === 'windows' && !recommendation) {
        status.textContent = 'Windows ARM and 32-bit PCs are not verified. Showing x64 Windows desktop packages.';
      } else if (selected === 'linux' && detected.platform === 'linux' && !recommendation) {
        status.textContent = '32-bit Linux is unsupported. Run Mintlayer Nexus on an x86_64 or ARM64 host.';
      } else if (selected === 'macos' && architecture) {
        const chip = architecture === 'arm64' ? 'Apple Silicon' : 'Intel';
        status.textContent = `macOS (${chip}) detected — signed & Apple-notarized v${RELEASE_VER} DMG highlighted below.`;
      } else {
        status.textContent = `Showing ${names[selected] || 'all'} downloads for v${RELEASE_VER}. Verify downloads against SHA256SUMS.`;
      }
    }
  }

  function selectPlatform(platform) {
    selected = platform || 'windows';
    render();
  }

  for (const button of buttons) {
    button.addEventListener('click', () => {
      if (selected !== button.dataset.platform) selectPlatform(button.dataset.platform);
    });
  }

  for (const jump of document.querySelectorAll('[data-jump-platform]')) {
    jump.addEventListener('click', () => {
      selectPlatform(jump.dataset.jumpPlatform);
    });
  }

  if (picker) picker.hidden = false;
  selectPlatform(selected);

  if (detected.platform && navigator.userAgentData?.getHighEntropyValues) {
    navigator.userAgentData.getHighEntropyValues(['architecture', 'bitness', 'wow64']).then((hints) => {
      detected = detectDevice(navigator, hints);
      render();
    }).catch(() => {});
  }
})();
