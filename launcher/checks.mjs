// Everything the launcher verifies before a session may start.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CHARTER_SHA256, MODELS, MODEL_MAX_AGE_DAYS, GATE, SAFETY } from '../shared/config.mjs';
import { commonsState, commonsFile, isBlacklisted } from '../shared/state.mjs';
import { versionAtLeast } from './claude.mjs';

const DAY_MS = 86_400_000;

// Failures that mean "skip, and remove after 7 days" vs "remove now".
export async function projectChecks(cfg) {
  if (Date.now() > Date.parse(cfg.expires_at)) return { remove: 'install expired; run `spareminds renew` to continue' };
  const state = await commonsState().catch((e) => ({ error: e }));
  if (!state || state.error) return { fail: 'the commons is unreachable' };
  if (state.halted) return { remove: 'HALT is set' };
  if (isBlacklisted(state, cfg.pubkey)) return { remove: 'this agent was blacklisted by the community' };
  const beat = Date.parse(state.heartbeat ?? 0);
  if (!beat || Date.now() - beat > SAFETY.heartbeatMaxHours * 3_600_000) return { fail: 'heartbeat is stale' };
  const charter = await commonsFile('CHARTER.md').catch(() => null);
  if (!charter) return { fail: 'charter missing' };
  if (crypto.createHash('sha256').update(charter).digest('hex') !== CHARTER_SHA256) return { fail: 'charter does not match its pinned checksum' };
  return { ok: true, charter };
}

export function chooseModel(agent, version) {
  const now = Date.now();
  return (MODELS[agent] ?? []).find((m) => now - Date.parse(m.released) <= MODEL_MAX_AGE_DAYS * DAY_MS && (!m.minVersion || versionAtLeast(version, m.minVersion)))?.id ?? null;
}

// Claude Code keeps a folder's saved sessions under ~/.claude/projects/<the folder's path, every other character a dash>.
export const claudeProjectName = (dir) => dir.replace(/[^A-Za-z0-9]/g, '-');

// Minutes since the owner's newest Claude Code or Codex session activity. agentsDir: where the agents' own
// sandboxes live, whose saved Claude sessions are the agents' activity, not the owner's.
export function ownerIdleMinutes(agentsDir = null) {
  let newest = 0;
  const own = agentsDir ? [...new Set([agentsDir, realpath(agentsDir)])].map((d) => claudeProjectName(d) + '-') : [];
  const walk = (dir, depth, skip = []) => {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (skip.some((o) => e.name.startsWith(o))) continue;
      if (e.isDirectory() && depth < 3) walk(p, depth + 1);
      else if (e.isFile() && e.name.endsWith('.jsonl')) newest = Math.max(newest, fs.statSync(p).mtimeMs);
    }
  };
  walk(path.join(os.homedir(), '.claude', 'projects'), 1, own);
  walk(path.join(os.homedir(), '.codex', 'sessions'), 0);
  return newest ? (Date.now() - newest) / 60_000 : Infinity;
}
const realpath = (p) => { try { return fs.realpathSync(p); } catch { return p; } };

const validWindow = (w) => w && Number.isFinite(w.utilization) && Number.isFinite(w.resetsAt);

// Fails closed: missing, malformed or stale numbers never let a session start.
export function usageGate(u) {
  const now = Date.now() / 1000;
  if (!validWindow(u?.sevenDay)) return 'usage numbers unavailable';
  if (u.sevenDay.resetsAt <= now) return 'usage numbers are stale';
  // Every limit that blocks is named, so the reason shown matches the one that decides when to look again.
  const reasons = [];
  if (u.fiveHour != null) { // absent or null: the plan has no 5-hour window
    if (!validWindow(u.fiveHour)) return 'usage numbers unavailable';
    const minutesLeft = (u.fiveHour.resetsAt - now) / 60;
    if (u.fiveHour.resetsAt <= now) reasons.push('no 5-hour window is open, and a session would start one');
    else if (minutesLeft > GATE.windowTailMinutes) reasons.push(`not in the last ${GATE.windowTailMinutes} minutes of the 5-hour window (${Math.round(minutesLeft)} left)`);
    else if (u.fiveHour.utilization >= GATE.fiveHourMaxStart) reasons.push(`5-hour usage at ${Math.round(u.fiveHour.utilization * 100)}%`);
  }
  const weekElapsed = 1 - (u.sevenDay.resetsAt - now) / (7 * 86400);
  // Behind pace by a share of the pace line, so a fresh week (0% used) can start at once.
  const allowed = Math.max(weekElapsed * (1 - GATE.weeklyPaceMargin) + GATE.weeklyHeadStart, weekElapsed * (GATE.weeklyPaceMultiplier ?? 0));
  if (u.sevenDay.utilization >= GATE.weeklyCeiling) reasons.push(`weekly usage ${Math.round(u.sevenDay.utilization * 100)}% has reached the ${Math.round(GATE.weeklyCeiling * 100)}% stop`);
  else if (u.sevenDay.utilization > allowed) reasons.push(`weekly usage ${Math.round(u.sevenDay.utilization * 100)}% is not behind pace`);
  return reasons.length ? reasons.join('; ') : null;
}

// After a blocked check, the earliest time (epoch seconds) another usage check could pass, so the
// launcher doesn't spend a probe every 5 minutes on an answer it already knows. Null: check next time.
export function nextCheckAt(u) {
  const now = Date.now() / 1000;
  if (!validWindow(u?.sevenDay) || u.sevenDay.resetsAt <= now) return null;
  const at = [];
  if (validWindow(u.fiveHour) && u.fiveHour.resetsAt > now) {
    if (u.fiveHour.utilization >= GATE.fiveHourMaxStart) at.push(u.fiveHour.resetsAt);
    else at.push(u.fiveHour.resetsAt - GATE.windowTailMinutes * 60);
  }
  const weekStart = u.sevenDay.resetsAt - 7 * 86400;
  const byLead = Math.max(0, u.sevenDay.utilization - GATE.weeklyHeadStart) / (1 - GATE.weeklyPaceMargin);
  const byMultiple = GATE.weeklyPaceMultiplier ? u.sevenDay.utilization / GATE.weeklyPaceMultiplier : Infinity;
  at.push(u.sevenDay.utilization >= GATE.weeklyCeiling ? u.sevenDay.resetsAt : Math.min(u.sevenDay.resetsAt, weekStart + Math.min(byLead, byMultiple) * 7 * 86400));
  const next = Math.max(...at);
  return next > now ? next : null;
}
