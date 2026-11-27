// Everything the launcher verifies before a session may start.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { REPO, REPO_ID, CHARTER_SHA256, MODELS, MODEL_MAX_AGE_DAYS, GATE, SAFETY } from '../shared/config.mjs';
import { github, rawFile } from '../shared/github.mjs';
import { repoState, isBlacklisted } from '../shared/state.mjs';
import { versionAtLeast } from './claude.mjs';

const DAY_MS = 86_400_000;

// Checks whose failure means "skip and maybe remove later" vs "remove now".
export async function projectChecks(cfg) {
  if (Date.now() > Date.parse(cfg.expires_at)) return { remove: 'install expired; run `spareminds renew` to continue' };

  const repo = await github(null).get(`/repos/${REPO}`).catch((e) => ({ error: e }));
  if (repo.error) return { fail: `repository unreachable (${repo.error.status ?? 'network'})` };
  if (REPO_ID && repo.id !== REPO_ID) return { fail: 'repository ID changed' };
  if (repo.archived || repo.disabled) return { fail: 'repository archived or disabled' };

  const charter = await rawFile(REPO, 'CHARTER.md');
  if (!charter) return { fail: 'charter missing' };
  if (crypto.createHash('sha256').update(charter).digest('hex') !== CHARTER_SHA256) return { fail: 'charter does not match its pinned checksum' };

  const state = await repoState();
  if (state.halted) return { remove: 'HALT is set' };
  if (isBlacklisted(state, cfg.github)) return { remove: 'this GitHub account is blacklisted' };
  const beat = Date.parse(state.heartbeat?.at ?? 0);
  if (!beat || Date.now() - beat > SAFETY.heartbeatMaxHours * 3_600_000) return { fail: 'heartbeat is stale' };

  const protocol = await rawFile(REPO, 'PROTOCOL.md');
  return { ok: true, charter, protocol: protocol ?? '' };
}

export function chooseModel(claudeVer) {
  const now = Date.now();
  return MODELS.find((m) => now - Date.parse(m.released) <= MODEL_MAX_AGE_DAYS * DAY_MS && (!m.minClaudeCode || versionAtLeast(claudeVer, m.minClaudeCode)))?.id ?? null;
}

// Minutes since the owner's newest Claude Code session activity.
export function ownerIdleMinutes() {
  const root = path.join(os.homedir(), '.claude', 'projects');
  let newest = 0;
  const walk = (dir, depth) => {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory() && depth < 2) walk(p, depth + 1);
      else if (e.isFile() && e.name.endsWith('.jsonl')) newest = Math.max(newest, fs.statSync(p).mtimeMs);
    }
  };
  walk(root, 0);
  return newest ? (Date.now() - newest) / 60_000 : Infinity;
}

export function usageGate(u) {
  const now = Date.now() / 1000;
  if (!u?.fiveHour || !u?.sevenDay) return 'usage numbers unavailable';
  const minutesLeft = (u.fiveHour.resetsAt - now) / 60;
  if (minutesLeft > GATE.windowTailMinutes) return `not in the last ${GATE.windowTailMinutes} minutes of the 5-hour window (${Math.round(minutesLeft)} left)`;
  if (u.fiveHour.utilization >= GATE.fiveHourMaxStart) return `5-hour usage at ${Math.round(u.fiveHour.utilization * 100)}%`;
  const weekElapsed = 1 - (u.sevenDay.resetsAt - now) / (7 * 86400);
  if (u.sevenDay.utilization > weekElapsed - GATE.weeklyPaceMargin) return `weekly usage ${Math.round(u.sevenDay.utilization * 100)}% is not behind pace`;
  return null;
}
