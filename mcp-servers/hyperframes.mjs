import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { lintHyperframeHtml } from '@hyperframes/lint';
import { z } from 'zod';

const server = new McpServer({ name: 'hyperframes', version: '1.0.0' });
server.registerTool('lint_composition', {
  description: 'Validate supplied video composition HTML with the HyperFrames linter. Returns issue codes, counts and suggested repairs.',
  inputSchema: { html: z.string().min(1).max(250000) },
  annotations: { readOnlyHint: true },
}, async ({ html }) => {
  const { errorCount, warningCount, infoCount, findings } = await lintHyperframeHtml(html);
  return { content: [{ type: 'text', text: JSON.stringify({ errorCount, warningCount, infoCount, findings: findings.slice(0, 40) }) }] };
});
await server.connect(new StdioServerTransport());
