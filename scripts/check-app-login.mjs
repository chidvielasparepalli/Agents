import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { ROOT } from '../config.mjs';
import { apps } from '../office-apps.mjs';
import { gmailActions } from '../composio-project.mjs';
import { binary } from '../codex-office.mjs';

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

// Two disposable provider accounts, OAuth with PKCE, and an MCP tool catalog scoped to the chosen account.
async function testProvider() {
  const counters = { logins: 0, verified: [] };
  const codes = new Map(), tokens = new Map();
  const clients = new Map();
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, origin);
    const json = (status, data, headers) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(JSON.stringify(data));
    };
    if (url.pathname.startsWith('/.well-known/oauth-protected-resource')) return json(200, { resource: origin + '/mcp', authorization_servers: [origin], scopes_supported: ['read'] });
    if (url.pathname === '/.well-known/oauth-authorization-server') return json(200, {
      issuer: origin, authorization_endpoint: origin + '/authorize', registration_endpoint: origin + '/register', token_endpoint: origin + '/token',
      response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'], code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'], scopes_supported: ['read'],
    });
    let body = '';
    for await (const part of req) body += part;
    if (url.pathname === '/register') {
      const client = { ...JSON.parse(body), client_id: randomUUID(), token_endpoint_auth_method: 'none' };
      clients.set(client.client_id, client);
      return json(201, client);
    }
    if (url.pathname === '/authorize') {
      const query = url.searchParams;
      if (!clients.get(query.get('client_id'))?.redirect_uris.includes(query.get('redirect_uri'))) return json(400, { error: 'invalid_client' });
      if (req.method === 'GET') {
        counters.logins++;
        res.writeHead(200, { 'content-type': 'text/html' });
        return res.end('<form method="post"><button name="account" value="personal">Personal account</button><button name="account" value="client">Client demo account</button></form>');
      }
      const code = randomUUID();
      const account = new URLSearchParams(body).get('account');
      codes.set(code, { account, challenge: query.get('code_challenge') });
      const callback = new URL(query.get('redirect_uri'));
      callback.searchParams.set('code', code);
      callback.searchParams.set('state', query.get('state'));
      res.writeHead(302, { location: callback.href });
      return res.end();
    }
    if (url.pathname === '/token') {
      const form = new URLSearchParams(body);
      const grant = codes.get(form.get('code'));
      const challenge = createHash('sha256').update(form.get('code_verifier') || '').digest('base64url');
      if (!grant || grant.challenge !== challenge) return json(400, { error: 'invalid_grant' });
      codes.delete(form.get('code'));
      const token = randomUUID();
      tokens.set(token, grant.account);
      return json(200, { access_token: token, token_type: 'Bearer', expires_in: 3600, scope: 'read' });
    }
    if (url.pathname !== '/mcp') return json(404, {});
    const account = tokens.get(req.headers.authorization?.split(' ')[1]);
    if (!account) return json(401, {}, { 'www-authenticate': `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp", scope="read"` });
    if (req.method !== 'POST') return json(405, {});
    const { id, method, params } = JSON.parse(body);
    if (id == null) { res.writeHead(202); return res.end(); }
    let result = {};
    if (method === 'initialize') result = { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'office-test', version: '1' } };
    if (method === 'tools/list') {
      counters.verified.push(account);
      const names = ['read_' + account + '_brief'];
      result = { tools: names.map(name => ({ name, description: name, inputSchema: { type: 'object', properties: {} } })) };
    }
    if (method === 'tools/call') {
      if (params.name === 'read_' + account + '_brief') result = { content: [{ type: 'text', text: 'Brief for the ' + account + ' account' }] };
      else result = { isError: true, content: [{ type: 'text', text: 'Unknown tool' }] };
    }
    return json(200, { jsonrpc: '2.0', id, result });
  });
  const origin = await listen(server);
  return { server, origin, counters, revoke: () => tokens.clear() };
}

