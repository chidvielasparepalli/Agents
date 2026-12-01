import { planAppWork, verifyAppWork } from './app-work.mjs';
import { cloudAccess, isCloud } from './cloud-access.mjs';
import { cloudDirectory, createCloudApplications } from './cloud-applications.mjs';
import { appSession } from './composio-project.mjs';
// Agents Office — the local server (Beta).
// Serves the office and makes it real on your own Claude login:
//   · the command bar routes a typed task through Claude to the right agent in the department
//   · the agent produces the deliverable, which is saved as a note in your brain folder
//   · the Brain is your vault's real wiki-link graph, rebuilt live as notes are written
//   · chat with any agent is a real conversation in that agent's persona, grounded in your notes
// Everything stays on this machine: data/tasks.json and <brain>/Agents Office/*.md.
//
//   npm start                 → http://localhost:4520
//   PORT=4600 npm start       → another port
//
// Claude backend: the Claude Code CLI (`claude -p`, your existing login) — or the official SDK
// if ANTHROPIC_API_KEY is set. AO_MODEL=<model> overrides the model.
//
// V3.1: the connectors are real — the MCP servers your Claude Code is connected to are what the
// top bar shows and what the agents can call (mcp.mjs); the roster is yours (office.agents.json,
// roster.mjs). Tool calls only happen on the CLI backend: the SDK path has no MCP servers.
// V3.2: how the work is done is yours too — each agent's `brief` (roster.mjs) and the skills
// bound to it (skills.mjs: skills/ + <brain>/Agents Office/skills/) go into every task and chat.
// V3.3: the agents learn — every "revise: …" is recorded and standing rules come back into the
// prompt (learn.mjs); a department lead interviews the owner in chat and writes the briefs and a
// skill for its team (onboard.mjs). Roster, skills and lessons are re-read before every task.
// V3.5: routines — the office keeps its own clock (routines.mjs + src/when.js). A routine in
// <brain>/Agents Office/routines.json fires at its minute whether or not the page is open; the
// server creates the task, runs it here, and a result that needs the owner's OK waits in
// WAITING ON APPROVAL until /approve (the agent then does the outbound step) or /reject (with a
// note, which the agent learns from). Emails, Accounting and Sales only in this release.
// V3.2 (16 Sep): AGENT TEAMS + CLAUDE IN CHROME. A team task (TEAM in the bar, "as a team" in the sentence,
// `team: true` on a routine) goes to the department lead, who plans the pieces; the office runs one
// Claude process per teammate at the same time (teams.mjs, pool of `teams.max`), keeps the shared
// piece list and the notes they leave each other on the task (`task.team`, polled by the page), and
// the lead writes the finished deliverable from the pieces. Every `claude -p` gets --chrome when
// `tools.browser` is on: the agents can drive the owner's own Chrome (mcp.mjs).
// V3.2.1: the CALENDAR (P). A task can be scheduled for a date (`at` on POST /api/tasks → state
// 'scheduled', `dueAt`; the clock below fires it, marked LATE if the office was off) and a routine
// can start from a date (`when.start`, src/when.js). Cancel = DELETE /api/tasks/:id.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { loadConfig, ROOT } from './config.mjs';
import { layoutGraph, readVault, readOfficeNotes } from './graph-build.mjs';
import { DEPTS, DEPT_KEYS } from './src/data.js';
import { OFFICE_MANAGER } from './src/routing.js';
import { assembleSections, planRequest } from './manager.mjs';
import * as mcp from './mcp.mjs';
import { createAppConnections } from './app-connections.mjs';
import { directMailRecipient, quotedMail, mailSchema, deliverMail } from './gmail-delivery.mjs';
import { applicationSettings } from './application-settings.mjs';
import { projectGmail } from './composio-project.mjs';
import { pairMac } from './bluebubbles.mjs';
import { loadRoster } from './roster.mjs';
import { loadSkills } from './skills.mjs';
import * as learn from './learn.mjs';
import * as onboard from './onboard.mjs';
import * as routines from './routines.mjs';
import * as usage from './usage.mjs';
import * as teams from './teams.mjs';
import { normModel, modelFor, modelArgs, modelId, modelName, MODEL_KEYS, DEFAULT_MODEL, normEffort, effortFor, effortName, EFFORT_KEYS } from './src/models.js';
import { parseWhen, describe, valid as validWhen, untilText } from './src/when.js';

const cfg = { ...loadConfig(), cloud: isCloud };
const access = cloudAccess({ password: process.env.AO_CLOUD_PASSWORD, frontendOrigin: process.env.AO_FRONTEND_ORIGIN });
const cloudApps = isCloud ? createCloudApplications() : null;
const codex = !isCloud && cfg.backend === 'codex' ? (await import('./codex-office.mjs')).createOfficeCodex(cfg) : null;
const HTML = path.join(ROOT, 'dist', 'command-centre-v2.html'); // built by build.mjs; shipped so npm start works without a build
const DATA = path.join(ROOT, 'data');
const FILE = path.join(DATA, 'tasks.json');
const BRAIN = cfg.brainPath;
const NOTES_DIR = path.join(BRAIN, 'Agents Office');
const CLI_CWD = path.join(os.tmpdir(), 'agents-office-cli'); // an empty cwd: no CLAUDE.md, no repo context
const version = (() => { try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version; } catch { return '?'; } })();
const RUN_TIMEOUT = Math.max(60, +cfg.timeout || 300) * 1000; // agents with tools take longer than a plain draft
if (codex) cfg.model = 'codex';
else { const m = normModel(cfg.model); if (cfg.model && !m) console.warn(`config: model must be sonnet, opus or fable (got "${cfg.model}") — using ${DEFAULT_MODEL}`); cfg.model = m || DEFAULT_MODEL; } // V3.6: three models, by name
{ const e = normEffort(cfg.effort); if (cfg.effort && !e) console.warn(`config: effort must be low, medium, high, xhigh or max (got "${cfg.effort}") — using the model's own`); cfg.effort = e || ''; } // V3.6.1: the office's effort, empty = the model's own
mcp.configure(cfg);
const TEAMS = teams.settings(cfg); // V3.2 (16 Sep): { enabled, max }
const roster = loadRoster(BRAIN);
const AGENTS = roster.agents; // id · department · lead · name · role · does · tools · brief
for (const w of roster.problems) console.warn('agents:', w);
let skills = loadSkills(BRAIN, AGENTS); // reloaded before every task and chat, so a new skill needs no restart
for (const w of skills.problems) console.warn('skills:', w);
// the roster's editable fields are re-read too (a brief written by the lead's interview, or by hand, lands without a restart)
function reloadRoster() {
  const r = loadRoster(BRAIN);
  for (const a of r.agents) { const cur = AGENTS.find(x => x.id === a.id); if (cur) Object.assign(cur, { name: a.name, role: a.role, does: a.does, tools: a.tools, brief: a.brief }); }
  if (r.problems.join() !== roster.problems.join()) for (const w of r.problems) console.warn('agents:', w);
  Object.assign(roster, { problems: r.problems, customised: r.customised, briefed: r.briefed, files: r.files });
}
const refreshSkills = () => { reloadRoster(); const s = loadSkills(BRAIN, AGENTS); if (s.problems.join() !== skills.problems.join()) for (const w of s.problems) console.warn('skills:', w); skills = s; return s; };
const leadOf = dept => AGENTS.find(a => a.department === dept && a.lead) || AGENTS.find(a => a.department === dept);
const setupMap = () => Object.fromEntries(DEPT_KEYS.map(k => [k, onboard.isSetUp(AGENTS, skills, k)]));

let backend = isCloud ? 'cloud' : codex ? 'codex-sdk' : 'claude-cli', sdk = null;
if (!isCloud && !codex && process.env.ANTHROPIC_API_KEY) {
  try {
    const { default: Anthropic } = await import('@anthropic-ai/sdk');
    sdk = new Anthropic(); backend = 'anthropic-sdk';
  } catch (e) { console.warn('SDK not installed (npm install @anthropic-ai/sdk) — using the Claude CLI:', e.message.split('\n')[0]); }
}

/* ---------- storage ---------- */
const load = () => { try { return JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { return []; } };
const save = list => { fs.mkdirSync(DATA, { recursive: true }); fs.writeFileSync(FILE, JSON.stringify(list, null, 2)); };
const nid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
/* ---------- the usage gauge (V3.6, A3): Claude's own numbers, the office's count underneath ---------- */
const USTATE = usage.loadState(DATA);
let usageCache = { at: 0, value: null, stale: true };
async function getUsage(force) {
  if (isCloud || codex) return { ...usage.fallback(USTATE), backend };
  if (!force && !usageCache.stale && usageCache.value && Date.now() - usageCache.at < 60000) return usageCache.value;
  const u = await usage.fetchUsage();
  const v = u.ok ? { ...u, office: usage.fallback(USTATE).window } : { ...usage.fallback(USTATE), reason: u.reason };
  usageCache = { at: Date.now(), value: v, stale: false };
  return v;
}
function bumpUsage(u) { if (!u) return; Object.assign(USTATE, usage.record(USTATE, u)); usage.saveState(DATA, USTATE); usageCache.stale = true; }
const slug = t => String(t).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);

