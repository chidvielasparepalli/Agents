import { settings, secretFor } from './application-store.mjs';
import { providerEvidence, scopedApprovals } from './app-work.mjs';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';
import { createInterface } from 'node:readline';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { Codex } from '@openai/codex-sdk';
import { apps } from './office-apps.mjs';
import { accountAccessible, accountProbe } from './connected-account.mjs';
import { gmailActions, projectGmail, projectKey, toolkitActive, appSession } from './composio-project.mjs';
import { pairedMac, unpairMac } from './bluebubbles.mjs';
import { clarityServer, claritySignedIn, connectClarity, disconnectClarity } from './clarity-login.mjs';

const require = createRequire(import.meta.url);
const run = promisify(execFile);
const root = path.dirname(require.resolve('./package.json'));
const cwd = path.join(os.tmpdir(), 'agents-office-codex');
fs.mkdirSync(cwd, { recursive: true });
const pkg = createRequire(require.resolve('@openai/codex/package.json'));
const vendor = path.join(path.dirname(pkg.resolve(`@openai/codex-${process.platform === 'android' ? 'linux' : process.platform}-${process.arch}/package.json`)), 'vendor');
export const binary = path.join(vendor, fs.readdirSync(vendor)[0], 'bin', process.platform === 'win32' ? 'codex.exe' : 'codex');
const features = { apps: false, plugins: false, shell_tool: false, multi_agent: false };
const cliFlags = Object.entries(features).flatMap(([name]) => ['--disable', name]);
const local = {
  clarity: clarityServer,
  gmail: { command: process.execPath, args: [path.join(root, 'mcp-servers', 'composio-gmail.mjs')], env_vars: ['CODEX_HOME', 'COMPOSIO_API_KEY'], tool_timeout_sec: 65 },
  imessage: { command: process.execPath, args: [path.join(root, 'mcp-servers', 'imessage.mjs')], env_vars: ['CODEX_HOME', 'IMSG_PATH'] },
  hyperframes: { command: process.execPath, args: [path.join(root, 'mcp-servers', 'hyperframes.mjs')] },
};
const flags = overrides => overrides.flatMap(value => ['-c', value]);
const setting = (name, key, value) => {
  if (!/^[a-zA-Z0-9_-]+$/.test(name)) throw new Error('Invalid Codex MCP server name');
  return `mcp_servers.${name}.${key}=${JSON.stringify(value)}`;
};
const serverFlags = (id, config) => Object.entries(config).map(([k, v]) => setting(id, k, v));

