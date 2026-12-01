import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

function providerUrl(value) {
  const url = new URL(value);
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (url.username || url.password || !(url.protocol === 'https:' || (loopback && url.protocol === 'http:'))) {
    throw new Error('Invalid provider sign-in address');
  }
  // Ask these providers to show their account chooser, preserving any required consent prompt.
  if (['accounts.google.com', 'login.microsoftonline.com'].includes(url.hostname) && !url.searchParams.has('request_uri') && !url.searchParams.has('request')) {
    const prompts = (url.searchParams.get('prompt') || '').split(' ').filter(Boolean);
    if (!prompts.includes('none') && !prompts.includes('select_account')) url.searchParams.set('prompt', [...prompts, 'select_account'].join(' '));
  }
  return url.href;
}

function unavailable(app) {
  if (app.denied || !app.allowed || app.status === 'denied') return 'Your office has blocked this app.';
  if (app.status === 'disabled') return 'This app is disabled in the office’s Codex settings.';
  if (app.status === 'unconfigured') return app.setup || 'The office owner needs to configure this app first.';
  if (!app.login) return app.setup || 'This connector uses its own account setup. Ask the office owner to check its configuration.';
}

const temporaryNetworkError = /network|error sending request|unreachable|connection reset|503|502|504/i;

export function loginError(error, app) {
  const message = String(error?.message);
  if (/429|rate.limit|too many requests/i.test(message)) return { state: 'failed', message: `${app.name} is briefly limiting sign-ins. Wait a moment and try again.` };
  if (/timeout|timed.out|expired/i.test(message)) return { state: 'expired', message: 'This sign-in expired. Try again to get a new link.' };
  if (/denied|declined|cancelled|canceled|access_denied/i.test(message)) return { state: 'cancelled', message: `${app.name} sign-in was cancelled.` };
  if (temporaryNetworkError.test(message)) return { state: 'failed', message: `Couldn’t reach ${app.connection?.provider || app.name}. Try again in a moment.` };
  if (/issuer.bound|origin does not match/i.test(message)) {
    return { state: 'setup', message: `${app.name}’s sign-in endpoints are incompatible with this Codex connection. The office owner can configure a provider-supported connection.`, guide: app.guide };
  }
  if (/dynamic client registration not supported|invalid_client(?:_metadata)?|client secret.*required|client id.*required/i.test(message)) {
    return { state: 'failed', message: `${app.connection?.provider || app.name} declined this office’s sign-in request.`, guide: app.guide };
  }
  return { state: 'failed', message: `Couldn’t finish signing in to ${app.name}. Please try again.` };
}

// Attempt IDs and provider URLs are short-lived. Only the provider and Codex handle account credentials.
export function createAppConnections({ lookup, refresh, authorize, accountLink, timeout = 360000, accountCheckInterval = 6000 }) {
  const byApp = new Map();
  const attempts = new Map();
  const connected = server => ({ state: 'connected', server });
  const usable = app => app?.allowed && !app.denied && app.status === 'connected' && app.tools.length > 0;
  function finish(job, outcome) {
    if (byApp.get(job.app.id) !== job) return;
    clearTimeout(job.timer);
    byApp.delete(job.app.id);
    job.result = { attempt: job.id, ...outcome };
    job.controller.abort();
    setTimeout(() => attempts.delete(job.id), 120000).unref();
    return job.result;
  }
  async function run(job) {
    const { app, controller: { signal } } = job;
    try {
      await refresh(false);
      signal.throwIfAborted();
      const current = lookup(app.id);
      if (!current) throw new Error('App discovery failed');
      if (usable(current)) return finish(job, connected(current));
      const reason = unavailable(current);
      if (reason) return finish(job, { state: 'setup', message: reason, guide: current.guide });
      if (current.status !== 'account-needed') {
        const beginLogin = () => authorize(app.id, value => {
          signal.throwIfAborted();
          job.result = { attempt: job.id, state: 'waiting', step: 'sign-in', url: providerUrl(value) };
        }, signal);
        try { await beginLogin(); }
        catch (error) {
          if (job.result.state !== 'starting' || !temporaryNetworkError.test(error.message)) throw error;
          await delay(1000, undefined, { signal });
          await beginLogin();
        }
        signal.throwIfAborted();
        job.result = { attempt: job.id, state: 'verifying' };
        await refresh(true);
      }
      signal.throwIfAborted();
      let server = lookup(app.id);
      let accountUrl;
      // Some hosts ask for their own login and then for the actual app account.
      // Keep the same attempt open until that account can answer an app-specific read.
      while (server?.allowed && !server.denied && server.status === 'account-needed' && server.connection) {
        accountUrl ||= providerUrl(server.connection.accountsUrl || await accountLink(app.id, signal));
        signal.throwIfAborted();
        job.result = { attempt: job.id, state: 'waiting', step: 'account', url: accountUrl, message: server.connection.instruction };
        await delay(accountCheckInterval, undefined, { signal });
        await refresh(true);
        signal.throwIfAborted();
        server = lookup(app.id);
      }
      finish(job, usable(server) ? connected(server) : {
        state: 'failed', message: `${app.name} finished sign-in, but the office couldn’t load its tools. Check the account’s access and try again.`,
      });
    } catch (error) { if (!signal.aborted) finish(job, loginError(error, app)); }
  }
  return {
    start(id) {
      const app = lookup(id);
      if (!app) return null;
      if (usable(app)) return connected(app);
      const reason = unavailable(app);
      if (reason) return { state: 'setup', message: reason, guide: app.guide };
      if (app.login === 'device') return { state: 'device', message: 'On your Mac, open BlueBubbles and copy its server address and password here.', guide: app.guide };
      if (byApp.has(id)) return byApp.get(id).result;
      const job = { id: randomUUID(), app, controller: new AbortController() };
      job.result = { attempt: job.id, state: 'starting' };
      byApp.set(id, job);
      attempts.set(job.id, job);
      job.timer = setTimeout(() => finish(job, { state: 'expired', message: 'This sign-in expired. Click the app to try again.' }), timeout);
      job.timer.unref();
      void run(job);
      return job.result;
    },
    stopApp(id) {
      const job = byApp.get(id);
      if (job) finish(job, { state: 'cancelled', message: 'Application settings changed.' });
    },
    get(id) { return attempts.get(id)?.result; },
    cancel(id) {
      const job = attempts.get(id);
      if (job && job.result.state !== 'verifying') finish(job, { state: 'cancelled', message: 'Sign-in cancelled.' });
      return job?.result;
    },
  };
}
