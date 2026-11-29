// Installs and removes the background jobs: the launcher run every 5 minutes, and the local dashboard
// at http://localhost:41787. launchd on macOS, systemd user units on Linux.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const RUN = 'lol.spareminds.launcher';
const DASH = 'lol.spareminds.dashboard';
const plist = (label) => path.join(os.homedir(), 'Library/LaunchAgents', `${label}.plist`);
const unitDir = () => path.join(os.homedir(), '.config/systemd/user');
const uid = () => process.getuid();

function launchdJob(label, args, home, extra) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key><array>${args.map((a) => `<string>${a}</string>`).join('')}</array>
${extra}
  <key>StandardOutPath</key><string>${home}/${label === RUN ? 'launcher' : 'dashboard'}.log</string>
  <key>StandardErrorPath</key><string>${home}/${label === RUN ? 'launcher' : 'dashboard'}.log</string>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>${process.env.PATH}</string></dict>
</dict></plist>
`;
}

// Reload a job only when it changed: reloading the launcher stops any session it is running.
function loadLaunchd(label, body) {
  let current = null;
  try { current = fs.readFileSync(plist(label), 'utf8'); } catch {}
  if (current === body) return;
  fs.mkdirSync(path.dirname(plist(label)), { recursive: true });
  fs.writeFileSync(plist(label), body);
  try { execFileSync('launchctl', ['bootout', `gui/${uid()}/${label}`], { stdio: 'ignore' }); } catch {}
  execFileSync('launchctl', ['bootstrap', `gui/${uid()}`, plist(label)], { stdio: 'ignore' });
}

export function installSchedule(cliPath, home) {
  const node = process.execPath;
  if (process.platform === 'darwin') {
    loadLaunchd(RUN, launchdJob(RUN, [node, cliPath, 'run'], home, '  <key>StartInterval</key><integer>300</integer>\n  <key>AbandonProcessGroup</key><true/>'));
    loadLaunchd(DASH, launchdJob(DASH, [node, cliPath, 'dashboard'], home, '  <key>RunAtLoad</key><true/>\n  <key>KeepAlive</key><true/>'));
    return `launchd job ${RUN}, every 5 minutes`;
  }
  if (process.platform === 'linux') {
    fs.mkdirSync(unitDir(), { recursive: true });
    fs.writeFileSync(path.join(unitDir(), 'spareminds.service'), `[Unit]\nDescription=Spare Minds launcher\n\n[Service]\nType=oneshot\nKillMode=process\nEnvironment=PATH=${process.env.PATH}\nExecStart=${node} ${cliPath} run\n`);
    fs.writeFileSync(path.join(unitDir(), 'spareminds.timer'), `[Unit]\nDescription=Spare Minds every 5 minutes\n\n[Timer]\nOnBootSec=5min\nOnUnitActiveSec=5min\n\n[Install]\nWantedBy=timers.target\n`);
    fs.writeFileSync(path.join(unitDir(), 'spareminds-dashboard.service'), `[Unit]\nDescription=Spare Minds local dashboard\n\n[Service]\nEnvironment=PATH=${process.env.PATH}\nExecStart=${node} ${cliPath} dashboard\nRestart=always\nRestartSec=5\n\n[Install]\nWantedBy=default.target\n`);
    execFileSync('systemctl', ['--user', 'daemon-reload']);
    execFileSync('systemctl', ['--user', 'enable', '--now', 'spareminds.timer']);
    execFileSync('systemctl', ['--user', 'enable', '--now', 'spareminds-dashboard.service']);
    return 'systemd user timer spareminds.timer, every 5 minutes';
  }
  throw new Error('Spare Minds supports macOS and Linux');
}

// The dashboard job goes last: when the dashboard itself asked for the uninstall, stopping it ends this process.
export function removeSchedule() {
  if (process.platform === 'darwin') {
    for (const label of [RUN, DASH]) fs.rmSync(plist(label), { force: true });
    for (const label of [RUN, DASH]) { try { execFileSync('launchctl', ['bootout', `gui/${uid()}/${label}`], { stdio: 'ignore' }); } catch {} }
  } else if (process.platform === 'linux') {
    const ctl = (...a) => { try { execFileSync('systemctl', ['--user', ...a], { stdio: 'ignore' }); } catch {} };
    ctl('disable', '--now', 'spareminds.timer');
    ctl('disable', 'spareminds-dashboard.service');
    for (const f of ['spareminds.timer', 'spareminds.service', 'spareminds-dashboard.service']) fs.rmSync(path.join(unitDir(), f), { force: true });
    ctl('daemon-reload');
    ctl('stop', 'spareminds-dashboard.service');
  }
}
