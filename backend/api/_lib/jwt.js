import crypto from 'node:crypto';

function b64url(input) {
  return Buffer.from(input).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64urlJson(value) {
  return b64url(JSON.stringify(value));
}

function sign(input, secret) {
  return crypto.createHmac('sha256', secret).update(input).digest('base64')
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

export function signJwt(payload, secret) {
  const header = b64urlJson({ alg: 'HS256', typ: 'JWT' });
  const body = b64urlJson(payload);
  const signingInput = `${header}.${body}`;
  return `${signingInput}.${sign(signingInput, secret)}`;
}

export function verifyJwt(token, secret) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [headerB64, bodyB64, signature] = parts;
  if (!safeEqual(sign(`${headerB64}.${bodyB64}`, secret), signature)) return null;
  try {
    const header = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8'));
    if (header.alg !== 'HS256') return null;
    const payload = JSON.parse(Buffer.from(bodyB64, 'base64url').toString('utf8'));
    if (typeof payload.exp !== 'number' || payload.exp <= nowSeconds()) return null;
    return payload;
  } catch {
    return null;
  }
}

export function nowSeconds() {
  return Math.floor(Date.now() / 1000);
}

export function makeAuthToken(user, vars, cfg) {
  const now = nowSeconds();
  return signJwt(
    {
      exp: now + cfg.authTokenTtlSeconds,
      iat: now,
      uid: user.id,
      usn: user.username || '',
      vrs: vars && typeof vars === 'object' ? vars : {},
    },
    cfg.jwtSecret,
  );
}

export function makeRefreshToken(user, cfg) {
  const now = nowSeconds();
  return signJwt(
    {
      exp: now + cfg.refreshTokenTtlSeconds,
      iat: now,
      uid: user.id,
      usn: user.username || '',
      typ: 'refresh',
    },
    cfg.jwtSecret,
  );
}

export function checkBasicAuth(authHeader, serverKey) {
  if (typeof authHeader !== 'string' || !authHeader.startsWith('Basic ')) return false;
  let decoded;
  try {
    decoded = Buffer.from(authHeader.slice(6), 'base64').toString('utf8');
  } catch {
    return false;
  }
  const colon = decoded.indexOf(':');
  if (colon < 0) return false;
  // Nakama .NET client sends "serverKey:" (empty password).
  return safeEqual(decoded.slice(0, colon), serverKey);
}

export function extractBearer(authHeader) {
  if (typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) return null;
  return authHeader.slice(7).trim() || null;
}
