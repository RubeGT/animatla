import crypto from 'node:crypto';
import { ROOT_USER_ID } from './config.js';
import { AVATAR_ITEMS, DEFAULT_GORILLA_PARTS, PRODUCTS } from './catalog.js';
import {
  checkBasicAuth,
  extractBearer,
  makeAuthToken,
  makeRefreshToken,
  verifyJwt,
} from './jwt.js';

const SEED_KEY = 'ac:seed:v1';
const SOFT_CURRENCY_RESET_TIME = '2024-10-03T15:00:00.000Z';

export class ApiError extends Error {
  constructor(status, message, code = -1) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function isoNow() {
  return new Date().toISOString();
}

function userKey(userId) {
  return `ac:user:${userId}`;
}

function storageKey(collection, ownerId, key) {
  return `ac:s:${collection}:${ownerId}:${key}`;
}

function userIndexKey(collection, ownerId) {
  return `ac:si:${collection}:${ownerId}`;
}

function allIndexKey(collection) {
  return `ac:all:${collection}`;
}

function isBanned(user, cfg) {
  return Boolean(user.disableTime) || cfg.bannedUserIds.has(user.id);
}

function assertNotBanned(user, cfg) {
  if (isBanned(user, cfg)) {
    // AuthCommands checks for the substring "banned" in the error message.
    throw new ApiError(403, 'user is banned', 7);
  }
}

function jsonBody(value) {
  return typeof value === 'string' ? value : JSON.stringify(value ?? {});
}

function parseObject(raw, fallback = {}) {
  if (raw == null || raw === '') return fallback;
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (parsed == null || typeof parsed !== 'object') return fallback;
    return parsed;
  } catch {
    return fallback;
  }
}

// RPC bodies sent by Nakama .NET are a JSON-encoded string of the payload,
// e.g. "\"{\\\"amount\\\":5}\"". Vercel may hand us the parsed string or the raw text.
function parseRpcPayload(raw) {
  if (raw == null || raw === '') return {};
  let value = raw;
  for (let i = 0; i < 3; i++) {
    if (typeof value !== 'string') break;
    try {
      value = JSON.parse(value);
    } catch {
      break;
    }
  }
  return value && typeof value === 'object' ? value : {};
}

function storageObject({ collection, key, userId, value, permissionRead = 1, permissionWrite = 1, version = '1', now }) {
  const timestamp = now || isoNow();
  return {
    collection,
    key,
    user_id: userId,
    value: jsonBody(value),
    version,
    create_time: timestamp,
    update_time: timestamp,
    permission_read: permissionRead,
    permission_write: permissionWrite,
  };
}

function writeObjectCommands(obj) {
  return [
    ['SET', storageKey(obj.collection, obj.user_id, obj.key), JSON.stringify(obj)],
    ['ZADD', userIndexKey(obj.collection, obj.user_id), 0, obj.key],
    ['ZADD', allIndexKey(obj.collection), 0, `${obj.user_id}\u001f${obj.key}`],
  ];
}

function accountResponse(user, cfg) {
  return {
    user: {
      id: user.id,
      username: user.username || '',
      display_name: user.displayName || '',
      avatar_url: user.avatarUrl || '',
      lang_tag: user.langTag || '',
      location: user.location || '',
      timezone: user.timezone || '',
      metadata: user.metadata || JSON.stringify({ isDeveloper: cfg.developerUserIds.has(user.id) }),
      create_time: user.createTime || isoNow(),
      update_time: user.updateTime || isoNow(),
      online: false,
      edge_count: 0,
      apple_id: '',
      facebook_id: '',
      google_id: '',
      gamecenter_id: '',
      steam_id: '',
    },
    wallet: user.wallet || JSON.stringify({ softCurrency: 0, hardCurrency: 0 }),
    custom_id: user.customId || '',
    devices: (user.deviceIds || []).map((id) => ({ id, vars: {} })),
    disable_time: user.disableTime || '',
    email: '',
    verify_time: '',
    providers: [],
  };
}

function sessionResponse(user, created, cfg, vars) {
  return {
    created,
    token: makeAuthToken(user, vars ?? user.vars, cfg),
    refresh_token: makeRefreshToken(user, cfg),
  };
}

