// Restrict unattended sending to a direct instruction from the owner with one
// literal recipient. The writer supplies content only, never the destination.
export function directMailRecipient(text) {
  if (!/^(?:please\s+)?(?:send|e-?mail)\b/i.test(text.trim()) || !/\be-?mail\b/i.test(text)) return null;
  const addresses = text.match(/[A-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Z0-9-]+(?:\.[A-Z0-9-]+)+/gi) || [];
  return addresses.length === 1 ? addresses[0] : null;
}

// A short quoted message supplies its own subject when the owner omits one.
export function quotedMail(text) {
  const to = directMailRecipient(text);
  if (!to) return null;
  const match = /^(?:please\s+)?send\s+(?:a\s+)?["“]([^"”\r\n]{1,160})["”]\s+(?:message|email)\s+to\s+(?:the\s+)?(?:email\s+)?(\S+)$/i.exec(text.trim());
  if (!match || match[2] !== to || !match[1].trim()) return null;
  const body = match[1].trim();
  return { action: 'send', subject: body, body };
}

export const mailSchema = { type: 'object', additionalProperties: false, required: ['action', 'subject', 'body'],
  properties: { action: { type: 'string', enum: ['send', 'review', 'other'] }, subject: { type: 'string' }, body: { type: 'string' } } };

export async function deliverMail(task, send, persist) {
  const mail = task.mail;
  if (mail.messageId) return;
  if (mail.attemptedAt) throw new Error('A send was already attempted. Check Gmail Sent before retrying.');
  if (!mail.subject.trim() || !mail.body.trim() || mail.to !== directMailRecipient(task.text)) throw new Error('The email needs a valid recipient, subject and body.');
  mail.attemptedAt = Date.now();
  persist(task);
  const receipt = await send({ recipient_email: mail.to, subject: mail.subject, body: mail.body });
  const id = receipt?.id ?? receipt?.message_id ?? receipt?.messageId ?? receipt?.message?.id;
  if (typeof id !== 'string' || !id) throw new Error('Gmail returned no message ID. Check Sent before retrying.');
  mail.messageId = id;
  persist(task);
}
