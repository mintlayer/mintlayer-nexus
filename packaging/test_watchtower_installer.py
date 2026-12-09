import unittest

from render_installer import fragments, render_linux


class WatchtowerInstallerTest(unittest.TestCase):
    def test_watchtower_defaults_to_monitor_only_unless_explicitly_opted_in(self):
        source = render_linux()
        blocks = fragments(source)
        watcher = blocks['watchtower']
        targets = blocks['watchtower-targets']
        self.assertIn('profiles: [watchtower]', watcher)
        mode = '${NEXUS_WATCHTOWER_MONITOR_ONLY:-true}'
        self.assertIn(f'--monitor-only={mode}', watcher)
        self.assertIn(f'com.centurylinklabs.watchtower.monitor-only: "{mode}"', targets)
        self.assertIn("confirm ENABLE_WATCHTOWER 'Enable automatic image updates with Watchtower?' 'N'", source)
        self.assertIn('NEXUS_WATCHTOWER_MONITOR_ONLY=$([[ "$ENABLE_WATCHTOWER" == yes ]] && echo false || echo true)', source)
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
        self.assertEqual(source.count(label), 3)
        self.assertNotIn(label, source.split('\n  wallet-rpc-daemon:\n', 1)[1].split('\n  #', 1)[0])
