import assert from 'node:assert/strict';
import test from 'node:test';
import { createCatalogHandler } from '../shared/catalog.js';
import { cacheCatalogReads } from '../services/catalog/cache.mjs';

test('catalog shares database results while applying filters and pagination per request', async () => {
  const event = { eventId: 'event-1', title: 'Festival', category: 'Música' };
  const session = { sessionId: 'session-1', eventId: event.eventId };
  const catalog = { events: [event], sessions: [session], venues: [] };
  const entries = new Map();
  const databaseCalls = [];
  const expirations = [];
  const read = cacheCatalogReads(
    async (eventId, sessionId) => {
      databaseCalls.push([eventId, sessionId]);
      return catalog;
    },
    {
      get: async (key) => entries.get(key) ?? null,
      set: async (key, payload, expiration, ttl) => {
        expirations.push([expiration, ttl]);
        entries.set(key, payload);
      },
    },
    60,
  );
  const handler = createCatalogHandler((_context, [resource, id]) =>
    read(resource === 'events' ? id : null, resource === 'sessions' ? id : null),
  );
  const get = (parts, query = '') =>
    handler.handle('GET', parts, {}, {}, new URLSearchParams(query));

  assert.equal((await get(['events'], 'search=festival&limit=1')).body.items.length, 1);
  assert.equal((await get(['events'], 'category=Teatro')).body.items.length, 0);
  assert.equal((await get(['events', event.eventId])).body.eventId, event.eventId);
  assert.deepEqual((await get(['events', event.eventId, 'sessions'])).body.items, [session]);
  assert.equal((await get(['sessions', session.sessionId])).body.sessionId, session.sessionId);
  assert.deepEqual(databaseCalls, [
    [undefined, null],
    [event.eventId, null],
    [null, session.sessionId],
  ]);
  assert.equal(entries.size, 3);
  assert.deepEqual(expirations, [
    ['EX', 60],
    ['EX', 60],
    ['EX', 60],
  ]);
});

test('catalog falls back on Redis failure or invalid data and keeps database errors', async () => {
  const catalog = { events: [], sessions: [], venues: [] };
  const failure = new Error('PostgreSQL unavailable');
  const cache = {
    get: async () => '{invalid',
    set: async () => {
      throw new Error('Redis unavailable');
    },
  };
  const read = cacheCatalogReads(async () => catalog, cache, 60);

  assert.equal(await read(null, null), catalog);

  cache.get = async () => {
    throw new Error('Redis unavailable');
  };

  assert.equal(await read(null, null), catalog);
  await assert.rejects(
    cacheCatalogReads(
      async () => {
        throw failure;
      },
      cache,
      60,
    )(null, null),
    failure,
  );
});

test('catalog does not cache missing event or session IDs', async () => {
  const catalog = { events: [], sessions: [], venues: [] };
  let writes = 0;
  const read = cacheCatalogReads(
    async () => catalog,
    {
      get: async () => null,
      set: async () => {
        writes += 1;
      },
    },
    60,
  );

  await read('unknown-event', null);
  await read(null, 'unknown-session');

  assert.equal(writes, 0);
});
