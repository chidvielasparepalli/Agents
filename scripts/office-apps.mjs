import { spawnSync } from 'node:child_process';
import { loadConfig } from '../config.mjs';
import { apps } from '../office-apps.mjs';
import { binary, createOfficeCodex, officeRegistrations } from '../codex-office.mjs';

const id = process.argv[2];
if (!id) {
  const rows = await createOfficeCodex(loadConfig()).refresh();
  console.table(rows.map(({ id, name, status, tools }) => ({ id, name, status, tools: tools.length })));
} else if (!Object.hasOwn(apps, id)) {
  console.error('Choose one of ' + Object.keys(apps).join(', '));
  process.exitCode = 1;
} else if (id === 'clarity') {
  const { claritySignedIn } = await import('../clarity-login.mjs');
  if (!await claritySignedIn({ login: true })) process.exitCode = 1;
} else if (apps[id].local || !apps[id].url) {
  console.log(apps[id].setup || 'Local composition validation is included. To enable hosted video, run: npx codex mcp add hyperframes --url ' + apps[id].url);
} else {
  const { defaults, hosted, projectGmailEnabled } = await officeRegistrations();
  if (id === 'gmail' && projectGmailEnabled) {
    const { port } = loadConfig();
    console.log('Click Gmail in your office to connect your Google account: http://127.0.0.1:' + port + '/#connect=gmail');
  } else {
    if (hosted.get(id)?.instruction) console.log(hosted.get(id).instruction);
    const overrides = defaults.get(id) || [];
    const result = spawnSync(binary, ['mcp', 'login', id, ...overrides.flatMap(v => ['-c', v])], { stdio: 'inherit' });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
  }
}
if (apps[id] && !process.exitCode) {
  const { port } = loadConfig();
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/mcp?refresh=1`, { signal: AbortSignal.timeout(90000) });
    if (res.ok) console.log('Reload the office to see the refreshed connector strip.');
  } catch { /* The next office startup will discover this login. */ }
}
