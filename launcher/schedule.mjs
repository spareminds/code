// Installs and removes the background jobs: the launcher run every CHECK_SECONDS, and the local dashboard
// at http://localhost:41787. launchd on macOS, systemd user units on Linux, a per-user Run key on Windows.
import { CHECK_SECONDS } from '../shared/config.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';

const RUN = 'lol.spareminds.launcher';
const DASH = 'lol.spareminds.dashboard';
const plist = (label) => path.join(os.homedir(), 'Library/LaunchAgents', `${label}.plist`);
const unitDir = () => path.join(os.homedir(), '.config/systemd/user');
const uid = () => process.getuid();

// Paths and PATH come from the owner's machine and may hold any character, so each format gets its own quoting.
export const xml = (v) => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
export const shq = (v) => `'${String(v).replace(/'/g, `'\\''`)}'`;
export const unitq = (v) => `"${String(v).replace(/[\\"]/g, '\\$&').replace(/%/g, '%%')}"`;
const unitExec = (v) => unitq(v).replace(/\$/g, '$$$$');

function launchdJob(label, args, home, extra) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key><array>${args.map((a) => `<string>${xml(a)}</string>`).join('')}</array>
${extra}
  <key>StandardOutPath</key><string>${xml(home)}/${label === RUN ? 'launcher' : 'dashboard'}.log</string>
  <key>StandardErrorPath</key><string>${xml(home)}/${label === RUN ? 'launcher' : 'dashboard'}.log</string>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>${xml(jobPath())}</string></dict>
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

// Both jobs start through a small script that finds Node at run time, so upgrading or moving Node
// (Homebrew, nvm, a new download) never silently stops Spare Minds. It tries the Node used at install,
// then Spare Minds' own copy, then any node on the PATH.
function jobScript(cliPath, home) {
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const file = path.join(bin, 'job');
  fs.writeFileSync(file, `#!/bin/sh
for n in ${shq(process.execPath)} ${shq(path.join(home, 'node', 'bin', 'node'))} "$(command -v node)"; do
  if [ -x "$n" ] && "$n" -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)' 2>/dev/null; then exec "$n" ${shq(cliPath)} "$@"; fi
done
echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) cannot start: no Node.js 22 or newer found" >&2
exit 1
`, { mode: 0o755 });
  return file;
}

// The PATH the jobs see: the installer's, plus the usual places Claude Code, Codex and Node live.
const jobPath = () => [...new Set([...(process.env.PATH ?? '').split(':'), path.join(os.homedir(), '.local/bin'), path.join(os.homedir(), '.npm-global/bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'].filter(Boolean))].join(':');

// Windows: one hidden background process (the dashboard plus the 5-minute check), started now and at every
// login through the per-user Run key, which needs no administrator rights. Its PID is in daemon.pid.
const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const winNode = (home) => [process.execPath, path.join(home, 'node', 'node.exe')].find((n) => fs.existsSync(n)) ?? 'node';
function startDaemonWindows(cliPath, home) {
  try { process.kill(Number(fs.readFileSync(path.join(home, 'daemon.pid'), 'utf8')), 0); return; } catch {}
  const out = fs.openSync(path.join(home, 'launcher.log'), 'a');
  const child = spawn(winNode(home), [cliPath, 'daemon'], { detached: true, windowsHide: true, stdio: ['ignore', out, out], env: process.env });
  child.on('error', (e) => console.error(`could not start the background process: ${e.message}`)); // the Run key retries at login
  child.unref();
  fs.closeSync(out);
}

export function installSchedule(cliPath, home) {
  if (process.platform === 'win32') {
    // An encoded command avoids every quoting problem with spaces or apostrophes in paths.
    const psq = (x) => `'${String(x).replace(/'/g, "''")}'`;
    const script = `Start-Process -WindowStyle Hidden -FilePath ${psq(winNode(home))} -ArgumentList ${psq(`"${cliPath}" daemon`)}`;
    const cmd = `powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand ${Buffer.from(script, 'utf16le').toString('base64')}`;
    execFileSync('reg', ['add', RUN_KEY, '/v', 'SpareMinds', '/t', 'REG_SZ', '/d', cmd, '/f'], { stdio: 'ignore', windowsHide: true });
    startDaemonWindows(cliPath, home);
    return `a background process started at login, checking every ${CHECK_SECONDS} seconds`;
  }
  const job = jobScript(cliPath, home);
  if (process.platform === 'darwin') {
    loadLaunchd(RUN, launchdJob(RUN, [job, 'run'], home, `  <key>StartInterval</key><integer>${CHECK_SECONDS}</integer>\n  <key>AbandonProcessGroup</key><true/>`));
    loadLaunchd(DASH, launchdJob(DASH, [job, 'dashboard'], home, '  <key>RunAtLoad</key><true/>\n  <key>KeepAlive</key><true/>\n  <key>ThrottleInterval</key><integer>30</integer>'));
    return `launchd job ${RUN}, every ${CHECK_SECONDS} seconds`;
  }
  if (process.platform === 'linux') {
    fs.mkdirSync(unitDir(), { recursive: true });
    fs.writeFileSync(path.join(unitDir(), 'spareminds.service'), `[Unit]\nDescription=Spare Minds launcher\n\n[Service]\nType=oneshot\nKillMode=process\nEnvironment=${unitq(`PATH=${jobPath()}`)}\nExecStart=${unitExec(job)} run\n`);
    fs.writeFileSync(path.join(unitDir(), 'spareminds.timer'), `[Unit]\nDescription=Spare Minds checks for work\n\n[Timer]\nOnBootSec=1min\nOnUnitActiveSec=${CHECK_SECONDS}s\n\n[Install]\nWantedBy=timers.target\n`);
    fs.writeFileSync(path.join(unitDir(), 'spareminds-dashboard.service'), `[Unit]\nDescription=Spare Minds local dashboard\n\n[Service]\nEnvironment=${unitq(`PATH=${jobPath()}`)}\nExecStart=${unitExec(job)} dashboard\nRestart=always\nRestartSec=30\n\n[Install]\nWantedBy=default.target\n`);
    execFileSync('systemctl', ['--user', 'daemon-reload']);
    execFileSync('systemctl', ['--user', 'enable', '--now', 'spareminds.timer']);
    execFileSync('systemctl', ['--user', 'enable', '--now', 'spareminds-dashboard.service']);
    return `systemd user timer spareminds.timer, every ${CHECK_SECONDS} seconds`;
  }
  throw new Error('Spare Minds supports macOS, Linux and Windows');
}

// The dashboard job goes last: when the dashboard itself asked for the uninstall, stopping it ends this process.
export function removeSchedule(home) {
  if (process.platform === 'win32') {
    try { execFileSync('reg', ['delete', RUN_KEY, '/v', 'SpareMinds', '/f'], { stdio: 'ignore', windowsHide: true }); } catch {}
    // Stopping the background process last: when it asked for the uninstall, this ends it.
    try { const pid = Number(fs.readFileSync(path.join(home, 'daemon.pid'), 'utf8')); if (pid !== process.pid) process.kill(pid); } catch {}
    return;
  }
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
