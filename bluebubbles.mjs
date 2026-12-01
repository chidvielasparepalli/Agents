import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

async function deviceEntry() {
  const { AsyncEntry } = await import('@napi-rs/keyring');
  const profile = path.resolve(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'));
  return new AsyncEntry('Agents Office iMessage', createHash('sha256').update(profile).digest('hex'));
}

export async function pairedMac() {
  const saved = await (await deviceEntry()).getPassword();
  return saved ? JSON.parse(saved) : null;
}

function credentials(address, password) {
  if (typeof address !== 'string' || address.length > 600) throw new Error('Enter the server address shown in BlueBubbles on your Mac.');
  let url;
  try { url = new URL(address); } catch { throw new Error('Enter the full BlueBubbles server address, including https://.'); }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(local && url.protocol === 'http:')) || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Error('Use the secure server address shown in BlueBubbles, without a password or path in the URL.');
  }
  if (typeof password !== 'string' || !password.length || password.length > 400) throw new Error('Enter your BlueBubbles server password.');
  return { address: url.origin, password };
}

async function deviceRead(device, route, options) {
  const url = new URL('/api/v1/' + route, device.address);
  url.searchParams.set('guid', device.password);
  let response;
  try {
    response = await fetch(url, { ...options, signal: AbortSignal.timeout(10000), redirect: 'error' });
  } catch { throw new Error('Couldn’t reach your Mac. Check its BlueBubbles server address and that the server is running.'); }
  if (response.status === 401 || response.status === 403) throw new Error('The Mac declined that BlueBubbles password. Check it and try again.');
  if (response.status === 429) throw new Error('The Mac is temporarily limiting connections. Wait a moment and try again.');
  const result = await response.json().catch(() => null);
  if (!response.ok || result?.status !== 200 || !Array.isArray(result.data)) throw new Error('The Mac did not return a BlueBubbles chat list or history. Check the server address and Messages access.');
  return result.data;
}

export function deviceChats(device, limit, verifyOnly = false) {
  const query = verifyOnly ? { limit: 1 } : { limit, with: ['lastMessage'], sort: 'lastmessage' };
  return deviceRead(device, 'chat/query', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(query) });
}

export function deviceHistory(device, chatId, limit) {
  return deviceRead(device, 'chat/' + encodeURIComponent(chatId) + '/message?limit=' + limit + '&sort=DESC');
}

export async function pairMac(address, password) {
  const device = credentials(address, password);
  // Even an empty authenticated list proves access to Messages. Never retain the probe's chats.
  await deviceChats(device, 1, true);
  try { await (await deviceEntry()).setPassword(JSON.stringify(device)); }
  catch { throw new Error('The Mac responded, but this office could not save the pairing in your operating system’s credential store.'); }
}

export async function unpairMac() { await (await deviceEntry()).deleteCredential(); }
