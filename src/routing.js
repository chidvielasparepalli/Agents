export const OFFICE_MANAGER = { id: 'office-manager', name: 'Office Manager' };

// The standalone office matches roster keywords locally. Industry profiles can replace them.
export const KEYS = {
  elead: ['summary', 'template', 'escalate', 'inbox', 'triage', 'email', 'gmail'], cmail: ['client email', 'client update', 'customer', 'reply', 'scope', 'kickoff'],
  imail: ['team inbox', 'internal', 'staff', 'calendar', 'thread'], vmail: ['vendor', 'supplier', 'sla', 'renewal', 'quote'],
  kmail: ['contractor', 'freelance', 'designer', 'developer', 'copywriter'],
  lexi: ['pipeline', 'call list', 'rep', 'sales', 'outreach', 'deal'], enzo: ['enrich', 'signup', 'verify', 'data'],
  ilm: ['inbound', 'qualify', 'warm lead', 'lead', 'website lead', 'discovery'], pros: ['prospect', 'prospecting', 'list', 'mine', 'find', 'companies', 'icp'],
  piper: ['proposal', 'pricing', 'seat', 'quote'], folo: ['follow', 'chase', 'nudge', 'demo'],
  mlead: ['content plan', 'calendar', 'budget', 'marketing summary', 'line-up'], riley: ['research', 'scan', 'trend', 'stat', 'source'], newt: ['newsletter', 'beehiiv', 'issue', 'subscriber', 'welcome'],
  gfx: ['design', 'graphic', 'thumbnail', 'image', 'creative', 'banner', 'card', 'cover'], ada: ['ad', 'ads', 'meta', 'ad campaign', 'campaign', 'spend', 'budget', 'variant'],
  iggy: ['instagram', 'post', 'hook', 'dm', 'story', 'carousel', 'schedule'], vid: ['video', 'reel', 'hyperframes', 'cut', 'render', 'edit', 'caption', 'clip', 'footage', 'teaser'],
  olead: ['renewal', 'escalate', 'board pack', 'operations summary', 'checklist'], scout: ['intel', 'competitor', 'rival', 'market', 'memo'], legal: ['contract', 'msa', 'terms', 'legal', 'clause', 'agreement'],
  comply: ['compliance', 'regulation', 'consent', 'privacy', 'retention', 'cookie'], report: ['report', 'kpi', 'board pack', 'roll-up', 'summary'],
  dash: ['dashboard', 'chart', 'tile', 'metric', 'view'],
  alead: ['cash', 'vendor', 'forecast', 'month-end', 'approve'], invo: ['invoice', 'invoicing', 'overdue', 'billing', 'credit note'],
  apay: ['bill', 'pay', 'payable', 'charge', 'contractor', 'subscription'], recon: ['reconcile', 'reconciliation', 'bank', 'stripe', 'match', 'statement'],
  dlead: ['risk', 'timeline', 'handover', 'staff', 'summary'], pco: ['project plan', 'project', 'milestone', 'schedule', 'sign-off', 'hours'],
  qa: ['qa', 'test', 'check', 'proof', 'bug', 'regression'], crep: ['report', 'status', 'results', 'monthly'],
  cass: ['asset', 'file', 'portal', 'library', 'export', 'logo'], dasst: ['design', 'mock', 'template', 'banner', 'brand sheet', 'resize'],
  ona: ['onboard', 'onboarding', 'kickoff', 'checklist', 'welcome'],
};

// Match words and phrases, including plurals. For example, "ad" must not match "read".
function normalize(text) {
  return String(text).toLowerCase().replace(/[^a-z0-9]+/g, ' ')
    .replace(/([a-z])ies\b/g, '$1y').replace(/([a-z]{2}[a-rt-z])s\b/g, '$1').trim();
}

export function matchAgent(text, candidates) {
  // Embedded examples are inputs to the job. A name inside sample HTML, for
  // instance, is a poor signal for deciding which desk should lint it.
  const request = ' ' + normalize(withoutExamples(text)) + ' ';
  const contains = term => request.includes(' ' + normalize(term) + ' ');
  const toolSeats = new Map();
  for (const a of candidates) for (const tool of a.tools || []) {
    toolSeats.set(tool, (toolSeats.get(tool) || 0) + 1);
  }
  // General work goes to the operations lead. For directed requests, use that pod's lead.
  let agent = candidates.find(a => a.id === 'olead') || candidates.find(a => a.lead) || candidates[0];
  let best = 0;
  for (const candidate of candidates) {
    let score = contains(candidate.name) ? 5 : 0;
    for (const key of KEYS[candidate.id] || []) {
      if (contains(key)) score += key.includes(' ') ? 2 : 1;
    }
    for (const tool of candidate.tools || []) {
      if (contains(tool)) score += 4 / toolSeats.get(tool);
    }
    if (score > best) { agent = candidate; best = score; }
  }
  return { agent, matched: best > 0 };
}

export function withoutExamples(text) {
  return String(text).replace(/```[\s\S]*?```|`[^`]*`/g, ' ')
    .replace(/<([a-z][\w-]*)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ');
}

// The exported HTML has no SDK. Simulate dispatch of distinct clauses to desks
// using the same industry-specific vocabulary as a standalone single-desk task.
export function demoAssignments(text, candidates, { max = 4, teamRequested = false } = {}) {
  const primary = matchAgent(text, candidates).agent;
  const pieces = [];
  if (max > 1) {
    const clauses = text.split(/(?:[.;\n]+|\s+(?:and(?: then)?|then|also)\s+)/i);
    for (const clause of clauses.map(c => c.trim()).filter(Boolean)) {
      const { agent, matched } = matchAgent(clause, candidates);
      if (!matched || pieces.some(p => p.agent === agent.id)) continue;
      pieces.push({ agent: agent.id, title: clause, state: 'next' });
      if (pieces.length === max) break;
    }
    if (pieces.length > 1) return pieces;
    if (teamRequested) {
      const others = candidates.filter(a => a.dept === primary.dept && a.id !== primary.id);
      if (others.length) {
        const reviewer = matchAgent(text, others).agent;
        return [{ agent: primary.id, title: text, state: 'next' }, { agent: reviewer.id, title: `Review the draft as ${reviewer.role}`, state: 'next' }];
      }
    }
  }
  return [{ agent: primary.id, title: text, state: 'next' }];
}
