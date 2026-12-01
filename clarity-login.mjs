import { createRequire } from 'node:module';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ClarityOAuthClient } from '@microsoft/clarity-mcp-server/dist/auth/oauth.js';

const require = createRequire(import.meta.url);
export const clarityServer = { command: process.execPath, args: [require.resolve('@microsoft/clarity-mcp-server')], env_vars: ['CLARITY_API_TOKEN'] };

export async function connectClarity(onAuthorize, signal) {
  // The official client manages PKCE, its loopback callback and the same OS store as its MCP server.
  const client = new ClarityOAuthClient({ openBrowser: () => false });
  const stop = () => client.cancelPendingLogin();
  signal.throwIfAborted();
  signal.addEventListener('abort', stop, { once: true });
  try {
    const { authorizeUrl } = await client.startLogin();
    signal.throwIfAborted();
    onAuthorize(authorizeUrl);
    await client.waitForLogin(300000);
    signal.throwIfAborted();
    const status = await client.getStatus();
    if (!status.signedIn) throw new Error(status.lastLoginError || 'Authorization did not finish');
  } finally { signal.removeEventListener('abort', stop); stop(); }
}

export async function claritySignedIn({ login = false } = {}) {
  const client = new Client({ name: 'agents-office', version: '1' });
  const env = process.env.CLARITY_API_TOKEN ? { CLARITY_API_TOKEN: process.env.CLARITY_API_TOKEN } : {};
  try {
    await client.connect(new StdioClientTransport({ ...clarityServer, env, stderr: 'ignore' }));
    if (login) {
      const result = await client.callTool({ name: 'login', arguments: {} });
      console.log(result.content[0].text);
      if (result.isError) return false;
    }
    for (;;) {
      const result = await client.callTool({ name: 'login-status', arguments: {} });
      if (result.isError) throw new Error('Clarity could not check the account sign-in');
      const status = JSON.parse(result.content[0].text);
      if (!login || !status.loginPending) return status.signedIn || status.dataExportTokenConfigured;
    }
  } finally { await client.close(); }
}

export const disconnectClarity = () => new ClarityOAuthClient({ openBrowser: () => false }).logout();