/* ---------- ask Claude ---------- */
// askX → { text, tools }: tools = the MCP/web tools the agent actually called (for the office to
// light up). On the CLI the agent gets --allowedTools = every connected server the config allows
// (+ web); file tools, Bash and sub-agents stay off — the office is not a coding session.
// the model the agent's turn ran on: a --chrome run (V3.2 (16 Sep)) also reports a small Haiku helper call in modelUsage, so the first key is not the answer —
// prefer the key of the family we asked for, else the biggest non-Haiku talker
function ranOn(mu, want) {
  const keys = Object.keys(mu || {}); if (!keys.length) return null;
  const fam = normModel(want) || cfg.model;
  return keys.find(k => k.includes(fam)) || keys.filter(k => !/haiku/.test(k)).sort((a, b) => (mu[b].outputTokens || 0) - (mu[a].outputTokens || 0))[0] || keys[0];
}
async function askX(system, user, { maxTokens = 4000, tools = true, timeout = RUN_TIMEOUT, model = cfg.model, effort = null, outputSchema, appSteps, readOnly } = {}) {
  if (isCloud) throw new Error('Connect an AI provider in Settings to run office tasks.');
  if (codex) {
    await discovering;
    const result = await codex.ask(system, user, { tools, timeout, effort, outputSchema, appSteps, readOnly });
    bumpUsage(result.usage);
    return result;
  }
  if (sdk) {
    const res = await sdk.messages.create({ model: modelId(model), max_tokens: maxTokens, system, messages: [{ role: 'user', content: user }] });
    if (res.stop_reason === 'refusal') throw new Error('Claude declined this request');
    bumpUsage(res.usage);
    return { text: res.content.filter(b => b.type === 'text').map(b => b.text).join('\n').trim(), tools: [], usage: res.usage, modelId: res.model };
  }
  fs.mkdirSync(CLI_CWD, { recursive: true });
  const allowed = tools ? mcp.allowedTools() : [];
  const args = ['-p', user, '--output-format', 'stream-json', '--verbose', '--no-session-persistence', '--system-prompt', system,
    '--disallowedTools', 'Bash,Edit,Write,Read,Glob,Grep,Agent,NotebookEdit,Task' + (allowed.includes('WebFetch') ? '' : ',WebFetch,WebSearch')];
  if (allowed.length) args.push('--allowedTools', allowed.join(','));
  args.push(...(tools ? mcp.cliArgs() : ['--no-chrome'])); // V3.2 (16 Sep): the owner's Chrome, when tools.browser is on
  args.push(...modelArgs(model, effort));
  const env = { ...process.env }; delete env.CLAUDECODE; // the CLI refuses to nest inside another Claude Code session
  return new Promise((resolve, reject) => {
    const p = spawn('claude', args, { cwd: CLI_CWD, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '', text = '', used = [], gotResult = false, usageOut = null, modelUsed = null;
    const timer = setTimeout(() => { p.kill('SIGKILL'); reject(new Error(`Claude took longer than ${timeout / 1000} s`)); }, timeout);
    const feed = line => {
      if (!line.trim()) return;
      let j; try { j = JSON.parse(line); } catch { return; }
      if (j.type === 'system' && j.subtype === 'init') mcp.fromInit(j);
      if (j.type === 'assistant' && j.message?.content) for (const b of j.message.content) if (b.type === 'tool_use' && b.name && !used.includes(b.name)) used.push(b.name);
      if (j.type === 'result') { gotResult = true; text = String(j.result || '').trim(); if (j.is_error && !text) text = ''; usageOut = j.usage || null; modelUsed = ranOn(j.modelUsage, model); }
    };
    p.stdout.on('data', d => { out += d; let i; while ((i = out.indexOf('\n')) >= 0) { feed(out.slice(0, i)); out = out.slice(i + 1); } });
    p.stderr.on('data', d => { err += d; });
    p.on('error', e => { clearTimeout(timer); reject(new Error(e.code === 'ENOENT' ? 'Claude Code is not installed (claude not found on PATH)' : e.message)); });
    p.on('close', code => {
      clearTimeout(timer); feed(out);
      if (code !== 0 && !gotResult) return reject(new Error(`claude exited ${code}${err ? ': ' + err.trim().slice(0, 300) : ''}`));
      if (!gotResult) { try { text = String(JSON.parse(out).result || '').trim(); } catch { text = out.trim(); } }
      bumpUsage(usageOut);
      resolve({ text, tools: used, usage: usageOut, modelId: modelUsed });
    });
  });
}
const ask = async (system, user, opts) => (await askX(system, user, { tools: false, ...opts })).text;

/* ---------- the brain: graph + context ---------- */
let graph = { notes: 0, nodes: [], links: [], floor: [] };
async function rebuildGraph() {
  try { graph = await layoutGraph(BRAIN); } catch (e) { console.warn('brain graph failed:', e.message); }
  return graph;
}
function vaultIndex() { // name → text (vault notes + live office notes)
  const { notes } = readVault(BRAIN); const m = new Map();
  for (const [name, n] of notes) m.set(name, n.text);
  for (const n of readOfficeNotes(BRAIN)) m.set(n.name, n.text);
  return m;
}
function businessContext(index) {
  const bits = [];
  for (const k of ['CLAUDE', 'index', 'business-model', 'voice']) if (index.has(k)) bits.push(`--- ${k}.md ---\n${index.get(k).slice(0, 1200)}`);
  return bits.join('\n\n');
}
// the notes an agent would read for this task: name/word overlap, department MOC first
function relevantNotes(index, dept, text, n = 4) {
  const words = new Set(String(text).toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length > 3));
  const mocName = { emails: 'MOC-Emails', sales: 'MOC-Sales', marketing: 'MOC-Marketing', ops: 'MOC-Operations', fin: 'MOC-Finance', delivery: 'MOC-Delivery' }[dept];
  const scored = [];
  for (const [name, txt] of index) {
    if (['CLAUDE', 'index', 'log'].includes(name)) continue;
    const hay = (name + ' ' + txt.slice(0, 1500)).toLowerCase();
    let s = 0; for (const w of words) if (hay.includes(w)) s += name.toLowerCase().includes(w) ? 3 : 1;
    if (name === mocName) s += 2;
    if (s) scored.push([s, name]);
  }
  scored.sort((a, b) => b[0] - a[0]);
  const picks = scored.slice(0, n).map(x => x[1]);
  if (mocName && index.has(mocName) && !picks.includes(mocName)) picks.push(mocName);
  return picks;
}
function contextText(index, names) {
  return names.map(n => `--- ${n}.md ---\n${(index.get(n) || '').slice(0, 1800)}`).join('\n\n');
}

/* ---------- the roster and task routing ---------- */
const persona = a => `${a.name}${a.lead ? ' (lead)' : ''} · ${a.role} · ${a.does}`;
// what an agent is told about itself: the job, the owner's standing instructions, the skills it follows
function agentBrief(a) {
  const lessons = learn.promptText(BRAIN, a);
  return (a.brief ? `\nSTANDING INSTRUCTIONS FROM THE OWNER\n${a.brief}\n` : '') + (skills.promptText(a) ? `\n${skills.promptText(a)}\n` : '') + (lessons ? `\n${lessons}\n` : '');
}
const toolKeys = names => [...new Set(names.map(n => /^mcp__/.test(n) ? mcp.keyOf(n) : n === 'WebSearch' || n === 'WebFetch' ? 'web' : null).filter(Boolean))];
async function route(text, department, { max = 1, teamRequested = false } = {}) {
  refreshSkills();
  await discovering;
  const candidates = department ? AGENTS.filter(a => a.department === department) : AGENTS;
  const seats = candidates.map(a => {
    const sk = skills.names(a);
    return `- ${a.id} | ${DEPTS[a.department].name} | ${persona(a)} | tools: ${a.tools.join(', ')} | skills: ${sk.join(', ')}`;
  }).join('\n');
  const connected = mcp.usable().map(s => s.name).join(', ') || 'none';
  const j = await planRequest({ business: cfg.name, text, seats: candidates, rosterText: `${seats}\n\nCurrently connected apps: ${connected}`, max, teamRequested, ask, effort: codex ? 'low' : null });
  return { dept: j.dept, agent: j.agent, pieces: j.pieces, combine: j.combine, routedByRoster: j.routedByRoster, title: String(j.title || text).slice(0, 90), plan: Array.isArray(j.plan) ? j.plan.slice(0, 4).map(String) : [],
    eta: Number.isFinite(j.eta_minutes) ? j.eta_minutes : 30, why: String(j.why || ''), needsOk: typeof j.needs_ok === 'boolean' ? j.needs_ok : routines.guessNeedsOk(text) };
}
// the system prompt every agent run starts from: who it is, its brief, skills and lessons, its tools, the company, the notes for this task
function agentSystem(a, index, read, { extra = '', words = 260 } = {}) {
  const d = DEPTS[a.department];
  return `You are ${a.name}, ${a.role || 'an agent'}, in the ${d.name} department of ${cfg.name}. ${a.does}\n${agentBrief(a)}` + (extra ? `\n${extra}\n` : '') +
    'Write the finished deliverable itself, not a description of what you would do. Plain text: a short heading, then short sections or bullets. ' +
    `At most ${words} words unless a skill or the owner\'s instructions set a different shape — those win. No preamble, no sign-off. Ground it in the company notes below; where a fact is missing, make a reasonable assumption and mark it (assumed). ` +
    'If you used a tool, say so in one line at the end ("Used: Gmail — searched the client thread").\n\n' +
    `${mcp.promptText(a.tools)}\n\nCOMPANY NOTES\n${businessContext(index)}\n\nNOTES YOU READ FOR THIS TASK\n${contextText(index, read)}`;
}
const modeLineFor = (mode, task) => mode === 'draft' ? '\nPrepare everything, but send, post, pay or change NOTHING outside this machine: the owner reads this first and approves it. End with one line saying exactly what will go out when approved (or that nothing needs to).'
  : mode === 'approve' ? `\nThe owner has APPROVED the draft below. Carry out the outbound step now, exactly as drafted, with your tools (send, post, update). If a tool you need is not connected, say so and show what you would have sent. Then report in one short section: what went out, to whom, and anything that did not.\nApproved draft:\n${task.draft || task.result}` : '';
const pickFor = (task, a) => { // model + effort: four places, one precedence (task > routine > agent > office)
  const pick = codex ? { model: 'codex', from: 'office' } : modelFor({ task: task.model, routine: task.routineModel, agent: a.model, office: cfg.model });
  const eff = effortFor({ task: task.effort, routine: task.routineEffort, agent: a.effort, office: cfg.effort, model: pick.model });
  return { pick, eff };
};
// persist a task mid-run (a team's pieces move while the run is still going; the page polls /api/tasks)
function persist(task) { const l = load(); const i = l.findIndex(t => t.id === task.id); if (i >= 0) { l[i] = task; save(l); } }
async function workInApps(task, assignment, system, user, options, mode, feedback) {
  await currentCatalog(false);
  const readOnly = mode === 'draft' || mode === 'routine';
  const request = feedback ? task.text + '\nOwner correction: ' + feedback : task.text;
  const steps = await planAppWork(ask, mcp.summary().servers, request, assignment, readOnly);
  if (steps.length && !codex) throw new Error('Select the Codex backend for verified connected-app execution.');
  if (!codex) return askX(system, user, options);
  const instructions = steps.length ? '\nExecute the owner’s requested operations using these connected tools. Inspect each result. Finish any required saving step and return the actual editable link or provider receipt. If an operation fails, identify it clearly. Use only the owner’s account and request.\n' + JSON.stringify(steps) : '';
  const continuation = task.appProgress?.length ? '\nPrevious provider operations on this task. Resume any pending job using its ID and check for existing resources before a write.\n' + JSON.stringify(task.appProgress) : '';
  const outcome = await askX(system + instructions, user + continuation, { ...options, appSteps: steps, readOnly });
  if (outcome.evidence?.length) {
    const refs = outcome.evidence.map(({ app, tool, result }) => {
      const identifiers = [...new Set(result.match(/\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\b|https:\/\/www\.canva\.com\/design\/[A-Za-z0-9_/-]+/gi) || [])].slice(0, 6);
      return { app, tool, identifiers };
    });
    task.appProgress = [...(task.appProgress || []), ...refs].slice(-60);
    persist(task);
  }
  try {
    await verifyAppWork(ask, steps, outcome.evidence || [], outcome.text, assignment ? { request, assignment } : request, readOnly);
  } catch (error) {
    outcome.issue = error.message;
    outcome.text = 'Incomplete. ' + error.message + '\n\nAgent report\n' + outcome.text;
  }
  return outcome;
}
async function run(task, feedback, mode) { // mode: undefined (a task from the bar) · 'routine' (read-only routine) · 'draft' (routine that waits for the OK) · 'approve' (the owner ticked it)
  if (task.team && (TEAMS.enabled || task.team.lead === OFFICE_MANAGER.id)) {
    if (mode === 'approve') return runTeamLead(task, feedback, mode); // the outbound step after the OK is the lead's alone
    if (feedback && task.team.pieces?.some(piece => piece.error)) return runTeam(task, mode, feedback);
    if (feedback && task.team.pieces?.length) return runTeamLead(task, feedback, mode); // "revise: …" reworks the final from the same pieces
    return runTeam(task, mode);
  }
  const a = AGENTS.find(x => x.id === task.agent);
  refreshSkills();
  const index = vaultIndex();
  const read = relevantNotes(index, a.department, task.title + ' ' + task.text);
  const system = agentSystem(a, index, read);
  const routineLine = task.routine ? `\nThis is a routine (${task.when}): it runs on the office's own clock and the owner is not at the keyboard. It is now ${new Date().toLocaleString([], { weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' })}${task.late ? `; this run is late, it was due ${new Date(task.due).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' })}` : ''}. Do the work for now.`
    : task.dueAt ? `\nThis task was scheduled in advance for ${new Date(task.dueAt).toLocaleString([], { weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' })} and is running now; the owner is not at the keyboard${task.late ? ' and this run is late' : ''}. Do the work for now.` : '';
  const modeLine = modeLineFor(mode, task);
  const user = `Task: ${task.title}\nOwner's request: ${task.text}` + (task.plan?.length ? `\nAgreed plan: ${task.plan.join(' → ')}` : '') + routineLine + modeLine +
    (feedback && mode !== 'approve' ? `\n\nThe owner reviewed your previous version and asked for changes: "${feedback}"\nPrevious version:\n${task.result}` : '');
  const { pick, eff } = pickFor(task, a);
  const { text, tools, modelId: ran, issue } = await workInApps(task, null, system, user, { model: pick.model, effort: eff.effort }, mode, feedback);
  if (!text) throw new Error('Claude returned nothing');
  const incompleteMail = directMailRecipient(task.text) && !tools.some(t => /__gmail__(?:send_message|email_send_draft)$/.test(t)) &&
    /unsent|not sent|could(?:n’t|n't| not) send|cannot (?:send|approve)|requires approval|blocked draft|ready for approval/i.test(text);
  return { result: text, error: !!issue || !!incompleteMail, read, tools: toolKeys(tools), used: mcp.namesOf(tools), skills: skills.names(a), modelUsed: pick.model, modelFrom: pick.from, modelId: ran, effortUsed: eff.effort || '', effortFrom: eff.from };
}

/* ---------- V3.2 (16 Sep) Agent Teams: the lead plans, the desks work at once, the lead writes the final ---------- */
const nameOf = id => id === OFFICE_MANAGER.id ? OFFICE_MANAGER.name : id === 'lead' ? 'the lead' : (AGENTS.find(a => a.id === id)?.name || id);
const routineLineFor = task => task.routine ? `\nThis is a routine (${task.when}): it runs on the office's own clock and the owner is not at the keyboard. It is now ${new Date().toLocaleString([], { weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' })}. Do the work for now.`
  : task.dueAt ? `\nThis task was scheduled in advance for ${new Date(task.dueAt).toLocaleString([], { weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' })} and is running now; the owner is not at the keyboard. Do the work for now.` : '';
async function runTeam(task, mode, retryFeedback) {
  const managed = task.team.lead === OFFICE_MANAGER.id;
  const lead = managed ? OFFICE_MANAGER : AGENTS.find(x => x.id === task.agent);
  refreshSkills();
  const index = vaultIndex();
  const max = TEAMS.max;
  if (!managed) {
    // Department-led routines and explicitly scoped teams plan when they run.
    const dept = lead.department;
    const seats = AGENTS.filter(a => a.department === dept).map(a => ({ ...a, skills: skills.names(a) }));
    const size = Math.min(max, teams.askedSize(task.text) || max);
    const pp = teams.planPrompt({ business: cfg.name, deptName: DEPTS[dept].name, lead, seats, text: task.text, title: task.title, max: size, notes: contextText(index, relevantNotes(index, dept, task.title + ' ' + task.text, 3)).slice(0, 4000) });
    let plan;
    try { plan = teams.parsePlan(await ask(pp.system, pp.user, { maxTokens: 1400, timeout: 150000, model: 'sonnet' }), { seats, lead, max: size, fallback: task }); }
    catch { plan = teams.parsePlan('', { seats, lead, max: size, fallback: task }); }
    Object.assign(task.team, { max: size, pieces: plan.pieces.map(p => ({ ...p, state: 'next' })), messages: [], why: plan.why, solo: plan.solo, plannedAt: Date.now() });
    persist(task);
  }
  console.log(`  ⚑ ${task.id} assigned by ${nameOf(lead.id)}: ${task.team.pieces.map(p => p.agent).join(' + ')}`);
  const ids = task.team.pieces.map(p => p.agent);
  await teams.workPlan(task.team.pieces, max, async (piece, inputs) => {
    if (retryFeedback && piece.state === 'done' && !piece.error) return;
    const a = AGENTS.find(x => x.id === piece.agent);
    piece.state = 'doing'; piece.startedAt = Date.now(); persist(task);
    try {
      const failed = inputs.filter(p => p.error);
      if (failed.length) throw new Error('Missing work from ' + failed.map(p => nameOf(p.agent)).join(', '));
      const read = relevantNotes(index, a.department, piece.title + ' ' + piece.text, 3);
      const system = agentSystem(a, index, read, { extra: teams.teamSection({ me: a, lead, pieces: task.team.pieces, nameOf }), words: 220 });
      const user = (retryFeedback ? 'Owner correction: ' + retryFeedback + '\n' : '') + `Task (the whole request, for context): ${task.title}\nOwner's request: ${task.text}\n\nYOUR PIECE: ${piece.title}\n${piece.text}` + routineLineFor(task) + (mode === 'draft' ? modeLineFor('draft', task) : '') +
        (inputs.length ? '\n\nCompleted work for your reference:\n' + inputs.map(p => `${nameOf(p.agent)} — ${p.title}\n${p.result}`).join('\n\n') : '');
      const { pick, eff } = pickFor(task, a);
      const { text, tools, modelId: ran, issue } = await workInApps(task, piece.text, system, user, { model: pick.model, effort: eff.effort }, mode, retryFeedback);
      const { body, messages } = teams.parseMessages(text, ids);
      Object.assign(piece, { result: body || 'The specialist returned no deliverable.', tools: toolKeys(tools), used: mcp.namesOf(tools), read, modelId: ran, error: !!issue || !body });
      for (const m of messages) task.team.messages.push({ from: a.id, to: m.to === lead.id ? 'lead' : m.to, text: m.text, at: Date.now() });
    } catch (e) { Object.assign(piece, { result: 'Could not complete this piece: ' + e.message, error: true }); }
    piece.state = piece.error ? 'failed' : 'done'; piece.doneAt = Date.now(); persist(task);
    console.log(`    ${piece.error ? '✗' : '✓'} ${a.name}: ${piece.title} (${(piece.result || '').length} chars${piece.tools?.length ? ', tools: ' + piece.tools.join(' ') : ''})`);
  });
  // 3. the final — the lead writes the deliverable from the pieces and the notes
  return runTeamLead(task, null, mode);
}
async function runTeamLead(task, feedback, mode) {
  const lead = AGENTS.find(x => x.id === task.agent), tm = task.team;
  refreshSkills();
  const index = vaultIndex();
  const read = relevantNotes(index, lead.department, task.title + ' ' + task.text);
  const managed = tm.lead === OFFICE_MANAGER.id;
  const system = managed ? `You are the ${OFFICE_MANAGER.name} of ${cfg.name}. Return one finished answer from the actual results of the assignments you delegated. Preserve the requested deliverables and constraints. Explicitly identify missing work. Never claim an action a worker did not report completing.\n\nCompany context\n${businessContext(index)}` :
    agentSystem(lead, index, read, { extra: 'TEAM\nYou lead this team. Write the finished deliverable from the work your teammates delivered.', words: 450 });
  const user = teams.synthPrompt({ task, pieces: tm.pieces || [], messages: tm.messages || [], nameOf, feedback: mode === 'approve' ? null : feedback }) + routineLineFor(task) + modeLineFor(mode, task);
  const { pick, eff } = pickFor(task, lead);
  const combineOnly = managed && mode !== 'approve';
  let final;
  if (combineOnly && !feedback && tm.combine === 'sections') {
    final = { text: assembleSections(task, nameOf), tools: [], modelId: null };
    tm.compilation = 'sections';
  } else {
    try {
      const execute = mode === 'approve' ? (sys, prompt, opts) => workInApps(task, task.draft, sys, prompt, opts, mode) : askX;
      final = await execute(system, user, { model: pick.model, effort: eff.effort || (codex && combineOnly ? 'low' : null), maxTokens: 6000,
        timeout: combineOnly && !eff.effort ? Math.min(RUN_TIMEOUT, 90000) : RUN_TIMEOUT, tools: !combineOnly });
      if (!final.text) throw new Error('The coordinator returned an empty deliverable.');
      if (managed) tm.compilation = 'manager';
    } catch (e) {
      if (!combineOnly || feedback) throw e;
      // Deliver the finished work without repeating any specialist's tool actions.
      tm.compilation = 'specialist-results';
      final = { text: assembleSections(task, nameOf), tools: [], modelId: null };
      console.warn('Office Manager returned the specialists’ results directly:', e.message);
    }
  }
  const { text, tools, modelId: ran } = final;
  const allTools = [...new Set([...(tm.pieces || []).flatMap(p => p.tools || []), ...toolKeys(tools)])];
  const allUsed = [...new Set([...(tm.pieces || []).flatMap(p => p.used || []), ...mcp.namesOf(tools)])];
  const allRead = [...new Set([...read, ...(tm.pieces || []).flatMap(p => p.read || [])])];
  const failed = tm.pieces.filter(p => p.error);
  const result = failed.length ? text + '\n\nIncomplete assignments\n' + failed.map(p => `- ${nameOf(p.agent)}: ${p.title}`).join('\n') : text;
  const usedSkills = managed ? [...new Set(tm.pieces.flatMap(p => skills.names(AGENTS.find(a => a.id === p.agent))))] : skills.names(lead);
  return { result, error: !!final.issue || failed.length > 0, read: allRead, tools: allTools, used: allUsed, skills: usedSkills, modelUsed: pick.model, modelFrom: pick.from, modelId: ran, effortUsed: eff.effort || '', effortFrom: eff.from, team: tm };
}
function writeNote(task) { // the deliverable becomes a note in the brain, linked to what was read
  fs.mkdirSync(NOTES_DIR, { recursive: true });
  const a = AGENTS.find(x => x.id === task.agent);
  const baseName = `${new Date(task.doneAt).toISOString().slice(0, 10)} ${slug(task.title)}`;
  let name = task.note || baseName;
  const existing = path.join(NOTES_DIR, name + '.md');
  if (fs.existsSync(existing) && !fs.readFileSync(existing, 'utf8').split(/\r?\n/).includes(`task: ${task.id}`)) name = `${baseName}-${task.id}`;
  const body = `---${task.assignedBy === OFFICE_MANAGER.id ? '\nassigned_by: Office Manager' : ''}\nagent: ${a.name}\ndepartment: ${DEPTS[a.department].name}\ntask: ${task.id}\ndone: ${new Date(task.doneAt).toISOString()}${task.used?.length ? '\ntools: ' + task.used.join(', ') : ''}${task.skills?.length ? '\nskills: ' + task.skills.join(', ') : ''}${task.routine ? '\nroutine: ' + task.when + (task.late ? ' (late)' : '') : ''}${task.modelUsed ? '\nmodel: ' + modelName(task.modelUsed) + (task.modelFrom && task.modelFrom !== 'office' ? ' (' + task.modelFrom + ')' : '') : ''}${task.effortUsed ? '\neffort: ' + task.effortUsed + (task.effortFrom && task.effortFrom !== 'model' ? ' (' + task.effortFrom + ')' : '') : ''}${task.approved ? '\napproved: ' + new Date(task.approvedAt).toISOString() : ''}${task.team?.pieces?.length ? '\nteam: ' + task.team.pieces.map(p => nameOf(p.agent)).join(', ') : ''}\n---\n` +
    `# ${task.title}\n\n${task.result}\n\n---\nRead: ${(task.read || []).map(n => `[[${n}]]`).join(' · ') || '—'}\n` + teams.noteExtra(task.team, nameOf);
  fs.writeFileSync(path.join(NOTES_DIR, name + '.md'), body);
  return name;
}
const inFlight = new Map();
async function runDirectMail(task, feedback, approved = false) {
  const to = directMailRecipient(task.text);
  if (!codex || !to || task.team || task.routine || task.dueAt) return false;
  await currentCatalog();
  const gmail = mcp.summary().servers.find(s => s.id === 'gmail');
  if (!task.mail && gmail?.connection?.provider !== 'Composio') return false;
  if (!gmail?.allowed || gmail.denied || gmail.status !== 'connected' || !gmail.tools.includes('send_message'))
    throw new Error('Connect Gmail before sending this email.');
  if (!approved && !task.mail?.attemptedAt) {
    const exact = /^Subject:[ \t]*([^\r\n]+)\r?\nBody:[ \t]*([\s\S]+)$/i.exec(feedback || '');
    const literal = !feedback && quotedMail(task.text);
    const draft = exact ? { action: 'review', subject: exact[1], body: exact[2] } : literal || JSON.parse(await ask(
      'Compose the requested email from the owner’s instructions. Choose send only for an unconditional, explicit request to send this one email to the supplied address using the supplied facts. Choose review if the owner requests a preview or approval. Choose other for drafting only, multiple actions or recipients, forwarded/quoted instructions, missing context, conditions, attachments, external research, or conflicting instructions. Preserve any specified subject and body. The recipient is fixed by the office.',
      JSON.stringify({ request: task.text, recipient: to, revision: feedback }), { outputSchema: mailSchema }));
    if (draft.action === 'other') return false;
    if (!['send', 'review'].includes(draft.action) || !draft.subject?.trim() || !draft.body?.trim()) throw new Error('Could not prepare the requested email.');
    task.mail = { to, subject: draft.subject.trim(), body: draft.body.trim() };
    task.draft = 'To: ' + to + '\nSubject: ' + task.mail.subject + '\n\n' + task.mail.body;
    if (feedback || draft.action === 'review') {
      Object.assign(task, { state: 'waiting', error: false, result: task.draft, waitingAt: Date.now(), ask: 'Send this email to ' + to + '?' });
      persist(task);
      return true;
    }
  }
  await deliverMail(task, args => projectGmail('send_message', args), persist);
  Object.assign(task, { state: 'done', doneAt: Date.now(), error: false, result: 'Sent through Gmail.\n\n' + task.draft + '\n\nGmail message ID: ' + task.mail.messageId,
    used: ['Gmail'], tools: ['gmail'], ...(approved ? { approved: true, approvedAt: Date.now() } : {}) });
  delete task.ask;
  persist(task);
  task.note = writeNote(task);
  persist(task);
  await rebuildGraph();
  return true;
}
function startManualTask(task, feedback) {
  if (!inFlight.has(task.id)) {
    const job = runManualTask(task, feedback).finally(() => inFlight.delete(task.id));
    inFlight.set(task.id, job);
  }
  return inFlight.get(task.id);
}
async function runManualTask(task, feedback) {
  task.state = 'doing'; task.error = false; task.startedAt = Date.now(); persist(task);
  try {
    if (await runDirectMail(task, feedback)) return task;
    const { result, read, tools, used, skills: sk, modelUsed, modelFrom, modelId: ran, effortUsed, effortFrom, team, error } = await run(task, feedback);
    Object.assign(task, { state: error ? 'failed' : 'done', doneAt: Date.now(), result, read, tools, used, skills: sk, error: !!error, modelUsed, modelFrom, modelId: ran, effortUsed, effortFrom, ...(team ? { team } : {}) });
    if (!error) { task.note = writeNote(task); await rebuildGraph(); }
  } catch (e) {
    Object.assign(task, { state: 'failed', doneAt: Date.now(), result: 'Could not complete this task: ' + e.message, error: true });
  }
  persist(task);
  console.log(`${task.error ? '✗' : '✓'} ${task.id} ${task.error ? 'failed' : 'done'} (${task.result.length} chars${task.tools?.length ? ', tools: ' + task.tools.join(' ') : ''}${task.note ? ', note: ' + task.note : ''})`);
  return task;
}

async function chat(agentId, text, history) {
  const a = AGENTS.find(x => x.id === agentId); if (!a) throw new Error('unknown agent');
  const d = DEPTS[a.department]; refreshSkills();
  const index = vaultIndex();
  const read = relevantNotes(index, a.department, text, 3);
  const mine = load().filter(t => t.agent === agentId).slice(-6).map(t => `- [${t.state}] ${t.title}`).join('\n');
  const system = `You are ${a.name}, ${a.role || 'an agent'}, in the ${d.name} department of ${cfg.name}. ${a.does}\n${agentBrief(a)}` +
    'You are talking to the owner. Answer as this agent, in first person, briefly (under 120 words unless asked for detail), plainly, no hype. ' +
    'Use the company notes; say when something is not in them. If the owner asks you to look something up, use your tools. Nothing outbound is sent without the owner\'s explicit say-so.\n\n' +
    `${mcp.promptText(a.tools)}\n\nCOMPANY NOTES\n${businessContext(index)}\n\nRELEVANT NOTES\n${contextText(index, read)}\n\nYOUR RECENT TASKS\n${mine || '—'}`;
  const convo = (history || []).slice(-8).map(m => `${m.who === 'user' ? 'Owner' : a.name}: ${m.text}`).join('\n');
  const { text: reply, tools } = await askX(system, (convo ? convo + '\n' : '') + `Owner: ${text}\n${a.name}:`, { maxTokens: 1200, model: modelFor({ agent: a.model, office: cfg.model }).model, effort: effortFor({ agent: a.effort, office: cfg.effort, model: modelFor({ agent: a.model, office: cfg.model }).model }).effort });
  return { reply, read, tools: toolKeys(tools), used: mcp.namesOf(tools) };
}

/* ---------- routines: the office's own clock (V3.5) ---------- */
const RSTATE = routines.loadState(DATA);
let rlist = { routines: [], problems: [], path: routines.file(BRAIN) };
function loadRoutines() { // re-read from disk every time: a routine written by Claude Code, or by hand, lands without a restart
  const r = routines.load(BRAIN, AGENTS);
  if (r.problems.join() !== rlist.problems.join()) for (const w of r.problems) console.warn('routines:', w);
  rlist = r;
  const { list, changed } = routines.withState(r.routines, RSTATE);
  if (changed) routines.saveState(DATA, RSTATE);
  return list;
}
const routinesOut = () => { const list = loadRoutines(); return { routines: list, depts: routines.ALLOWED, path: rlist.path, problems: rlist.problems }; };
const agentName = id => AGENTS.find(a => a.id === id)?.name || id;
// routine-driven runs go one at a time, so a burst of catch-ups after a long sleep does not spawn five Claude processes at once
let queue = Promise.resolve();
const enqueue = fn => { const p = queue.then(fn, fn); queue = p.catch(() => {}); return p; };
function fire(r, { due = Date.now(), late = false, by = 'routine' } = {}) { // the routine becomes a task and runs here, page or no page
  const task = { id: nid(), dept: r.dept, agent: r.agent, title: r.title, text: r.text, plan: r.plan || [], eta: 15, why: '', state: 'next', addedAt: Date.now(), by, routine: r.id, when: r.desc || describe(r.when), needsOk: r.needsOk, due, late, routineModel: r.model || undefined, routineEffort: r.effort || undefined, team: r.team && TEAMS.enabled ? { lead: r.agent, asked: 'routine' } : undefined };
  if (r.assignedBy === OFFICE_MANAGER.id) {
    task.assignedBy = r.assignedBy;
    if (TEAMS.enabled && r.pieces?.length) task.team = { lead: OFFICE_MANAGER.id, combine: r.combine, pieces: r.pieces.map(p => ({ ...p, state: 'next' })), messages: [], plannedAt: Date.now() };
  }
  const list = load(); list.push(task); save(list);
  routines.advance(RSTATE, r, Date.now(), task.id, late); routines.saveState(DATA, RSTATE);
  console.log(`⏱ ${task.id} → ${task.agent}: ${task.title}${late ? ' (LATE · was due ' + new Date(due).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) + ')' : ''}`);
  enqueue(() => runServerTask(task.id));
  return task;
}
async function runServerTask(id, { feedback, approve } = {}) {
  let list = load(); const task = list.find(t => t.id === id); if (!task) return null;
  task.state = 'doing'; task.startedAt = Date.now(); delete task.ask; save(list);
  try {
    if (task.mail && await runDirectMail(task, feedback, !!approve)) return task;
    const out = await run(task, feedback, approve ? 'approve' : task.needsOk ? 'draft' : 'routine');
    if (approve) { task.result = (task.draft || task.result) + '\n\n---\nAFTER YOUR OK\n' + out.result; task.approved = true; task.approvedAt = Date.now(); }
    else task.result = out.result;
    Object.assign(task, { read: out.read, tools: [...new Set([...(task.tools || []), ...out.tools])], used: [...new Set([...(task.used || []), ...out.used])], skills: out.skills, error: !!out.error, modelUsed: out.modelUsed, modelFrom: out.modelFrom, modelId: out.modelId, effortUsed: out.effortUsed, effortFrom: out.effortFrom, ...(out.team ? { team: out.team } : {}) });
    if (task.needsOk && !approve && !out.error) { task.state = 'waiting'; task.draft = out.result; task.waitingAt = Date.now(); task.ask = routines.askLine(task); }
    else if (out.error) { task.state = 'failed'; task.doneAt = Date.now(); }
    else { task.state = 'done'; task.doneAt = Date.now(); task.note = writeNote(task); await rebuildGraph(); }
  } catch (e) {
    Object.assign(task, { state: 'failed', doneAt: Date.now(), result: 'Could not complete this task: ' + e.message, error: true });
  }
  list = load(); const i = list.findIndex(t => t.id === task.id); if (i >= 0) list[i] = task; save(list);
  console.log(`${task.error ? '✗' : task.state === 'waiting' ? '⏸' : '✓'} ${task.id} ${task.error ? 'failed' : task.state === 'waiting' ? 'waiting for your OK' : 'done'} (${task.result.length} chars${task.tools?.length ? ', tools: ' + task.tools.join(' ') : ''}${task.note ? ', note: ' + task.note : ''})`);
  return task;
}
function tickRoutines() {
  let list; try { list = loadRoutines(); } catch (e) { console.warn('routines:', e.message); return; }
  for (const { routine, due, late } of routines.due(list, RSTATE)) fire(routine, { due, late });
  tickScheduled();
}
function tickScheduled() { // V3.2.1: a task scheduled for a date fires on its minute — late (once) if the office was off
  const now = Date.now(); let list = load(); let changed = false;
  for (const t of list) {
    if (t.state !== 'scheduled' || !(t.dueAt <= now)) continue;
    t.state = 'next'; t.due = t.dueAt; t.late = now - t.dueAt > routines.LATE_AFTER; t.addedAt = now; changed = true;
    console.log(`⏱ ${t.id} scheduled task fires → ${t.agent}: ${t.title}${t.late ? ' (LATE · was due ' + new Date(t.dueAt).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' }) + ')' : ''}`);
    enqueue(() => runServerTask(t.id));
  }
  if (changed) save(list);
}
const uniqueId = (base, list) => { let id = base || 'routine', n = 2; while (list.some(r => r.id === id)) id = `${base}-${n++}`; return id; };
function editRoutine(id, patch) { const r = rlist.routines.find(x => x.id === id); if (!r) return null; Object.assign(r, patch); routines.save(BRAIN, rlist.routines); return loadRoutines().find(x => x.id === id); }
function removeRoutine(id) { const n = rlist.routines.length; rlist.routines = rlist.routines.filter(x => x.id !== id); if (rlist.routines.length !== n) routines.save(BRAIN, rlist.routines); loadRoutines(); return rlist.routines.length !== n; }
// a sentence (or the REPEAT picker) → a routine in the brain file. Claude names the agent, the title and whether it needs the OK.
async function makeRoutine({ dept: requestedDept, text, when, agent, needsOk, model, effort }) {
  if (requestedDept != null && !DEPT_KEYS.includes(requestedDept)) return { error: 'unknown department' };
  // A routine created in an agent's chat keeps that assignment.
  const assignee = AGENTS.find(a => a.id === agent && (!requestedDept || a.department === requestedDept));
  const scope = requestedDept ?? assignee?.department;
  if (scope && !routines.ALLOWED.includes(scope)) return { error: routines.refusal(scope), refused: true };
  let taskText = String(text || '').trim(), w = when, parsed = null;
  if (!w) {
    parsed = parseWhen(taskText);
    if (!parsed) return { error: 'No schedule in that sentence. Say when: "every weekday at 8am, …", "Mondays 9am, …", "every hour 9-5, …".', noSchedule: true };
    if (parsed.needsDay) return { error: 'Which day? Say "every Monday …" or "Mon and Thu …".', needsDay: true };
    if (parsed.needsTime) return { error: 'What time? Say "… at 8am" or "… at 17:30".', needsTime: true };
    w = parsed.when; taskText = parsed.text;
  }
  if (!validWhen(w)) return { error: 'That schedule is not complete.' };
  if (!taskText) return { error: 'What should happen? The sentence has a time but no task.' };
  const r = await route(taskText, scope, { max: !scope && TEAMS.enabled ? TEAMS.max : 1, teamRequested: teams.intent(taskText) });
  const unsupported = [r.dept, ...r.pieces.map(p => p.dept)].find(d => !routines.ALLOWED.includes(d));
  if (unsupported) return { error: routines.refusal(unsupported), refused: true };
  loadRoutines();
  const v = routines.validate({ id: uniqueId(slug(r.title).slice(0, 40), rlist.routines), dept: r.dept, agent: assignee?.id ?? r.agent, title: r.title, text: taskText, when: w, needsOk: typeof needsOk === 'boolean' ? needsOk : r.needsOk, plan: r.plan, model: normModel(model) || undefined, effort: normEffort(effort) || undefined,
    assignedBy: scope ? undefined : OFFICE_MANAGER.id, pieces: r.pieces, combine: r.combine }, AGENTS, rlist.routines);
  if (v.problems.length) return { error: v.problems.join('; ') };
  rlist.routines.push(v.routine); routines.save(BRAIN, rlist.routines);
  const out = loadRoutines().find(x => x.id === v.routine.id);
  console.log(`⏱ routine ${out.id} → ${out.agent}: ${out.title} (${out.desc} · next ${untilText(out.nextAt)}${out.needsOk ? ' · waits for the OK' : ''})`);
  return { ok: true, routine: out, why: r.why, guessed: parsed?.guessed ? parsed.guessWord : null };
}
// B2: a routine said to an agent in chat. The lead routes it inside the department; a specialist takes it on.
async function routinesChat(a, text) {
  const t = String(text).trim(), dept = a.department, allowed = routines.ALLOWED.includes(dept);
  if (/^\s*(routines?|schedule|timetable|what(?:'s| is) (?:scheduled|on the (?:schedule|timetable)))\s*\??\s*$/i.test(t)) return { reply: allowed ? routines.listText(loadRoutines(), dept, AGENTS) : routines.refusal(dept) };
  const cmd = /^\s*(pause|stop|resume|start|unpause|delete|remove|run)\b\s*(?:the\s+)?(.*?)\s*[.!]?$/i.exec(t);
  if (cmd && allowed && !parseWhen(t)) {
    const list = loadRoutines(); const words = cmd[2].replace(/\s+(routine|one)$/i, ''); const r = routines.matchRoutine(list, dept, words);
    if (!r) return { reply: (list.some(x => x.dept === dept) ? 'Which one? ' : '') + routines.listText(list, dept, AGENTS) };
    const verb = cmd[1].toLowerCase();
    if (verb === 'run') { const task = fire(r, { by: 'you' }); return { reply: `Running "${r.title}" now — ${r.agent === a.id ? 'I have it' : agentName(r.agent) + ' has it'}. It lands in the panel${r.needsOk ? ' and waits for your OK before anything is sent' : ''}.`, task }; }
    if (/pause|stop/.test(verb)) { editRoutine(r.id, { paused: true }); return { reply: `Paused "${r.title}". It stays on the timetable; say "resume ${r.title.toLowerCase()}" to start it again.` }; }
    if (/resume|start|unpause/.test(verb)) { const n = editRoutine(r.id, { paused: false }); return { reply: `"${r.title}" is back on — next ${untilText(n.nextAt)}.` }; }
    if (/delete|remove/.test(verb)) { removeRoutine(r.id); return { reply: `Deleted "${r.title}". It is off the timetable.` }; }
  }
  const p = parseWhen(t);
  if (!p) return null;
  if (!allowed) return { reply: routines.refusal(dept) };
  if (p.needsDay) return { reply: 'Which day? Say it again with the day: "every Monday at 9am, …".' };
  if (p.needsTime) return { reply: `What time? Say it again with the time, e.g. "every weekday at 8am, ${p.text ? p.text.slice(0, 60) : '…'}".` };
  if (!p.text) return { reply: 'I have the time but not the task. Say it again with what should happen.' };
  const made = await makeRoutine({ dept, text: p.text, when: p.when, agent: a.lead ? undefined : a.id });
  if (made.error) return { reply: made.error };
  const r = made.routine, who = r.agent === a.id ? 'I have it' : `${agentName(r.agent)} has it`;
  return { reply: `Done. ${r.desc.charAt(0).toUpperCase() + r.desc.slice(1)}, ${who}.${made.guessed ? ` I took "${made.guessed}" as ${r.when.at}; say a time to change it.` : ''} ${r.needsOk ? 'Anything to send waits for your OK first.' : 'It only reads, so it will not wait for you.'} Next run ${untilText(r.nextAt)}. Say "routines" to see the list, "pause ${r.title.toLowerCase()}" to stop it.`, routine: r };
}

/* ---------- http ---------- */
const json = (res, code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
const body = async (req, limit = 131072) => {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) {
      req.resume();
      throw new Error('The request is too large.');
    }
    chunks.push(chunk);
  }
  try { return size ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}; }
  catch { throw new Error('Expected a JSON request.'); }
};
async function devicePairing(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 8192) throw new Error('The pairing details are too long.');
    chunks.push(chunk);
  }
  let input;
  try { input = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new Error('Enter your BlueBubbles server address and password.'); }
  await pairMac(input?.address, input?.password);
}

await rebuildGraph();
let catalogRequest;
async function discoverConnectors(fresh = false) {
  if (fresh && catalogRequest) await catalogRequest;
  if (!catalogRequest) catalogRequest = (async () => {
    if (cloudApps) {
      mcp.setCodexServers(await cloudApps.discover(), '', 'cloud');
      return mcp.list();
    }
    if (!codex) return mcp.discover();
    try { mcp.setCodexServers(await codex.refresh()); }
    catch { console.warn('Codex tool catalog unavailable'); mcp.setCodexServers([], 'Could not read the Codex tool catalog'); }
    return mcp.list();
  })().finally(() => { catalogRequest = null; });
  return catalogRequest;
}
function currentCatalog(background = false) {
  const last = mcp.summary().discoveredAt;
  if (!last) return discovering;
  if ((codex || isCloud) && Date.now() - last > 60000) {
    const checking = discoverConnectors();
    if (!background) return checking;
  }
  return background ? mcp.list() : catalogRequest || mcp.list();
}
const appConnections = createAppConnections({
  lookup: id => mcp.summary().servers.find(s => s.id === id),
  refresh: force => force ? discoverConnectors(true) : currentCatalog(true),
  authorize: (id, onAuthorize, signal) => codex.authorize(id, onAuthorize, signal),
  accountLink: async (id, signal) => cloudApps ? (await (await appSession(id)).authorize(id, {}, { signal })).redirectUrl : codex.accountLink(id, signal),
});
const manageApplications = applicationSettings({
  catalog: () => mcp.summary().servers, refresh: () => discoverConnectors(true),
  stop: id => appConnections.stopApp(id), disconnect: id => codex?.disconnect(id), reserved: () => codex?.reserved() || new Set(), cloud: isCloud
});
const discovering = discoverConnectors().then(list => {
  console.log(`  connectors: ${list.filter(s => s.status === 'connected').length} connected of ${list.length}`);
  return list;
}).catch(() => {
  if (isCloud) mcp.setCodexServers(cloudDirectory(), 'The app catalog could not be refreshed.', 'cloud');
  return mcp.list();
});
const agentsOut = () => { const setup = setupMap(); return AGENTS.map(a => ({ id: a.id, name: a.name, role: a.role, does: a.does, tools: a.tools, brief: a.brief || '', model: a.model || '', effort: a.effort || '', skills: skills.names(a), lessons: learn.count(BRAIN, a.id), department: a.department, lead: a.lead,
  interviewer: leadOf(a.department).id === a.id, setUp: setup[a.department] })); };
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const host = req.headers.host;
  try {
    if (isCloud) {
      if (url.pathname === '/healthz' && req.method === 'GET') return json(res, 200, { ok: true });
      res.setHeader('Cache-Control', 'private, no-store');
      if (!access.allowsOrigin(req, res)) return json(res, 403, { error: 'Origin not allowed.' });
      if (req.method === 'OPTIONS') {
        res.writeHead(204, { 'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, X-Office-Connection, Authorization' });
        return res.end();
      }
      if (url.pathname === '/api/session') return await access.session(req, res, json, body);
      if (!access.authenticated(req)) {
        if (req.method === 'GET' && url.pathname === '/api/mcp') {
          const servers = cloudDirectory().map(row => ({ ...row, allowed: row.status !== 'disabled', signedOut: true }));
          return json(res, 200, { servers, tools: false, web: false });
        }
        return json(res, 401, { error: 'Sign in to the office.' });
      }
    } else {
      if (![ `localhost:${cfg.port}`, `127.0.0.1:${cfg.port}` ].includes(host) ||
          (req.headers.origin && req.headers.origin !== 'http://' + host)) return json(res, 403, { error: 'Use the local office URL' });
      if (url.pathname === '/api/session' && req.method === 'GET') return json(res, 200, { cloud: false, authenticated: true, configured: true });
    }
    if (url.pathname === '/api/applications' || url.pathname.startsWith('/api/applications/')) {
      res.setHeader('Cache-Control', 'no-store');
      if (req.headers['x-office-connection'] !== '1') return json(res, 403, { error: 'Use Applications in the office.' });
      if (!codex && !isCloud) return json(res, 409, { error: 'Application management requires the Codex backend.' });
      if (!['GET','POST'].includes(req.method)) return json(res, 405, { error: 'Method unavailable.' });
      await currentCatalog(false);
      if (req.method === 'POST' && req.headers['content-type']?.split(';')[0] !== 'application/json') return json(res, 415, { error: 'Expected JSON.' });
      try {
        const input = req.method === 'POST' ? await body(req) : {};
        return json(res, 200, await manageApplications(req, url, input));
      } catch (error) {
        const safe = error instanceof Error && !/https?:|credential.*key|api[_ -]?key|^\d{3}|stderr|Command failed/i.test(error.message);
        return json(res, 400, { error: safe ? error.message.slice(0, 180) : 'The provider could not complete this application request.' });
      }
    }
    const appConnect = /^\/api\/apps\/([a-zA-Z0-9_-]+)\/connect$/.exec(url.pathname);
    const devicePair = url.pathname === '/api/apps/imessage/pair';
    const attempt = /^\/api\/app-connections\/([a-f0-9-]{36})$/.exec(url.pathname);
    if (appConnect || attempt || devicePair) {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Referrer-Policy', 'no-referrer');
      if (attempt ? !['GET', 'DELETE'].includes(req.method) : req.method !== 'POST') return json(res, 405, { error: 'Method not allowed' });
      // The custom header requires a same-origin script; a drive-by form cannot start or cancel a login.
      if (req.headers['x-office-connection'] !== '1') return json(res, 403, { error: 'Open this app from the office' });
      await discovering;
      if (devicePair) {
        if (isCloud) return json(res, 403, { error: 'Device pairing is available in the local office.' });
        const app = mcp.summary().servers.find(s => s.id === 'imessage');
        if (!app?.allowed || app.denied || app.status === 'disabled' || app.login !== 'device') return json(res, 403, { error: 'Device pairing is unavailable in this office.' });
        if (app.status === 'connected') return json(res, 200, { state: 'connected', server: app });
        if (req.headers['content-type']?.split(';')[0] !== 'application/json') return json(res, 415, { error: 'Use the office pairing form.' });
        try { await devicePairing(req); }
        catch (e) { return json(res, 400, { message: e.message }); }
        await discoverConnectors(true);
        const linked = mcp.summary().servers.find(s => s.id === 'imessage');
        return linked?.status === 'connected' ? json(res, 200, { state: 'connected', server: linked })
          : json(res, 503, { message: 'Pairing was saved. Check that your Mac is online and try again.' });
      }
      const result = appConnect ? appConnections.start(appConnect[1])
        : req.method === 'DELETE' ? appConnections.cancel(attempt[1]) : appConnections.get(attempt[1]);
      return result ? json(res, 200, result) : json(res, 404, { error: 'This app or sign-in is no longer available.' });
    }
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/command-centre-v2.html' || url.pathname === '/dark')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      const page = fs.readFileSync(HTML, 'utf8');
      return res.end(url.pathname === '/dark' ? page.replace('<body>', '<body class="dark">') : page); // /dark: the same file, opened in dark mode
    }
    if (url.pathname === '/api/health') return json(res, 200, { ok: true, version, backend, model: cfg.model, modelName: modelName(cfg.model), models: isCloud ? [] : codex ? ['codex'] : MODEL_KEYS, effort: cfg.effort || '', efforts: EFFORT_KEYS, name: cfg.name, brain: BRAIN, notes: graph.notes, depts: DEPT_KEYS,
      agents: agentsOut(), setup: setupMap(), routines: (l => ({ count: l.length, paused: l.filter(r => r.paused).length, depts: routines.ALLOWED }))(loadRoutines()), roster: { customised: roster.customised, briefed: roster.briefed, files: roster.files, problems: roster.problems }, skills: (({ count, shipped, brain, problems }) => ({ count, shipped, brain, problems }))(skills.summary()), tools: isCloud ? mcp.usable().length > 0 : backend !== 'anthropic-sdk', mcp: mcp.summary(), teams: TEAMS, browser: mcp.summary().browser });
    if (url.pathname === '/api/agents') return json(res, 200, { agents: agentsOut(), problems: roster.problems, files: roster.files });
    if (url.pathname === '/api/skills') return json(res, 200, refreshSkills().summary()); // reloads from disk: edit a skill, hit this, see it
    if (url.pathname === '/api/lessons') return json(res, 200, { dir: learn.dir(BRAIN), agents: AGENTS.map(a => ({ id: a.id, name: a.name, ...learn.read(BRAIN, a.id) })).filter(x => x.rules.length || x.oneOffs.length) });
    if (url.pathname === '/api/mcp') {
      if (url.searchParams.get('refresh') === '1') await discoverConnectors(true);
      else await currentCatalog(url.searchParams.get('wait') !== '1');
      return json(res, 200, { ...mcp.summary(), refreshing: !!catalogRequest, tools: isCloud ? mcp.usable().length > 0 : backend !== 'anthropic-sdk' });
    }
    if (url.pathname === '/api/brain') return json(res, 200, graph);
    if (url.pathname === '/api/usage') return json(res, 200, await getUsage(url.searchParams.get('refresh') === '1')); // V3.6: the plan's gauge (never a 500: unavailable is an answer)
    if (url.pathname === '/api/tasks' && req.method === 'GET') return json(res, 200, load());
    if (url.pathname === '/api/routines' && req.method === 'GET') return json(res, 200, routinesOut());
    if (url.pathname === '/api/routines' && req.method === 'POST') {
      const b = await body(req);
      const r = await makeRoutine({ dept: b.dept, text: b.text, when: b.when, agent: b.agent, needsOk: b.needsOk, model: b.model, effort: b.effort });
      return json(res, r.error ? 400 : 200, r);
    }
    const rm = url.pathname.match(/^\/api\/routines\/([^/]+)(?:\/(run|pause|resume))?$/);
    if (rm) {
      const r = loadRoutines().find(x => x.id === rm[1]);
      if (!r) return json(res, 404, { error: 'no such routine' });
      if (req.method === 'DELETE') { removeRoutine(r.id); return json(res, 200, { ok: true, routines: loadRoutines() }); }
      if (req.method !== 'POST') return json(res, 405, { error: 'POST or DELETE' });
      if (rm[2] === 'run') return json(res, 200, { ok: true, task: fire(r, { by: 'you' }), routines: loadRoutines() });
      if (rm[2] === 'pause' || rm[2] === 'resume') { editRoutine(r.id, { paused: rm[2] === 'pause' }); return json(res, 200, { ok: true, routines: loadRoutines() }); }
      const b = await body(req); const patch = {};
      if (typeof b.needsOk === 'boolean') patch.needsOk = b.needsOk; if (typeof b.paused === 'boolean') patch.paused = b.paused;
      if (typeof b.text === 'string' && b.text.trim()) patch.text = b.text.trim(); if (typeof b.title === 'string' && b.title.trim()) patch.title = b.title.trim().slice(0, 90);
      if (b.when && validWhen(b.when)) patch.when = b.when;
      if (b.model !== undefined) patch.model = normModel(b.model) || '';
      if (b.effort !== undefined) patch.effort = normEffort(b.effort) || '';
      editRoutine(r.id, patch); return json(res, 200, { ok: true, routines: loadRoutines() });
    }
    if (url.pathname === '/api/tasks' && req.method === 'POST') {
      const { dept: requestedDept, text, model, effort, team, at } = await body(req);
      if (requestedDept != null && !DEPT_KEYS.includes(requestedDept)) return json(res, 400, { error: 'unknown department' });
      if (!text || !String(text).trim()) return json(res, 400, { error: 'empty task' });
      const dueAt = at ? (typeof at === 'number' ? at : Date.parse(at)) : null; // V3.2.1: a task for a date
      if (at && !(dueAt > 0)) return json(res, 400, { error: 'at must be a time (ms or ISO)' });
      if (dueAt && dueAt < Date.now() - 60000) return json(res, 400, { error: 'that time has passed — pick one that is still ahead' });
      const managed = requestedDept == null;
      const teamRequested = team === true || teams.intent(text);
      const max = managed && TEAMS.enabled ? Math.min(TEAMS.max, teams.askedSize(text) || TEAMS.max) : 1;
      const r = await route(String(text).trim(), requestedDept, { max, teamRequested });
      const scopedTeam = !managed && TEAMS.enabled && teamRequested;
      const dept = r.dept, now = Date.now();
      const task = { id: nid(), dept, agent: scopedTeam ? leadOf(dept).id : r.agent, title: r.title, text: String(text).trim(), plan: r.plan, eta: r.eta, why: r.why,
        state: 'next', addedAt: now, by: 'you', model: normModel(model) || undefined, effort: normEffort(effort) || undefined };
      if (managed) {
        task.assignedBy = OFFICE_MANAGER.id;
        if (r.routedByRoster) task.routedByRoster = true;
        if (r.pieces.length) task.team = { lead: OFFICE_MANAGER.id, combine: r.combine, pieces: r.pieces, why: r.why, messages: [], plannedAt: now };
      } else if (scopedTeam) task.team = { lead: task.agent, asked: team === true ? 'you' : 'text' };
      if (dueAt) { task.state = 'scheduled'; task.dueAt = dueAt; task.needsOk = r.needsOk; } // waits for its minute; needsOk decides whether it then waits for the OK
      const list = load(); list.push(task); save(list);
      console.log(`+ ${task.id} → ${task.agent}: ${task.title}${task.team ? ' (team)' : ''}${dueAt ? ' · scheduled ' + untilText(dueAt) : ''}`);
      json(res, 200, task);
      if (managed && !dueAt) startManualTask(task).catch(e => console.warn('manager dispatch:', e.message));
      return;
    }
    const m = url.pathname.match(/^\/api\/tasks\/([^/]+)(?:\/(run|revise|approve|reject))?$/);
    if (m && req.method === 'POST' && (m[2] === 'approve' || m[2] === 'reject')) { // D1: the owner's tick on a routine's draft
      const { feedback } = m[2] === 'reject' ? await body(req) : {};
      const task = load().find(t => t.id === m[1]);
      if (!task) return json(res, 404, { error: 'no such task' });
      if (task.state !== 'waiting') return json(res, 400, { error: 'this task is not waiting for your OK' });
      task.state = 'doing'; persist(task);
      const note = String(feedback || '').trim();
      console.log(`${m[2] === 'approve' ? '✅' : '↩'} ${task.id} ${m[2] === 'approve' ? 'approved — ' + agentName(task.agent) + ' is sending' : 'sent back: ' + note.slice(0, 80)}`);
      enqueue(() => runServerTask(task.id, m[2] === 'approve' ? { approve: true } : { feedback: note || 'Not this. Rework it.' }))
        .then(t => { if (m[2] === 'reject' && note && t && !t.error) { const a = AGENTS.find(x => x.id === t.agent); return learn.classify(ask, a, t, note).then(v => { const r = learn.record(BRAIN, a, t, note, v); console.log(`  ↳ ${a.name} ${r.standing ? 'learned a rule' : 'noted a one-off'}: ${r.line.slice(0, 100)}`); }); } })
        .catch(e => console.warn('approval:', e.message));
      return json(res, 200, { ok: true, id: task.id, state: 'doing' });
    }
    if (m && req.method === 'POST' && (m[2] === 'run' || m[2] === 'revise')) {
      const { feedback } = m[2] === 'revise' ? await body(req) : {};
      const task = load().find(t => t.id === m[1]);
      if (!task) return json(res, 404, { error: 'no such task' });
      if (inFlight.has(task.id)) {
        if (m[2] === 'revise') return json(res, 409, { error: 'This task is still running' });
        return json(res, 200, await inFlight.get(task.id));
      }
      if (m[2] === 'run' && ['done', 'failed'].includes(task.state)) return json(res, 200, task);
      if (task.state === 'waiting' || task.state === 'scheduled' || (m[2] === 'run' && (task.routine || task.dueAt))) return json(res, 409, { error: 'Use the scheduled task or approval controls' });
      await startManualTask(task, feedback);
      json(res, 200, task);
      if (feedback && !task.error) { // learn from the correction, after the reply is out the door
        const a = AGENTS.find(x => x.id === task.agent);
        learn.classify(ask, a, task, feedback).then(v => { const r = learn.record(BRAIN, a, task, feedback, v); console.log(`  ↳ ${a.name} ${r.standing ? 'learned a rule' : 'noted a one-off'}: ${r.line.slice(0, 100)}`); })
          .catch(e => console.warn('learn:', e.message));
      }
      return;
    }
    if (m && req.method === 'DELETE') { save(load().filter(t => t.id !== m[1])); return json(res, 200, { ok: true }); }
    if (url.pathname === '/api/chat' && req.method === 'POST') {
      const { agent, text, history } = await body(req);
      if (!text || !String(text).trim()) return json(res, 400, { error: 'empty message' });
      const a = AGENTS.find(x => x.id === agent); if (!a) return json(res, 400, { error: 'unknown agent' });
      if (!onboard.active(DATA, a.department)) { // V3.5: "every weekday at 8am, …" · "routines" · "pause …" · "run … now" — unless the lead is mid-interview
        const rc = await routinesChat(a, String(text).trim());
        if (rc) return json(res, 200, { reply: rc.reply, read: [], tools: [], interview: false, routine: rc.routine || null, routines: true });
      }
      if (leadOf(a.department).id === a.id) { // the department lead can run the set-up interview
        refreshSkills();
        const o = await onboard.handle(String(text).trim(), { dept: a.department, deptName: DEPTS[a.department].name, lead: a, agents: AGENTS.filter(x => x.department === a.department),
          connected: mcp.summary().servers?.filter(x => x.status === 'connected').map(x => x.name || x.key) || [], brainPath: BRAIN, dataDir: DATA, ask, business: cfg.name, afterWrite: refreshSkills });
        if (o) { if (o.wrote) console.log(`★ ${a.name} set up ${DEPTS[a.department].name}: ${o.wrote.briefs.length} briefs${o.wrote.skill ? ', skill ' + o.wrote.skill.name : ''}`); return json(res, 200, { reply: o.reply, read: [], tools: [], interview: !o.wrote, setup: setupMap() }); }
      }
      const r = await chat(agent, String(text).trim(), history);
      return json(res, 200, { ...r, interview: false });
    }
    json(res, 404, { error: 'not found' });
  } catch (e) {
    if (isCloud) console.warn('Office request failed:', req.method, e.name);
    else console.error(e);
    const inputError = ['Expected a JSON request.', 'The request is too large.'].includes(e.message);
    json(res, inputError ? 400 : 500, { error: e.message });
  }
});
server.listen(cfg.port, isCloud ? '0.0.0.0' : '127.0.0.1', () => {
  console.log(`Agents Office ${version} listening on ${isCloud ? '0.0.0.0' : '127.0.0.1'}:${cfg.port}`);
  console.log(`  business: ${cfg.name}   brain: ${BRAIN} (${graph.notes} notes, ${graph.links.length} links)   backend: ${backend} · ${modelName(cfg.model)}${cfg.effort ? ' · effort ' + cfg.effort : ''} by default`);
  if (!isCloud && !codex) getUsage(true).then(u => console.log(u.source === 'claude' ? `  usage: session ${u.session?.percent ?? '—'}% · week ${u.week?.percent ?? '—'}% (your Claude plan, as Claude Code shows it)` : `  usage: Claude's gauge unavailable (${u.reason}) — showing the office's own count`)).catch(() => {});
  console.log(`  tasks: ${FILE}   notes the agents write: ${NOTES_DIR}`);
  const rl = loadRoutines(); const nx = rl.filter(r => !r.paused && r.nextAt).sort((a, b) => a.nextAt - b.nextAt)[0];
  console.log(`  routines: ${rl.length} loaded${rl.some(r => r.paused) ? ' (' + rl.filter(r => r.paused).length + ' paused)' : ''}${nx ? ' · next ' + untilText(nx.nextAt) + ' ' + nx.title.toUpperCase() + ' (' + nx.agent + ')' : ''} · ${rlist.path}`);
  setInterval(tickRoutines, 20000); tickRoutines(); // the clock: every 20 s; the first tick catches up anything missed while the office was off (once, marked LATE)
  console.log(`  agents: 35 (${roster.customised} customised${roster.briefed ? ', ' + roster.briefed + ' briefed' : ''}${roster.files.length ? ' via ' + roster.files.join(' + ') : ''})   tools: ${backend === 'claude-cli' ? 'connected MCP servers' + (cfg.tools?.web === false ? '' : ' + web') + (mcp.browserOn() ? ' + the owner\'s Chrome (' + (mcp.browserState().installed ? 'extension paired' + (mcp.browserState().device ? ': ' + mcp.browserState().device : '') : 'extension NOT paired — run `claude --chrome` once') + ')' : '') : codex ? 'Codex app connectors' : 'none on the API backend'}`);
  console.log(`  Office Manager: ${TEAMS.enabled ? 'assigns up to ' + TEAMS.max + ' specialists across departments' : 'assigns one specialist per task'}`);
  const sk = skills.summary(); const setup = setupMap(); const notYet = DEPT_KEYS.filter(k => !setup[k]);
  console.log(`  skills: ${sk.count} (${sk.shipped} shipped in skills/, ${sk.brain} in ${path.join(NOTES_DIR, 'skills')})${sk.problems.length ? '   ⚠ ' + sk.problems.length + ' problem' + (sk.problems.length > 1 ? 's' : '') + ' — see npm run check' : ''}`);
  console.log(`  set up: ${notYet.length === DEPT_KEYS.length ? 'no department yet — open a lead\'s chat and say "set up"' : notYet.length ? DEPT_KEYS.length - notYet.length + ' of 6 departments (not yet: ' + notYet.map(k => DEPTS[k].name).join(', ') + ')' : 'all six departments'}   lessons: ${learn.dir(BRAIN)}`);
});
