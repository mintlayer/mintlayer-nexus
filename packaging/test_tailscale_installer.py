import unittest

from render_installer import ROOT, fragments, render_linux


class TailscaleInstallerTest(unittest.TestCase):
    def test_shared_service_requires_no_host_ports_devices_or_capabilities(self):
        source = render_linux()
        service = fragments(source)['tailscale']
        for text in ('ports:', 'devices:', 'cap_add:', 'privileged:', 'Funnel'):
            self.assertNotIn(text, service)
        self.assertIn('TS_USERSPACE: "${NEXUS_TS_USERSPACE:-false}"', service)
        self.assertIn('NEXUS_TS_USERSPACE=true', source)
        self.assertIn('tailscale-state:/state', service)
        self.assertIn('profiles: [tailscale]', fragments(source)['tailscale-health'])
        self.assertIn((ROOT / 'tailscale/serve-config.json').read_text(), source)
