// Runs Claude Code headless and reads its usage-limit events.
import { spawn } from 'node:child_process';
import { resolveCommand, commandVersion } from './commands.mjs';

export const claudeVersion = () => commandVersion('claude');

export const versionAtLeast = (v, min) => {
  const a = v.split('.').map(Number), b = min.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return true;
};

// Spawn claude -p with stream-json output. onEvent sees every parsed line; return a reason to stop the run.
// check runs every 15 seconds too, so a stop is enforced while a long tool call prints nothing.
// The prompt goes right after -p because several flags (--tools, --allowedTools) take variable-length values.
export function runClaude(prompt, args, { cwd, onEvent, check, timeoutMs }) {
  return new Promise((resolve) => {
    const [bin, ...pre] = resolveCommand('claude') ?? ['claude'];
    const child = spawn(bin, [...pre, '-p', prompt, ...args, '--output-format', 'stream-json', '--verbose'], { cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let buf = '', stopped = null, result = null, stderr = '', killer = null;
    const stop = (why) => { if (!stopped) { stopped = why; child.kill('SIGTERM'); killer = setTimeout(() => child.kill('SIGKILL'), 10_000); } };
    const timer = setTimeout(() => stop('time limit'), timeoutMs);
    const poll = check && setInterval(() => { const why = check(); if (why) stop(why); }, 15_000);
    child.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        let ev; try { ev = JSON.parse(line); } catch { continue; }
        if (ev.type === 'result') result = ev;
        const why = onEvent?.(ev);
        if (why) stop(why);
      }
    });
    child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-2000); });
    child.on('error', (e) => { stderr = (stderr + `\n${e.message}`).slice(-2000); }); // 'close' still follows
    child.on('close', (code) => { clearTimeout(timer); clearTimeout(killer); clearInterval(poll); resolve({ code, stopped, result, stderr }); });
  });
}

export const usageOf = (ev) => {
  if (ev.type !== 'rate_limit_event') return null;
  const w = ev.rate_limit_info?.unifiedWindows ?? {};
  return { fiveHour: w.five_hour ?? null, sevenDay: w.seven_day ?? null };
};
