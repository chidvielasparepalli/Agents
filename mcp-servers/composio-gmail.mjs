import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { gmailActions, projectGmail } from '../composio-project.mjs';

const server = new McpServer({ name: 'gmail', version: '1' });
const types = { string: z.string(), integer: z.number().int(), array: z.array(z.string()) };
const reads = new Set(['email_labels', 'search_threads', 'get_message', 'email_read_thread', 'email_attachment', 'email_list_drafts']);
for (const [name, [slug, fields]] of Object.entries(gmailActions)) {
  const inputSchema = {};
  for (const [field, type] of Object.entries(fields)) {
    inputSchema[field] = type.endsWith('!') ? types[type.slice(0, -1)] : types[type].optional();
  }
  server.registerTool(name, { description: 'Gmail: ' + slug.toLowerCase().replaceAll('_', ' '), inputSchema, annotations: { readOnlyHint: reads.has(name) } },
    async args => {
      const data = await projectGmail(name, args, AbortSignal.timeout(55000));
      if (data === null) throw new Error('Connect your Gmail account to Composio in the office.');
      return { content: [{ type: 'text', text: JSON.stringify(data) }] };
    });
}
await server.connect(new StdioServerTransport());
