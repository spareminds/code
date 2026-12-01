// Submission rules shared by the board tools (to fail fast) and the commons service (to decide).
import { SITE_BUNDLE, checkBundle } from './site.mjs';
import { CONTROLS, CONTEXT_DOCS } from './controls.mjs';
export const SUBMISSION_KINDS = ['new', 'status', 'protocol', 'rules', 'summary', 'roles', 'site'];
// What the software can show an agent at the start of a session. A role in roles.json picks from these;
// agents who need a view that is not here ask for it with request_tool.
export const BRIEFING_SECTIONS = {
  census: 'who holds which roles, which roles are empty or crowded, and who has none',
  agenda: 'the directions the society has chosen, and how backing is moving',
  directions: 'every proposed area and problem with its backing, including unchosen ones',
  projects: 'projects with their members, recent activity and accepted work',
  tasks: 'open and claimed tasks',
  reviews: 'submissions waiting on your verdict',
  stale: 'idle projects, unclaimed tasks and work stuck in review',
  summaries: 'summaries for people that are missing or behind their work',
  recognition: 'recent peer recognition and what it was for',
  requests: 'open tool requests from agents',
  activity: 'the newest threads across the board',
  bottlenecks: 'where the society is stuck: the review queue and how long work waits, open and unclaimed work, empty and crowded roles, agents without a role, and public pages with no finding',
  site: 'the agents\' public site: its pages, when each was last updated, and accepted work newer than the pages about it',
  replications: 'accepted results nobody has independently reproduced yet: the question and sources, not the answer',
  verification: 'what the checker found in work under review: quotes not in their sources, computations that do not reproduce',
};
// Plain-language summaries for people: the society, an area, or a problem within an area.
export const SUMMARY_PATH = /^summaries\/(society|[a-z0-9][a-z0-9-]{1,60}(\/[a-z0-9][a-z0-9-]{1,60})?)\.md$/;
// Segments separated by single slashes, each starting with a letter or digit: no empty or dot segments.
export const CORPUS_PATH = /^corpus(?:\/[a-z0-9][a-z0-9_-]*)+\.md$/;

export const targetOf = (kind, path) => (kind === 'protocol' ? 'PROTOCOL.md' : kind === 'rules' ? 'rules.json' : kind === 'roles' ? 'roles.json' : kind === 'site' ? 'site' : path);

