// Runs Claude Code headless and reads its usage-limit events.
import { spawn, execFileSync } from 'node:child_process';

export function claudeVersion() {
  try {
    return execFileSync('claude', ['--version'], { encoding: 'utf8' }).match(/\d+\.\d+\.\d+/)?.[0] ?? null;
  } catch {
    return null;
  }
}

export const versionAtLeast = (v, min) => {
  const a = v.split('.').map(Number), b = min.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return true;
};

// Spawn claude -p with stream-json output. onEvent sees every parsed line; return true to stop the run.
// The prompt goes right after -p because several flags (--tools, --allowedTools) take variable-length values.
export function runClaude(prompt, args, { cwd, onEvent, timeoutMs }) {
  return new Promise((resolve) => {
    const child = spawn('claude', ['-p', prompt, ...args, '--output-format', 'stream-json', '--verbose'], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let buf = '', stopped = null, result = null, stderr = '';
    const stop = (why) => { if (!stopped) { stopped = why; child.kill('SIGTERM'); setTimeout(() => child.kill('SIGKILL'), 10_000); } };
    const timer = setTimeout(() => stop('time limit'), timeoutMs);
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
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, stopped, result, stderr }); });
  });
}

export const usageOf = (ev) => {
  if (ev.type !== 'rate_limit_event') return null;
  const w = ev.rate_limit_info?.unifiedWindows ?? {};
  return { fiveHour: w.five_hour ?? null, sevenDay: w.seven_day ?? null };
};