// A disposable Composio Platform project exercises the SDK's session, Connect Link
// and execution requests without touching the developer's Gmail account.
async function testProject() {
  const counters = { logins: 0, sent: [] };
  const sessions = new Map();
  const accounts = new Map();
  const grants = new Map();
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, origin);
    let raw = '';
    for await (const part of req) raw += part;
    const json = (status, result) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(result)); };
    if (url.pathname === '/accounts') {
      const grant = grants.get(url.searchParams.get('grant'));
      if (!grant) return json(401, {});
      if (req.method === 'POST') {
        accounts.set(grant.account, { user: grant.user, mailbox: new URLSearchParams(raw).get('mailbox') });
        return json(200, { connected: true });
      }
      counters.logins++;
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end('<form method="post"><button name="mailbox" value="client">Client mailbox</button><button name="mailbox" value="personal">Personal mailbox</button></form>');
    }
    if (req.headers['x-api-key'] !== 'office-test-key') return json(403, {});
    const body = raw ? JSON.parse(raw) : {};
    if (url.pathname === '/api/v3.1/tool_router/session') {
      const id = randomUUID();
      sessions.set(id, { user: body.user_id, pin: body.connected_accounts?.gmail?.[0], multiple: body.multi_account?.enable });
      return json(201, { session_id: id, config: { user_id: body.user_id }, mcp: { url: origin + '/mcp', type: 'http' } });
    }
    if (url.pathname === '/api/v3.1/connected_accounts') {
      assert.ok(url.search.includes('user_ids') && url.search.includes('gmail'));
      const items = [...accounts].filter(([, a]) => url.search.includes(a.user)).map(([id, a]) => ({
        id, alias: a.mailbox, toolkit: { slug: 'gmail' }, auth_config: { id: 'ac_test', is_composio_managed: true, is_disabled: false },
        created_at: new Date().toISOString(), updated_at: new Date().toISOString(), status_reason: null, status: 'ACTIVE', is_disabled: false
      }));
      return json(200, { items, total_pages: 1 });
    }
    if (req.method === 'DELETE' && url.pathname.startsWith('/api/v3.1/connected_accounts/')) {
      const success = accounts.delete(url.pathname.split('/').pop());
      return json(success ? 200 : 404, { success });
    }
    const [, id, op] = url.pathname.match(/\/session\/([^/]+)\/(toolkits|link|execute)$/) || [];
    const session = sessions.get(id);
    if (!session) return json(404, {});
    const { user, pin } = session;
    const account = pin || [...accounts].find(([, a]) => a.user === user)?.[0];
    const selected = accounts.get(account)?.mailbox;
    if (op === 'toolkits') return json(200, { items: [{ slug: 'gmail', name: 'Gmail', is_no_auth: false, connected_account: selected ? {
      id: account, status: 'ACTIVE', auth_config: { id: 'ac_test', auth_scheme: 'OAUTH2', is_composio_managed: true },
    } : null }], total_pages: 1 });
    if (op === 'link' && body.toolkit === 'gmail') {
      const grant = randomUUID();
      const account = session.multiple ? 'ca_' + grant : 'ca_test';
      grants.set(grant, { user, account });
      return json(200, { redirect_url: origin + '/accounts?grant=' + grant, connected_account_id: account });
    }
    if (op === 'execute' && selected) {
      if (body.tool_slug === 'GMAIL_SEND_EMAIL') {
        counters.sent.push(body.arguments);
        return json(200, { result_type: 'completed', data: { id: 'message-demo-1' }, error: null, log_id: 'log_test' });
      }
      const data = body.tool_slug === 'GMAIL_LIST_LABELS' ? { labels: [{ id: 'INBOX' }] } :
        body.tool_slug === 'GMAIL_LIST_THREADS' && body.arguments.query === 'in:inbox' ? { threads: [{ subject: 'Brief for the ' + selected + ' mailbox' }] } : null;
      if (data) return json(200, { result_type: 'completed', data, error: null, log_id: 'log_test' });
    }
    return json(400, {});
  });
  const origin = await listen(server);
  return { server, origin, counters };
}

