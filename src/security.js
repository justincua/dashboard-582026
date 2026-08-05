import crypto from 'node:crypto';

const secret = process.env.AUTH_SECRET || 'development-only-change-me';
const sessionHours = Number(process.env.SESSION_HOURS || 24);

function b64(value) {
  return Buffer.from(value).toString('base64url');
}

function sign(value) {
  return crypto.createHmac('sha256', secret).update(value).digest('base64url');
}

export function issueSession(username) {
  const payload = b64(JSON.stringify({
    username,
    exp: Date.now() + sessionHours * 3600_000,
  }));
  return `${payload}.${sign(payload)}`;
}

export function verifySession(token) {
  if (!token || !token.includes('.')) return null;
  const [payload, signature] = token.split('.');
  const expected = sign(payload);
  if (!safeEqual(signature, expected)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return parsed.exp > Date.now() ? parsed : null;
  } catch {
    return null;
  }
}

export function safeEqual(a = '', b = '') {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

export function requireAdmin(req, res, next) {
  const session = verifySession(req.cookies?.jcx_session);
  if (!session) return res.status(401).json({ ok: false, error: 'UNAUTHORIZED' });
  req.admin = session;
  next();
}

export function requireEaKey(req, res, next) {
  const configured = process.env.EA_API_KEY || '';
  const supplied = req.get('x-jcx-api-key') || '';
  if (!configured || !safeEqual(configured, supplied)) {
    return res.status(401).json({ ok: false, error: 'INVALID_EA_API_KEY' });
  }
  next();
}
