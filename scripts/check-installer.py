"""Exercise the release installer with isolated shortcuts, registry and app files."""
import configparser
import ctypes
import hashlib
import http.client
import json
import os
import re
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import time
import winreg

installer = Path(sys.argv[1]).resolve(strict=True)
expected_version = re.search(r'OpenCowork-(\d+\.\d+\.\d+)-Setup', installer.name).group(1)
previous = Path(sys.argv[2]).resolve(strict=True) if len(sys.argv) > 2 else None
registration = r'Software\Microsoft\Windows\CurrentVersion\Uninstall\OpenCowork-InstallerTest'
try:
    with winreg.OpenKey(winreg.HKEY_CURRENT_USER, registration):
        raise SystemExit('An existing installer test registration must be inspected first.')
except FileNotFoundError:
    pass

def special_folder(identifier):
    result = ctypes.create_unicode_buffer(32768)
    assert ctypes.windll.shell32.SHGetFolderPathW(None, identifier, None, 0, result) == 0
    return Path(result.value)

with tempfile.TemporaryDirectory(prefix='opencowork-installer-') as directory:
    root = Path(directory)
    application = root / 'installed client'
    workspace = application / 'workspace'
    environment = {k: v for k, v in os.environ.items() if not k.startswith('OPENCOWORK_')}
    desktop_link = special_folder(0x10) / 'OpenCowork-InstallerTest.lnk'
    program_group = special_folder(0x02) / 'OpenCowork-InstallerTest'
    assert not desktop_link.exists() and not program_group.exists()

    def install_command(package, update=False, legacy_quoted=False):
        flags = ['/S', '/TESTMODE', *(['/UPDATE'] if update else [])]
        destination = '/D=' + str(application)
        if legacy_quoted:
            return subprocess.list2cmdline([str(package), *flags, destination])
        # NSIS reads the final installation directory directly from the command line.
        return subprocess.list2cmdline([str(package), *flags]) + ' ' + destination

    def install(update=False, legacy_quoted=False):
        result = subprocess.run(install_command(installer, update, legacy_quoted), executable=str(installer), env=environment, timeout=120)
        assert result.returncode == 0, result.returncode
        for name in ('opencowork-shell.exe', 'opencowork-desktop.exe', 'Uninstall.exe', 'installation.ini'):
            assert (application / name).is_file(), name
        assert desktop_link.is_file()
        assert (program_group / 'OpenCowork.lnk').is_file()
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, registration, access=winreg.KEY_READ | winreg.KEY_WOW64_64KEY) as key:
            assert winreg.QueryValueEx(key, 'InstallLocation')[0] == str(application)
            assert winreg.QueryValueEx(key, 'DisplayVersion')[0] == expected_version

    try:
        if previous:
            result = subprocess.run(install_command(previous), executable=str(previous), env=environment, timeout=120)
            assert result.returncode == 0, result.returncode
            (workspace / 'previous-version.txt').write_text('Preserve data from the previous release.', encoding='utf-8')
            previous_hash = hashlib.sha256((application / 'opencowork-desktop.exe').read_bytes()).hexdigest()
        install(update=previous is not None, legacy_quoted=previous is not None)
        if previous:
            assert (workspace / 'previous-version.txt').read_text(encoding='utf-8').startswith('Preserve data')
            assert hashlib.sha256((application / 'opencowork-desktop.exe').read_bytes()).hexdigest() != previous_hash
        (workspace / 'keep.txt').write_text('User files must survive upgrade and uninstall.', encoding='utf-8')
        configuration = configparser.ConfigParser()
        configuration.read(application / 'installation.ini', encoding='utf-8-sig')
        assert configuration['Installation']['TestMode'] == '1'
        first_hash = hashlib.sha256((application / 'opencowork-shell.exe').read_bytes()).hexdigest()
        install(update=True)
        assert hashlib.sha256((application / 'opencowork-shell.exe').read_bytes()).hexdigest() == first_hash
        assert (workspace / 'keep.txt').read_text(encoding='utf-8').startswith('User files')
        with socket.socket() as listener:
            listener.bind(('127.0.0.1', 0))
            port = listener.getsockname()[1]
        environment.update(OPENCOWORK_CONFIG_HOME=str(root / 'config'), OPENCOWORK_SHELL_PORT=str(port))
        host = subprocess.Popen([str(application / 'opencowork-shell.exe')], cwd=workspace, env=environment, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, creationflags=0x08000000)
        try:
            for _ in range(200):
                try:
                    connection = http.client.HTTPConnection('127.0.0.1', port, timeout=1)
                    connection.request('GET', '/api/health')
                    response = connection.getresponse()
                    body=response.read()
                    assert response.status in (200,204),(response.status,body)
                    connection.close()
                    break
                except OSError:
                    time.sleep(.05)
            else:
                raise AssertionError('Installed application did not become healthy')
            # The updater starts the installer before quitting its own host.
            # Verify that /UPDATE waits for the locked payload, then upgrades it.
            update_process = subprocess.Popen(install_command(installer, update=True), executable=str(installer), env=environment)
            time.sleep(1)
            assert update_process.poll() is None, 'Updater did not wait for the running host'
            host.terminate(); host.wait(10)
            assert update_process.wait(60) == 0
            assert hashlib.sha256((application / 'opencowork-shell.exe').read_bytes()).hexdigest() == first_hash
        finally:
            host.terminate()
            host.wait(10)
    finally:
        uninstaller = application / 'Uninstall.exe'
        if uninstaller.exists():
            result = subprocess.run([str(uninstaller), '/S'], timeout=60)
            assert result.returncode == 0
            # NSIS starts a temporary copy to finish removing the application.
            # The shell disappears before the desktop binary and metadata.
            payload = [application / name for name in (
                'opencowork-shell.exe', 'opencowork-desktop.exe', 'installation.ini', 'Uninstall.exe',
            )]
            for _ in range(200):
                if not any(path.exists() for path in payload):
                    break
                time.sleep(.05)
            assert not any(path.exists() for path in payload), [p for p in payload if p.exists()]
        assert not (application / 'opencowork-shell.exe').exists()
        assert not (application / 'opencowork-desktop.exe').exists()
        assert not desktop_link.exists() and not program_group.exists()
        assert (workspace / 'keep.txt').exists(), 'Uninstall removed user data'
        try:
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, registration):
                raise AssertionError('Uninstall registration was retained')
        except FileNotFoundError:
            pass
    print('PASS: silent install, desktop/start-menu shortcuts, uninstall registration, upgrade, installed host health and user-data-preserving uninstall')
