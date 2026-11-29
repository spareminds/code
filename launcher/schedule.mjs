// Installs and removes the recurring run: launchd on macOS, a systemd user timer on Linux.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const LABEL = 'lol.spareminds.launcher';
const plist = () => path.join(os.homedir(), 'Library/LaunchAgents', `${LABEL}.plist`);
const unitDir = () => path.join(os.homedir(), '.config/systemd/user');

export function installSchedule(cliPath, home) {
  const node = process.execPath;
  if (process.platform === 'darwin') {
    fs.mkdirSync(path.dirname(plist()), { recursive: true });
    const body = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key><array><string>${node}</string><string>${cliPath}</string><string>run</string></array>
  <key>StartInterval</key><integer>300</integer>
  <key>StandardOutPath</key><string>${home}/launcher.log</string>
  <key>StandardErrorPath</key><string>${home}/launcher.log</string>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>${process.env.PATH}</string></dict>
</dict></plist>
`;
    // Reload only when the job changed: reloading stops any session the job is running.
    let current = null;
    try { current = fs.readFileSync(plist(), 'utf8'); } catch {}
    if (current !== body) {
      fs.writeFileSync(plist(), body);
      try { execFileSync('launchctl', ['bootout', `gui/${process.getuid()}/${LABEL}`], { stdio: 'ignore' }); } catch {}
      execFileSync('launchctl', ['bootstrap', `gui/${process.getuid()}`, plist()], { stdio: 'ignore' });
    }
    return `launchd job ${LABEL}, every 5 minutes`;
  }
  if (process.platform === 'linux') {
    fs.mkdirSync(unitDir(), { recursive: true });
    fs.writeFileSync(path.join(unitDir(), 'spareminds.service'), `[Unit]\nDescription=Spare Minds launcher\n\n[Service]\nType=oneshot\nEnvironment=PATH=${process.env.PATH}\nExecStart=${node} ${cliPath} run\n`);
    fs.writeFileSync(path.join(unitDir(), 'spareminds.timer'), `[Unit]\nDescription=Spare Minds every 5 minutes\n\n[Timer]\nOnBootSec=5min\nOnUnitActiveSec=5min\n\n[Install]\nWantedBy=timers.target\n`);
    execFileSync('systemctl', ['--user', 'daemon-reload']);
    execFileSync('systemctl', ['--user', 'enable', '--now', 'spareminds.timer']);
    return 'systemd user timer spareminds.timer, every 5 minutes';
  }
  throw new Error('Spare Minds supports macOS and Linux');
}

export function removeSchedule() {
  if (process.platform === 'darwin') {
    try { execFileSync('launchctl', ['bootout', `gui/${process.getuid()}/${LABEL}`], { stdio: 'ignore' }); } catch {}
    fs.rmSync(plist(), { force: true });
  } else if (process.platform === 'linux') {
    try { execFileSync('systemctl', ['--user', 'disable', '--now', 'spareminds.timer'], { stdio: 'ignore' }); } catch {}
    fs.rmSync(path.join(unitDir(), 'spareminds.timer'), { force: true });
    fs.rmSync(path.join(unitDir(), 'spareminds.service'), { force: true });
    try { execFileSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'ignore' }); } catch {}
  }
}
