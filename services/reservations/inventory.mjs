import { isUuid, requireValue } from '../../shared/contracts.js';

export async function provisionInventory(client, event) {
  const { eventId, sessionId, seats } = event.payload;
  requireValue(
    isUuid(eventId) && eventId === event.aggregateId && isUuid(sessionId),
    'Evento e sessão inválidos.',
  );
  requireValue(
    Array.isArray(seats) && seats.length > 0 && seats.length <= 1000,
    'Inventário inválido.',
  );
  const ids = new Set();
  const labels = new Set();
  for (const seat of seats) {
    requireValue(
      isUuid(seat.seatId) && Number.isSafeInteger(seat.priceCents) && seat.priceCents > 0,
      'Assento inválido.',
    );
    requireValue(
      ['section', 'row', 'number'].every(
        (key) => typeof seat[key] === 'string' && seat[key].length > 0 && seat[key].length <= 60,
      ),
      'Identificação do lugar inválida.',
    );
    ids.add(seat.seatId);
    labels.add(JSON.stringify([seat.section, seat.row, seat.number]));
  }
  requireValue(ids.size === seats.length && labels.size === seats.length, 'Lugares repetidos.');
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['inventory:' + sessionId]);
  // Não alterar preço nem estado de assentos existentes durante uma reentrega.
  await client.query(
    `INSERT INTO seats (session_id, seat_id, section, seat_row, seat_number, price_cents)
     SELECT $1, "seatId", section, "row", number, "priceCents"
     FROM jsonb_to_recordset($2::jsonb) AS s("seatId" uuid, section text, "row" text, number text, "priceCents" integer)
     ON CONFLICT (session_id, seat_id) DO NOTHING`,
    [sessionId, JSON.stringify(seats)],
  );
  const existing = await client.query(
    'SELECT seat_id, section, seat_row, seat_number, price_cents FROM seats WHERE session_id = $1',
    [sessionId],
  );
  requireValue(
    existing.rows.length === seats.length &&
      existing.rows.every((row) =>
        seats.some(
          (seat) =>
            seat.seatId === row.seat_id &&
            seat.section === row.section &&
            seat.row === row.seat_row &&
            seat.number === row.seat_number &&
            seat.priceCents === row.price_cents,
        ),
      ),
    'A sessão já possui outro inventário.',
  );
  return { type: 'inventory.ready', body: { eventId, sessionId, seatCount: seats.length } };
}
