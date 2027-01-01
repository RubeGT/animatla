// End-to-end smoke test of the Nakama-compatible API using the real Vercel entry
// handler and the exact request shapes sent by the game's Nakama .NET client.
// Run: node scripts/smoke-test.mjs

import assert from 'node:assert/strict';
import http from 'node:http';
import { Readable } from 'node:stream';

process.env.NAKAMA_SERVER_KEY ||= 'local';
process.env.JWT_SECRET ||= 'smoke-test-secret';
process.env.STARTING_SOFT_CURRENCY ||= '1000';
process.env.STARTING_HARD_CURRENCY ||= '1000';
process.env.DAILY_REWARD_COOLDOWN_HOURS ||= '24';

const { default: handler } = await import('../api/nakama.js');

const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('end', async () => {
    const raw = Buffer.concat(chunks).toString('utf8');
    const mockReq = {
      method: req.method,
      url: req.url,
      headers: req.headers,
      body: raw,
      [Symbol.asyncIterator]: () => Readable.from(raw)[Symbol.asyncIterator](),
    };
    let statusCode = 200;
    const headers = {};
    const mockRes = {
      status(code) {
        statusCode = code;
        return this;
      },
      setHeader(name, value) {
        headers[name] = value;
      },
      json(body) {
        res.writeHead(statusCode, { 'Content-Type': 'application/json', ...headers });
        res.end(JSON.stringify(body));
      },
      end() {
        res.writeHead(statusCode, headers);
        res.end();
      },
    };
    try {
      await handler(mockReq, mockRes);
    } catch (err) {
      mockRes.status(500).json({ message: err?.message || 'unhandled', code: -1 });
    }
  });
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const serverKey = process.env.NAKAMA_SERVER_KEY;
const basicAuth = `Basic ${Buffer.from(`${serverKey}:`).toString('base64')}`;

let token = '';
let userId = '';
let refreshToken = '';