export async function ensureSeed(store, cfg) {
  const already = await store.get(SEED_KEY);
  if (already) return;

  if (store.useRedis) {
    const claimed = await store.command(['SET', SEED_KEY, '1', 'NX']);
    if (!claimed) return;
  }

  try {
    const commands = [];
    const now = isoNow();
    for (const item of AVATAR_ITEMS) {
      const value = JSON.stringify(item);
      commands.push(
        ...writeObjectCommands(storageObject({
          collection: 'econ_avatar_items',
          key: item.id,
          userId: ROOT_USER_ID,
          value,
          permissionRead: 2,
          permissionWrite: 0,
          now,
        })),
        ...writeObjectCommands(storageObject({
          collection: 'avatar_items',
          key: item.id,
          userId: ROOT_USER_ID,
          value,
          permissionRead: 2,
          permissionWrite: 0,
          now,
        })),
      );
    }
    for (const product of PRODUCTS) {
      commands.push(
        ...writeObjectCommands(storageObject({
          collection: 'econ_products',
          key: product.id,
          userId: ROOT_USER_ID,
          value: JSON.stringify(product),
          permissionRead: 2,
          permissionWrite: 0,
          now,
        })),
      );
    }
    commands.push(['SET', SEED_KEY, '1']);
    await store.pipeline(commands);
  } catch (err) {
    await store.del(SEED_KEY);
    throw err;
  }
}

async function createUser(store, cfg, { vars = {}, customId = null, username = '' } = {}) {
  const now = isoNow();
  const user = {
    id: crypto.randomUUID(),
    username: username || `player_${crypto.randomBytes(3).toString('hex')}`,
    displayName: '',
    avatarUrl: '',
    langTag: '',
    location: '',
    timezone: '',
    metadata: JSON.stringify({ isDeveloper: false }),
    wallet: JSON.stringify({
      softCurrency: cfg.startingSoftCurrency,
      hardCurrency: cfg.startingHardCurrency,
    }),
    deviceIds: [],
    customId,
    vars,
    disableTime: null,
    createTime: now,
    updateTime: now,
    lastDailyClaimMs: 0,
    validatedPurchases: {},
  };
  if (cfg.developerUserIds.has(user.id)) {
    user.metadata = JSON.stringify({ isDeveloper: true });
  }
  await store.setJson(userKey(user.id), user);
  await store.zadd('ac:all:users', 0, user.id);

  // Default inventory = free gorilla bundle so the default avatar validates.
  // AvatarItemUtil.IsItemOwned resolves leaf parts to their parent bundle.
  await writeStorageObject(store, {
    collection: 'user_inventory',
    key: 'avatar',
    userId: user.id,
    value: { items: ['animal_gorilla', ...DEFAULT_GORILLA_PARTS] },
    permissionRead: 1,
    permissionWrite: 1,
  });
  await writeStorageObject(store, {
    collection: 'user_avatar',
    key: '0',
    userId: user.id,
    value: {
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
    },
    permissionRead: 2,
    permissionWrite: 1,
  });
  return user;
}

async function writeStorageObject(store, { collection, key, userId, value, permissionRead = 1, permissionWrite = 1 }) {
  const existing = await readStorageObject(store, collection, userId, key);
  const version = existing ? String((Number.parseInt(existing.version, 10) || 1) + 1) : '1';
  const obj = storageObject({ collection, key, userId, value, permissionRead, permissionWrite, version });
  await store.pipeline(writeObjectCommands(obj));
  return obj;
}

async function readStorageObject(store, collection, ownerId, key) {
  const raw = await store.get(storageKey(collection, ownerId, key));
  return raw ? JSON.parse(raw) : null;
}

async function listCollectionKeys(store, collection, userId) {
  if (userId) {
    const keys = await store.zrange(userIndexKey(collection, userId), 0, -1);
    return keys.map((key) => ({ userId, key }));
  }
  const members = await store.zrange(allIndexKey(collection), 0, -1);
  const refs = [];
  for (const member of members) {
    if (typeof member !== 'string') continue;
    const split = member.indexOf('\u001f');
    if (split < 0) continue;
    const owner = member.slice(0, split);
    const key = member.slice(split + 1);
    if (owner && key) refs.push({ userId: owner, key });
  }
  return refs;
}

