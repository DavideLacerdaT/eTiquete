import { createCatalogHandler } from '../../shared/catalog.js';
import { openDatabase } from '../shared/pg.mjs';
import { cacheCatalogReads } from './cache.mjs';
import { openCatalogCache } from './redis.mjs';
import {
  createRegistration,
  readRegistration,
  createInventoryResultHandler,
} from './registration.mjs';

const readCatalog = `
  WITH selected_events AS (
    SELECT * FROM events
    WHERE published AND ($1::text IS NULL OR event_id::text = $1)
  ),
  selected_sessions AS (
    SELECT sessions.*
    FROM sessions JOIN selected_events USING (event_id)
    WHERE ($2::text IS NULL OR session_id::text = $2)
  )
  SELECT
    COALESCE((SELECT jsonb_agg(metadata || jsonb_build_object(
      'eventId', event_id, 'venueId', venue_id, 'title', title, 'category', category,
      'priceFromCents', price_from_cents
    ) ORDER BY event_id) FROM selected_events WHERE $2 IS NULL), '[]') AS events,
    COALESCE((SELECT jsonb_agg(jsonb_build_object(
      'sessionId', session_id, 'eventId', event_id, 'venueId', venue_id,
      'startsAt', to_char(starts_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'priceCents', price_cents
    ) ORDER BY starts_at, session_id) FROM selected_sessions), '[]') AS sessions,
    COALESCE((SELECT jsonb_agg(jsonb_build_object(
      'venueId', venue_id, 'name', name, 'city', city, 'address', address
    )) FROM venues WHERE venue_id IN (
      SELECT venue_id FROM selected_events WHERE $2 IS NULL
      UNION
      SELECT venue_id FROM selected_sessions
    )), '[]') AS venues
`;

export async function openPostgresCatalog(env, timeoutMs) {
  const pool = await openDatabase({
    label: 'Catalog',
    connectionString: env.CATALOG_DATABASE_URL,
    database: 'catalog',
    timeoutMs,
    lockId: 3011,
    schemaUrl: new URL('./schema.sql', import.meta.url),
    messaging: true,
  });

  let cache;

  try {
    cache = openCatalogCache(env);
  } catch (error) {
    await pool.end();
    throw error;
  }

  const readFromDatabase = async (eventId, sessionId) => {
    const { rows } = await pool.query(readCatalog, [eventId, sessionId]);

    return rows[0];
  };

  const read = cache
    ? cacheCatalogReads(readFromDatabase, cache.client, cache.ttlSeconds, async () => {
        const { rows } = await pool.query('SELECT revision FROM catalog_revision WHERE singleton');
        return rows[0].revision;
      })
    : readFromDatabase;

  const queries = createCatalogHandler(async (_context, [resource, id]) => {
    const eventId = resource === 'events' ? id : null;
    const sessionId = resource === 'sessions' ? id : null;

    return read(eventId, sessionId);
  });

  const register = createRegistration(pool);
  const handler = {
    async handle(method, parts, body, context, query) {
      if (method === 'POST' && parts.length === 1 && parts[0] === 'events') {
        return register(body, context);
      }
      if (method === 'GET' && parts.length === 2 && parts[0] === 'event-registrations') {
        return { status: 200, body: await readRegistration(pool, parts[1]) };
      }
      return queries.handle(method, parts, body, context, query);
    },
  };

  return {
    handler,
    pool,
    consume: createInventoryResultHandler(pool),
    close: () => {
      cache?.client.disconnect();
      return pool.end();
    },
    check: () => pool.query('SELECT 1'),
  };
}
