import { OFFICE_MANAGER, matchAgent, withoutExamples } from './src/routing.js';

const str = { type: 'string' };
const list = items => ({ type: 'array', items });
const object = properties => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });

export function dispatchSchema(seats) {
  const seat = { type: 'string', enum: seats.map(a => a.id) };
  return object({
    agent: seat, title: str, plan: list(str), eta_minutes: { type: 'integer' }, why: str, needs_ok: { type: 'boolean' },
    combine: { type: 'string', enum: ['sections', 'synthesis'] }, pieces: list(object({ agent: seat, title: str, text: str, after: list(str) })),
  });
}

// A single specialist receives the owner's original brief. For a team, the first
// specialist hosts the result on their desk and the Office Manager writes it.
export function readDispatch(answer, { seats, max }) {
  const raw = answer.trim().replace(/^```(?:json)?\s*|\s*```$/gi, '');
  return validateDispatch(JSON.parse(raw), { seats, max });
}

export function validateDispatch(j, { seats, max }) {
  const roster = new Map(seats.map(a => [a.id, a]));
  if (!roster.has(j.agent) || !Array.isArray(j.pieces) || j.pieces.length > max) throw new Error('Use roster IDs and the allowed team size.');
  if (j.pieces.length && (j.pieces.length < 2 || j.agent !== j.pieces[0].agent)) throw new Error('Use no pieces for one worker, or list the primary worker first.');
  const taken = new Set();
  const pieces = j.pieces.map(p => {
    const seat = roster.get(p?.agent);
    if (!seat || taken.has(p.agent) || !p.title?.trim() || !p.text?.trim()) throw new Error('Give each piece a distinct worker, title and instruction.');
    if (!Array.isArray(p.after) || p.after.some(id => !taken.has(id))) throw new Error('A dependency must refer to a worker listed earlier.');
    taken.add(p.agent);
    return { agent: p.agent, dept: seat.department, title: p.title.trim().slice(0, 100), text: p.text.trim(), after: [...new Set(p.after)], state: 'next' };
  });
  return { ...j, dept: roster.get(j.agent).department, combine: j.combine === 'sections' ? 'sections' : 'synthesis', pieces };
}

// A planning timeout can precede a successful worker turn. Keep the original
// request intact for the worker unless it explicitly asks for independent jobs.
function rosterDispatch(text, seats, max) {
  const primary = matchAgent(text, seats).agent;
  const pieces = [];
  const asks = text.split(/(?:[.!?]\s+|\s+and\s+|\n+)/i);
  const titleOf = (clause, max = 70) => {
    const words = withoutExamples(clause).trim().replace(/^also\s+/i, '').replace(/[:.!?,\s]+$/, '');
    const title = words.length <= max ? words : words.slice(0, max + 1).replace(/\s+\S*$/, '').slice(0, max);
    return title.charAt(0).toUpperCase() + title.slice(1);
  };
  const action = /^(?:also\s+)?(?:use|lint|check|review|draft|write|prepare|list|find|make|design|create|research|compare|reconcile|summari[sz]e)\b/i;
  const sequential = /\b(?:then|afterwards|based on (?:those|these|the results)|using (?:those|these|its|their) (?:findings|results))\b/i.test(text);
  if (max > 1 && !sequential) {
    for (const clause of asks.map(c => c.trim()).filter(c => action.test(c))) {
      const { agent, matched } = matchAgent(clause, seats);
      if (!matched || pieces.some(p => p.agent === agent.id)) continue;
      pieces.push({ agent: agent.id, title: titleOf(clause), text: clause, after: [] });
    }
  }
  const independent = pieces.length > 1 && pieces.length <= max;
  const title = independent ? pieces.map(p => titleOf(p.title, Math.floor(84 / pieces.length))).join(' · ') : titleOf(text, 90);
  const plan = { agent: independent ? pieces[0].agent : primary.id, title,
    why: 'Matched the request to the office roster after the planning call timed out.', plan: [], combine: 'sections', pieces: independent ? pieces : [] };
  return { ...validateDispatch(plan, { seats, max }), routedByRoster: true };
}

export async function planRequest({ business, text, seats, rosterText, max, teamRequested, ask, effort }) {
  const system = `You are the ${OFFICE_MANAGER.name} at ${business}. Accept the owner's whole brief and assign the actual work to the best-qualified available specialists. ` +
    'Choose by the requested output and the specialist’s job and skills. Every worker receives relevant notes from the local studio vault. A request based on studio or office notes refers to this vault unless the owner names another source. ' +
    'The tool column lists each seat’s usual apps. Consider connected apps only for work that actually needs an external data source or action. A desk can use its expertise and local notes when its usual app is offline. A single job such as writing a sales email generally needs only one worker. ' +
    (max > 1 ? `When the brief requires distinct specialties or outputs, delegate to 2–${max} different seats, including across departments. Independent pieces start together. ` +
      'If a specialist needs another worker’s actual findings, list that source worker first and put its ID in the dependent piece’s after array. Assign each action once. ' +
      'You own final assembly and the office automatically saves your result locally. Only assign a separate editor or analyst when the owner requests specialized editing or analysis. ' : 'Assign this request to exactly one specialist. ') +
    'Cover the complete request and preserve its constraints. Return only the requested JSON object.';
  const schema = dispatchSchema(seats);
  const brief = `Roster (ID | department | job | tools | skills)\n${rosterText}\n\nOwner's request:\n${text}\n\n` +
    (teamRequested && max > 1 ? 'The owner specifically requested teamwork. Give each worker a distinct contribution.\n' : '') +
    `Return agent (primary worker ID), title (short imperative), plan (short steps), eta_minutes, why (one sentence), needs_ok ` +
    `(true for sending, posting, paying, deleting or changing external data), combine and pieces. Use combine="sections" when the owner wants distinct finished items together in a brief. ` +
    'Instruct each worker to return exactly their finished section. Use combine="synthesis" when the results need to be reconciled into a decision or rewritten as one narrative. For one worker, pieces is []. ' +
    'For multiple workers use [{"agent":"ID","title":"short assignment","text":"complete instruction for this specialist","after":[]}]. List the primary worker first.';
  let correction = '';
  for (let attempt = 0; attempt < 2; attempt++) {
    let answer;
    try { answer = await ask(system, brief + correction, { maxTokens: 2200, timeout: 50000, model: 'sonnet', effort, outputSchema: schema }); }
    catch (e) {
      if (!/timeout|timed out/i.test(e.message)) throw e;
      return rosterDispatch(text, seats, max);
    }
    try { return readDispatch(answer, { seats, max }); }
    catch (e) {
      if (attempt) throw new Error('The Office Manager could not produce a valid assignment. Please try the brief again.');
      correction = `\nCorrect the previous plan: ${e.message}`;
    }
  }
}

export function assembleSections(task, nameOf) {
  return [task.title, ...task.team.pieces.map(p => `${p.title} — ${nameOf(p.agent)}\n${p.result}`)].join('\n\n');
}
