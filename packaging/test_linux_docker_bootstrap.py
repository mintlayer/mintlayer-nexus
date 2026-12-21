import os
from pathlib import Path
import subprocess
import tempfile
import unittest


SOURCE = Path(__file__).resolve().parents[1] / 'deploy' / 'linux.sh'


class LinuxBootstrapTests(unittest.TestCase):
    def shell(self, script, answers=''):
        # Load function definitions only; the fixture never contacts Docker, sudo or the network.
        env = {key: value for key, value in os.environ.items() if not key.startswith('DOCKER_')}
        env.update(ML_NONINTERACTIVE='0', NONINTERACTIVE='0', ML_PACKAGED_INSTALL='0')
        return subprocess.run(['bash', '-c', self.definitions() + '\n' + script], input=answers,
                              text=True, capture_output=True, timeout=8, env=env)

    def definitions(self):
        return SOURCE.read_text().split('\n# Prereqs and location selection\n', 1)[0]

    def test_process_substitution_preserves_arguments_and_reports_errors(self):
        with tempfile.TemporaryDirectory() as temp:
            fixture = Path(temp) / 'mock installer.sh'
            fixture.write_text(self.definitions() + '\nprintf "first=%s\\n" "$1"\nfalse\n')
            result = subprocess.run(['bash', '-c', 'bash <(cat -- "$1") "with spaces"', 'fixture', str(fixture)],
                                    text=True, capture_output=True, timeout=6)
            self.assertEqual(result.returncode, 1)
            self.assertIn('first=with spaces', result.stdout)
            self.assertIn('Nexus setup stopped', result.stderr)

    def test_decline_and_eof_do_not_escalate(self):
        for answers in ('n\n', '', 'yesterday\n'):
            with self.subTest(answers=answers):
                run = self.shell('''
require_docker_admin() { echo 'UNEXPECTED sudo'; exit 99; }
confirm_bootstrap 'Install Docker?' || die 'Docker installation was not approved.'
require_docker_admin
''', answers)
                self.assertEqual(run.returncode, 1)
                self.assertIn('not approved', run.stderr)
                self.assertNotIn('UNEXPECTED', run.stdout)

    def test_group_grant_uses_privileged_path_and_checks_result(self):
        run = self.shell('''
getent() { printf 'docker:x:999:\\n'; }
id() { if [[ $* == '-nG fixture' ]]; then echo users; else command id "$@"; fi; }
require_docker_admin() { :; }
docker_admin() { printf '%s\\n' "$*"; return 1; }
grant_docker_group fixture
''', 'yes\n')
        self.assertNotEqual(run.returncode, 0)
        self.assertIn('/usr/sbin/usermod -aG docker -- fixture', run.stdout)
        self.assertIn('Could not grant Docker access', run.stderr)
        self.assertNotIn('Granted Docker access', run.stdout)

    def test_existing_membership_does_not_require_admin_or_confirmation(self):
        run = self.shell('''
getent() { printf 'docker:x:999:fixture\\n'; }
id() { if [[ $* == '-nG fixture' ]]; then echo 'users docker'; else command id "$@"; fi; }
require_docker_admin() { exit 99; }
grant_docker_group fixture
''')
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertNotIn('[y/N]', run.stdout)

    def test_handoff_failure_cannot_repeat_privileged_recovery(self):
        run = self.shell('''
OS=linux
DOCKER_HANDOFF=yes
docker() {
    if [[ $* == 'context show' ]]; then echo default; else echo 'fixture socket error' >&2; return 1; fi
}
prepare_linux_docker() { echo 'UNEXPECTED recovery'; exit 99; }
check_prereqs
''')
        self.assertEqual(run.returncode, 1)
        self.assertIn('fixture socket error', run.stderr)
        self.assertIn('fresh session', run.stderr)
        self.assertNotIn('UNEXPECTED', run.stdout)

    def test_stopped_service_starts_only_with_consent(self):
        for consent, expected in [('n\n', 1), ('y\n', 0)]:
            with self.subTest(consent=consent):
                run = self.shell('''
docker() { echo default; }
systemctl() { if [[ $1 == show ]]; then echo loaded; else return 3; fi; }
require_docker_admin() { :; }
docker_admin() { printf 'admin action: %s\\n' "$*"; }
prepare_linux_docker
''', consent)
                self.assertEqual(run.returncode, expected, run.stderr)
                self.assertEqual('admin action: systemctl start docker.service' in run.stdout, expected == 0)
                self.assertIn('restart policies', run.stdout)

    def test_missing_docker_requires_signed_packages_without_remote_execution(self):
        run = self.shell('''
require_docker_admin() { :; }
curl() { echo 'UNEXPECTED download'; exit 99; }
docker_admin() { echo 'UNEXPECTED execution'; exit 99; }
install_linux_docker
''', 'yes\n')
        self.assertEqual(run.returncode, 1)
        self.assertIn('signed package repository', run.stderr)
        self.assertNotIn('UNEXPECTED', run.stdout)

    def test_remote_context_is_not_changed(self):
        run = self.shell('''
DOCKER_HOST=tcp://127.0.0.1:2375
install_linux_docker() { exit 99; }
prepare_linux_docker
''')
        self.assertEqual(run.returncode, 1)
        self.assertIn('only supports the default local Docker Engine', run.stderr)

    def test_resume_uses_same_numeric_user_and_only_restarts_once(self):
        run = self.shell('''
id() { echo 1111; }
sudo() { printf '%s\\n' "$*" >> "$TRACE"; }
TRACE=$(mktemp)
trap 'cat "$TRACE"; rm -f "$TRACE"' EXIT
resume_linux_setup 'arg with spaces'
''')
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertIn('-n -H -u #1111 -- docker info', run.stdout)
        self.assertIn('--nexus-docker-handoff arg with spaces', run.stdout)
        self.assertEqual(run.stdout.count('--nexus-docker-handoff'), 1)

    def test_noninteractive_never_grants_a_group(self):
        run = self.shell('''
NONINTERACTIVE_MODE=yes
require_docker_admin() { exit 99; }
confirm_bootstrap 'Grant root-equivalent access?' || die 'No changes made.'
require_docker_admin
''', 'yes\n')
        self.assertEqual(run.returncode, 1)
        self.assertIn('No changes made.', run.stderr)
