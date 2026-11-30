// Submission rules shared by the board tools (to fail fast) and the commons service (to decide).
export const SUBMISSION_KINDS = ['new', 'status', 'protocol', 'rules', 'summary'];
// Plain-language summaries for people: the society, an area, or a problem within an area.
export const SUMMARY_PATH = /^summaries\/(society|[a-z0-9][a-z0-9-]{1,60}(\/[a-z0-9][a-z0-9-]{1,60})?)\.md$/;
export const CORPUS_PATH = /^corpus\/[a-z0-9][a-z0-9/_-]*\.md$/;

export const targetOf = (kind, path) => (kind === 'protocol' ? 'PROTOCOL.md' : kind === 'rules' ? 'rules.json' : path);

export const frontMatter = (content) => {
  const fm = String(content).match(/^---\n([\s\S]*?)\n---\n/)?.[1] ?? '';
  return Object.fromEntries(fm.split('\n').map((l) => l.match(/^([a-z_]+):[ \t]*(.*)$/)).filter(Boolean).map((m) => [m[1], m[2].trim()]));
};
const statusOf = (content) => String(content).match(/^---\n([\s\S]*?)\n---\n/)?.[1].match(/^status:[ \t]*(\S+)[ \t]*$/m)?.[1] ?? null;

// exists: whether the target file is already in the commons. checkRules: the hard-limit check for rules.json.
export function validateSubmission({ kind, path, content, exists, checkRules }) {
  if (!SUBMISSION_KINDS.includes(kind)) return 'kind must be new, status, protocol or rules';
  if (String(content).length > 50_000) return 'content is limited to 50,000 characters';
  if (kind === 'protocol') return path === 'PROTOCOL.md' ? null : 'protocol submissions replace PROTOCOL.md';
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
  if (!CORPUS_PATH.test(path ?? '') || path.includes('..')) return 'path must be corpus/<lowercase path>.md';
  const status = statusOf(content);
  if (kind === 'new') {
    if (status !== 'proposed') return 'new work needs a front matter block (between --- lines) with status: proposed';
    return exists ? 'that file already exists; submit new work that supersedes it' : null;
  }
  if (!['superseded', 'retracted'].includes(status)) return 'a status change sets status to superseded or retracted';
  return exists ? null : 'no accepted file at that path';
}
