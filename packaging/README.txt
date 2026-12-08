Mintlayer Nexus — packaged setup

Installing, updating or removing the package only manages the setup files. It
never starts or stops the stack or changes your existing data or credentials.

Linux: install Docker Engine and Compose v2 for your distribution first. Run
`mintlayer-nexus setup` as your own user (not with sudo). If using the portable
archive instead, install Bash and Python 3 and run `./mintlayer-nexus setup`.

Windows x64: install and start Docker Desktop in Linux container mode. Install
the MSI, then open Mintlayer Nexus Setup (managed) from Start as your regular
user. For the portable ZIP, extract it and run mintlayer-nexus.cmd. Windows may mark
ZIP files downloaded from the Internet as remote; verify SHA256SUMS against
the GitHub release before unblocking the ZIP, then extract it again. Do not
change your system's PowerShell execution policy to run this wizard.

Use a new directory for setup. To upgrade an existing stack, back up its data
and credentials and follow the release notes; do not run the wizard again.

Installer and requirements: https://get.mintlayer.org/
Release notes: https://github.com/mintlayer/mintlayer-nexus/releases
