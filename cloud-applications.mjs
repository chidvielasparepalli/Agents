import { apps } from './office-apps.mjs';
import { settings } from './application-store.mjs';
import { accountsFor, projectKey } from './composio-project.mjs';

export const cloudToolkits = {
  gmail: 'Gmail',
  googlecalendar: 'Google Calendar',
  googledrive: 'Google Drive',
  github: 'GitHub',
  notion: 'Notion',
  canva: 'Canva',
  slack: 'Slack',
  stripe: 'Stripe',
};

export function cloudDirectory() {
  const hosted = Object.entries(cloudToolkits).map(([id, name]) => ({
    id, name, kind: 'toolkit', login: 'oauth', accountControl: 'multiple', status: 'available', tools: [],
    connection: { provider: 'Composio', instruction: 'Choose the account you want to authorize for this office.' },
  }));
  const local = Object.entries(apps).filter(([id]) => !Object.hasOwn(cloudToolkits, id)).map(([id, app]) => ({
    id, name: app.name, kind: 'original', login: null, status: 'disabled', tools: [], guide: app.docs,
    setup: 'This connector currently requires the local Codex office or its desktop companion.',
  }));
  return [...hosted, ...local,
    { id: 'composio', name: 'Composio', kind: 'platform', status: 'available', tools: [], setup: 'Composio hosts sign-in for supported application accounts.' },
    { id: 'mcp', name: 'MCP servers', kind: 'platform', status: 'available', tools: [], setup: 'MCP servers require an office administrator to configure a trusted server.' },
  ];
}

export function createCloudApplications() {
  async function discover() {
    const state = settings();
    const rows = cloudDirectory().filter(row => !state.removed.includes(row.id));
    for (const [id, app] of Object.entries(state.added)) {
      if (app.kind === 'toolkit' && !state.removed.includes(id) && !rows.some(row => row.id === id)) rows.push({
        id, name: app.name, kind: 'toolkit', login: 'oauth', accountControl: 'multiple', status: 'available', tools: [],
        connection: { provider: 'Composio', instruction: 'Choose the account you want to authorize for this office.' },
      });
    }
    const configured = !!await projectKey();
    await Promise.all(rows.map(async row => {
      if (row.id === 'composio') {
        row.status = configured ? 'available' : 'unconfigured';
        if (!configured) row.setup = 'Set COMPOSIO_API_KEY on the Render backend to enable hosted sign-in.';
        return;
      }
      if (row.kind !== 'toolkit') return;
      if (state.off.includes(row.id)) { row.status = 'disconnected'; return; }
      if (!configured) {
        row.status = 'unconfigured';
        row.setup = 'Set COMPOSIO_API_KEY on the Render backend to enable hosted sign-in.';
        return;
      }
      try {
        const accounts = await accountsFor(row.id, true);
        const saved = state.selected[row.id];
        const active = accounts.filter(account => account.status === 'ACTIVE' && !account.disabled);
        const selected = saved ? active.find(account => account.id === saved) : active[0];
        row.status = selected ? 'connected' : accounts.some(account => ['EXPIRED', 'INACTIVE'].includes(account.status)) ? 'expired'
          : accounts.some(account => account.status === 'FAILED') ? 'failed' : saved ? 'disconnected' : 'available';
      } catch {
        row.status = 'failed';
        row.setup = 'The office could not verify this connection with Composio.';
      }
    }));
    return rows;
  }
  return { discover };
}
