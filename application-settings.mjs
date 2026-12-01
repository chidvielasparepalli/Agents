import { apps } from './office-apps.mjs';
import { change, settings, validId, endpoint, secretFor } from './application-store.mjs';
import { platform, accountsFor, effectiveAccount, addAccount, removeAccount } from './composio-project.mjs';

const cleanName = name => typeof name === 'string' && /^[\p{L}\p{N}][\p{L}\p{N} &()._-]{0,47}$/u.test(name.trim()) ? name.trim() : null;
const without = (list, id) => list.filter(x => x !== id);
let directory, fetched = 0;
async function search(query, state) {
  const term = query.trim().toLowerCase();
  const restored = state.removed.map(id => ({ id, name: (apps[id] || state.added[id])?.name || id })).filter(t => t.name.toLowerCase().includes(term));
  let client;
  try { client = await platform(); } catch (error) { if (restored.length) return restored; throw error; }
  if (!directory || Date.now() - fetched > 3600000) {
    directory = (await client.toolkits.get({ limit: 1000 })).map(t => ({ id: t.slug, name: t.name }));
    fetched = Date.now();
  }
  const exact = term === 'x' ? 'twitter' : term.replace(/[\s-]+/g, '_');
  let matches = directory.filter(t => (t.name + ' ' + t.id).toLowerCase().includes(term) || t.id === exact);
  if (term && validId(exact) && !matches.some(t => t.id === exact)) {
    const found = await client.toolkits.getMany([exact]);
    matches = [...found.map(t => ({ id: t.slug, name: t.name })), ...matches];
  }
  if (!term) matches = [...directory.filter(t => ['twitter','instagram'].includes(t.id)), ...matches];
  return [...new Map([...matches, ...restored].map(t => [t.id, t])).values()]
    .filter(t => validId(t.id) && (state.removed.includes(t.id) || !(apps[t.id] || state.added[t.id]))).slice(0, 35);
}

