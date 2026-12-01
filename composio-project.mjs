import { requireEnabled } from './application-store.mjs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AsyncEntry } from '@napi-rs/keyring';
import { Composio } from '@composio/core';
export const gmailActions = {
  email_labels: ['LIST_LABELS', {}],
  search_threads: ['LIST_THREADS', { query: 'string', max_results: 'integer', page_token: 'string' }],
  get_message: ['FETCH_MESSAGE_BY_MESSAGE_ID', { message_id: 'string!', format: 'string' }],
  email_read_thread: ['FETCH_MESSAGE_BY_THREAD_ID', { thread_id: 'string!' }],
  email_attachment: ['GET_ATTACHMENT', { message_id: 'string!', attachment_id: 'string!', file_name: 'string!' }],
  email_list_drafts: ['LIST_DRAFTS', { max_results: 'integer', page_token: 'string' }],
  create_draft: ['CREATE_EMAIL_DRAFT', { recipient_email: 'string', subject: 'string', body: 'string', cc: 'array', bcc: 'array', thread_id: 'string' }],
  send_message: ['SEND_EMAIL', { recipient_email: 'string', subject: 'string', body: 'string', cc: 'array', bcc: 'array' }],
  email_send_draft: ['SEND_DRAFT', { draft_id: 'string!' }],
  email_delete_draft: ['DELETE_DRAFT', { draft_id: 'string!' }],
  email_update: ['BATCH_MODIFY_MESSAGES', { messageIds: 'array!', addLabelIds: 'array', removeLabelIds: 'array' }],
  email_archive: ['BATCH_MODIFY_MESSAGES', { messageIds: 'array!' }],
  email_trash: ['MOVE_TO_TRASH', { message_id: 'string!' }],
  email_untrash: ['UNTRASH_MESSAGE', { message_id: 'string!' }],
};

const profile = path.resolve(process.env.CODEX_HOME || path.join(homedir(), '.codex'));
const office = fileURLToPath(new URL('.', import.meta.url));
export const officeUser = 'office_' + createHash('sha256').update(JSON.stringify([profile, office])).digest('hex').slice(0, 32);
export const projectCredential = () => new AsyncEntry('Agents Office Composio', officeUser);
export const projectKey = async () => process.env.COMPOSIO_API_KEY ||
  (process.env.AO_CLOUD === '1' || process.env.RENDER === 'true' ? null : await projectCredential().getPassword().catch(() => null));

export async function platform() {
  const apiKey = await projectKey();
  if (!apiKey) throw new Error('Configure the office Composio project key first.');
  return new Composio({ apiKey });
}

const sessions = new Map();
export async function appSession(id) {
  const { selected } = requireEnabled(id);
  const account = selected[id];
  const old = sessions.get(id);
  if (old && old.account === account && old.until > Date.now()) return old.session;
  const entry = { account, until: Date.now() + 900000 };
  entry.session = platform().then(client => client.create(officeUser, {
    toolkits: [id], ...(account ? { connectedAccounts: { [id]: account } } : {})
  })).catch(error => { if (sessions.get(id) === entry) sessions.delete(id); throw error; });
  sessions.set(id, entry);
  return entry.session;
}
export const gmailSession = () => appSession('gmail');
export async function accountsFor(id, includeInactive = false) {
  const client = await platform();
  const accounts = [];
  let cursor;
  do {
    const page = await client.connectedAccounts.list({ userIds: [officeUser], toolkitSlugs: [id], limit: 100, cursor,
      ...(!includeInactive && { statuses: ['ACTIVE'] }) }, { signal: AbortSignal.timeout(12000) });
    for (const a of page.items) {
      if (a.toolkit.slug === id && (includeInactive || (a.status === 'ACTIVE' && !a.isDisabled))) {
        accounts.push({ id: a.id, name: a.state?.val?.displayName || a.alias || a.wordId || a.id, status: a.status, disabled: !!a.isDisabled });
      }
    }
    cursor = page.nextCursor;
  } while (cursor);
  return accounts;
}
export async function effectiveAccount(id) {
  const result = await (await appSession(id)).toolkits({ toolkits: [id] });
  return result.items.find(t => t.slug === id)?.connection?.connectedAccount?.id;
}
export async function addAccount(id) {
  const client = await platform();
  const session = await client.create(officeUser, { toolkits: [id], multiAccount: { enable: true } });
  const link = await session.authorize(id, {}, { signal: AbortSignal.timeout(12000) });
  return { account: link.id, url: link.redirectUrl };
}
export async function toolkitActive(id) {
  const session = await appSession(id);
  const result = await session.toolkits({ toolkits: [id] });
  return result.items.some(t => t.slug === id && (t.isNoAuth || t.connection?.isActive));
}
export async function removeAccount(id, account) {
  if (!(await accountsFor(id, true)).some(a => a.id === account)) throw new Error('This account is no longer connected.');
  const client = await platform();
  await client.connectedAccounts.delete(account);
  sessions.delete(id);
}

export async function projectGmail(action, args = {}, signal = AbortSignal.timeout(45000)) {
  const session = await gmailSession();
  if (action === 'connect') return (await session.authorize('gmail', {}, { signal })).redirectUrl;
  if (!Object.hasOwn(gmailActions, action)) throw new Error('Unknown Gmail action');
  if (action === 'email_labels') {
    const catalog = await session.toolkits({ toolkits: ['gmail'] }, { signal });
    if (!catalog.items.some(item => item.slug === 'gmail' && item.connection?.isActive)) return null;
  }
  const slug = 'GMAIL_' + gmailActions[action][0];
  const input = action === 'email_archive' ? { messageIds: args.messageIds, removeLabelIds: ['INBOX'] } : args;
  const result = await session.execute(slug, input, {}, { signal });
  if (result.resultType !== 'completed' || result.error) throw new Error('Composio could not complete the Gmail request. Log ID ' + result.logId);
  return result.data;
}
