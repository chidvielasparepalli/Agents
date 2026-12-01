const base = '/api/applications';
async function api(path = '', data) {
  const res = await fetch(base + path, { method: data === undefined ? 'GET' : 'POST', cache: 'no-store',
    headers: { 'X-Office-Connection': '1', 'Content-Type': 'application/json' }, body: data === undefined ? undefined : JSON.stringify(data) });
  const result = await res.json();
  if (!res.ok) throw new Error(result.error || 'The office could not update this application.');
  return result;
}
function element(tag, text, cls) {
  const el = document.createElement(tag);
  if (text) el.textContent = text;
  if (cls) el.className = cls;
  return el;
}
const statusName = { available: 'Available', expired: 'Authorization expired', connected: 'Connected', disconnected: 'Signed out', 'needs-auth': 'Sign in required', 'account-needed': 'Account required', 'needs-device': 'Pair your Mac', failed: 'Connection unavailable', denied: 'Blocked', disabled: 'Disabled', pending: 'Checking connection', unconfigured: 'Setup required' };

export function initApplicationSettings({ syncApplications, connect }) {
  const dialog = document.querySelector('#office-settings');
  const content = dialog.querySelector('[data-content]'), status = dialog.querySelector('[role=status]'), back = dialog.querySelector('[data-back]');
  let view, selected, version = 0, busy = false, directoryTimer, accountTimer;
  let rows = [];
  function button(label, action, cls) {
    const el = element('button', label, cls);
    el.type = 'button';
    el.onclick = async () => {
      if (busy) return;
      try { await action(el); } catch (e) { status.textContent = e.message; }
    };
    return el;
  }
  function row(name, detail, ...controls) {
    const div = element('div', '', 'settings-row'), label = element('div', name, 'settings-name');
    label.append(element('small', detail));
    div.append(label, ...controls);
    return div;
  }
  function page(name, title) {
    ++version; clearTimeout(directoryTimer); clearTimeout(accountTimer);
    view = name; content.replaceChildren(); status.textContent = '';
    dialog.querySelector('h2').textContent = title;
    back.hidden = name === 'profile';
    if (!dialog.open) dialog.showModal();
    dialog.scrollTop = 0;
    return version;
  }
  async function session() {
    const response = await fetch('/api/session', { cache: 'no-store' });
    if (!response.ok) throw new Error('The office is unavailable.');
    return response.json();
  }
  function signIn() {
    page('profile', 'Sign in to Agents Office');
    const form = element('form');
    const label = element('label', 'Office access password');
    const input = element('input');
    input.type = 'password'; input.required = true; input.autocomplete = 'current-password';
    label.append(input);
    const submit = element('button', 'Sign in', 'primary');
    submit.type = 'submit';
    form.append(label, submit);
    content.append(form);
    form.onsubmit = async event => {
      event.preventDefault();
      submit.disabled = true;
      try {
        const response = await fetch('/api/session', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Office-Connection': '1' },
          body: JSON.stringify({ password: input.value }) });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || 'Sign-in failed.');
        location.reload();
      } catch (error) { status.textContent = error.message; }
      finally { submit.disabled = false; input.value = ''; }
    };
  }
  async function profile() {
    const rev = page('profile', 'Profile');
    const info = await session();
    if (rev !== version) return;
    if (info.cloud && !info.authenticated) return signIn();
    content.append(row('Office profile', info.cloud ? 'Signed in' : 'This device', button('Settings', settings)));
    if (info.cloud) content.append(button('Sign out', async () => {
      const response = await fetch('/api/session', { method: 'DELETE', headers: { 'X-Office-Connection': '1' } });
      if (!response.ok) throw new Error('The office could not sign out.');
      location.reload();
    }));
  }
  function settings() {
    page('settings', 'Settings');
    content.append(row('Applications', 'Apps and accounts used by the office', button('Manage applications', () => applications())));
  }
  async function refresh() {
    const result = await api();
    rows = result.servers;
    syncApplications(rows);
  }
  async function applications(id) {
    const rev = page('apps', 'Applications');
    status.textContent = 'Loading applications…';
    const info = await session();
    if (version !== rev) return;
    if (info.cloud && !info.authenticated) return signIn();
    await refresh();
    if (version !== rev) return;
    if (id && rows.some(app => app.id === id)) return detail(id);
    status.textContent = '';
    content.append(button('Add application', directory, 'primary'));
    for (const app of rows) content.append(row(app.name, statusName[app.status] || app.status, button('Manage', () => detail(app.id))));
  }
  async function mutate(path, data, next) {
    const rev = version;
    busy = true; status.textContent = 'Updating application…';
    try {
      const result = await api(path, data);
      await refresh();
      if (rev === version) await next(result);
    } finally { busy = false; if (status.textContent === 'Updating application…') status.textContent = ''; }
  }
  function confirmAction(title, message, proceed) {
    page('confirm', title); content.append(element('p', message), button('Cancel', () => detail(selected)), button(title, proceed, 'primary'));
  }
  async function detail(id) {
    const app = rows.find(a => a.id === id);
    if (!app) return applications();
    selected = id;
    const rev = page('detail', app.name);
    const path = '/' + encodeURIComponent(id);
    const controls = element('div', '', 'settings-actions');
    const state = app.kind === 'api' && app.status === 'connected' ? 'API configured' : statusName[app.status] || app.status;
    content.append(element('small', state), controls);
    if (app.setup) content.append(element('p', app.setup));
    if (app.kind === 'platform' || app.status === 'unconfigured') return;
    const blocked = !app.allowed || app.denied || app.status === 'disabled';
    const signOut = (account, remove = false) => confirmAction(remove ? 'Remove application' : 'Log out',
      remove ? `Remove ${app.name} and disconnect its accounts from this office?` : `Disconnect this ${app.name} account from the office?`,
      () => mutate(path + (remove ? '/remove' : '/logout'), { account }, () => remove ? applications() : detail(id)));
    async function begin(btn, switchAccount = false) {
      if (app.login === 'token') return token(app);
      if (!switchAccount && app.status !== 'disconnected') return connect(app, btn);
      const popup = ['oauth','clarity'].includes(app.login) ? window.open('about:blank', '_blank', 'popup,width=620,height=750') : null;
      if (popup) popup.opener = null;
      busy = true;
      try {
        if (switchAccount) await api(path + '/logout', {});
        await api(path + '/enable', {});
        await refresh();
        const latest = rows.find(a => a.id === id);
        if (latest && latest.status !== 'connected' && dialog.open) return connect(latest, btn, popup);
        popup?.close();
        if (dialog.open) return detail(id);
      } catch (error) { popup?.close(); throw error; }
      finally { busy = false; }
    }
    if (!blocked && app.kind !== 'toolkit') {
      if (app.status === 'connected') {
        if (app.accountControl !== 'local') controls.append(button('Switch account', btn => begin(btn, true)));
        controls.append(button(app.accountControl === 'local' ? 'Disconnect' : 'Log out', () => signOut()));
      } else controls.append(button(app.accountControl === 'local' ? 'Connect' : 'Sign in', btn => begin(btn), 'primary'));
    }
    controls.append(button('Remove app', () => signOut(undefined, true)));
    if (blocked || app.kind !== 'toolkit') return;
    content.append(element('h3', 'Accounts'), button('Add account', () => newAccount(app), 'primary'));
    const { accounts, active } = await api(path + '/accounts');
    if (rev !== version) return;
    for (const account of accounts) {
      const actions = element('div', '', 'settings-actions');
      if (account.id !== active) actions.append(button('Use account', () => mutate(path + '/select', { account: account.id }, () => detail(id))));
      actions.append(button('Log out', () => signOut(account.id)));
      content.append(row(account.name, account.id === active ? 'Used for office tasks' : 'Available', actions));
    }
    if (!accounts.length) content.append(element('p', 'Sign in to use this app for office tasks.'));
  }
  async function newAccount(app) {
    const rev = page('account', `Connect ${app.name}`);
    const popup = window.open('about:blank', '_blank', 'popup,width=620,height=750');
    if (popup) popup.opener = null;
    try {
      const path = '/' + app.id;
      const grant = await api(path + '/new-account', {});
      if (rev !== version) { popup?.close(); return; }
      const link = element('a', 'Continue to sign-in');
      link.href = grant.url; link.target = '_blank'; link.rel = 'noopener noreferrer';
      content.append(link); status.textContent = 'Choose the account you want to use with this office.';
      if (popup) popup.location.href = grant.url;
      const deadline = Date.now() + 360000;
      async function check() {
        if (version !== rev) return;
        try {
          const result = await api(path + '/accounts');
          if (version !== rev) return;
          if (result.accounts.some(a => a.id === grant.account)) {
            await mutate(path + '/select', { account: grant.account }, () => detail(app.id));
            popup?.close(); return;
          }
        } catch (e) { if (version === rev) status.textContent = e.message; }
        if (version === rev && Date.now() < deadline) accountTimer = setTimeout(check, 2500);
        else if (version === rev) status.textContent = 'Sign-in expired. Go back and try again.';
      }
      accountTimer = setTimeout(check, 1500);
    } catch (e) { popup?.close(); throw e; }
  }
  function field(form, label, name, options) {
    const wrapper = element('label', label);
    const input = element(Array.isArray(options) ? 'select' : 'input');
    input.name = name;
    if (Array.isArray(options)) for (const [value, text] of options) input.add(new Option(text, value));
    else input.type = options || 'text';
    input.required = true; wrapper.append(input); form.append(wrapper); return input;
  }
  function token(app) {
    page('token', `Connect ${app.name}`);
    const form = element('form'); content.append(form);
    const key = field(form, 'API bearer token', 'token', 'password'); key.autocomplete = 'off';
    const submit = element('button', 'Connect', 'primary'); form.append(submit);
    form.onsubmit = async e => { e.preventDefault(); if (busy) return;
      try { await mutate('/' + app.id + '/enable', { token: key.value }, () => detail(app.id)); } catch (e) { status.textContent = e.message; }
    };
  }
  function custom() {
    page('custom', 'Add custom application');
    const form = element('form'); content.append(form);
    const kind = field(form, 'Connection', 'kind', [['mcp','MCP server (SDK adapter)'],['api','REST API operation']]);
    field(form, 'Application name', 'name');
    field(form, 'HTTPS endpoint', 'url', 'url');
    const extra = element('div'); form.append(extra);
    kind.onchange = () => {
      extra.replaceChildren();
      if (kind.value === 'api') {
        field(extra, 'What does this operation do?', 'description');
        field(extra, 'Method', 'method', ['GET','POST','PUT','PATCH','DELETE'].map(v => [v,v]));
        field(extra, 'Authentication', 'auth', [['bearer','Bearer token'],['public','Public endpoint']]);
      }
    };
    form.append(element('button', 'Add application', 'primary'));
    form.onsubmit = async e => { e.preventDefault(); if (busy) return;
      try { await mutate('', Object.fromEntries(new FormData(form)), result => detail(result.id)); } catch (e) { status.textContent = e.message; }
    };
  }
  function directory() {
    const rev = page('directory','Add application');
    const input = field(content, 'Search applications', 'search','search'); input.required = false; input.placeholder = 'Twitter, Instagram, or another app';
    content.append(button('Add custom application', custom));
    const list = element('div'); content.append(list);
    let sequence = 0;
    async function load(query, seq) {
      try {
        const { matches } = await api('/directory?q=' + encodeURIComponent(query));
        if (rev !== version || seq !== sequence) return;
        list.replaceChildren(); status.textContent = matches.length ? '' : 'No matches. You can add a custom application.';
        for (const item of matches) list.append(row(item.name, '', button('Add', () => mutate('', { id: item.id }, result => detail(result.id)))));
      } catch (e) { if (rev === version && seq === sequence) status.textContent = e.message; }
    }
    input.oninput = () => { const seq = ++sequence; clearTimeout(directoryTimer); directoryTimer = setTimeout(() => load(input.value, seq), 250); };
    status.textContent = 'Loading directory…'; void load('', ++sequence); input.focus();
  }
  back.onclick = () => { if (busy) return; const go = ({ settings: profile, apps: settings, detail: applications, directory: applications, custom: directory, account: () => detail(selected), confirm: () => detail(selected), token: () => detail(selected) })[view]; Promise.resolve(go?.()).catch(e => { status.textContent = e.message; }); };
  dialog.querySelector('[data-close]').onclick = () => dialog.close();
  dialog.addEventListener('keydown', e => e.stopPropagation());
  dialog.onclose = () => { version++; clearTimeout(accountTimer); clearTimeout(directoryTimer); };
  window.addEventListener('office-account-connected', () => { if (dialog.open) void applications(selected).catch(e => { status.textContent = e.message; }); });
  const profileButton = document.querySelector('#office-profile');
  profileButton.onclick = profile;
  profileButton.disabled = false;
  return { openApplications: id => applications(id).catch(e => { status.textContent = e.message; }) };
}