export function applicationSettings({ catalog, refresh, disconnect, stop, reserved, cloud = false }) {
  let writing = false;
  const current = id => catalog().find(row => row.id === id);
  function enable(id) { change(s => { s.off = without(s.off, id); }); }
  function disable(id) { change(s => { if (!s.off.includes(id)) s.off.push(id); }); }
  async function install(data) {
    const state = settings();
    let id = data.id;
    let app;
    if (data.kind === 'mcp' || data.kind === 'api') {
      if (cloud) throw new Error('Custom endpoints must be configured by the office administrator on the hosted backend.');
      const name = cleanName(data.name);
      if (!name) throw new Error('Enter an application name (1–48 characters).');
      id = 'custom_' + name.toLowerCase().replace(/[^a-z0-9]+/g, '_').slice(0, 40);
      if (!validId(id) || state.added[id] || current(id)) throw new Error('Choose a unique application name.');
      app = { kind: data.kind, name, url: endpoint(data.url) };
      if (app.kind === 'api') {
        if (!['GET','POST','PUT','PATCH','DELETE'].includes(data.method) || !['public','bearer'].includes(data.auth)) throw new Error('Choose an API method and authentication type.');
        if (typeof data.description !== 'string' || !data.description.trim() || data.description.length > 450) throw new Error('Describe what this API operation does.');
        Object.assign(app, { method: data.method, auth: data.auth, description: data.description.trim() });
      }
    } else {
      if (!validId(id)) throw new Error('Choose an application from the directory.');
      if (!state.removed.includes(id) && !apps[id] && !state.added[id] && !current(id)) {
        const toolkit = await (await platform()).toolkits.get(id);
        if (toolkit.slug !== id) throw new Error('Unknown toolkit.');
        app = { kind: 'toolkit', name: toolkit.name };
      }
    }
    if (app && (await reserved()).has(id)) throw new Error('That name belongs to an existing Codex connection.');
    change(s => {
      if (app) s.added[id] = app;
      s.removed = without(s.removed, id);
    });
    return id;
  }
  async function accountList(id) {
    const accounts = await accountsFor(id);
    const state = settings();
    const active = state.off.includes(id) ? null : state.selected[id] || (accounts.length > 1 ? await effectiveAccount(id) : accounts[0]?.id) || null;
    return { accounts, active: accounts.some(a => a.id === active) ? active : null };
  }
  async function update(id, action, data) {
    if (action === 'install') { const added = await install(data); await refresh(); return { id: added }; }
    const row = current(id);
    if (!row || !validId(id)) throw new Error('This application is no longer installed.');
    if (row.kind === 'platform' || ((!row.allowed || row.denied || row.status === 'disabled') && action !== 'remove')) throw new Error('This app is disabled by the office configuration.');
    if (action === 'new-account') {
      if (row.kind !== 'toolkit') throw new Error('Use Switch account to sign in again.');
      const { accounts, active } = await accountList(id);
      if (active && accounts.some(a => a.id === active)) change(s => { s.selected[id] = active; });
      if (!active && !settings().off.includes(id)) disable(id);
      const grant = await addAccount(id);
      const url = new URL(grant.url);
      const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
      if (!(url.protocol === 'https:' || url.protocol === 'http:' && loopback) || url.username || url.password || !grant.account) throw new Error('The provider did not return a valid sign-in.');
      return { url: url.href, account: grant.account };
    }
    if (action === 'select') {
      if (row.kind !== 'toolkit' || !(await accountsFor(id)).some(a => a.id === data.account)) throw new Error('Finish sign-in for that account first.');
      change(s => { s.selected[id] = data.account; s.off = without(s.off, id); });
    } else if (action === 'enable') {
      if (row.login === 'token') {
        if (typeof data.token !== 'string' || !data.token.trim() || /[\r\n]/.test(data.token) || data.token.length > 8192) throw new Error('Enter the API bearer token.');
        await secretFor(id).setPassword(data.token.trim());
      }
      enable(id);
    } else if (['logout', 'remove'].includes(action)) {
      stop(id);
      if (row.kind === 'toolkit') {
        const { accounts, active } = await accountList(id);
        const target = data.account || active;
        if (data.account && !accounts.some(a => a.id === target)) throw new Error('Unknown account.');
        if (action === 'remove' || !target || target === active) disable(id);
        const disconnecting = action === 'remove' ? await accountsFor(id, true) : accounts.filter(a => a.id === target);
        for (const account of disconnecting) await removeAccount(id, account.id);
        change(s => { if (action === 'remove' || target === active) delete s.selected[id]; });
      } else {
        await disconnect(id);
        disable(id);
      }
      if (action === 'remove') change(s => {
        delete s.selected[id];
        if (s.added[id]) { delete s.added[id]; s.off = without(s.off, id); }
        else if (!s.removed.includes(id)) s.removed.push(id);
      });
    } else throw new Error('Unknown application action.');
    await refresh();
    return { ok: true, server: current(id) };
  }
  return async function handle(req, url, data) {
    const route = /^\/api\/applications(?:\/([a-z0-9_-]+))?(?:\/([a-z-]+))?$/.exec(url.pathname);
    if (!route) throw new Error('Unknown application path.');
    const [, id, action] = route;
    if (req.method === 'GET') {
      if (!id) return { servers: catalog() };
      if (id === 'directory' && !action) return { matches: await search(url.searchParams.get('q') || '', settings()) };
      if (action === 'accounts' && current(id)?.kind === 'toolkit') return accountList(id);
      throw new Error('Unknown application.');
    }
    if (req.method !== 'POST') throw new Error('Method unavailable.');
    if (writing) throw new Error('An application change is in progress. Try again in a moment.');
    writing = true;
    try { return await update(id, !id ? 'install' : action, data); }
    finally { writing = false; }
  };
}