async function authenticate(ctx, method) {
  const { req, store, cfg, query } = ctx;
  if (!checkBasicAuth(req.headers.authorization, cfg.serverKey)) {
    throw new ApiError(401, 'invalid server key', 16);
  }
  const body = parseObject(await readBody(req));
  const id = method === 'device' ? body.id : body.id;
  if (!id || typeof id !== 'string') {
    throw new ApiError(400, `missing ${method} id`, 3);
  }
  const mappingKey = method === 'device' ? `ac:device:${id}` : `ac:custom:${id}`;
  const existingId = await store.get(mappingKey);
  let user = existingId ? await store.getJson(userKey(existingId)) : null;
  let created = false;

  if (!user) {
    if (query.get('create') === 'false') {
      throw new ApiError(404, 'account not found', 5);
    }
    user = await createUser(store, cfg, {
      vars: body.vars || {},
      customId: method === 'custom' ? id : null,
      username: query.get('username') || '',
    });
    created = true;
    await store.set(mappingKey, user.id);
    if (method === 'device') {
      user.deviceIds.push(id);
    } else {
      user.customId = id;
    }
    await store.setJson(userKey(user.id), user);
  } else {
    assertNotBanned(user, cfg);
    // Keep vars from the latest login (clientUserAgent, etc.).
    if (body.vars && typeof body.vars === 'object') {
      user.vars = { ...(user.vars || {}), ...body.vars };
      await store.setJson(userKey(user.id), user);
    }
  }
  return sessionResponse(user, created, cfg, body.vars);
}

async function refreshSession(ctx) {
  const { req, store, cfg } = ctx;
  if (!checkBasicAuth(req.headers.authorization, cfg.serverKey)) {
    throw new ApiError(401, 'invalid server key', 16);
  }
  const body = parseObject(await readBody(req));
  const payload = verifyJwt(body.token, cfg.jwtSecret);
  if (!payload || !payload.uid) {
    throw new ApiError(401, 'invalid refresh token', 16);
  }
  const user = await store.getJson(userKey(payload.uid));
  if (!user) {
    throw new ApiError(401, 'account not found', 5);
  }
  assertNotBanned(user, cfg);
  return sessionResponse(user, false, cfg);
}

function requireAuth(ctx) {
  const { req, store, cfg } = ctx;
  const token = extractBearer(req.headers.authorization);
  if (!token) {
    throw new ApiError(401, 'missing bearer token', 16);
  }
  const payload = verifyJwt(token, cfg.jwtSecret);
  if (!payload || !payload.uid) {
    throw new ApiError(401, 'invalid or expired session token', 16);
  }
  return { token, payload, store, cfg };
}

async function requireUser(ctx) {
  const auth = requireAuth(ctx);
  const user = await auth.store.getJson(userKey(auth.payload.uid));
  if (!user) throw new ApiError(401, 'account not found', 5);
  assertNotBanned(user, auth.cfg);
  return { ...auth, user };
}

