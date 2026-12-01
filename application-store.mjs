import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { AsyncEntry } from '@napi-rs/keyring';

const root = fileURLToPath(new URL('.', import.meta.url));
const profile = path.resolve(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'));
const scope = createHash('sha256').update(JSON.stringify([root, profile])).digest('hex').slice(0, 24);
const file = path.join(root, 'data', `applications-${scope}.json`);
export const validId = id => typeof id === 'string' && /^[a-z][a-z0-9_-]{0,51}$/.test(id) && !(id in Object.prototype);
export function settings() {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { if (e.code !== 'ENOENT') throw e; }
  return { added: {}, removed: [], off: [], selected: {} };
}
export function change(edit) {
  const state = settings();
  edit(state);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = file + '.' + randomUUID();
  fs.writeFileSync(temp, JSON.stringify(state), { mode: 0o600 });
  fs.renameSync(temp, file);
  return state;
}
export function requireEnabled(id) {
  const state = settings();
  if (state.off.includes(id) || state.removed.includes(id)) throw new Error('Connect this application in Settings first.');
  return state;
}
export const secretFor = id => new AsyncEntry('Agents Office application', `${scope}:${id}`);
export function endpoint(value) {
  let u;
  try { u = new URL(value); } catch { throw new Error('Enter a complete HTTPS endpoint.'); }
  if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash) throw new Error('Use an HTTPS endpoint without credentials, a query or a fragment.');
  return u.href;
}
