import {
  canonical,
  envelope,
  fail,
  requireValue,
  uuid,
  validateItems,
} from '../../shared/contracts.js';
import { created } from '../../mocks/core.js';
import { enqueue } from '../shared/messages.mjs';
import { transaction } from '../shared/pg.mjs';
import { expire, hashAdmissionToken, readReservation } from './repository.mjs';

const selectIdempotency = `SELECT fingerprint, response FROM reservation_idempotency
       WHERE operation = 'hold' AND idempotency_key = $1`;

function validateHold(body, context) {
  validateItems(body.items);

  requireValue(
    typeof body.username === 'string' &&
      body.username.trim().length >= 2 &&
      body.username.length <= 80,
    'Informe seu nome de usuário (2–80 caracteres).',
  );

  const ttl = body.expiresInSeconds ?? 600;

  requireValue(
    Number.isInteger(ttl) && ttl > 0 && ttl <= 600,
    'O prazo deve ser de 1 a 600 segundos.',
  );

  requireValue(
    typeof context.idempotencyKey === 'string' && context.idempotencyKey.length > 0,
    'Idempotency-Key é obrigatório.',
  );

  return { ttl, fingerprint: canonical(body) };
}

function replayStored(stored, fingerprint, orderId) {
  if (stored.fingerprint !== fingerprint) {
    fail(409, 'IDEMPOTENCY_KEY_REUSED', 'Esta chave já foi usada com outro conteúdo.');
  }

  if (stored.response.orderId && orderId && stored.response.orderId !== orderId) {
    fail(409, 'INVALID_STATE_TRANSITION', 'A reserva está vinculada a outro pedido.');
  }

  return created(stored.response);
}

async function checkAdmission(deps, body, context) {
  if (context.internalCommand) {
    return;
  }

  if (!context.admissionToken) {
    fail(403, 'ADMISSION_REQUIRED', 'A admissão é obrigatória.');
  }

  const admission = (
    await deps.request(
      'admissions',
      'POST',
      '/admissions/validate',
      { token: context.admissionToken },
      context,
    )
  ).body;

  requireValue(
    body.items.some((item) => item.sessionId === admission.sessionId),
    'A admissão deve corresponder a uma sessão da compra.',
  );
  return admission;
}

// Trava os assentos em ordem estável (evita deadlock) e falha se algum não estiver livre.
async function lockSeats(client, body, context) {
  const requested = body.items.flatMap((item) =>
    item.seatIds.map((seatId) => ({ sessionId: item.sessionId, seatId })),
  );

  requested.sort((a, b) =>
    `${a.sessionId}:${a.seatId}`.localeCompare(`${b.sessionId}:${b.seatId}`),
  );

  const selected = [];

  for (const seat of requested) {
    const { rows } = await client.query(
      `SELECT price_cents, status FROM seats
       WHERE session_id = $1 AND seat_id = $2 FOR UPDATE`,
      [seat.sessionId, seat.seatId],
    );

    if (!rows.length || rows[0].status !== 'AVAILABLE' || context.scenario === 'seat-conflict') {
      fail(
        409,
        'SEAT_UNAVAILABLE',
        'Um dos assentos acabou de ser reservado. Escolha outro lugar.',
      );
    }

    selected.push({ ...seat, priceCents: rows[0].price_cents });
  }

  return selected;
}

async function insertHold(client, { body, context, ttl, selected, admission }) {
  const reservationId = context.commandReservationId || uuid();

  const expiresInSeconds = ['reservation-expired', 'late-payment'].includes(context.scenario)
    ? 5
    : ttl;

  const inserted = await client.query(
    `INSERT INTO reservations
     (reservation_id, username, items, status, amount_cents, expires_at, admission_id, admission_token_hash)
     SELECT $1::uuid, $2::text, $3::jsonb, 'HELD', $4::integer,
       LEAST(statement_timestamp() + $5::integer * interval '1 second', $6::timestamptz), $7::uuid, $8::text
     (reservation_id, username, items, status, amount_cents, expires_at, admission_id,
       admission_token_hash, order_id, correlation_id)
     SELECT $1::uuid, $2::text, $3::jsonb, 'HELD', $4::integer,
       LEAST(statement_timestamp() + $5::integer * interval '1 second', $6::timestamptz),
       $7::uuid, $8::text, $9::uuid, $10::uuid
     WHERE $6::timestamptz IS NULL OR $6::timestamptz > statement_timestamp()`,
    [
      reservationId,
      body.username.trim(),
      JSON.stringify(body.items),
      selected.reduce((sum, seat) => sum + seat.priceCents, 0),
      expiresInSeconds,
      admission?.expiresAt ?? null,
      admission?.admissionTokenId ?? null,
      admission?.admissionTokenId ? hashAdmissionToken(context.admissionToken) : null,
      context.commandOrderId || null,
      context.correlationId || null,
    ],
  );

  if (!inserted.rowCount) {
    fail(403, 'ADMISSION_REQUIRED', 'Entre na fila novamente para continuar.');
  }

  for (const seat of selected) {
    await client.query(
      `INSERT INTO reservation_seats (reservation_id, session_id, seat_id, price_cents)
       VALUES ($1, $2, $3, $4)`,
      [reservationId, seat.sessionId, seat.seatId, seat.priceCents],
    );

    const claimed = await client.query(
      `UPDATE seats SET status = 'HELD', reservation_id = $3
       WHERE session_id = $1 AND seat_id = $2
         AND status = 'AVAILABLE' AND reservation_id IS NULL`,
      [seat.sessionId, seat.seatId, reservationId],
    );

    if (claimed.rowCount !== 1) {
      fail(
        409,
        'SEAT_UNAVAILABLE',
        'Um dos assentos acabou de ser reservado. Escolha outro lugar.',
      );
    }
  }

  return reservationId;
}

