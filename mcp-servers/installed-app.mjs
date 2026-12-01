import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { requireEnabled, secretFor } from '../application-store.mjs';
import { appSession, platform } from '../composio-project.mjs';

const id = process.argv[2];
const app = requireEnabled(id).added[id];
if (!app || !['api','toolkit'].includes(app.kind)) throw new Error('Unknown installed application.');
const server = new Server({ name: id, version: '1' }, { capabilities: { tools: {} } });
let inventory;
async function tools() {
  if (inventory) return inventory;
  if (app.kind === 'api') {
    const read = app.method === 'GET';
    inventory = [{ name: read ? 'get_resource' : 'submit_request', description: app.description, annotations: { readOnlyHint: read },
      inputSchema: { type: 'object', additionalProperties: false, properties: read ? { query: { type: 'object', additionalProperties: { type: 'string' } } } : { body: { type: 'object' } } } }];
  } else {
    const client = await platform();
    const raw = await client.tools.getRawComposioTools({ toolkits: [id], limit: 1000 });
    inventory = raw.filter(t => !t.isDeprecated && t.toolkit?.slug === id).map(t => ({ name: t.slug, description: t.description || t.name, inputSchema: t.inputParameters, annotations: { readOnlyHint: t.tags?.includes('readOnlyHint') || false } }));
  }
  return inventory;
}
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: await tools() }));
server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
  const current = requireEnabled(id).added[id];
  if (!current || JSON.stringify(current) !== JSON.stringify(app) || !(await tools()).some(t => t.name === params.name)) throw new Error('This application or action is unavailable.');
  const args = params.arguments || {};
  let result;
  if (app.kind === 'api') {
    const url = new URL(app.url);
    const headers = { Accept: 'application/json' };
    if (app.auth === 'bearer') {
      const key = await secretFor(id).getPassword();
      if (!key) throw new Error('Connect your API account in Applications.');
      headers.Authorization = 'Bearer ' + key;
    }
    const options = { method: app.method, headers, redirect: 'error', signal: AbortSignal.timeout(30000) };
    if (app.method === 'GET') {
      for (const [k, v] of Object.entries(args.query || {})) url.searchParams.set(k, String(v));
    } else { headers['Content-Type'] = 'application/json'; options.body = JSON.stringify(args.body || {}); }
    const response = await fetch(url, options);
    if (!response.ok) throw new Error(`The API returned HTTP ${response.status}.`);
    const body = await response.text();
    try { result = JSON.parse(body); } catch { result = body || { status: response.status }; }
  } else {
    const outcome = await (await appSession(id)).execute(params.name, args);
    if (outcome.resultType !== 'completed' || outcome.error) throw new Error('The app did not complete the action. Reference ' + outcome.logId);
    result = outcome.data;
  }
  return { content: [{ type: 'text', text: JSON.stringify(result) }] };
});
await server.connect(new StdioServerTransport());