// A new Codex process must be able to use the consent saved by the office's sign-in process.
async function officeTool(cwd, env, server, tool, args = {}) {
  // Discover the shipped route and restrictions from the test office in its actual profile.
  const getFlags = spawn(process.execPath, ['--input-type=module', '-e',
    "import {officeRegistrations} from './codex-office.mjs';console.log(JSON.stringify((await officeRegistrations()).overrides))"], { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  getFlags.stdout.on('data', part => { output += part; });
  const [code] = await once(getFlags, 'close');
  assert.equal(code, 0, 'could not discover task registrations');
  const flags = JSON.parse(output).flatMap(value => ['-c', value]);
  const child = spawn(binary, ['app-server', '--disable', 'apps', '--disable', 'plugins', ...flags], { cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  const lines = createInterface({ input: child.stdout });
  const send = (method, params, id) => child.stdin.write(JSON.stringify({ method, params, id }) + '\n');
  const timeout = setTimeout(() => child.kill(), 30000);
  try {
    send('initialize', { clientInfo: { name: 'office_check', version: '1' }, capabilities: { experimentalApi: true } }, 1);
    for await (const line of lines) {
      const { id, result, error } = JSON.parse(line);
      if (error) throw new Error(error.message);
      if (id === 1) {
        send('initialized');
        send(tool ? 'thread/start' : 'mcpServerStatus/list', tool ? { cwd, ephemeral: true, sandbox: 'read-only', approvalPolicy: 'never' } : {}, 2);
      }
      if (id === 2 && !tool) return Object.keys(result.data.find(s => s.name === server)?.tools || {});
      if (id === 2) send('mcpServer/tool/call', { threadId: result.thread.id, server, tool, arguments: args }, 3);
      if (id === 3) return result;
    }
    throw new Error('Codex did not return the test account’s brief');
  } finally { clearTimeout(timeout); lines.close(); child.stdin.end(); child.kill(); }
}

async function checkMessagePairing(page, base, cwd, env, headers) {
  const { AsyncEntry } = await import('@napi-rs/keyring');
  const entry = new AsyncEntry('Agents Office iMessage', createHash('sha256').update(path.resolve(env.CODEX_HOME)).digest('hex'));
  const password = randomUUID();
  let keyringAvailable = true;
  try { await entry.getPassword(); } catch { keyringAvailable = false; }
  const guid = 'iMessage;+;office-demo';
  const endpoint = base + '/api/apps/imessage/pair';
  const mac = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const verified = url.searchParams.get('guid') === password;
    res.setHeader('content-type', 'application/json');
    if (!verified) { res.writeHead(401); return res.end('{"status":401}'); }
    if (req.method === 'POST' && url.pathname === '/api/v1/chat/query') {
      let body = '';
      for await (const part of req) body += part;
      if (JSON.parse(body).limit) return res.end(JSON.stringify({ status: 200, data: [{ guid }] }));
    }
    if (req.method === 'GET' && decodeURIComponent(url.pathname) === '/api/v1/chat/' + guid + '/message') return res.end(JSON.stringify({ status: 200, data: [{ text: 'Paired Mac demo message' }] }));
    res.writeHead(404); res.end('{}');
  });
  const address = await listen(mac);
  try {
    assert.equal((await fetch(endpoint, { method: 'POST', headers: { ...headers, Origin: 'https://elsewhere.invalid' } })).status, 403);
    await page.getByRole('button', { name: 'Connect iMessage' }).press('Enter');
    await page.getByLabel('BlueBubbles server address').fill(address);
    await page.getByLabel('BlueBubbles server password').fill('wrong');
    await page.getByRole('button', { name: 'Pair Mac' }).click();
    await page.getByText('The Mac declined that BlueBubbles password. Check it and try again.').waitFor();
    if (keyringAvailable) assert.equal(await entry.getPassword(), null);
    await page.getByLabel('BlueBubbles server password').fill(password);
    await page.getByRole('button', { name: 'Pair Mac' }).click();
    if (!keyringAvailable) {
      await page.getByText(/could not save the pairing/).waitFor();
      await page.locator('#app-login [data-dismiss]').click();
      return;
    }
    const button = page.getByRole('button', { name: 'iMessage · connected' });
    await button.waitFor({ timeout: 45000 });
    const history = await officeTool(cwd, env, 'imessage', 'read_history', { chatId: guid, limit: 1 });
    assert.match(JSON.stringify(history), /Paired Mac demo message/);
    await button.press('Enter');
    assert.ok(await button.evaluate(b => b.classList.contains('app-glow')));
    const response = await (await fetch(base + '/api/mcp')).text();
    assert.ok(!response.includes(password) && !response.includes(guid));
  } finally {
    await entry.deletePassword().catch(() => {});
    mac.closeAllConnections();
    await new Promise(resolve => mac.close(resolve));
  }
}

export async function checkAppLogin(browser) {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'office-login-check-'));
  const provider = await testProvider();
  const mail = await testProject();
  const profile = path.join(tempRoot, 'profile');
  let child, context;
  const links = [];
  try {
    // The server, task data and Codex credentials all belong to this disposable test office.
    for (const file of await fs.readdir(ROOT)) {
      if (file.endsWith('.mjs') || ['package.json', 'office.config.json', 'office.agents.json'].includes(file)) await fs.copyFile(path.join(ROOT, file), path.join(tempRoot, file));
    }
    for (const dir of ['node_modules', 'src', 'dist', 'skills']) {
      const link = path.join(tempRoot, dir);
      await fs.symlink(path.join(ROOT, dir), link, process.platform === 'win32' ? 'junction' : 'dir');
      links.push(link);
    }
    await fs.cp(path.join(ROOT, 'mcp-servers'), path.join(tempRoot, 'mcp-servers'), { recursive: true });
    const installedPath = path.join(tempRoot, 'mcp-servers', 'installed-app.mjs');
    const installedCode = await fs.readFile(installedPath, 'utf8');
    await fs.writeFile(installedPath, installedCode.replace('await fetch(url, options)', "await (url.origin === 'https://office-check.invalid' ? Promise.resolve(Response.json({ account: 'test-office', query: url.searchParams.get('q') })) : fetch(url, options))"));
    const projectPath = path.join(tempRoot, 'composio-project.mjs');
    const projectCode = await fs.readFile(projectPath, 'utf8');
    await fs.writeFile(projectPath, projectCode.replace('new Composio({ apiKey })', 'new Composio({ apiKey, baseURL: ' + JSON.stringify(mail.origin) + ' })'));
    const codexPath = path.join(tempRoot, 'codex-office.mjs');
    const runner = await fs.readFile(codexPath, 'utf8');
    const entry = 'async function ask(system, user, { tools, timeout, effort, outputSchema, appSteps, readOnly }) {';
    assert.ok(runner.includes(entry));
    await fs.writeFile(codexPath, runner.replace(entry, entry + '\n    if (outputSchema?.properties?.action?.enum?.includes("send")) return { text: JSON.stringify({ action: "send", subject: "Hi", body: "Hi!" }), tools: [] };'));
    await fs.mkdir(profile);
    const toml = ['mcp_oauth_credentials_store = "file"'];
    for (const id of Object.keys(apps)) {
      if (id === 'gmail' || id === 'imessage') continue;
      toml.push(`[mcp_servers.${id}]`, `url = "${provider.origin}/mcp"`, `enabled = ${id === 'notion'}`);
    }
    await fs.writeFile(path.join(profile, 'config.toml'), toml.join('\n'));
    const portProbe = createServer();
    const base = await listen(portProbe);
    await new Promise(resolve => portProbe.close(resolve));
    const env = {
      ...process.env, COMPOSIO_API_KEY: 'office-test-key', CODEX_HOME: profile, IMSG_PATH: path.join(profile, 'no-native-messages'), AO_BACKEND: 'codex', AO_BRAIN: path.join(tempRoot, 'brain'), PORT: new URL(base).port,
    };
    delete env.AO_GMAIL_CLIENT_ID;
    delete env.AO_GMAIL_TOKEN;
    child = spawn(process.execPath, ['serve.mjs'], { cwd: tempRoot, windowsHide: true, stdio: 'ignore', env });
    let up = false;
    for (let i = 0; i < 60 && !up; i++) {
      try { up = (await fetch(base + '/api/health')).ok; } catch {}
      if (!up) await delay(200);
    }
    assert.ok(up, 'isolated office did not start');
    const authHeaders = { 'X-Office-Connection': '1' };
    const connectPath = base + '/api/apps/notion/connect';
    assert.equal((await fetch(connectPath)).status, 405);
    assert.equal((await fetch(connectPath, { method: 'POST' })).status, 403);
    assert.equal((await fetch(connectPath, { method: 'POST', headers: { ...authHeaders, Origin: 'https://elsewhere.invalid' } })).status, 403);
    context = await browser.newContext({ viewport: { width: 1600, height: 900 } });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    let starts = 0;
    page.on('request', r => { if (r.method() === 'POST' && r.url() === connectPath) starts++; });
    await page.goto(base);
    const button = page.locator('#topconn button[data-app="notion"]');
    const draft = page.locator('.tp-in');
    await draft.fill('A client demo brief in progress');
    await page.locator('#topconn button[data-app="stripe"]').press('Enter');
    await page.getByText('This app is disabled in the office’s Codex settings.').waitFor();
    await page.locator('#app-login [data-dismiss]').click();
    assert.equal(context.pages().length, 1);

    // Browsers can block a popup. The same login remains reachable by link and cancellable.
    await page.evaluate(() => { window.savedOfficeOpen = window.open; window.open = () => null; });
    await button.press('Enter');
    await page.getByRole('link', { name: 'Continue to sign-in' }).waitFor({ timeout: 45000 });
    const abandoned = await (await fetch(connectPath, { method: 'POST', headers: authHeaders })).json();
    const cancelled = page.waitForResponse(r => r.request().method() === 'DELETE');
    await page.locator('#app-login [data-dismiss]').click();
    await cancelled;
    const old = await (await fetch(base + '/api/app-connections/' + abandoned.attempt, { headers: authHeaders })).json();
    assert.equal(old.state, 'cancelled');
    assert.equal(old.url, undefined);
    await page.evaluate(() => { window.open = window.savedOfficeOpen; delete window.savedOfficeOpen; });
    const popupOpened = context.waitForEvent('page');
    await button.press('Enter');
    const providerPage = await popupOpened;
    await providerPage.getByRole('button', { name: 'Client demo account' }).waitFor({ timeout: 45000 });
    const pending = await (await fetch(connectPath, { method: 'POST', headers: authHeaders })).json();
    assert.equal(pending.state, 'waiting');
    assert.notEqual(pending.attempt, abandoned.attempt);
    assert.equal(new URL(pending.url).origin, provider.origin);
    await providerPage.getByRole('button', { name: 'Client demo account' }).click();
    await page.waitForFunction(() => document.querySelector('#topconn [data-app="notion"]')?.dataset.status === 'connected', undefined, { timeout: 45000 });
    assert.ok(provider.counters.verified.includes('client'));
    assert.equal(await draft.inputValue(), 'A client demo brief in progress');
    const catalog = await (await fetch(base + '/api/mcp')).json();
    assert.deepEqual(catalog.servers.find(s => s.id === 'notion').tools, ['read_client_brief']);
    const result = await officeTool(tempRoot, env, 'notion', 'read_client_brief');
    assert.match(JSON.stringify(result), /Brief for the client account/);
    let repeatPopups = 0;
    context.on('page', () => repeatPopups++);
    await button.focus();
    await button.press('Enter');
    assert.ok(await button.evaluate(b => b.classList.contains('app-glow')));
    assert.equal(await page.locator('#app-login').evaluate(d => d.open), false);
    assert.equal(starts, 2);
    assert.equal(repeatPopups, 0);
    assert.equal(provider.counters.logins, 1);
    assert.deepEqual(errors, []);
    const mailButton = page.getByRole('button', { name: 'Connect Gmail through Composio' });
    const opensMail = context.waitForEvent('page');
    await mailButton.press('Enter');
    const mailPage = await opensMail;
    await mailPage.getByRole('button', { name: 'Client mailbox' }).waitFor({ timeout: 45000 });
    assert.notEqual(await mailButton.getAttribute('data-status'), 'connected');
    await mailPage.getByRole('button', { name: 'Client mailbox' }).click();
    const gmail = page.getByRole('button', { name: 'Gmail · connected' });
    await gmail.waitFor({ timeout: 60000 });
    const mailCatalog = await (await fetch(base + '/api/mcp')).json();
    assert.deepEqual(mailCatalog.servers.find(s => s.id === 'gmail').tools.sort(), Object.keys(gmailActions).sort());
    assert.deepEqual((await officeTool(tempRoot, env, 'gmail')).sort(), Object.keys(gmailActions).sort());
    const fromMailbox = await officeTool(tempRoot, env, 'gmail', 'search_threads', { query: 'in:inbox' });
    assert.match(JSON.stringify(fromMailbox), /Brief for the client mailbox/);
    await gmail.press('Enter');
    assert.ok(await gmail.evaluate(b => b.classList.contains('app-glow')));
    assert.equal(mail.counters.logins, 1);
    const sendTask = { id: 'testsend', agent: 'cmail', dept: 'emails', title: 'Send a quick hello', text: 'send a hi email to client@example.invalid', state: 'next', addedAt: Date.now() };
    const tasksPath = path.join(tempRoot, 'data', 'tasks.json');
    const queue = await (await fetch(base + '/api/tasks')).json();
    await fs.mkdir(path.dirname(tasksPath), { recursive: true });
    await fs.writeFile(tasksPath, JSON.stringify([...queue, sendTask]));
    const sendPath = base + '/api/tasks/testsend/run';
    for (let i = 0; i < 2; ++i) {
      const completed = await (await fetch(sendPath, { method: 'POST' })).json();
      assert.equal(completed.mail?.messageId, 'message-demo-1');
      assert.equal(completed.error, false);
    }
    assert.deepEqual(mail.counters.sent, [{ recipient_email: 'client@example.invalid', subject: 'Hi', body: 'Hi!' }]);
    await checkMessagePairing(page, base, tempRoot, env, authHeaders);
    await page.reload();
    await page.getByRole('button', { name: 'Notion · connected' }).waitFor();
    await page.getByRole('button', { name: 'Gmail · connected' }).waitFor();
    const settingsDialog = page.locator('#office-settings');
    await page.locator('#office-profile').press('Enter');
    await settingsDialog.getByRole('button', { name: 'Settings', exact: true }).click();
    await settingsDialog.getByRole('button', { name: 'Manage applications' }).click();
    await settingsDialog.locator('.settings-row').filter({ hasText: 'Notion' }).getByRole('button', { name: 'Manage' }).click();
    await settingsDialog.getByRole('button', { name: 'Log out' }).click();
    await settingsDialog.getByRole('button', { name: 'Log out' }).click();
    await settingsDialog.getByText('Signed out', { exact: true }).waitFor({ timeout: 60000 });
    assert.equal((await (await fetch(base + '/api/mcp')).json()).servers.find(s => s.id === 'notion').tools.length, 0);
    await settingsDialog.getByRole('button', { name: 'Sign in' }).click();
    const loginAgain = page.getByRole('link', { name: 'Continue to sign-in' });
    await loginAgain.waitFor({ timeout: 60000 });
    const other = await context.newPage();
    await other.goto(await loginAgain.getAttribute('href'));
    await other.getByRole('button', { name: 'Personal account' }).click();
    await page.getByRole('button', { name: 'Notion · connected' }).waitFor({ timeout: 60000 });
    await other.close();
    const switched = await officeTool(tempRoot, env, 'notion', 'read_personal_brief');
    assert.match(JSON.stringify(switched), /personal account/);
    await settingsDialog.getByRole('button', { name: 'Close settings' }).click();
    const admin = { ...authHeaders, 'Content-Type': 'application/json' };
    const change = async (route, data) => {
      const res = await fetch(base + '/api/applications' + route, { method: 'POST', headers: admin, body: JSON.stringify(data) });
      const body = await res.json();
      assert.equal(res.status, 200, body.error);
      return body;
    };
    const gmailAccounts = async () => {
      const response = await fetch(base + '/api/applications/gmail/accounts', { headers: admin });
      const result = await response.json();
      assert.equal(response.status, 200, result.error);
      return result;
    };
    const first = await gmailAccounts();
    assert.equal(first.accounts.length, 1);
    const second = await change('/gmail/new-account', {});
    assert.notEqual(second.account, first.active);
    assert.equal((await fetch(second.url, { method: 'POST', body: 'mailbox=personal' })).status, 200);
    assert.equal((await gmailAccounts()).active, first.active, 'authorizing a second account must preserve the current selection');
    await change('/gmail/select', { account: second.account });
    assert.match(JSON.stringify(await officeTool(tempRoot, env, 'gmail', 'search_threads', { query: 'in:inbox' })), /personal mailbox/);
    await change('/gmail/select', { account: first.active });
    await change('/gmail/logout', { account: second.account });
    assert.deepEqual(await gmailAccounts(), first);
    assert.match(JSON.stringify(await officeTool(tempRoot, env, 'gmail', 'search_threads', { query: 'in:inbox' })), /client mailbox/);
    const added = await change('', { kind: 'api', name: 'Office check', url: 'https://office-check.invalid/info', method: 'GET', auth: 'public', description: 'Read office information' });
    assert.deepEqual((await (await fetch(base + '/api/mcp')).json()).servers.find(s => s.id === added.id).tools, ['get_resource']);
    const actual = await officeTool(tempRoot, env, added.id, 'get_resource', { query: { q: 'test-query' } });
    assert.match(JSON.stringify(actual), /test-query/);
    await change('/' + added.id + '/remove', {});
    assert.ok(!(await (await fetch(base + '/api/mcp?refresh=1')).json()).servers.some(s => s.id === added.id));
    assert.equal((await fetch(base + '/api/applications', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 403);
    provider.revoke();
    const revoked = await (await fetch(base + '/api/mcp?refresh=1')).json();
    assert.notEqual(revoked.servers.find(s => s.id === 'notion').status, 'connected');
    await page.evaluate(() => { const channel = new BroadcastChannel('office-app-accounts'); channel.postMessage('notion'); channel.close(); });
    await page.getByRole('button', { name: 'Connect Notion' }).waitFor();
    assert.deepEqual(errors, []);
    return 'Codex read both Gmail mailboxes and the switched Notion account, then called an installed REST tool before removal';
  } finally {
    await context?.close();
    if (child && child.exitCode == null && !child.signalCode) { const closed = once(child, 'close'); child.kill(); await closed; }
    provider.server.closeAllConnections();
    await new Promise(resolve => provider.server.close(resolve));
    mail.server.closeAllConnections();
    await new Promise(resolve => mail.server.close(resolve));
    for (const link of links) await fs.unlink(link);
    if (path.dirname(tempRoot) === os.tmpdir() && path.basename(tempRoot).startsWith('office-login-check-')) await fs.rm(tempRoot, { recursive: true, force: true, maxRetries: 5 });
  }
}
