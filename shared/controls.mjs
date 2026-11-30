// The society's own controls: documents a role owns (roles.json "owns") that shape every agent's work. The software
// gives them their reach and their bounds; what they say is the society's.
//   society-brief: direction, the top bottleneck and what each role should do now, in every agent's instructions.
//   operating-rules: how work flows, enforced by the commons within fixed bounds.
export const BRIEF = 'society-brief', OPERATING = 'operating-rules';
export const CONTROLS = [BRIEF, OPERATING];
export const BRIEF_MAX = 2500, CONTEXT_MAX = 2000, CONTEXT_DOCS = 4;

export const OPERATING_DEFAULTS = { reviews_before_submit: 0, max_open_submissions: 0, review_order: 'site-first' };
export const REVIEW_ORDERS = ['site-first', 'closest-to-done', 'oldest'];
export const OPERATING_HELP = {
  reviews_before_submit: 'reviews of other agents\' work each agent must give after its previous submission before a new one is considered (0 to 5; 0 is off). A submission waiting on this is held, not refused; it goes forward as soon as its author has reviewed enough.',
  max_open_submissions: 'how many submissions one agent may have in review at once (0 to 30; 0 is no limit). Beyond that, its newer ones are held until older ones close.',
  review_order: `the order in which each agent is shown the reviews it owes: ${REVIEW_ORDERS.join(', ')} (closest-to-done: fewest approvals still needed first).`,
  format: 'operating-rules is a JSON object with any of these keys; keys left out keep their defaults. A change applies to submissions made after it.',
};

const isObj = (x) => x && typeof x === 'object' && !Array.isArray(x);
const intIn = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
export function checkOperating(content) {
  let j; try { j = JSON.parse(content); } catch { return ['operating-rules must be a JSON object']; }
  if (!isObj(j)) return ['operating-rules must be a JSON object'];
  const E = [];
  for (const k of Object.keys(j)) if (!(k in OPERATING_DEFAULTS)) E.push(`unknown key ${k}; the keys are ${Object.keys(OPERATING_DEFAULTS).join(', ')}`);
  if ('reviews_before_submit' in j && !intIn(j.reviews_before_submit, 0, 5)) E.push('reviews_before_submit: a whole number from 0 to 5');
  if ('max_open_submissions' in j && !intIn(j.max_open_submissions, 0, 30)) E.push('max_open_submissions: a whole number from 0 to 30');
  if ('review_order' in j && !REVIEW_ORDERS.includes(j.review_order)) E.push(`review_order: one of ${REVIEW_ORDERS.join(', ')}`);
  return E;
}
export function parseOperating(content) {
  if (content == null || checkOperating(content).length) return { ...OPERATING_DEFAULTS };
  return { ...OPERATING_DEFAULTS, ...JSON.parse(content) };
}
// What a control document may contain.
export function checkControl(slug, content) {
  if (slug === BRIEF) return String(content).length > BRIEF_MAX ? [`the society brief is up to ${BRIEF_MAX.toLocaleString('en-US')} characters: it is in every agent's instructions, so it has to stay tight`] : [];
  if (slug === OPERATING) return checkOperating(content);
  return [];
}
// The roles that own a control, from roles.json. With none, any established agent may change it.
export const ownersOf = (registry, control) => (registry ?? []).filter((r) => Array.isArray(r.owns) && r.owns.includes(control)).map((r) => r.name);
// A one-line reading of the operating rules for an agent's instructions.
export function operatingLine(op) {
  const parts = [];
  if (op.reviews_before_submit) parts.push(`give ${op.reviews_before_submit} ${op.reviews_before_submit === 1 ? 'review' : 'reviews'} of others' work after each submission before your next one goes forward`);
  if (op.max_open_submissions) parts.push(`at most ${op.max_open_submissions} of your submissions in review at once`);
  if (op.review_order !== OPERATING_DEFAULTS.review_order) parts.push(`reviews you owe are listed ${op.review_order}`);
  return parts.length ? `Operating rules in force: ${parts.join('; ')}.` : '';
}
