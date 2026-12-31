import crypto from 'node:crypto';

function intEnv(name, fallback) {
  const raw = process.env[name];
  if (raw == null || raw === '') return fallback;
  const value = Number.parseInt(raw, 10);
  return Number.isFinite(value) ? value : fallback;
}

function listEnv(name) {
  return (process.env[name] || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export const ROOT_USER_ID = '00000000-0000-0000-0000-000000000000';

export function getConfig() {
  const serverKey = process.env.NAKAMA_SERVER_KEY || 'local';
  // If JWT_SECRET is not set, derive a stable secret from the server key so tokens
  // survive cold starts. In production set JWT_SECRET explicitly.
  const jwtSecret =
    process.env.JWT_SECRET ||
    crypto.createHmac('sha256', 'animal-company-vercel-jwt-v1').update(serverKey).digest('hex');

  return {
    serverKey,
    // Optional separate key for admin currency grants. Defaults to serverKey.
    adminKey: process.env.ADMIN_KEY || serverKey,
    jwtSecret,
    upstashUrl: (process.env.UPSTASH_REDIS_REST_URL || '').replace(/\/+$/, ''),
    upstashToken: process.env.UPSTASH_REDIS_REST_TOKEN || '',
    photonAppId: process.env.PHOTON_APP_ID || 'f4df2a18-c90b-43ec-92cd-de8b1efefcde',
    photonVoiceAppId: process.env.PHOTON_VOICE_APP_ID || '76b9b6f7-7ac9-4ed5-a7af-bc63b4ec34c6',
    startingSoftCurrency: intEnv('STARTING_SOFT_CURRENCY', 1000),
    startingHardCurrency: intEnv('STARTING_HARD_CURRENCY', 1000),
    dailyRewardSoftCurrency: intEnv('DAILY_REWARD_SOFT_CURRENCY', 100),
    dailyRewardCooldownHours: intEnv('DAILY_REWARD_COOLDOWN_HOURS', 24),
    authTokenTtlSeconds: intEnv('AUTH_TOKEN_TTL_SECONDS', 3600),
    refreshTokenTtlSeconds: intEnv('REFRESH_TOKEN_TTL_SECONDS', 2592000),
    bannedUserIds: new Set(listEnv('BANNED_USER_IDS')),
    developerUserIds: new Set(listEnv('DEVELOPER_USER_IDS')),
  };
}
