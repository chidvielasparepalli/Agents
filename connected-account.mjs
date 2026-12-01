// Check access to the selected service. A login at a connector host can succeed before
// the user has granted a mailbox, an ad account or an organisation to this office.
export function accountProbe(id, tools) {
  const find = pattern => tools.find(name => pattern.test(name));
  if (id === 'gmail' && tools.includes('email_labels')) return { tool: 'email_labels', args: {} };
  if (id === 'meta') {
    const tool = find(/(?:^|[_-])(?:get|list)[_-]ad[_-]accounts$/i);
    if (tool) return { tool, args: {} };
  }
  if (id === 'xero') {
    const tool = find(/(?:^|[_-])list[_-]organi[sz]ations$/i);
    if (tool) return { tool, args: {} };
  }
}

function contains(value, predicate) {
  if (!value || typeof value !== 'object') return false;
  if (predicate(value)) return true;
  return Object.values(value).some(child => contains(child, predicate));
}

export function accountAccessible(id, probe, result) {
  if (!result || result.isError) return false;
  const values = [];
  if (result.structuredContent) values.push(result.structuredContent);
  for (const part of result.content || []) {
    if (part.type !== 'text') continue;
    try { values.push(JSON.parse(part.text)); } catch { values.push(part.text); }
  }
  for (const value of values) {
    if (value?.error || value?.success === false || (typeof value === 'string' && /not connected|not authorized|access denied|sign in|reconnect|permission required/i.test(value))) continue;
    if (id === 'gmail') {
      // A Gmail mailbox always has the INBOX system label, even when it is empty.
      if (typeof value === 'string' ? /\bINBOX\b/.test(value) : contains(value, v => v.id === 'INBOX' || v.name === 'INBOX' || (Array.isArray(v) && v.includes('INBOX')))) return true;
    } else if (id === 'meta') {
      if (typeof value === 'string' ? /\bact_\d+\b/.test(value) : contains(value, v => /^act_\d+$/.test(v.id || '') || /^\d+$/.test(v.account_id || ''))) return true;
    } else if (id === 'xero') {
      if (contains(value, v => ['organisation_id', 'organization_id', 'organisationId', 'OrganizationID', 'OrganisationID', 'tenantId', 'tenant_id'].some(key => typeof v[key] === 'string' && v[key].length > 0))) return true;
      if (typeof value === 'string' && /(?:organi[sz]ation[_ ]id|tenant[_ ]id)[\s:|=`"'*-]+[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(value)) return true;
    }
  }
  return false;
}