async function call(method, path, { body, auth = 'bearer', query = '' } = {}) {
  const headers = { Accept: 'application/json' };
  if (auth === 'basic') headers.Authorization = basicAuth;
  else if (auth === 'bearer' && token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${base}${path}${query}`, {
    method,
    headers,
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* leave raw */ }
  return { status: res.status, json, text };
}

// Nakama .NET RpcAsync sends the payload as a JSON string inside the JSON body,
// and expects {"payload": "<JSON string>"} back.
function rpcPayload(obj) {
  return JSON.stringify(JSON.stringify(obj));
}

function rpcData(r) {
  if (typeof r.json?.payload !== 'string') return null;
  try { return JSON.parse(r.json.payload); } catch { return null; }
}

function check(name, cond, detail) {
  if (!cond) throw new Error(`FAIL ${name}${detail ? `: ${detail}` : ''}`);
  console.log(`ok  ${name}`);
}

try {
  // 1. Health
  let r = await call('GET', '/v2/health', { auth: 'none' });
  check('health', r.status === 200 && r.json.service === 'animal-company-nakama-shim', r.text);

  // 2. Device authentication
  r = await call('POST', '/v2/account/authenticate/device', {
    auth: 'basic',
    query: '?create=true',
    body: { id: `smoke-device-${Date.now()}`, vars: { clientUserAgent: 'smoke-test' } },
  });
  check('authenticate/device', r.status === 200 && r.json.token && r.json.refresh_token && r.json.created === true, r.text);
  token = r.json.token;
  refreshToken = r.json.refresh_token;
  const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
  userId = claims.uid;
  check('JWT claims (exp/iat/uid/usn/vrs)', typeof claims.exp === 'number' && typeof claims.iat === 'number' && claims.uid === userId && typeof claims.vrs === 'object', JSON.stringify(claims));

  // 3. Session refresh
  r = await call('POST', '/v2/account/session/refresh', {
    auth: 'basic',
    body: { token: refreshToken },
  });
  check('session/refresh', r.status === 200 && r.json.token && r.json.refresh_token, r.text);
  token = r.json.token;

  // 4. Account
  r = await call('GET', '/v2/account');
  check('get account', r.status === 200 && r.json.user?.id === userId, r.text);
  const wallet0 = JSON.parse(r.json.wallet);
  check('starting wallet', wallet0.softCurrency === 1000 && wallet0.hardCurrency === 1000, r.text);

  // 5. Update account
  r = await call('PUT', '/v2/account', { body: { username: 'smoke_player', display_name: 'Smoke' } });
  check('update account', r.status === 200, r.text);
  r = await call('GET', '/v2/account');
  check('account updated', r.json.user.username === 'smoke_player' && r.json.user.display_name === 'Smoke', r.text);

  // 6. Link device
  r = await call('POST', '/v2/account/link/device', { body: { id: `extra-${Date.now()}` } });
  check('link device', r.status === 200, r.text);
  r = await call('GET', '/v2/account');
  check('device listed', r.json.devices.length === 2, r.text);

  // 7. Seed catalog via list storage
  r = await call('GET', '/v2/storage/econ_avatar_items', { query: '?limit=50' });
  check('econ_avatar_items catalog', r.status === 200 && r.json.objects?.length === 61, r.text);
  r = await call('GET', '/v2/storage/econ_products', { query: '?limit=50' });
  check('econ_products catalog', r.status === 200 && r.json.objects?.length === 4, r.text);

  // 8. Read inventory & avatar (exact game shapes)
  r = await call('POST', '/v2/storage', {
    body: {
      object_ids: [
        { collection: 'user_inventory', key: 'avatar', user_id: userId },
        { collection: 'user_avatar', key: '0', user_id: userId },
        { collection: 'avatar_items', key: 'animal_cat', user_id: '00000000-0000-0000-0000-000000000000' },
      ],
    },
  });
  check('read storage objects', r.status === 200 && r.json.objects?.length === 3, r.text);
  const invObj = r.json.objects.find((o) => o.collection === 'user_inventory');
  const avObj = r.json.objects.find((o) => o.collection === 'user_avatar');
  check('inventory uses "items" key', Array.isArray(JSON.parse(invObj.value).items), invObj.value);
  check('default avatar is gorilla', JSON.parse(avObj.value).head === 'bp_head_gorilla', avObj.value);
  check('public catalog item readable', JSON.parse(r.json.objects[2].value).id === 'animal_cat', r.text);
  const invVersion = invObj.version;

  // 9. Write storage with version check
  r = await call('PUT', '/v2/storage', {
    body: {
      objects: [{
        collection: 'user_inventory',
        key: 'avatar',
        value: JSON.stringify({ items: ['animal_gorilla'] }),
        version: invVersion,
        permission_read: 1,
        permission_write: 1,
      }],
    },
  });
  check('write storage', r.status === 200 && r.json.acks?.length === 1, r.text);
  r = await call('PUT', '/v2/storage', {
    body: {
      objects: [{ collection: 'user_inventory', key: 'avatar', value: '{}', version: invVersion }],
    },
  });
  check('stale version rejected', r.status === 409, r.text);

  // 10. clientBootstrap
  r = await call('POST', '/v2/rpc/clientBootstrap', { body: rpcPayload({}) });
  check('clientBootstrap payload wrapper', r.status === 200 && typeof r.json.payload === 'string', r.text);
  const bootstrap = rpcData(r);
  check('clientBootstrap', bootstrap?.updateType === 'None' && bootstrap?.photonAppID && bootstrap?.photonVoiceAppID && bootstrap?.eligibleForDailyReward === true, r.text);

  // 11. avatar.update with default gorilla parts (validates parent ownership)
  const defaultAvatar = {
    primaryColor: '888888',
    head: 'bp_head_gorilla',
    eyeLeft: 'bp_eye_gorilla',
    eyeRight: 'bp_eye_gorilla',
    torso: 'bp_torso_gorilla',
    armLeft: 'bp_arm_l_gorilla',
    armRight: 'bp_arm_r_gorilla',
    butt: 'bp_butt_gorilla',
    tail: '',
    accessories: [],
  };
  r = await call('POST', '/v2/rpc/avatar.update', { body: rpcPayload(defaultAvatar) });
  check('avatar.update default', r.status === 200 && rpcData(r)?.succeeded === true && rpcData(r)?.errorCode === 'None', r.text);
  const unownedAvatar = { ...defaultAvatar, head: 'bp_head_cat' };
  r = await call('POST', '/v2/rpc/avatar.update', { body: rpcPayload(unownedAvatar) });
  check('avatar.update rejects unowned', r.status === 200 && rpcData(r)?.succeeded === false && rpcData(r)?.errorCode === 'ItemsMissing', r.text);

  // 12. reward.claim (daily)
  r = await call('POST', '/v2/rpc/reward.claim', { body: rpcPayload({ rewardID: 'daily' }) });
  check('reward.claim daily', r.status === 200 && rpcData(r)?.succeeded === true, r.text);
  r = await call('POST', '/v2/rpc/reward.claim', { body: rpcPayload({ rewardID: 'daily' }) });
  check('reward.claim too early', rpcData(r)?.succeeded === false && rpcData(r)?.errorCode === 'RewardTooEarly', r.text);
  r = await call('POST', '/v2/rpc/reward.claim', { body: rpcPayload({ rewardID: 'unknown' }) });
  check('reward.claim unknown', rpcData(r)?.errorCode === 'RewardNotFound', r.text);

  // 13. updateWalletSoftCurrency
  r = await call('POST', '/v2/rpc/updateWalletSoftCurrency', { body: rpcPayload({ amount: 25 }) });
  check('updateWalletSoftCurrency', r.status === 200, r.text);
  r = await call('GET', '/v2/account');
  check('soft currency increased', JSON.parse(r.json.wallet).softCurrency === 1125, r.text);

  // 14. purchase.avatarItems
  r = await call('POST', '/v2/rpc/purchase.avatarItems', { body: rpcPayload({ itemIDs: ['animal_gorilla'] }) });
  check('purchase rejects owned item', rpcData(r)?.succeeded === false && rpcData(r)?.errorCode === 'AlreadyOwned', r.text);
  r = await call('POST', '/v2/rpc/purchase.avatarItems', { body: rpcPayload({ itemIDs: ['no_such_item'] }) });
  check('purchase rejects unknown item', rpcData(r)?.succeeded === false && rpcData(r)?.errorCode === 'ItemNotFound', r.text);

  // Grant 500 gems through a Meta Quest product validation, then buy animal_cat (400).
  r = await call('POST', '/v2/rpc/purchase.validateMetaQuest', {
    body: rpcPayload({
      id: `smoke-purchase-${Date.now()}`,
      user_id: '',
      product_id: 'ac_hard_currency_500',
      grant_time: Math.floor(Date.now() / 1000),
      expiry: Math.floor(Date.now() / 1000) + 3600,
    }),
  });
  check('purchase.validateMetaQuest', r.status === 200 && rpcData(r)?.valid === true && rpcData(r)?.id, r.text);
  r = await call('GET', '/v2/account');
  check('gems granted', JSON.parse(r.json.wallet).hardCurrency === 1500, r.text);

  r = await call('POST', '/v2/rpc/purchase.avatarItems', { body: rpcPayload({ itemIDs: ['animal_cat'] }) });
  check('purchase animal_cat', r.status === 200 && rpcData(r)?.succeeded === true && rpcData(r)?.inventoryAvatarItems?.includes('animal_cat'), r.text);
  check('hard currency deducted', rpcData(r)?.wallet?.hardCurrency === 1100, r.text);
  r = await call('POST', '/v2/rpc/purchase.avatarItems', { body: rpcPayload({ itemIDs: ['animal_frog', 'animal_pug', 'animal_gorilla'] }) });
  check('purchase insufficient or owned', rpcData(r)?.succeeded === false && ['AlreadyOwned', 'InsufficientFunds'].includes(rpcData(r)?.errorCode), r.text);

  // 15. avatar.update with cat part newly owned via parent bundle
  r = await call('POST', '/v2/rpc/avatar.update', { body: rpcPayload({ ...defaultAvatar, head: 'bp_head_cat' }) });
  check('avatar.update accepts cat part from bundle', rpcData(r)?.succeeded === true && rpcData(r)?.errorCode === 'None', r.text);

  // 16. Admin: list players and grant gems/coins to a specific player
  r = await call('GET', '/v2/admin/players', { auth: 'none', query: `?key=${serverKey}` });
  check('admin list players (display names only)', r.status === 200 && r.json.includes('Smoke') && r.json.every((n) => typeof n === 'string'), r.text);
  r = await call('POST', '/v2/admin/rename', { auth: 'none', query: `?key=${serverKey}`, body: { user: userId, name: 'Test Friend' } });
  check('admin rename', r.status === 200 && r.json.display_name === 'Test Friend', r.text);
  r = await call('GET', '/v2/admin/players', { auth: 'none', query: `?key=${serverKey}` });
  check('admin list shows renamed player', r.json.includes('Test Friend'), r.text);
  r = await call('GET', '/v2/admin/player', { auth: 'none', query: `?key=${serverKey}&user=${userId}` });
  check('admin player detail', r.status === 200 && Array.isArray(r.json.inventory) && Array.isArray(r.json.catalog) && r.json.catalog.length === 61, r.text);
  r = await call('POST', '/v2/admin/grant-items', { auth: 'none', query: `?key=${serverKey}`, body: { user: userId, items: ['animal_cat'] } });
  check('admin grant item', r.status === 200 && r.json.inventory.includes('animal_cat'), r.text);
  r = await call('POST', '/v2/admin/remove-items', { auth: 'none', query: `?key=${serverKey}`, body: { user: userId, items: ['animal_cat'] } });
  check('admin remove item', r.status === 200 && !r.json.inventory.includes('animal_cat'), r.text);
  r = await call('POST', '/v2/admin/ban', { auth: 'none', query: `?key=${serverKey}`, body: { user: userId, banned: true } });
  check('admin ban', r.status === 200 && r.json.banned === true, r.text);
  r = await call('GET', '/v2/account');
  check('banned session blocked', r.status === 403, r.text);
  r = await call('POST', '/v2/admin/ban', { auth: 'none', query: `?key=${serverKey}`, body: { user: userId, banned: false } });
  check('admin unban', r.status === 200 && r.json.banned === false, r.text);
  r = await call('GET', '/v2/admin/grant', {
    auth: 'none',
    query: `?key=${serverKey}&user=${userId}&gems=500&coins=250`,
  });
  check('admin grant gems + coins', r.status === 200 && r.json.wallet?.hardCurrency === 1600 && r.json.wallet?.softCurrency === 1375, r.text);
  r = await call('POST', '/v2/admin/grant', { auth: 'none', query: `?key=${serverKey}`, body: { user: userId, gems: 100, set: true } });
  check('admin set gems', r.status === 200 && r.json.wallet?.hardCurrency === 100, r.text);
  r = await call('GET', '/v2/admin/grant', { auth: 'none', query: '?key=wrong&user=x&gems=1' });
  check('admin bad key rejected', r.status === 401, r.text);

  // 17. Vercel rewrite style (/v2/(.*) -> /api/nakama?path=/v2/$1)
  r = await call('POST', '/api/nakama', {
    auth: 'basic',
    query: '?path=/v2/account/authenticate/device&create=true',
    body: { id: `rewrite-device-${Date.now()}`, vars: {} },
  });
  check('rewrite-style auth path', r.status === 200 && r.json.token, r.text);

  // 17. Auth errors
  r = await call('POST', '/v2/account/authenticate/device', { auth: 'none', body: { id: 'x' } });
  check('bad server key rejected', r.status === 401, r.text);
  r = await call('GET', '/v2/account', { auth: 'none' });
  check('missing bearer rejected', r.status === 401, r.text);

  console.log('\nAll smoke tests passed.');
} finally {
  server.closeAllConnections?.();
  server.close();
}
