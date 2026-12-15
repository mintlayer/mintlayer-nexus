(() => {
  'use strict';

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
        [/\b(?:arch linux|omarchy|manjaro|endeavouros)\b/, 'arch'],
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

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { detectDevice, recommendedPackage };
    return;
  }

  const picker = document.getElementById('platform-picker');
  const buttons = [...picker.querySelectorAll('[data-platform]')];
  const methods = [...document.querySelectorAll('[data-method-os]')];
  const panels = [...document.querySelectorAll('[data-os-panel]')];
  const packages = [...document.querySelectorAll('[data-package]')];
  const status = document.getElementById('platform-status');
  const terminalCaption = document.getElementById('terminal-caption');
  const packageTitle = document.getElementById('package-title');
  const packageCaption = document.getElementById('package-caption');
  const names = { windows: 'Windows', linux: 'Linux', macos: 'macOS' };
  let detected = detectDevice(navigator);
  let selected = detected.platform;

  function render() {
    for (const button of buttons) {
      button.setAttribute('aria-pressed', String(button.dataset.platform === selected));
    }
    for (const method of methods) {
      method.hidden = method.dataset.methodOs !== 'any' && !method.dataset.methodOs.split(' ').includes(selected);
      if (method.hidden) method.open = false;
    }
    for (const panel of panels) panel.hidden = panel.dataset.osPanel !== selected;

    const recommendation = recommendedPackage(selected, detected);
    const recommended = packages.find(card => card.dataset.package === recommendation);
    const architecture = selected === detected.platform ? detected.architecture : '';
    for (const card of packages) {
      const suggested = card === recommended;
      card.querySelector('[data-recommended]').hidden = !suggested;
      card.classList.toggle('recommended-package', suggested);
    }
    status.textContent = selected ? `${names[selected]} selected. Expand a method to see the instructions.`
      : 'Choose the operating system of the computer that will run Nexus.';
    terminalCaption.textContent = 'Run the interactive Docker server setup from your Linux terminal';

    if (selected === 'windows') {
      if (!recommendation) status.textContent = 'Windows ARM and 32-bit PCs are not verified. The Windows desktop installer below is for an x64 host.';
    } else if (selected === 'linux') {
      packageTitle.textContent = 'Install a Linux package';
      const formats = 'Debian/Ubuntu · Fedora/RHEL · Arch/Omarchy · Portable Linux';
      packageCaption.textContent = `${formats}${recommended && recommendation !== 'portable' ? ` · Suggested: ${recommended.dataset.format}` : ''}`;
      if (!recommendation) status.textContent = 'This device reports a 32-bit CPU. Run Nexus on a Linux x64 or ARM64 host.';
    } else if (selected === 'macos') {
      const label = architecture === 'arm64' ? 'Apple silicon' : architecture === 'x64' ? 'Intel' : '';
      packageTitle.textContent = 'Install the native macOS app';
      packageCaption.textContent = `Native macOS Desktop (.dmg) · Apple silicon and Intel${recommended ? ` · Suggested: ${recommended.dataset.format}` : ''}`;
      if (label) status.textContent = `macOS · ${label} reported by your browser. Download the native .dmg below.`;
    }
  }

  function selectPlatform(platform) {
    selected = platform;
    render();
    const preferred = platform && methods.find(method => !method.hidden);
    for (const method of methods) method.open = method === preferred;
  }

  for (const button of buttons) button.addEventListener('click', () => {
    if (selected !== button.dataset.platform) selectPlatform(button.dataset.platform);
  });
  picker.hidden = false;
  selectPlatform(detected.platform);

  if (detected.platform && navigator.userAgentData?.getHighEntropyValues) {
    // Read only hardware compatibility hints. Never send them or download anything automatically.
    navigator.userAgentData.getHighEntropyValues(['architecture', 'bitness', 'wow64']).then(hints => {
      detected = detectDevice(navigator, hints);
      render();
    }).catch(() => {});
  }
})();
