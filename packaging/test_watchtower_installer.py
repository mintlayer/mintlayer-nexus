import unittest

from render_installer import fragments, render_linux


class WatchtowerInstallerTest(unittest.TestCase):
    def test_watchtower_uses_a_scoped_monitor_only_profile(self):
        source = render_linux()
        blocks = fragments(source)
        watcher = blocks['watchtower']
        targets = blocks['watchtower-targets']
        self.assertIn('profiles: [watchtower]', watcher)
        self.assertIn('--monitor-only', watcher)
        self.assertIn('--label-enable', watcher)
        self.assertIn('--scope=nexus-${COMPOSE_PROJECT_NAME}', watcher)
        self.assertIn('com.centurylinklabs.watchtower.enable: "false"', watcher)
        self.assertIn('com.centurylinklabs.watchtower.scope: "nexus-${COMPOSE_PROJECT_NAME}"', watcher)
        self.assertIn('com.centurylinklabs.watchtower.scope: "nexus-${COMPOSE_PROJECT_NAME}"', targets)
        self.assertNotIn('ports:', watcher)
        self.assertNotIn('--cleanup', watcher)
        self.assertNotIn('containrrr/watchtower', watcher)
        label = '    labels: *watchtower-targets'
        for service in ('node-daemon', 'api-web-server', 'api-blockchain-scanner-daemon'):
            self.assertIn(label, source.split(f'\n  {service}:\n', 1)[1].split('\n  #', 1)[0])
        self.assertNotIn(label, source.split('\n  wallet-rpc-daemon:\n', 1)[1].split('\n  #', 1)[0])
