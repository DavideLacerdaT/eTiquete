const keyPrefix = 'etiquete:catalog:v1';

function catalogKey(eventId, sessionId) {
  if (sessionId) {
    return `${keyPrefix}:session:${sessionId}`;
  }

  if (eventId) {
    return `${keyPrefix}:event:${eventId}`;
  }

  return `${keyPrefix}:events`;
}

export function cacheCatalogReads(read, cache, ttlSeconds, revision = async () => '0') {
  return async (eventId, sessionId) => {
    const key = catalogKey(eventId, sessionId) + ':' + (await revision());

    try {
      const payload = await cache.get(key);
      const cached = payload === null ? null : JSON.parse(payload);

      if (
        Array.isArray(cached?.events) &&
        Array.isArray(cached.sessions) &&
        Array.isArray(cached.venues)
      ) {
        return cached;
      }
    } catch {
      // Invalid entries and Redis failures are cache misses.
    }

    const catalog = await read(eventId, sessionId);

    if ((!eventId && !sessionId) || catalog.events.length || catalog.sessions.length) {
      try {
        await cache.set(key, JSON.stringify(catalog), 'EX', ttlSeconds);
      } catch {
        // A failed cache write must not discard a successful database read.
      }
    }

    return catalog;
  };
}