async function readBody(req) {
  if (typeof req.body === 'string') return req.body;
  if (req.body != null && typeof req.body === 'object') return JSON.stringify(req.body);
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

async function getAccount(ctx) {
  const { user, cfg } = await requireUser(ctx);
  return accountResponse(user, cfg);
}

async function updateAccount(ctx) {
  const { store, user } = await requireUser(ctx);
  const body = parseObject(await readBody(ctx.req));
  // Ignore empty values so a Meta SDK response with no name never wipes a saved display name.
  if (body.username) user.username = String(body.username);
  if (body.display_name) user.displayName = String(body.display_name);
  if (body.avatar_url) user.avatarUrl = String(body.avatar_url);
  if (body.lang_tag != null) user.langTag = String(body.lang_tag);
  if (body.location != null) user.location = String(body.location);
  if (body.timezone != null) user.timezone = String(body.timezone);
  user.updateTime = isoNow();
  await store.setJson(userKey(user.id), user);
  return {};
}

async function linkDevice(ctx) {
  const { store, user } = await requireUser(ctx);
  const body = parseObject(await readBody(ctx.req));
  if (!body.id) throw new ApiError(400, 'missing device id', 3);
  const mappingKey = `ac:device:${body.id}`;
  const existingId = await store.get(mappingKey);
  if (existingId && existingId !== user.id) {
    throw new ApiError(409, 'device already linked to another account', 6);
  }
  await store.set(mappingKey, user.id);
  if (!user.deviceIds.includes(body.id)) {
    user.deviceIds.push(body.id);
    await store.setJson(userKey(user.id), user);
  }
  return {};
}

async function readStorage(ctx) {
  const { store, user } = await requireUser(ctx);
  const body = parseObject(await readBody(ctx.req));
  const ids = Array.isArray(body.object_ids) ? body.object_ids : [];
  const commands = ids.map((id) => ['GET', storageKey(id.collection, id.user_id || user.id, id.key)]);
  const rawObjects = await store.pipeline(commands);
  const objects = [];
  for (let i = 0; i < rawObjects.length; i++) {
    if (!rawObjects[i]) continue;
    const obj = JSON.parse(rawObjects[i]);
    if (obj.user_id !== user.id && obj.permission_read < 2) continue;
    objects.push(obj);
  }
  return { objects };
}

async function writeStorage(ctx) {
  const { store, user } = await requireUser(ctx);
  const body = parseObject(await readBody(ctx.req));
  const objects = Array.isArray(body.objects) ? body.objects : [];
  const acks = [];
  for (const obj of objects) {
    if (!obj.collection || !obj.key) throw new ApiError(400, 'missing collection or key', 3);
    const existing = await readStorageObject(store, obj.collection, user.id, obj.key);
    if (obj.version && existing && obj.version !== '*' && obj.version !== existing.version) {
      throw new ApiError(409, 'storage version conflict', 6);
    }
    const written = await writeStorageObject(store, {
      collection: obj.collection,
      key: obj.key,
      userId: user.id,
      value: obj.value,
      permissionRead: obj.permission_read ?? 1,
      permissionWrite: obj.permission_write ?? 1,
    });
    acks.push({
      collection: written.collection,
      key: written.key,
      user_id: written.user_id,
      version: written.version,
      create_time: written.create_time,
      update_time: written.update_time,
    });
  }
  return { acks };
}

async function listStorage(ctx, collection) {
  const { user } = await requireUser(ctx);
  const { store, query } = ctx;
  const targetUserId = query.get('user_id') || null;
  // The game requests catalogs with limit=50 and no cursor; return the full
  // catalog in one page so no shop items are truncated.
  const isCatalog = collection === 'econ_avatar_items' || collection === 'econ_products' || collection === 'avatar_items';
  const limit = isCatalog ? 500 : Math.min(100, Math.max(1, Number.parseInt(query.get('limit') || '50', 10) || 50));
  const offset = isCatalog ? 0 : Number.parseInt(query.get('cursor') || '0', 10) || 0;
  const refs = await listCollectionKeys(store, collection, targetUserId);
  const objects = [];
  let cursor = '';
  for (let i = offset; i < refs.length && objects.length < limit; i++) {
    const ref = refs[i];
    const raw = await store.get(storageKey(collection, ref.userId, ref.key));
    if (!raw) continue;
    const obj = JSON.parse(raw);
    if (obj.user_id !== user.id && obj.permission_read < 2) continue;
    objects.push(obj);
    if (objects.length === limit && i + 1 < refs.length) cursor = String(i + 1);
  }
  return { objects, cursor };
}

function itemIdsFromAvatar(avatar) {
  const ids = [];
  for (const field of ['head', 'eyeLeft', 'eyeRight', 'torso', 'armLeft', 'armRight', 'butt', 'tail']) {
    if (typeof avatar[field] === 'string' && avatar[field]) ids.push(avatar[field]);
  }
  if (Array.isArray(avatar.accessories)) {
    for (const id of avatar.accessories) {
      if (typeof id === 'string' && id) ids.push(id);
    }
  }
  return [...new Set(ids)];
}

async function getCatalogItemMap(store) {
  const refs = await listCollectionKeys(store, 'avatar_items', null);
  const commands = refs.map((ref) => ['GET', storageKey('avatar_items', ref.userId, ref.key)]);
  const raws = await store.pipeline(commands);
  const map = new Map();
  for (const raw of raws) {
    if (!raw) continue;
    const obj = JSON.parse(raw);
    const item = parseObject(obj.value, null);
    if (item && item.id) map.set(item.id, item);
  }
  if (map.size === 0) {
    for (const item of AVATAR_ITEMS) map.set(item.id, item);
  }
  return map;
}

async function getInventory(store, userId) {
  const obj = await readStorageObject(store, 'user_inventory', userId, 'avatar');
  const data = parseObject(obj?.value, { items: [] });
  return Array.isArray(data.items) ? data.items : [];
}

async function setInventory(store, userId, items) {
  await writeStorageObject(store, {
    collection: 'user_inventory',
    key: 'avatar',
    userId,
    value: { items: [...new Set(items)] },
  });
}

// Mirrors AvatarItemUtil.IsItemOwned: a leaf item is owned when its smallest
// parent bundle (by subItemsFlat count) is in inventory.
function isItemOwned(itemId, inventory, catalog) {
  let parent = null;
  for (const candidate of catalog.values()) {
    if (Array.isArray(candidate.subItemsFlat) && candidate.subItemsFlat.includes(itemId)) {
      if (!parent || candidate.subItemsFlat.length < parent.subItemsFlat.length) {
        parent = candidate;
      }
    }
  }
  return inventory.includes(parent ? parent.id : itemId);
}

function parseWallet(user) {
  return parseObject(user.wallet, { softCurrency: 0, hardCurrency: 0 });
}

async function saveWallet(store, user, wallet) {
  user.wallet = JSON.stringify({
    softCurrency: Number.isFinite(wallet.softCurrency) ? Math.trunc(wallet.softCurrency) : 0,
    hardCurrency: Number.isFinite(wallet.hardCurrency) ? Math.trunc(wallet.hardCurrency) : 0,
  });
  user.updateTime = isoNow();
  await store.setJson(userKey(user.id), user);
  return parseWallet(user);
}

async function runRpc(ctx, id) {
  const { user, store, cfg } = await requireUser(ctx);
  const raw = await readBody(ctx.req);
  const payload = parseRpcPayload(raw);

  switch (id) {
    case 'clientBootstrap': {
      const cooldownMs = Math.max(0, cfg.dailyRewardCooldownHours) * 3600 * 1000;
      return {
        updateType: 'None',
        photonAppID: cfg.photonAppId,
        photonVoiceAppID: cfg.photonVoiceAppId,
        softCurrencyResetTime: SOFT_CURRENCY_RESET_TIME,
        termsAcceptanceNeeded: [],
        eligibleForDailyReward: Date.now() - (user.lastDailyClaimMs || 0) >= cooldownMs,
      };
    }

    case 'updateWalletSoftCurrency': {
      const amount = Number(payload.amount);
      if (!Number.isFinite(amount)) throw new ApiError(400, 'invalid amount', 3);
      const wallet = parseWallet(user);
      wallet.softCurrency = Math.max(0, wallet.softCurrency + Math.trunc(amount));
      await saveWallet(store, user, wallet);
      return {};
    }

    case 'reward.claim': {
      if (payload.rewardID !== 'daily') {
        return { succeeded: false, errorCode: 'RewardNotFound' };
      }
      const cooldownMs = Math.max(0, cfg.dailyRewardCooldownHours) * 3600 * 1000;
      const now = Date.now();
      if (now - (user.lastDailyClaimMs || 0) < cooldownMs) {
        return { succeeded: false, errorCode: 'RewardTooEarly' };
      }
      user.lastDailyClaimMs = now;
      const wallet = parseWallet(user);
      wallet.softCurrency += cfg.dailyRewardSoftCurrency;
      await saveWallet(store, user, wallet);
      return { succeeded: true, errorCode: 'None' };
    }

    case 'avatar.update': {
      const catalog = await getCatalogItemMap(store);
      const inventory = await getInventory(store, user.id);
      const required = itemIdsFromAvatar(payload);
      for (const itemId of required) {
        if (!isItemOwned(itemId, inventory, catalog)) {
          return { succeeded: false, errorCode: 'ItemsMissing' };
        }
      }
      await writeStorageObject(store, {
        collection: 'user_avatar',
        key: '0',
        userId: user.id,
        value: payload,
        permissionRead: 2,
        permissionWrite: 1,
      });
      return { succeeded: true, errorCode: 'None' };
    }

    case 'purchase.avatarItems': {
      const requested = Array.isArray(payload.itemIDs) ? [...new Set(payload.itemIDs)] : [];
      if (requested.length === 0) {
        return { succeeded: false, errorCode: 'ItemNotFound' };
      }
      const catalog = await getCatalogItemMap(store);
      for (const id of requested) {
        if (!catalog.has(id)) return { succeeded: false, errorCode: 'ItemNotFound' };
      }
      const inventory = await getInventory(store, user.id);
      if (requested.some((id) => isItemOwned(id, inventory, catalog))) {
        return { succeeded: false, errorCode: 'AlreadyOwned' };
      }
      const total = requested.reduce((sum, id) => sum + (Number(catalog.get(id).hardPrice) || 0), 0);
      const wallet = parseWallet(user);
      if (wallet.hardCurrency < total) {
        return { succeeded: false, errorCode: 'InsufficientFunds' };
      }
      wallet.hardCurrency -= total;
      const updatedInventory = [...inventory, ...requested];
      await setInventory(store, user.id, updatedInventory);
      const updatedWallet = await saveWallet(store, user, wallet);
      return {
        succeeded: true,
        errorCode: 'None',
        wallet: updatedWallet,
        inventoryAvatarItems: updatedInventory,
      };
    }

    case 'purchase.validateMetaQuest': {
      const purchaseId = payload.id;
      if (!purchaseId || !payload.product_id) {
        return { valid: false, id: '' };
      }
      if (user.customId && payload.user_id && payload.user_id !== user.customId) {
        return { valid: false, id: '' };
      }
      const product = PRODUCTS.find((p) => p.id === payload.product_id) || null;
      if (!product) return { valid: false, id: '' };

      const seenKey = `ac:purchase:${user.id}:${purchaseId}`;
      if (await store.get(seenKey)) {
        return { valid: true, id: purchaseId };
      }
      const wallet = parseWallet(user);
      wallet.softCurrency += Number(product.rewardSoft) || 0;
      wallet.hardCurrency += Number(product.rewardHard) || 0;
      await saveWallet(store, user, wallet);
      const granted = [...(product.rewardAvatarItemsFlat || []), ...(product.rewardAvatarItems || [])];
      if (granted.length > 0) {
        await setInventory(store, user.id, [...(await getInventory(store, user.id)), ...granted]);
      }
      // 30-day TTL on consumed purchase IDs.
      await store.command(['SET', seenKey, '1', 'EX', 60 * 60 * 24 * 30]);
      return { valid: true, id: purchaseId };
    }

    default:
      throw new ApiError(404, `RPC not found: ${id}`, 5);
  }
}

// Admin helpers: give specific players coins (softCurrency) or gems (hardCurrency).
function requireAdmin(ctx) {
  const { req, cfg, query } = ctx;
  const key = query.get('key') || req.headers['x-admin-key'] || '';
  const authorized =
    (typeof key === 'string' && key !== '' && key === cfg.adminKey) ||
    checkBasicAuth(req.headers.authorization, cfg.adminKey);
  if (!authorized) throw new ApiError(401, 'invalid admin key', 16);
}

// Backfill the player index with accounts created before it existed.
async function allUserIds(store) {
  try {
    const keys = (await store.command(['KEYS', 'ac:user:*'])) || [];
    if (keys.length > 0) {
      await store.pipeline(
        keys
          .filter((k) => typeof k === 'string')
          .map((k) => ['ZADD', 'ac:all:users', 0, k.slice('ac:user:'.length)]),
      );
    }
  } catch {
    // Fall back to the index as-is if KEYS isn't available.
  }
  return store.zrange('ac:all:users', 0, -1);
}

async function findPlayer(store, selector) {
  if (typeof selector !== 'string' || !selector.trim()) return null;
  const id = selector.trim().replace(/^Meta\s+/i, '');
  let userId = (await store.getJson(userKey(id))) ? id : null;
  if (!userId) userId = await store.get(`ac:custom:${id}`);
  if (!userId) userId = await store.get(`ac:device:${id}`);
  if (!userId) {
    const ids = await allUserIds(store);
    const raws = await store.pipeline(ids.map((uid) => ['GET', userKey(uid)]));
    for (const raw of raws) {
      if (!raw) continue;
      const candidate = JSON.parse(raw);
      const name = candidate.displayName || candidate.username || '';
      if (name && name.toLowerCase() === id.toLowerCase()) {
        userId = candidate.id;
        break;
      }
    }
  }
  return userId ? await store.getJson(userKey(userId)) : null;
}

async function adminListPlayers(ctx) {
  requireAdmin(ctx);
  const { store, query } = ctx;
  const ids = await allUserIds(store);
  const raws = await store.pipeline(ids.map((uid) => ['GET', userKey(uid)]));
  // Show Quest accounts only; hide editor/device-only logins.
  // If Meta returned an empty display name, fall back to the Meta user ID.
  const questPlayers = raws
    .filter(Boolean)
    .map((raw) => JSON.parse(raw))
    .filter((user) => user.displayName || user.customId);
  if (query.get('full') === '1') return questPlayers.map(playerSummary);
  return questPlayers.map((user) => user.displayName || `Meta ${user.customId}`);
}

async function adminGrant(ctx) {
  requireAdmin(ctx);
  const { store, query, method } = ctx;
  const params = Object.fromEntries(query.entries());
  if (method === 'POST') {
    Object.assign(params, parseObject(await readBody(ctx.req)));
  }
  const user = await findPlayer(store, params.user || params.user_id);
  if (!user) throw new ApiError(404, 'player not found', 5);

  const wallet = parseWallet(user);
  const isSet = params.set === true || params.set === 'true' || params.set === '1';
  for (const [field, key] of [['coins', 'softCurrency'], ['gems', 'hardCurrency']]) {
    if (params[field] == null || params[field] === '') continue;
    const amount = Number(params[field]);
    if (!Number.isFinite(amount)) throw new ApiError(400, `invalid ${field}`, 3);
    wallet[key] = Math.max(0, isSet ? Math.trunc(amount) : wallet[key] + Math.trunc(amount));
  }
  const updated = await saveWallet(store, user, wallet);
  return {
    user_id: user.id,
    username: user.username || '',
    wallet: updated,
  };
}

async function adminRename(ctx) {
  requireAdmin(ctx);
  const { store, query, method } = ctx;
  const params = Object.fromEntries(query.entries());
  if (method === 'POST') Object.assign(params, parseObject(await readBody(ctx.req)));
  const user = await findPlayer(store, params.user || params.user_id);
  if (!user) throw new ApiError(404, 'player not found', 5);
  const name = typeof params.name === 'string' ? params.name.trim().slice(0, 64) : '';
  if (!name) throw new ApiError(400, 'missing name', 3);
  user.displayName = name;
  user.updateTime = isoNow();
  await store.setJson(userKey(user.id), user);
  return { user_id: user.id, display_name: name };
}

function playerSummary(user) {
  const wallet = parseWallet(user);
  return {
    user_id: user.id,
    display_name: user.displayName || `Meta ${user.customId || ''}`.trim() || user.username || 'Player',
    username: user.username || '',
    custom_id: user.customId || '',
    create_time: user.createTime || '',
    update_time: user.updateTime || '',
    banned: Boolean(user.disableTime),
    softCurrency: wallet.softCurrency,
    hardCurrency: wallet.hardCurrency,
  };
}

async function adminPlayer(ctx) {
  requireAdmin(ctx);
  const { store, query } = ctx;
  const user = await findPlayer(store, query.get('user') || query.get('user_id'));
  if (!user) throw new ApiError(404, 'player not found', 5);
  const inventory = await getInventory(store, user.id);
  const avatarObj = await readStorageObject(store, 'user_avatar', user.id, '0');
  const avatar = parseObject(avatarObj?.value, null);
  return {
    ...playerSummary(user),
    inventory,
    avatar,
    catalog: AVATAR_ITEMS.map((item) => ({
      id: item.id,
      name: item.name,
      type: item.type,
      hardPrice: item.hardPrice || 0,
    })),
  };
}

async function adminBan(ctx) {
  requireAdmin(ctx);
  const { store, query, method } = ctx;
  const params = Object.fromEntries(query.entries());
  if (method === 'POST') Object.assign(params, parseObject(await readBody(ctx.req)));
  const user = await findPlayer(store, params.user || params.user_id);
  if (!user) throw new ApiError(404, 'player not found', 5);
  const banned = params.banned === false || params.banned === 'false' || params.banned === '0' ? false : true;
  user.disableTime = banned ? isoNow() : null;
  user.updateTime = isoNow();
  await store.setJson(userKey(user.id), user);
  return { user_id: user.id, display_name: user.displayName || '', banned };
}

async function adminCatalog(ctx) {
  requireAdmin(ctx);
  return AVATAR_ITEMS.map((item) => ({
    id: item.id,
    name: item.name,
    type: item.type,
    hardPrice: item.hardPrice || 0,
  }));
}

async function adminGrantItems(ctx) {
  requireAdmin(ctx);
  const { store, query, method } = ctx;
  const params = Object.fromEntries(query.entries());
  if (method === 'POST') Object.assign(params, parseObject(await readBody(ctx.req)));
  const user = await findPlayer(store, params.user || params.user_id);
  if (!user) throw new ApiError(404, 'player not found', 5);

  const idsRaw = params.items ?? params.itemIDs ?? params.item ?? [];
  const requested = (Array.isArray(idsRaw) ? idsRaw : String(idsRaw).split(','))
    .map((s) => String(s).trim())
    .filter(Boolean);
  if (requested.length === 0) throw new ApiError(400, 'missing items', 3);

  const catalog = new Map(AVATAR_ITEMS.map((item) => [item.id, item]));
  for (const id of requested) {
    if (!catalog.has(id)) throw new ApiError(400, `unknown item: ${id}`, 3);
  }
  const inventory = await getInventory(store, user.id);
  const updated = [...new Set([...inventory, ...requested])];
  await setInventory(store, user.id, updated);
  return { user_id: user.id, display_name: user.displayName || '', inventory: updated, granted: requested };
}

async function adminRemoveItems(ctx) {
  requireAdmin(ctx);
  const { store, query, method } = ctx;
  const params = Object.fromEntries(query.entries());
  if (method === 'POST') Object.assign(params, parseObject(await readBody(ctx.req)));
  const user = await findPlayer(store, params.user || params.user_id);
  if (!user) throw new ApiError(404, 'player not found', 5);

  const idsRaw = params.items ?? params.itemIDs ?? params.item ?? [];
  const requested = (Array.isArray(idsRaw) ? idsRaw : String(idsRaw).split(','))
    .map((s) => String(s).trim())
    .filter(Boolean);
  const removeAll = params.all === true || params.all === 'true' || params.all === '1';
  if (requested.length === 0 && !removeAll) throw new ApiError(400, 'missing items', 3);

  const inventory = await getInventory(store, user.id);
  const removeSet = new Set(requested);
  const updated = removeAll ? [] : inventory.filter((id) => !removeSet.has(id));
  await setInventory(store, user.id, updated);
  return { user_id: user.id, display_name: user.displayName || '', inventory: updated, removed: removeAll ? inventory : requested };
}

export async function handleRequest(ctx) {
  const { method, path, query } = ctx;
  await ensureSeed(ctx.store, ctx.cfg);

  // Authentication (Basic auth) and session refresh
  if (method === 'POST' && path === '/v2/account/authenticate/device') {
    return authenticate(ctx, 'device');
  }
  if (method === 'POST' && path === '/v2/account/authenticate/custom') {
    return authenticate(ctx, 'custom');
  }
  if (method === 'POST' && path === '/v2/account/session/refresh') {
    return refreshSession(ctx);
  }

  // Account
  if (method === 'GET' && path === '/v2/account') return getAccount(ctx);
  if (method === 'PUT' && path === '/v2/account') return updateAccount(ctx);
  if (method === 'POST' && path === '/v2/account/link/device') return linkDevice(ctx);

  // Storage
  if (method === 'POST' && path === '/v2/storage') return readStorage(ctx);
  if (method === 'PUT' && path === '/v2/storage') return writeStorage(ctx);
  const listMatch = path.match(/^\/v2\/storage\/([^/]+)$/);
  if (method === 'GET' && listMatch) {
    return listStorage(ctx, decodeURIComponent(listMatch[1]));
  }

  // RPCs (POST with JSON-string body, or GET with ?payload=...)
  const rpcMatch = path.match(/^\/v2\/rpc\/([^/]+)$/);
  if (rpcMatch && (method === 'POST' || method === 'GET')) {
    const id = decodeURIComponent(rpcMatch[1]);
    if (method === 'GET') {
      ctx.req.body = query.get('payload') || '';
    }
    // Nakama .NET ApiRpc expects {"payload": "<JSON string>"} (task.Result.Payload).
    const result = await runRpc(ctx, id);
    return { payload: typeof result === 'string' ? result : JSON.stringify(result) };
  }

  // Admin: list players / grant gems or coins / manage cosmetics / ban
  if (method === 'GET' && path === '/v2/admin/players') return adminListPlayers(ctx);
  if (method === 'GET' && path === '/v2/admin/player') return adminPlayer(ctx);
  if (method === 'GET' && path === '/v2/admin/catalog') return adminCatalog(ctx);
  if ((method === 'GET' || method === 'POST') && path === '/v2/admin/grant') return adminGrant(ctx);
  if ((method === 'GET' || method === 'POST') && path === '/v2/admin/grant-items') return adminGrantItems(ctx);
  if ((method === 'GET' || method === 'POST') && path === '/v2/admin/remove-items') return adminRemoveItems(ctx);
  if ((method === 'GET' || method === 'POST') && path === '/v2/admin/rename') return adminRename(ctx);
  if ((method === 'GET' || method === 'POST') && path === '/v2/admin/ban') return adminBan(ctx);

  // Health check
  if (method === 'GET' && (path === '/' || path === '/health' || path === '/v2/health' || path === '/api/nakama')) {
    return { status: 'ok', service: 'animal-company-nakama-shim', storage: ctx.store.useRedis ? 'upstash' : 'memory' };
  }

  throw new ApiError(404, `endpoint not found: ${method} ${path}`, 5);
}
