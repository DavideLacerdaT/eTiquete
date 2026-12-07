import { createHash } from 'node:crypto';
import { fail, notFound } from '../../shared/contracts.js';
import { iso } from '../shared/pg.mjs';

const reservationColumns = `
  reservation_id AS "reservationId", username, items, status, amount_cents AS "amountCents",
  expires_at AS "expiresAt", confirmed_at AS "confirmedAt", cancelled_at AS "cancelledAt",
  cancellation_reason AS "cancellationReason", order_id AS "orderId", admission_token_hash AS "admissionTokenHash"
`;

export function hashAdmissionToken(token) {
  return createHash('sha256').update(token.toLowerCase()).digest('hex');
}

export async function readReservation(client, reservationId, lock = false, admissionToken) {
  const { rows } = await client.query(
    `SELECT ${reservationColumns} FROM reservations WHERE reservation_id = $1 ${lock ? 'FOR UPDATE' : ''}`,
    [reservationId],
  );

  const row = rows[0];

  if (!row) {
    return notFound();
  }

  if (
    admissionToken &&
    row.admissionTokenHash &&
    hashAdmissionToken(admissionToken) !== row.admissionTokenHash
  ) {
    fail(403, 'ADMISSION_REQUIRED', 'Use a mesma admissão que criou a reserva.');
  }

  return {
    reservationId: row.reservationId,
    username: row.username,
    items: row.items,
    status: row.status,
    amountCents: row.amountCents,
    expiresAt: iso(row.expiresAt),
    ...(row.confirmedAt && { confirmedAt: iso(row.confirmedAt) }),
    ...(row.cancelledAt && { cancelledAt: iso(row.cancelledAt) }),
    ...(row.cancellationReason && { cancellationReason: row.cancellationReason }),
    ...(row.orderId && { orderId: row.orderId }),
  };
}

export async function expire(client) {
  const { rows } = await client.query(
    `UPDATE reservations SET status = 'EXPIRED'
     WHERE status = 'HELD' AND expires_at <= now() RETURNING reservation_id`,
  );

  if (rows.length) {
    await client.query(
      `UPDATE seats SET status = 'AVAILABLE', reservation_id = NULL
       WHERE reservation_id = ANY($1::uuid[]) AND status = 'HELD'`,
      [rows.map((row) => row.reservation_id)],
    );
  }
}

export async function seedDemo(client) {
  const { seats } = await import('../../mocks/fixtures/reservations.js');

  await client.query(
    `INSERT INTO seats (session_id, seat_id, section, seat_row, seat_number, price_cents, status)
     SELECT "sessionId", "seatId", section, "row", number, "priceCents", status
     FROM jsonb_to_recordset($1::jsonb) AS s(
       "sessionId" uuid, "seatId" uuid, section text, "row" text,
       number text, "priceCents" integer, status text
     ) ON CONFLICT (session_id, seat_id) DO NOTHING`,
    [JSON.stringify(seats)],
  );
}
