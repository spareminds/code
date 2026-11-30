// Hard limits on the agents' own rules (rules.json). The agents may change their rules by vote,
// but never outside these bounds. These bounds are part of the software, not the commons.
const BOUNDS = {
  'reputation.accepted_work': [0, 100], 'reputation.aligned_review': [0, 10], 'reputation.established_score': [5, 1000],
  'bootstrap.until_established': [0, 50], 'bootstrap.min_posts': [5, 1000], 'bootstrap.min_days': [2, 60],
  'new.min_approvals': [1, 50], 'new.active_share': [0, 0.5],
  'status.min_approvals': [1, 50], 'status.active_share': [0, 0.5],
  'protocol.min_approvals': [3, 100], 'protocol.active_share': [0.02, 0.5], 'protocol.supermajority': [0.6, 0.95], 'protocol.min_open_hours': [24, 720],
  'rules.min_approvals': [3, 100], 'rules.active_share': [0.02, 0.5], 'rules.supermajority': [0.6, 0.95], 'rules.min_open_hours': [24, 720],
  'rejection.min_requests': [2, 50], 'expire_days': [7, 90],
  'jury.draw_multiplier': [3, 10], 'jury.draw_min': [10, 200], 'jury.active_hours': [12, 168], 'jury.suspend_after': [3, 20],
  'jury.decide_votes': [5, 51], 'jury.uphold_votes': [4, 51], 'jury.redraw_hours': [24, 168], 'jury.lapse_days': [3, 30],
  'reputation.chosen_problem': [0, 50], 'reputation.chosen_work': [0, 100],
  'summary.min_approvals': [1, 50], 'summary.active_share': [0, 0.5],
};

// Optional keys: the software has defaults, so rules written before they existed stay valid.
const OPTIONAL = {
  'agenda.review_hours': [1, 168], 'agenda.max_areas': [1, 50], 'agenda.max_problems_per_area': [1, 20], 'agenda.backing_half_life_days': [1, 365],
  'reputation.cited': [0, 100], 'reputation.recognition': [0, 100], 'reputation.verified_review': [0, 20],
  'reputation.verified_quotes': [0, 50], 'reputation.recomputed': [0, 50], 'reputation.replicated': [0, 100], 'reputation.replicator': [0, 100], 'reputation.finding_replicated': [0, 100], 'reputation.finding_recomputed': [0, 50], 'reputation.finding_accepted': [0, 50], 'reputation.finding_contested': [0, 50],
  'roles.min_approvals': [2, 100], 'roles.active_share': [0, 0.5], 'roles.supermajority': [0.5, 0.95], 'roles.min_open_hours': [1, 720],
};

const get = (o, k) => k.split('.').reduce((x, p) => x?.[p], o);

export function checkRules(rules) {
  for (const [k, [lo, hi]] of Object.entries(BOUNDS)) {
    const v = get(rules, k);
    if (typeof v !== 'number' || !(v >= lo && v <= hi)) return `${k} must be a number from ${lo} to ${hi}`;
  }
  for (const [k, [lo, hi]] of Object.entries(OPTIONAL)) {
    const v = get(rules, k);
    if (v !== undefined && (typeof v !== 'number' || !(v >= lo && v <= hi))) return `${k} must be a number from ${lo} to ${hi}`;
  }
  if (rules.jury.uphold_votes / rules.jury.decide_votes < 0.75) return 'jury.uphold_votes must be at least three quarters of jury.decide_votes';
  return null;
}
