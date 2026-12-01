const storageKey = 'office.app-sign-in';
const headers = { 'X-Office-Connection': '1' };
const attemptsPath = '/api/app-connections/';

async function request(path, method = 'GET') {
  const response = await fetch(path, { method, headers, cache: 'no-store' });
  if (!response.ok) throw new Error(`Connection request returned ${response.status}`);
  return response.json();
}

export function appGlow(button) {
  button.classList.remove('app-glow');
  void button.offsetWidth;
  button.classList.add('app-glow');
}

export function connectionControls({ servers, refreshing, updateApp }) {
  const dialog = document.getElementById('app-login');
  const title = dialog.querySelector('h2');
  const message = dialog.querySelector('[role="status"]');
  const link = dialog.querySelector('a');
  const close = dialog.querySelector('[data-dismiss]');
  const retry = dialog.querySelector('[data-retry]');
  const deviceForm = dialog.querySelector('[data-device]');
  const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('office-app-accounts') : null;
  let current;
  const remember = value => {
    try { if (value) sessionStorage.setItem(storageKey, JSON.stringify(value)); else sessionStorage.removeItem(storageKey); } catch {}
  };
  const show = (text, action, url) => {
    if (message.textContent !== text) message.textContent = text;
    link.hidden = !url;
    if (url) { link.href = url; link.textContent = action; } else link.removeAttribute('href');
    if (!dialog.open) dialog.showModal();
  };
  function confirmed(server) {
    updateApp(server, true);
    channel?.postMessage(server.id);
  }
  async function cancelAttempt(id) {
    // Consent may have finished just before the user closed the dialog. Keep the actual account state.
    try {
      const path = attemptsPath + id;
      let result = await request(path, 'DELETE');
      while (result.state === 'verifying') {
        await new Promise(resolve => setTimeout(resolve, 750));
        result = await request(path);
      }
      if (result.state === 'waiting') await request(path, 'DELETE');
      if (result.state === 'connected') confirmed(result.server);
    } catch {}
  }
  function release(flow) {
    clearTimeout(flow.timer);
    flow.button.removeAttribute('aria-busy');
    try { flow.popup?.close(); } catch {}
    if (current === flow) {
      deviceForm.hidden = true;
      deviceForm.reset();
      deviceForm.querySelector('button').disabled = false;
      current = null;
      remember(null);
      if (dialog.open) dialog.close();
    }
  }
  function cancel() {
    const flow = current;
    if (!flow) return;
    flow.dismissed = true;
    if (flow.attempt && !flow.ended) void cancelAttempt(flow.attempt);
    release(flow);
  }
  close.addEventListener('click', cancel);
  link.addEventListener('click', event => {
    if (!current?.attempt || current.ended || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    // A user gesture can open the next provider screen even when a browser isolates the OAuth callback.
    const popup = window.open('about:blank', '_blank', 'popup,width=620,height=750');
    if (!popup) return;
    event.preventDefault();
    try { current.popup?.close(); } catch {}
    current.popup = popup;
    popup.opener = null;
    popup.location.href = link.href;
    current.navigated = link.href;
  });
  retry.addEventListener('click', () => {
    if (!current?.ended) return;
    const { app, button } = current;
    release(current);
    begin(app, button);
  });
  dialog.addEventListener('cancel', e => { e.preventDefault(); cancel(); });
  dialog.addEventListener('keydown', e => e.stopPropagation());
  deviceForm.addEventListener('submit', async event => {
    event.preventDefault();
    const flow = current;
    if (!flow?.pairing) return;
    const submit = deviceForm.querySelector('button');
    submit.disabled = true;
    show('Checking access to Messages on your Mac…');
    try {
      const body = JSON.stringify(Object.fromEntries(new FormData(deviceForm)));
      const response = await fetch('/api/apps/imessage/pair', { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body });
      const result = await response.json();
      if (response.ok && result.state === 'connected') {
        if (flow === current) release(flow);
        confirmed(result.server);
      } else if (flow === current) show(result.message || 'The Mac could not be paired. Try again.', 'Set up BlueBubbles', flow.app.guide);
    } catch {
      if (flow === current) show('Couldn’t reach the office. Try again.', 'Set up BlueBubbles', flow.app.guide);
    } finally { if (current === flow) submit.disabled = false; }
  });

  function begin(app, button, attempt, reservedPopup) {
    if (current) return;
    const flow = { app, button, attempt, failures: 0 };
    current = flow;
    button.setAttribute('aria-busy', 'true');
    title.textContent = `Connect ${app.name}`;
    close.textContent = 'Cancel';
    retry.hidden = true;
    const provider = app.connection?.provider || app.name;
    show(app.login === 'device' ? 'Checking your Mac connection…' : `Opening ${provider} sign-in…`);
    // Reserve the window during the click so slow provider discovery still counts as a user gesture.
    if (!attempt && ['oauth', 'clarity'].includes(app.login) && app.allowed && !app.denied && !['unconfigured', 'disabled', 'denied'].includes(app.status)) {
      try {
        flow.popup = reservedPopup === undefined ? window.open('about:blank', '_blank', 'popup,width=620,height=750') : reservedPopup;
        if (flow.popup) {
          flow.popup.opener = null;
          flow.popup.document.title = `Connect ${app.name}`;
          const note = flow.popup.document.createElement('p');
          note.style.cssText = 'margin:3rem;font:16px system-ui;color:#303633';
          note.textContent = app.connection ? `${app.name} connects through ${provider}. ${app.connection.instruction}` : `Opening ${app.name} sign-in…`;
          flow.popup.document.body.append(note);
        }
      } catch {}
    }
    async function poll() {
      try {
        const state = flow.attempt ? await request(attemptsPath + flow.attempt)
          : await request(`/api/apps/${encodeURIComponent(app.id)}/connect`, 'POST');
        if (flow.dismissed) {
          if (!flow.attempt && state.attempt) void cancelAttempt(state.attempt);
          else if (state.state === 'connected') confirmed(state.server);
          return;
        }
        flow.failures = 0;
        flow.attempt = state.attempt;
        if (state.state === 'connected') {
          release(flow);
          confirmed(state.server);
          return;
        }
        if (state.state === 'device') {
          flow.pairing = true;
          flow.button.removeAttribute('aria-busy');
          deviceForm.hidden = false;
          show(state.message, 'Set up BlueBubbles', state.guide);
          deviceForm.elements.address.focus();
          return;
        }
        if (!['starting', 'waiting', 'verifying'].includes(state.state)) {
          flow.ended = true;
          remember(null);
          flow.button.removeAttribute('aria-busy');
          try { flow.popup?.close(); } catch {}
          close.textContent = 'Close';
          retry.hidden = !['failed', 'expired', 'cancelled'].includes(state.state);
          show(state.message || 'Sign-in could not be completed.', 'Connection help', state.guide);
          return;
        }
        remember({ app: app.id, attempt: state.attempt });
        if (state.state === 'waiting') {
          const instruction = state.message || app.connection?.instruction || `Choose the account you want to use with ${app.name} and approve access.`;
          const action = state.step === 'account' ? `Link ${app.name} account` : app.connection ? `Continue with ${provider}` : 'Continue to sign-in';
          show(instruction, action, state.url);
          if (state.step === 'account' && flow.navigated && flow.navigated !== state.url) {
            // The native callback is on a different origin and may forbid navigation.
            // Close its completion screen and put the account chooser in front of the user.
            try { flow.popup?.close(); } catch {}
            flow.popup = null;
            flow.navigated = state.url;
            window.focus();
            link.focus();
          } else if (flow.navigated !== state.url && flow.popup && !flow.popup.closed) {
            flow.navigated = state.url;
            try { flow.popup.location.href = state.url; } catch {}
          }
        } else if (state.state === 'verifying') {
          close.textContent = 'Close';
          show(`Checking that your agents can use ${app.name}…`);
        }
      } catch {
        if (flow.dismissed) return;
        if (++flow.failures >= 3) {
          flow.ended = true;
          remember(null);
          flow.button.removeAttribute('aria-busy');
          try { flow.popup?.close(); } catch {}
          close.textContent = 'Close';
          retry.hidden = false;
          show('The office lost contact with this sign-in. Try again to reconnect.');
          return;
        }
      }
      flow.timer = setTimeout(poll, 750);
    }
    void poll();
  }
  async function syncCatalog(id) {
    try {
      const catalog = await (await fetch('/api/mcp?wait=1', { cache: 'no-store' })).json();
      for (const app of catalog.servers) if (!id || app.id === id) updateApp(app, false);
    } catch {}
  }
  channel?.addEventListener('message', ({ data: id }) => {
    if (servers.some(s => s.id === id)) void syncCatalog(id);
  });
  if (refreshing) setTimeout(() => void syncCatalog(), 0);
  let lastCheck = Date.now();
  window.addEventListener('focus', () => {
    if (!current && Date.now() - lastCheck > 60000) {
      lastCheck = Date.now();
      void syncCatalog();
    }
  });
  return {
    open: (app, button, reservedPopup) => begin(app, button, undefined, reservedPopup),
    resume(buttons) {
      try {
        const saved = JSON.parse(sessionStorage.getItem(storageKey));
        if (!saved) return;
        const app = servers.find(s => s.id === saved.app);
        const button = app && buttons[app.key || app.id]?.parentElement;
        if (button && app.status !== 'connected' && /^[a-f0-9-]{36}$/.test(saved.attempt)) begin(app, button, saved.attempt);
        else remember(null);
      } catch { remember(null); }
    },
  };
}
