import importlib.util
import ipaddress
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch


root = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('installer_access', root / 'deploy/access.py')
access = importlib.util.module_from_spec(spec)
spec.loader.exec_module(access)


class AccessTest(unittest.TestCase):
    def test_lan_addresses_exclude_containers_vpns_and_non_private_addresses(self):
        fixture = [
            {'ifname': 'eth0', 'flags': ['UP'], 'addr_info': [{'local': '192.168.1.42', 'prefixlen': 24}]},
            {'ifname': 'docker0', 'flags': ['UP'], 'addr_info': [{'local': '172.17.0.1', 'prefixlen': 16}]},
            {'ifname': 'tailscale0', 'flags': ['UP'], 'addr_info': [{'local': '100.64.0.7', 'prefixlen': 32}]},
            {'ifname': 'eth1', 'flags': ['UP'], 'addr_info': [{'local': '203.0.113.4', 'prefixlen': 24}]},
            {'ifname': 'eth2', 'flags': [], 'addr_info': [{'local': '10.2.0.1', 'prefixlen': 24}]},
        ]
        self.assertEqual(access.linux_addresses(fixture), [('eth0', '192.168.1.42', '192.168.1.0/24')])
        self.assertFalse(access.private_lan(ipaddress.ip_interface('192.168.1.42/8')))

    def test_mac_interface_masks(self):
        interfaces = '''en0: flags=8863<UP,BROADCAST,RUNNING,SIMPLEX,MULTICAST> mtu 1500
\tinet 192.168.0.52 netmask 0xffffff00 broadcast 192.168.0.255
utun1: flags=8051<UP,POINTOPOINT,RUNNING,MULTICAST> mtu 1500
\tinet 10.2.2.1 netmask 0xffffff00
'''
        self.assertEqual(access.mac_addresses(interfaces), [('en0', '192.168.0.52', '192.168.0.0/24')])

    def test_tailnet_is_ready_only_with_private_proxy_and_listening_gui(self):
        state = {'BackendState': 'Running', 'Self': {'DNSName': 'nexus.home.ts.net.'}}
        web = {'Web': {'nexus.home.ts.net:443': {'Handlers': {'/': {'Proxy': 'http://web-gui:4321'}}}},
               'TCP': {'443': {'HTTPS': True}}}
        self.assertEqual(access.tailnet_url(state, web), 'https://nexus.home.ts.net/setup')
        self.assertIsNone(access.tailnet_url({'BackendState': 'NeedsLogin'}, web))
        self.assertIsNone(access.tailnet_url(state, dict(web, AllowFunnel={'nexus.home.ts.net:443': True})))
        self.assertIsNone(access.tailnet_url(state, dict(web, TCP={})))
        self.assertEqual(access.approval_url({'AuthURL': 'https://login.tailscale.com/a/abc123'}),
                         'https://login.tailscale.com/a/abc123')
        self.assertIsNone(access.approval_url({'AuthURL': 'https://login.tailscale.com.example/a/abc123'}))

    def test_tailnet_does_not_print_approval_links_without_a_tty(self):
        with (patch.object(access, 'status_json', return_value={
                    'BackendState': 'NeedsLogin', 'AuthURL': 'https://login.tailscale.com/a/synthetic'}),
              patch.object(access.sys.stdin, 'isatty', return_value=False),
              patch('builtins.print') as output):
            self.assertFalse(access.wait_tailnet(['docker'], {}))
        messages = [str(call.args[0]) for call in output.call_args_list]
        self.assertTrue(any('interactive terminal' in message for message in messages))
        self.assertFalse(any('https://' in message or 'ssh -L' in message for message in messages))

    def run_tailnet(self, statuses, clock, replies, engine_output=b'', restarted=True):
        with (patch.object(access, 'status_json', side_effect=statuses),
              patch.object(access, 'probe', return_value=engine_output) as probe,
              patch.object(access, 'restart_tailnet_service', return_value=restarted, create=True) as restart,
              patch.object(access, 'is_listening', return_value=True),
              patch.object(access.sys.stdin, 'isatty', return_value=True),
              patch.object(access.sys.stdout, 'isatty', return_value=True),
              patch.object(access.time, 'monotonic', side_effect=clock),
              patch.object(access.time, 'sleep'),
              patch('builtins.input', side_effect=replies) as prompt,
              patch('builtins.print') as output):
            ready = access.wait_tailnet(['compose'], {})
        return ready, [str(call.args[0]) for call in output.call_args_list], prompt, probe, restart

    def test_only_current_status_url_is_shown_and_replacement_is_labeled(self):
        waiting = {'BackendState': 'NeedsLogin'}
        first = 'https://login.tailscale.com/a/syntheticFirst'
        newer = 'https://login.tailscale.com/a/syntheticNewer'
        stale = 'https://login.tailscale.com/a/syntheticStale'
        ready, output, prompt, probe, _ = self.run_tailnet(
            [waiting, dict(waiting, AuthURL=first), waiting, dict(waiting, AuthURL=newer),
             dict(waiting, AuthURL=newer)],
            [0, 1, 2, 3, 4, 92], ['n'], stale.encode(),
        )
        self.assertFalse(ready)
        self.assertEqual([line for line in output if 'https://' in line], [
            f'Open this approval link in your browser: {first}',
            f'Approval link changed. Use this new link instead: {newer}',
        ])
        self.assertIn('browser approval', prompt.call_args.args[0])
        probe.assert_not_called()

    def test_browser_approval_and_https_are_different_waits(self):
        device = {'BackendState': 'Running', 'Self': {'DNSName': 'nexus.home.ts.net.'}}
        serve = {'Web': {'nexus.home.ts.net:443': {'Handlers': {'/': {'Proxy': 'http://web-gui:4321'}}}},
                 'TCP': {'443': {'HTTPS': True}}}
        ready, output, prompt, _, _ = self.run_tailnet([device, {}, device, serve], [0, 92, 93], ['y'])
        self.assertTrue(ready)
        self.assertIn('Check private HTTPS again', prompt.call_args.args[0])
        self.assertFalse(any('approval link' in line for line in output))
        self.assertTrue(any('https://nexus.home.ts.net/setup' in line for line in output))

    def test_unresponsive_service_offers_a_scoped_restart_only_with_consent(self):
        engine = b'{"Service":"tailscale","State":"restarting","ExitCode":1}'
        ready, output, prompt, _, restart = self.run_tailnet([{}, {}, {}, {}], [0, 1, 2, 3], ['n'], engine)
        self.assertFalse(ready)
        self.assertTrue(any('keeps restarting' in line for line in output))
        self.assertIn('Restart only the Tailscale service', prompt.call_args.args[0])
        restart.assert_not_called()

    def test_services_are_not_restarted_until_the_operator_agrees(self):
        engine = b'{"Service":"tailscale","State":"exited","ExitCode":1}'
        ready, output, prompt, _, restart = self.run_tailnet(
            [{}, {}, {}, {}], [0, 1, 2, 3], ['y'], engine, restarted=False,
        )
        self.assertFalse(ready)
        self.assertIn('Start only the Tailscale service', prompt.call_args.args[0])
        restart.assert_called_once_with(['compose'], {}, 'start')
        self.assertTrue(any('No other services were changed' in line for line in output))

    def test_restart_never_touches_dependencies(self):
        with patch.object(access.subprocess, 'run') as docker:
            self.assertTrue(access.restart_tailnet_service(['docker', 'compose'], {}, 'restart'))
        self.assertEqual(docker.call_args.args[0], ['docker', 'compose', 'restart', '--no-deps', 'tailscale'])

    def test_serve_payload_strips_wrappers_without_expanding_tailscale_variable(self):
        canonical = (root / 'tailscale/serve-config.json').read_text()
        wrapped = f'# BEGIN installer:tailscale-serve\n{canonical}# END installer:tailscale-serve\n'
        self.assertEqual(access.tailnet_serve_body(wrapped), canonical)
        with self.assertRaisesRegex(ValueError, 'installer markers'):
            access.tailnet_serve_body(canonical)

    def test_repair_updates_only_the_known_broken_file_and_only_with_consent(self):
        original = (root / 'tailscale/serve-config.json').read_text()
        wrapped = f'# BEGIN installer:tailscale-serve\n{original}# END installer:tailscale-serve\n'
        with tempfile.TemporaryDirectory() as temp:
            stack = Path(temp)
            tailnet = stack / 'tailscale'
            tailnet.mkdir()
            path = tailnet / 'serve-config.json'
            path.write_text(wrapped)
            (stack / '.env').write_text('NEXUS_ACCESS_MODE=tailscale\nTAILSCALE_ENABLED=true\n')
            (stack / '.nexus-docker-host').write_text('unix:///var/run/docker.sock\n')
            (stack / 'docker-compose.yml').write_text('services: {}\n')
            wallet = stack / 'wallet-fixture'
            wallet.write_bytes(b'unchanged')
            with (patch.object(access, 'compose_command', return_value=(['compose'], {})),
                  patch.object(access, 'probe', return_value=b'abc123abc123\n'),
                  patch.object(access.sys.stdin, 'isatty', return_value=True),
                  patch.object(access, 'restart_tailnet_service', return_value=True) as restart,
                  patch('builtins.input', side_effect=['n', 'y']), patch('builtins.print')):
                custom = wrapped.replace('4321', '8080')
                path.write_text(custom)
                with self.assertRaisesRegex(ValueError, 'not the known installer marker problem'):
                    access.repair_tailscale(stack, original)
                self.assertEqual(path.read_text(), custom)
                restart.assert_not_called()
                path.write_text(wrapped)
                self.assertFalse(access.repair_tailscale(stack, original))
                self.assertEqual(path.read_text(), wrapped)
                restart.assert_not_called()
                self.assertTrue(access.repair_tailscale(stack, original))
                restart.assert_called_once_with(['compose'], {}, 'restart')
            self.assertEqual(path.read_text(), original)
            self.assertEqual(path.with_suffix('.json.before-marker-repair').read_text(), wrapped)
            self.assertEqual(wallet.read_bytes(), b'unchanged')

    def test_serve_config_uses_the_tailscale_proxy_key(self):
        config = access.json.loads((root / 'tailscale/serve-config.json').read_text())
        self.assertEqual(config['Web']['${TS_CERT_DOMAIN}:443']['Handlers']['/'], {'Proxy': 'http://web-gui:4321'})