export function createHold(pool, deps, publishEvents = false) {
  async function inTransaction(client, body, context, admission) {
    const { ttl, fingerprint } = validateHold(body, context);

    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [context.idempotencyKey]);

    const stored = await client.query(selectIdempotency, [context.idempotencyKey]);

    const admission = await checkAdmission(deps, body, context);
    if (stored.rows.length) {
      const replay = replayStored(stored.rows[0], fingerprint, context.commandOrderId);

      if (!context.internalCommand) {
        return replay;
      }

      const current = await readReservation(client, context.commandReservationId);

      if (current.orderId && context.commandOrderId && current.orderId !== context.commandOrderId) {
        fail(409, 'INVALID_STATE_TRANSITION', 'A reserva está vinculada a outro pedido.');
      }

      if (admission?.admissionTokenId) {
        await client.query('SELECT pg_advisory_xact_lock(3013, hashtext($1))', [
          admission.admissionTokenId,
        ]);
      }

      await expire(client);
      return created(current);
    }

    if (context.commandReservationId) {
      const existing = await client.query('SELECT 1 FROM reservations WHERE reservation_id = $1', [
        context.commandReservationId,
      ]);

      if (admission?.admissionTokenId) {
        const existing = await client.query(
          "SELECT 1 FROM reservations WHERE admission_id = $1 AND status = 'HELD'",
          [admission.admissionTokenId],
        );

        if (existing.rowCount) {
          fail(409, 'INVALID_STATE_TRANSITION', 'Esta admissão já tem uma reserva ativa.');
        }
      }

      const reservationId = await insertHold(client, { body, context, ttl, selected, admission });
      if (existing.rowCount) {
        fail(409, 'IDEMPOTENCY_KEY_REUSED', 'A reserva já existe com outros dados.');
      }
    }

    if (admission?.admissionTokenId) {
      await client.query('SELECT pg_advisory_xact_lock(3013, hashtext($1))', [
        admission.admissionTokenId,
      ]);
    }

    await expire(client, publishEvents);

    const selected = await lockSeats(client, body, context);

    if (admission?.admissionTokenId) {
      const existing = await client.query(
        "SELECT 1 FROM reservations WHERE admission_id = $1 AND status = 'HELD'",
        [admission.admissionTokenId],
      );

      if (existing.rowCount) {
        fail(409, 'INVALID_STATE_TRANSITION', 'Esta admissão já tem uma reserva ativa.');
      }
    }

    const reservationId = await insertHold(client, { body, context, ttl, selected, admission });

    const record = await readReservation(client, reservationId);

    await client.query(
      `INSERT INTO reservation_idempotency (operation, idempotency_key, fingerprint, response)
       VALUES ('hold', $1, $2, $3::jsonb)`,
      [context.idempotencyKey, fingerprint, JSON.stringify(record)],
    );

    if (publishEvents && !context.internalCommand) {
      const event = envelope(
        'reservation.held',
        'reservations-service',
        record.reservationId,
        record,
        context,
      );

      await enqueue(client, 'etiquete.reservations.events', event);
    }

    return created(record);
  }

  async function handle(body, context) {
    const { fingerprint } = validateHold(body, context);

    const previous = await pool.query(selectIdempotency, [context.idempotencyKey]);

    if (previous.rows.length) {
      return replayStored(previous.rows[0], fingerprint, context.commandOrderId);
    }

    const admission = await checkAdmission(deps, body, context);

    return transaction(pool, (client) => inTransaction(client, body, context, admission));
  }

  return { handle, inTransaction };
}
