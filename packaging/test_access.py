import importlib.util
import ipaddress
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

    def test_serve_config_uses_the_tailscale_proxy_key(self):
        config = access.json.loads((root / 'tailscale/serve-config.json').read_text())
        self.assertEqual(config['Web']['${TS_CERT_DOMAIN}:443']['Handlers']['/'], {'Proxy': 'http://web-gui:4321'})
