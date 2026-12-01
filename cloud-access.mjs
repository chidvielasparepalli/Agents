import { createHmac, timingSafeEqual } from 'node:crypto';

const cookieName = '__Host-agents_office';
const sessionSeconds = 12 * 60 * 60;
const equal = (a, b) => {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
};
const signature = (password, expires) => createHmac('sha256', password).update('agents-office:' + expires).digest('base64url');

export const isCloud = process.env.AO_CLOUD === '1' || process.env.RENDER === 'true';

export function cloudAccess({ password, frontendOrigin }) {
  let failures = 0;
  let resetAt = 0;
  const frontend = frontendOrigin || '';
  const trustedOrigins = new Set([frontend, process.env.RENDER_EXTERNAL_URL].filter(Boolean));
  function authenticated(req) {
    if (!password) return false;
    const basic = 'Basic ' + Buffer.from('office:' + password).toString('base64');
    if (equal(req.headers.authorization || '', basic)) return true;
    const cookies = (req.headers.cookie || '').split(/;\s*/);
    const token = cookies.find(value => value.startsWith(cookieName + '='))?.slice(cookieName.length + 1);
    const [expires, proof] = token?.split('.') || [];
    return /^\d{10}$/.test(expires || '') && Number(expires) > Date.now() / 1000 && !!proof && equal(proof, signature(password, expires));
  }
  function cookie(res, token, age) {
    res.setHeader('Set-Cookie', `${cookieName}=${token}; Path=/; Max-Age=${age}; HttpOnly; Secure; SameSite=Strict`);
  }
  function allowsOrigin(req, res) {
    const origin = req.headers.origin;
    if (!origin) return true;
    if (!trustedOrigins.has(origin)) return false;
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Vary', 'Origin');
    return true;
  }
  async function session(req, res, json, body) {
    if (req.method === 'GET') return json(res, 200, { cloud: true, authenticated: authenticated(req), configured: !!password });
    if (req.method !== 'POST' && req.method !== 'DELETE') return json(res, 405, { error: 'Method not allowed.' });
    if (req.headers['x-office-connection'] !== '1') return json(res, 403, { error: 'Use the office sign-in form.' });
    if (req.method === 'DELETE') {
      cookie(res, '', 0);
      return json(res, 200, { authenticated: false });
    }
    if (!password) return json(res, 503, { error: 'The office access password has not been configured on Render.' });
    if (Date.now() >= resetAt) { failures = 0; resetAt = Date.now() + 60000; }
    if (failures >= 12) return json(res, 429, { error: 'Too many sign-in attempts. Try again in one minute.' });
    failures++;
    let input;
    try { input = await body(req, 4096); }
    catch { return json(res, 400, { error: 'Enter a valid office access password.' }); }
    if (typeof input?.password !== 'string' || !equal(input.password, password)) return json(res, 401, { error: 'Incorrect office access password.' });
    failures = 0;
    const expires = String(Math.floor(Date.now() / 1000) + sessionSeconds);
    cookie(res, expires + '.' + signature(password, expires), sessionSeconds);
    return json(res, 200, { authenticated: true });
  }
  return { authenticated, allowsOrigin, session };
}
