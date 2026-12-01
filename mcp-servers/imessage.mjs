// Run on the Mac that owns Messages. The same stdio transport works over SSH.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { pairedMac, deviceChats, deviceHistory } from '../bluebubbles.mjs';

const exec = promisify(execFile);
const device = await pairedMac().catch(() => null);
if (!device && process.platform !== 'darwin') throw new Error('Pair the Mac running BlueBubbles in the office.');
const imsg = process.env.IMSG_PATH || 'imsg';
async function read(args) {
  const { stdout } = await exec(imsg, [...args, '--json'], { timeout: 15000, maxBuffer: 2 * 1024 * 1024 });
  return { content: [{ type: 'text', text: stdout.trim() || 'No results' }] };
}
// Verify Messages database access before advertising tools. Discard the returned chat.
if (device) await deviceChats(device, 1, true);
else await read(['chats', '--limit', '1']);
const server = new McpServer({ name: 'imessage', version: '1.0.0' });
const limit = z.number().int().min(1).max(50).default(10);
const textResult = rows => ({ content: [{ type: 'text', text: JSON.stringify(rows) }] });
server.registerTool('list_chats', {
  description: 'List recent conversations in the connected Apple Messages account.',
  inputSchema: { limit }, annotations: { readOnlyHint: true },
}, async ({ limit }) => device ? textResult(await deviceChats(device, limit)) : read(['chats', '--limit', String(limit)]));
server.registerTool('read_history', {
  description: device ? 'Read recent messages using the conversation GUID from list_chats.' : 'Read recent messages from one conversation by numeric chat ID.',
  inputSchema: { chatId: device ? z.string().min(1).max(512) : z.number().int().positive(), limit }, annotations: { readOnlyHint: true },
}, async ({ chatId, limit }) => device ? textResult(await deviceHistory(device, chatId, limit)) : read(['history', '--chat-id', String(chatId), '--limit', String(limit)]));
await server.connect(new StdioServerTransport());
