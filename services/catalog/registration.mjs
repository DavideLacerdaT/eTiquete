import {
  canonical,
  envelope,
  fail,
  isUuid,
  notFound,
  requireValue,
  uuid,
} from '../../shared/contracts.js';
import { validateEventRegistration } from '../../shared/event-registration.js';
import { transaction } from '../shared/pg.mjs';
import { enqueue } from '../shared/messages.mjs';

export async function readRegistration(client, eventId) {
  if (!isUuid(eventId)) {
    return notFound();
  }
  const { rows } = await client.query(
    "SELECT event_id, published, metadata->>'registrationStatus' AS state FROM events WHERE event_id = $1",
    [eventId],
  );
  if (!rows.length) {
    return notFound();
  }
  const sessions = await client.query(
    'SELECT session_id AS "sessionId", inventory_ready AS ready FROM sessions WHERE event_id = $1 ORDER BY starts_at, session_id',
    [eventId],
  );
  return {
    eventId,
    status: rows[0].published ? 'PUBLISHED' : rows[0].state || 'PROVISIONING',
    sessions: sessions.rows,
  };
}

export function createRegistration(pool) {
  return async (body, context) => {
    requireValue(
      typeof context.idempotencyKey === 'string' &&
        context.idempotencyKey.length > 0 &&
        context.idempotencyKey.length <= 128,
      'Idempotency-Key é obrigatório.',
    );
    const fingerprint = canonical(body);
    return transaction(pool, async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        'catalog:' + context.idempotencyKey,
      ]);
      const previous = await client.query(
        'SELECT fingerprint, response FROM catalog_idempotency WHERE idempotency_key = $1',
        [context.idempotencyKey],
      );
      if (previous.rows.length) {
        if (previous.rows[0].fingerprint !== fingerprint) {
          fail(409, 'IDEMPOTENCY_KEY_REUSED', 'Esta chave já foi usada com outro conteúdo.');
        }
        return { status: 202, body: previous.rows[0].response };
      }
      const input = validateEventRegistration(body);
      const eventId = uuid();
      const venueId = uuid();
      await client.query(
        'INSERT INTO venues (venue_id, name, city, address) VALUES ($1,$2,$3,$4)',
        [venueId, input.venue.name, input.venue.city, input.venue.address],
      );
      await client.query(
        'INSERT INTO events (event_id, venue_id, title, category, price_from_cents, metadata) VALUES ($1,$2,$3,$4,$5,$6)',
        [
          eventId,
          venueId,
          input.title,
          input.category,
          Math.min(...input.sessions.map((session) => session.priceCents)),
          { description: input.description, registrationStatus: 'PROVISIONING' },
        ],
      );
      for (const session of input.sessions) {
        const sessionId = uuid();
        await client.query(
          'INSERT INTO sessions (session_id, event_id, venue_id, starts_at, price_cents) VALUES ($1,$2,$3,$4,$5)',
          [sessionId, eventId, venueId, session.startsAt, session.priceCents],
        );
        const seats = [];
        for (const section of session.sections) {
          for (let row = 1; row <= section.rows; row++) {
            for (let number = 1; number <= section.seatsPerRow; number++) {
              seats.push({
                seatId: uuid(),
                section: section.name,
                row: String(row).padStart(2, '0'),
                number: String(number).padStart(2, '0'),
                priceCents: session.priceCents,
              });
            }
          }
        }
        await enqueue(
          client,
          'etiquete.catalog.events',
          envelope(
            'catalog.session.created',
            'catalog-service',
            eventId,
            { eventId, sessionId, seats },
            context,
          ),
        );
      }
      const response = await readRegistration(client, eventId);
      await client.query(
        'INSERT INTO catalog_idempotency (idempotency_key, fingerprint, response) VALUES ($1,$2,$3)',
        [context.idempotencyKey, fingerprint, response],
      );
      return { status: 202, body: response };
    });
  };
}

export function createInventoryResultHandler(pool) {
  return (event) =>
    transaction(pool, async (client) => {
      if (!['inventory.ready', 'catalog.session.created.failed'].includes(event.messageType)) {
        return;
      }
      const eventId = event.aggregateId;
      requireValue(isUuid(eventId), 'Evento inválido.');
      await client.query('SELECT event_id FROM events WHERE event_id = $1 FOR UPDATE', [eventId]);
      const inserted = await client.query(
        'INSERT INTO message_inbox (message_id, envelope) VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING message_id',
        [event.messageId, event],
      );
      if (!inserted.rowCount) {
        return;
      }
      if (event.payload.error) {
        await client.query(
          'UPDATE events SET metadata = metadata || \'{"registrationStatus":"FAILED"}\'::jsonb WHERE event_id = $1 AND NOT published',
          [eventId],
        );
        return;
      }
      requireValue(
        isUuid(event.payload.sessionId) && event.payload.eventId === eventId,
        'Sessão inválida.',
      );
      const updated = await client.query(
        'UPDATE sessions SET inventory_ready = true WHERE session_id = $1 AND event_id = $2 RETURNING session_id',
        [event.payload.sessionId, eventId],
      );
      requireValue(updated.rowCount === 1, 'A sessão não pertence ao evento.');
      const published = await client.query(
        'UPDATE events SET published = true, metadata = metadata || \'{"registrationStatus":"PUBLISHED"}\'::jsonb WHERE event_id = $1 AND NOT published AND NOT EXISTS (SELECT 1 FROM sessions WHERE event_id = $1 AND NOT inventory_ready) RETURNING event_id',
        [eventId],
      );
      if (published.rowCount) {
        await client.query('UPDATE catalog_revision SET revision = revision + 1 WHERE singleton');
        await enqueue(
          client,
          'etiquete.catalog.events',
          envelope(
            'catalog.event.published',
            'catalog-service',
            eventId,
            { eventId },
            { correlationId: event.correlationId, messageId: event.messageId },
          ),
        );
      }
    });
}