export function remoteFlags(id, hosted = false) {
  const app = apps[id];
  if (hosted) {
    const { url, tools } = app.hosted;
    return serverFlags(id, tools ? { url, enabled_tools: tools } : { url });
  }
  const prefix = 'AO_' + id.toUpperCase();
  const config = { url: app.url };
  if (process.env[prefix + '_TOKEN']) config.bearer_token_env_var = prefix + '_TOKEN';
  if (process.env[prefix + '_CLIENT_ID']) config.oauth_client_id = process.env[prefix + '_CLIENT_ID'];
  return serverFlags(id, config);
}
async function registrations(overrides = []) {
  const { stdout } = await run(binary, ['mcp', 'list', '--json', ...cliFlags, ...flags(overrides)], { cwd, timeout: 45000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
  return JSON.parse(stdout);
}

export function useHostedDefault(id, registration, explicit, env = process.env) {
  if (!apps[id]?.hosted || explicit || !registration.enabled) return false;
  const prefix = 'AO_' + id.toUpperCase();
  if (env[prefix + '_TOKEN'] || env[prefix + '_CLIENT_ID']) return false;
  return ['not_logged_in', 'unsupported', 'unknown'].includes(registration.auth_status);
}

export async function officeRegistrations() {
  const registered = new Map((await registrations()).map(s => [s.name, s]));
  const defaults = new Map();
  for (const [id, app] of Object.entries(apps)) {
    if (registered.has(id)) continue;
    if (id === 'gmail' && (process.env.AO_GMAIL_TOKEN || process.env.AO_GMAIL_CLIENT_ID)) defaults.set(id, remoteFlags(id));
    else if (local[id]) defaults.set(id, serverFlags(id, local[id]));
    else if (app.url) defaults.set(id, remoteFlags(id));
  }
  const state = settings();
  for (const [id, app] of Object.entries(state.added)) {
    if (registered.has(id)) continue;
    const config = app.kind === 'mcp' ? { url: app.url } : {
      command: process.execPath, args: [path.join(root, 'mcp-servers', 'installed-app.mjs'), id], env_vars: ['CODEX_HOME', 'COMPOSIO_API_KEY']
    };
    defaults.set(id, serverFlags(id, config));
  }
  let overrides = [...defaults.values()].flat();
  // Check the original URLs in the local credential store before selecting hosted sign-in.
  let all = await registrations(overrides);
  const hosted = new Map();
  for (const row of all) {
    const id = row.name;
    if (!useHostedDefault(id, row, registered.has(id))) continue;
    defaults.set(id, remoteFlags(id, true));
    hosted.set(id, apps[id].hosted);
  }
  if (hosted.size) {
    overrides = [...defaults.values()].flat();
    all = await registrations(overrides);
  }
  const projectGmailEnabled = !registered.has('gmail') && !process.env.AO_GMAIL_TOKEN && !process.env.AO_GMAIL_CLIENT_ID;
  return { all, registered, defaults, hosted, overrides, projectGmailEnabled };
}

// Both tool discovery and account authorization run in the same local Codex profile as tasks.
async function* appServer(overrides, signal) {
  signal.throwIfAborted();
  const child = spawn(binary, ['app-server', ...cliFlags, ...flags(overrides)], { cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  const stop = () => child.kill();
  signal.addEventListener('abort', stop, { once: true });
  const output = createInterface({ input: child.stdout });
  const send = (method, params, id) => child.stdin.write(JSON.stringify({ method, params, id }) + '\n');
  let failure;
  child.on('error', e => { failure = e; });
  child.stdin.on('error', e => { failure = e; });
  try {
    send('initialize', { clientInfo: { name: 'agents_office', version: '1' }, capabilities: { experimentalApi: true } }, 1);
    for await (const line of output) {
      signal.throwIfAborted();
      const msg = JSON.parse(line);
      if (msg.id === 1 && msg.error) throw new Error(msg.error.message);
      if (msg.id === 1) send('initialized');
      yield { msg, send };
    }
    signal.throwIfAborted();
    throw failure || new Error('The Codex app connection closed before completing the request');
  } finally { signal.removeEventListener('abort', stop); output.close(); child.stdin.end(); stop(); }
}

async function inventories(overrides, managed) {
  const result = [];
  const checks = new Map();
  // Keep a completed catalog if an individual partner's account check takes too long.
  let catalogComplete = false;
  try {
    for await (const { msg, send } of appServer(overrides, AbortSignal.timeout(45000))) {
      if (msg.id === 1) send('mcpServerStatus/list', {}, 2);
      if (msg.id === 2) {
        if (msg.error) throw new Error(msg.error.message);
        result.push(...msg.result.data);
        if (msg.result.nextCursor) { send('mcpServerStatus/list', { cursor: msg.result.nextCursor }, 2); continue; }
        catalogComplete = true;
        for (const entry of result) {
          if (!managed.get(entry.name)?.provider || entry.toolsError) continue;
          const probe = accountProbe(entry.name, Object.keys(entry.tools || {}));
          if (probe) checks.set(10 + checks.size, { entry, probe });
          else entry.hasAccount = false;
        }
        if (!checks.size) return result;
        send('thread/start', { cwd, ephemeral: true, sandbox: 'read-only', approvalPolicy: 'never' }, 3);
      }
      if (msg.id === 3) {
        if (msg.error) return result;
        for (const [id, { entry, probe }] of checks) send('mcpServer/tool/call', {
          threadId: msg.result.thread.id, server: entry.name, tool: probe.tool, arguments: probe.args,
        }, id);
      }
      const check = checks.get(msg.id);
      if (check) {
        // Discard the account metadata as soon as its access has been checked.
        if (!msg.error) check.entry.hasAccount = accountAccessible(check.entry.name, check.probe, msg.result);
        checks.delete(msg.id);
        if (!checks.size) return result;
      }
    }
  } catch (error) {
    if (!catalogComplete) throw error;
    return result;
  }
}

async function oauthLogin(id, overrides, onAuthorize, signal) {
  let loginId;
  for await (const { msg, send } of appServer(overrides, signal)) {
    if (msg.id === 1) send('mcpServer/oauth/login', { name: id, timeoutSecs: 300 }, 2);
    if (msg.id === 2) {
      if (msg.error) throw new Error(msg.error.message);
      loginId = msg.result.loginId;
      onAuthorize(msg.result.authorizationUrl);
    }
    const event = msg.params;
    if (msg.method !== 'mcpServer/oauthLogin/completed' || event.name !== id) continue;
    if (loginId && event.loginId && event.loginId !== loginId) continue;
    if (!event.success) throw new Error(event.error || 'Authorization was declined');
    return;
  }
}

export function createOfficeCodex(cfg) {
  let snapshot, pending;
  const allowed = (id, name) => {
    const norm = x => String(x).toLowerCase().replace(/[^a-z0-9]/g, '');
    const matches = x => [id, name].some(s => norm(s) === norm(x));
    return !cfg.mcp.deny.some(matches) && (!cfg.mcp.allow.length || cfg.mcp.allow.some(matches));
  };
  async function discover() {
    const { all, registered, hosted, overrides, projectGmailEnabled } = await officeRegistrations();
    const state = settings();
    const candidates = [];
    const excluded = [];
    const views = [];
    for (const s of all) {
      if (state.removed.includes(s.name)) { excluded.push(s.name); continue; }
      const extra = state.added[s.name];
      const app = apps[s.name] || extra;
      if (!app && !cfg.mcp.allow.includes(s.name)) { excluded.push(s.name); continue; }
      const name = app?.name || s.name;
      const builtinClarity = s.name === 'clarity' && !registered.has(s.name);
      const builtinMessages = s.name === 'imessage' && !registered.has(s.name);
      const builtinGmail = projectGmailEnabled && s.name === 'gmail';
      const login = extra?.kind === 'toolkit' ? 'oauth' : extra?.kind === 'api' ? (extra.auth === 'bearer' ? 'token' : 'local') : builtinGmail ? 'oauth' : builtinMessages ? 'device' : builtinClarity ? 'clarity' : s.transport?.type === 'streamable_http' ? 'oauth' : null;
      const row = { id: s.name, name, status: 'pending', tools: [], login, guide: app?.docs };
      const managed = hosted.get(s.name);
      if (builtinGmail) row.connection = { provider: 'Composio', instruction: apps.gmail.instruction };
      if (extra?.kind === 'toolkit') row.connection = { provider: 'Composio', instruction: 'Choose the account for this office.' };
      row.kind = extra?.kind || (builtinGmail ? 'toolkit' : 'original');
      row.accountControl = row.kind === 'toolkit' ? 'multiple' : s.auth_status === 'bearer_token' || (extra?.kind === 'mcp' && s.auth_status === 'unsupported') || (builtinMessages && process.platform === 'darwin') || !login || login === 'local' ? 'local' : 'replace';
      if (managed?.provider) row.connection = { provider: managed.provider, instruction: managed.instruction, accountsUrl: managed.accountsUrl };
      views.push(row);
      if (!s.enabled) row.status = 'disabled';
      else if (!allowed(s.name, name)) row.status = 'denied';
      else if (state.off.includes(s.name)) row.status = 'disconnected';
      else if (extra?.kind === 'api' && extra.auth === 'bearer' && !await secretFor(s.name).getPassword().catch(() => null)) row.status = 'needs-auth';
      else if (extra?.kind === 'toolkit' && !await toolkitActive(s.name).catch(() => false)) row.status = 'account-needed';
      else if (builtinGmail && !await projectKey()) { row.status = 'unconfigured'; row.setup = 'The office needs its Composio project key to connect Gmail.'; }
      else if (builtinMessages && process.platform !== 'darwin' && !await pairedMac().catch(() => null)) row.status = 'needs-device';
      else if (s.auth_status === 'not_logged_in' || (managed && s.auth_status !== 'o_auth' && s.auth_status !== 'bearer_token')) row.status = 'needs-auth';
      else if (builtinClarity && !await claritySignedIn().catch(() => false)) row.status = 'needs-auth';
      else { candidates.push(row); continue; }
      excluded.push(s.name);
    }
    for (const [id, app] of Object.entries(apps)) if (!state.removed.includes(id) && !views.some(v => v.id === id)) views.push({ id, name: app.name, status: 'unconfigured', tools: [], login: null, setup: app.setup, guide: app.docs });
    const base = [...overrides, ...excluded.map(id => setting(id, 'enabled', false))];
    const gmail = candidates.find(row => row.id === 'gmail' && projectGmailEnabled);
    const [statuses, labels] = await Promise.all([
      candidates.some(row => row !== gmail) ? inventories(gmail ? [...base, setting('gmail', 'enabled', false)] : base, hosted).catch(() => []) : [],
      gmail ? projectGmail('email_labels').catch(() => undefined) : null,
    ]);
    for (const row of candidates) {
      if (row === gmail) {
        const accessible = accountAccessible('gmail', { tool: 'email_labels' }, { structuredContent: labels });
        row.status = accessible ? 'connected' : labels === undefined ? 'failed' : 'account-needed';
        row.tools = accessible ? Object.keys(gmailActions) : [];
        row.readOnlyTools = row.tools.filter(tool => /^(email_labels|email_search|email_get|list_|get_|search_)/.test(tool));
        continue;
      }
      const live = statuses.find(s => s.name === row.id);
      const route = hosted.get(row.id);
      row.readOnlyTools = Object.entries(live?.tools || {}).filter(([, tool]) => tool.annotations?.readOnlyHint === true).map(([name]) => name);
      row.tools = Object.entries(live?.tools || {}).filter(([name, tool]) => {
        const visibility = tool._meta?.ui?.visibility;
        return (!Array.isArray(visibility) || visibility.includes('model')) && (!route?.tools || route.tools.includes(name));
      }).map(([name]) => name);
      row.status = row.tools.length && !live.toolsError ? 'connected' : /auth|401|403/i.test(live?.toolsError || '') ? 'needs-auth' : 'failed';
      if (route?.provider && live && !live.toolsError && (!live.hasAccount || !row.tools.length)) {
        row.status = live.hasAccount === undefined ? 'failed' : 'account-needed';
        row.tools = [];
      }
    }
    snapshot = { base, views, overrides, registeredIds: all.map(s => s.name) };
    return views;
  }
  function refresh() {
    if (!pending) pending = discover().catch(e => { snapshot = null; throw e; }).finally(() => { pending = null; });
    return pending;
  }
  async function authorize(id, onAuthorize, signal) {
    if (!snapshot) await refresh();
    const row = snapshot.views.find(s => s.id === id);
    if (!row || !allowed(id, row.name) || ['disabled', 'denied', 'unconfigured'].includes(row.status)) throw new Error('Connection is unavailable');
    if (row.status === 'connected' || row.connection?.provider === 'Composio') return;
    if (row.login === 'clarity') return connectClarity(onAuthorize, signal);
    if (row.login !== 'oauth') throw new Error('Browser sign-in is unavailable');
    const others = snapshot.registeredIds.filter(name => name !== id).map(name => setting(name, 'enabled', false));
    await oauthLogin(id, [...snapshot.overrides, ...others], onAuthorize, signal);
  }
  async function ask(system, user, { tools, timeout, effort, outputSchema, appSteps, readOnly }) {
    if (!snapshot || pending) await refresh();
    const { views, base } = snapshot;
    const preferences = settings();
    const exclusions = [...new Set([...preferences.removed, ...preferences.off])].filter(id => snapshot.registeredIds.includes(id));
    const overrides = [...base, ...exclusions.map(id => setting(id, 'enabled', false)), ...views.filter(s => s.status !== 'unconfigured' && (!tools || s.status !== 'connected')).map(s => setting(s.id, 'enabled', false))];
    if (appSteps && tools) {
      for (const row of views.filter(row => row.status === 'connected')) {
        const selected = [...new Set(appSteps.filter(step => step.app === row.id).flatMap(step => step.tools))];
        overrides.push(selected.length ? setting(row.id, 'enabled_tools', selected) : setting(row.id, 'enabled', false));
      }
      overrides.push(...scopedApprovals(appSteps, readOnly));
    }
    const codex = new Codex({ codexPathOverride: binary, config: { features, developer_instructions: system }, configOverrides: overrides });
    const thread = codex.startThread({ model: cfg.codexModel || undefined, workingDirectory: cwd, skipGitRepoCheck: true,
      sandboxMode: 'read-only', approvalPolicy: 'never', webSearchMode: tools && cfg.tools.web ? 'live' : 'disabled',
      modelReasoningEffort: effort || undefined });
    const signal = AbortSignal.timeout(timeout);
    let result;
    try { result = await thread.run(user, { signal, outputSchema }); }
    catch (e) {
      if (signal.aborted) throw new Error(`Codex exceeded the ${timeout / 1000}s task timeout`);
      // CLI diagnostics can contain local config, prompts and environment details.
      console.warn('Codex turn failed:', e.name);
      throw new Error(/auth|401|login|sign.in/i.test(e.message) ? 'Codex needs a valid sign-in. Run npx codex login.' :
        'The Codex turn failed. Check your Codex account, model access and network connection.');
    }
    if (!result.finalResponse.trim()) throw new Error('Codex returned an empty deliverable');
    const calls = new Set();
    const evidence = [];
    for (const item of result.items) {
      const receipt = providerEvidence(item);
      if (receipt) { evidence.push(receipt); calls.add(`mcp__${item.server}__${item.tool}`); }
      if (item.type === 'web_search' && item.status !== 'failed') {
        calls.add('WebSearch');
        evidence.push({ app: 'web', tool: 'search', result: String(item.query || 'Web search completed') });
      }
    }
    return { text: result.finalResponse.trim(), tools: [...calls], evidence, usage: result.usage, modelId: cfg.codexModel || null };
  }
  async function disconnect(id) {
    const row = snapshot?.views.find(s => s.id === id);
    if (!row) throw new Error('Application unavailable.');
    if (row.kind === 'toolkit') return;
    if (row.login === 'token') { await secretFor(id).deleteCredential(); return; }
    if (row.login === 'device') { if (process.platform !== 'darwin') await unpairMac(); return; }
    if (row.login === 'clarity') { await disconnectClarity(); return; }
    if (row.login === 'oauth' && row.accountControl !== 'local') {
      await run(binary, ['mcp', 'logout', id, ...flags(snapshot.overrides)], { cwd, timeout: 30000, windowsHide: true });
    }
  }
  return { refresh, authorize, disconnect, ask, reserved: async () => new Set((await registrations()).map(s => s.name)),
    accountLink: async (id, signal) => {
      const row = snapshot?.views.find(s => s.id === id);
      if (row?.kind !== 'toolkit' || !allowed(id, row.name)) throw new Error('Connection unavailable');
      return (await (await appSession(id)).authorize(id, {}, { signal })).redirectUrl;
    },
  };
}
