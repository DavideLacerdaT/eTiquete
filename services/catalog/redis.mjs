import Redis from 'ioredis';

export function openCatalogCache(env) {
  if (!env.CATALOG_REDIS_URL) {
    return null;
  }

  const url = new URL(env.CATALOG_REDIS_URL);
  const ttlSeconds = Number(env.CATALOG_CACHE_TTL_SECONDS || 60);

  if (!['redis:', 'rediss:'].includes(url.protocol) || !url.hostname) {
    throw new Error('CATALOG_REDIS_URL deve ser uma URL redis:// ou rediss://.');
  }

  if (!Number.isSafeInteger(ttlSeconds) || ttlSeconds <= 0) {
    throw new Error('CATALOG_CACHE_TTL_SECONDS deve ser um inteiro positivo.');
  }

  const client = new Redis(env.CATALOG_REDIS_URL, {
    connectTimeout: 1000,
    commandTimeout: 250,
    enableOfflineQueue: false,
    autoResendUnfulfilledCommands: false,
    maxRetriesPerRequest: 0,
    retryStrategy: (attempt) => Math.min(attempt * 250, 5000),
  });

  return { client, ttlSeconds };
}
