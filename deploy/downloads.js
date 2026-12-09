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
    if (platform === 'windows') return architecture === 'arm64' ? '' : 'windows-zip';
    if (platform === 'linux') return (samePlatform && detected.distro) || 'portable';
    return '';
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { detectDevice, recommendedPackage };
    return;
  }

  const picker = document.getElementById('platform-picker');
  const buttons = [...picker.querySelectorAll('[data-platform]')];
  const packages = [...document.querySelectorAll('[data-package]')];
  const linuxPrimary = document.getElementById('linux-download');
  const linuxLabel = document.getElementById('linux-download-label');
  const linuxStatus = document.getElementById('linux-download-status');
  const windowsPrimary = document.getElementById('windows-download');
  const windowsStatus = document.getElementById('windows-download-status');
  const macStatus = document.getElementById('mac-download-status');
  let detected = detectDevice(navigator);
  let selected = detected.platform;

  function render() {
    document.getElementById('choose-platform').hidden = Boolean(selected);
    for (const button of buttons) {
      const active = button.dataset.platform === selected;
      button.setAttribute('aria-pressed', String(active));
      for (const id of button.getAttribute('aria-controls').split(' ')) {
        document.getElementById(id).hidden = !active;
      }
    }

    const recommendation = recommendedPackage(selected, detected);
    for (const card of packages) {
      const badge = card.querySelector('[data-recommended]');
      badge.hidden = card.dataset.package !== recommendation || recommendation === 'portable';
      card.classList.toggle('recommended-package', !badge.hidden);
    }

    if (selected === 'linux') {
      const packageLink = packages.find(card => card.dataset.package === recommendation);
      linuxPrimary.hidden = !packageLink;
      if (packageLink) {
        linuxPrimary.href = packageLink.href;
        linuxLabel.textContent = packageLink.dataset.downloadLabel;
        linuxStatus.textContent = recommendation === 'portable'
          ? 'Not sure which distro package you need? The portable archive works on supported Linux x64 and ARM64 hosts.'
          : 'Matched to the Linux distribution reported by your browser.';
      } else {
        linuxStatus.textContent = 'This browser appears to be on a 32-bit machine. Run Nexus on a Linux x64 or ARM64 host.';
      }
    } else if (selected === 'windows') {
      windowsPrimary.classList.toggle('primary', recommendation === 'windows-zip');
      windowsPrimary.classList.toggle('secondary-download', recommendation !== 'windows-zip');
      windowsStatus.textContent = recommendation
        ? 'Requires Docker Desktop with WSL 2 and Linux containers.'
        : 'This device does not appear to be Windows x64. Use the ZIP on an Intel or AMD x64 Windows host.';
    } else if (selected === 'macos') {
      const architecture = detected.platform === 'macos' ? detected.architecture : '';
      const label = architecture === 'arm64' ? 'Apple silicon' : architecture === 'x64' ? 'Intel' : '';
      macStatus.textContent = label
        ? `Your browser reports ${label}. Choose that Docker Desktop build; the Nexus script is the same for both.`
        : 'The Nexus script is the same for Apple silicon and Intel Macs.';
    }
  }

  for (const button of buttons) button.addEventListener('click', () => {
    selected = button.dataset.platform;
    render();
  });
  picker.hidden = false;
  render();

  if (detected.platform && navigator.userAgentData?.getHighEntropyValues) {
    // Read only hardware compatibility hints. Never send them or download anything automatically.
    navigator.userAgentData.getHighEntropyValues(['architecture', 'bitness', 'wow64']).then(hints => {
      detected = detectDevice(navigator, hints);
      render();
    }).catch(() => {});
  }
})();