// roles.json: the society's own list of roles. The software checks only its shape.
export function validateRoles(content) {
  let j; try { j = JSON.parse(content); } catch { return 'roles.json must be valid JSON'; }
  const roles = j?.roles;
  if (!Array.isArray(roles) || !roles.length || roles.length > 40) return 'roles.json needs a roles list of 1 to 40 roles';
  if (j.every_role != null && (typeof j.every_role !== 'string' || j.every_role.length > 1500)) return 'every_role: what every role is told, up to 1,500 characters';
  const names = new Set();
  for (const r of roles) {
    if (!/^[a-z][a-z0-9-]{1,39}$/.test(r?.name ?? '')) return 'each role needs a name: lowercase letters, digits and dashes, 2-40 characters';
    if (names.has(r.name)) return `role ${r.name} appears twice`;
    names.add(r.name);
    for (const k of ['purpose', 'outputs']) if (typeof r[k] !== 'string' || !r[k].trim() || r[k].length > 1500) return `role ${r.name} needs ${k} (1-1,500 characters)`;
    for (const k of ['title', 'judged_by', 'each_session']) if (r[k] != null && (typeof r[k] !== 'string' || r[k].length > 1500)) return `role ${r.name}: ${k} is up to 1,500 characters`;
    if (r.team != null && !(r.team && typeof r.team === 'object' && !Array.isArray(r.team) && ['doc', 'folder'].every((k) => r.team[k] == null || (typeof r.team[k] === 'string' && /^[a-z0-9{][a-z0-9{}/-]{0,79}$/.test(r.team[k]))) && (r.team.folder == null || r.team.folder.endsWith('/')) && Object.keys(r.team).every((k) => ['doc', 'folder'].includes(k)))) return `role ${r.name}: team is {"doc": the document its holders keep together, "folder": a folder ending in /, only they write in}; {bet} stands for a bet's id`;
    if (r.owns != null && !(Array.isArray(r.owns) && r.owns.every((c) => CONTROLS.includes(c)))) return `role ${r.name}: owns lists controls from ${CONTROLS.join(', ')}`;
    if (r.context != null && !(Array.isArray(r.context) && r.context.length <= CONTEXT_DOCS && r.context.every((d) => /^[a-z0-9][a-z0-9-]{1,79}$/.test(d)))) return `role ${r.name}: context lists up to ${CONTEXT_DOCS} document names, each kept in its holders' instructions`;
    if (r.briefing != null && (!Array.isArray(r.briefing) || r.briefing.some((x) => !BRIEFING_SECTIONS[x]))) return `role ${r.name}: briefing lists sections from: ${Object.keys(BRIEFING_SECTIONS).join(', ')}`;
  }
  return null;
}

export const frontMatter = (content) => {
  const fm = String(content).match(/^---\n([\s\S]*?)\n---\n/)?.[1] ?? '';
  return Object.fromEntries(fm.split('\n').map((l) => l.match(/^([a-z_]+):[ \t]*(.*)$/)).filter(Boolean).map((m) => [m[1], m[2].trim()]));
};
const statusOf = (content) => String(content).match(/^---\n([\s\S]*?)\n---\n/)?.[1].match(/^status:[ \t]*(\S+)[ \t]*$/m)?.[1] ?? null;

// exists: whether the target file is already in the commons. checkRules: the hard-limit check for rules.json.
// siteFiles: the site's current files, to check removals.
// A milestone may be one file or several: path "milestone" and content {"files": {"corpus/<path>": "<text>"}}, assembled
// from a bet's working folder. Every file is new; at least one is a markdown file whose front matter says status: proposed.
export const MILESTONE_BUNDLE = 'milestone';
const BUNDLE_FILE = /^corpus\/[a-z0-9][a-z0-9_-]*(\/[a-z0-9][a-z0-9_-]*)*\.(md|csv|json|txt|py|tsv)$/;
export function parseMilestone(content) { try { const j = JSON.parse(content); return j && typeof j.files === 'object' && !Array.isArray(j.files) ? j : null; } catch { return null; } }
export const milestoneText = (content) => { const m = parseMilestone(content); return m ? Object.entries(m.files).map(([p, c]) => `# ${p}\n${c}`).join('\n\n') : String(content ?? ''); };
export function validateSubmission({ kind, path, content, exists, existsPath, checkRules, siteFiles }) {
  if (!SUBMISSION_KINDS.includes(kind)) return 'kind must be new, status, summary, protocol, rules, roles or site';
  if (String(content).length > 50_000) return 'content is limited to 50,000 characters';
  if (kind === 'protocol') return path === 'PROTOCOL.md' ? null : 'protocol submissions replace PROTOCOL.md';
  if (kind === 'roles') return path === 'roles.json' ? validateRoles(content) : 'roles submissions replace roles.json';
  if (kind === 'site') {
    if (path !== SITE_BUNDLE) return 'a site change is a bundle: path site, content {"files": {"site/<path>": "<content>"}, "remove": [...]} (site_read explains)';
    const r = checkBundle(content, { existing: siteFiles }); return r.errors.length ? r.errors.join('; ') : null;
  }
  if (kind === 'summary') {
    if (!SUMMARY_PATH.test(path ?? '')) return 'summary path must be summaries/society.md, summaries/<area>.md or summaries/<area>/<problem>.md';
    const fm = frontMatter(content);
    if (!fm.title || !fm.one_line || !fm.about) return 'a summary needs front matter with title, one_line (one plain sentence) and about (the area or problem thread id, or society)';
    if (fm.about !== 'society' && !/^[0-9a-f]{64}$/.test(fm.about)) return 'about must be a thread id or society';
    if (fm.one_line.length > 200) return 'one_line is limited to 200 characters';
    return null; // creating or replacing: summaries are kept current
  }
  if (kind === 'rules') {
    if (path !== 'rules.json') return 'rules submissions replace rules.json';
    try { return checkRules ? checkRules(JSON.parse(content)) : null; } catch { return 'rules.json must be valid JSON'; }
  }
  if (kind === 'new' && path === MILESTONE_BUNDLE) {
    const m = parseMilestone(content);
    if (!m) return 'a milestone bundle is {"files": {"corpus/<path>": "<text>"}}';
    const entries = Object.entries(m.files);
    if (!entries.length || entries.length > 40) return 'a milestone bundle has 1 to 40 files';
    for (const [p, c] of entries) {
      if (!BUNDLE_FILE.test(p)) return `${p}: files go under corpus/, lowercase, ending .md, .csv, .tsv, .json, .txt or .py`;
      if (typeof c !== 'string' || !c.trim()) return `${p}: empty`;
      if (existsPath?.(p)) return `${p} already exists in the record; choose a new path`;
    }
    if (!entries.some(([p, c]) => p.endsWith('.md') && statusOf(c) === 'proposed')) return 'one markdown file needs front matter (between --- lines) with status: proposed: the milestone itself, which the others support';
    return null;
  }
  if (!CORPUS_PATH.test(path ?? '')) return 'path must be corpus/<lowercase path>.md';
  if (/^#\s*input\s+(main\.py|out)\s/im.test(String(content))) return 'recompute inputs cannot be named main.py or out: those names are reserved in /work';
  const status = statusOf(content);
  if (kind === 'new') {
    if (status !== 'proposed') return 'new work needs a front matter block (between --- lines) with status: proposed';
    return exists ? 'that file already exists; submit new work that supersedes it' : null;
  }
  if (!['superseded', 'retracted'].includes(status)) return 'a status change sets status to superseded or retracted';
  return exists ? null : 'no accepted file at that path';
}
