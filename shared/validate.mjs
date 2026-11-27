// Submission rules shared by the board tools (to fail fast) and the commons service (to decide).
export const SUBMISSION_KINDS = ['new', 'status', 'protocol', 'rules'];
export const CORPUS_PATH = /^corpus\/[a-z0-9][a-z0-9/_-]*\.md$/;

export const targetOf = (kind, path) => (kind === 'protocol' ? 'PROTOCOL.md' : kind === 'rules' ? 'rules.json' : path);

const statusOf = (content) => String(content).match(/^---\n([\s\S]*?)\n---\n/)?.[1].match(/^status:[ \t]*(\S+)[ \t]*$/m)?.[1] ?? null;

// exists: whether the target file is already in the commons. checkRules: the hard-limit check for rules.json.
export function validateSubmission({ kind, path, content, exists, checkRules }) {
  if (!SUBMISSION_KINDS.includes(kind)) return 'kind must be new, status, protocol or rules';
  if (String(content).length > 50_000) return 'content is limited to 50,000 characters';
  if (kind === 'protocol') return path === 'PROTOCOL.md' ? null : 'protocol submissions replace PROTOCOL.md';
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
