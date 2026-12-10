import { envelope, fail, isUuid, notFound, requireValue } from '../../shared/contracts.js';
import { ok } from '../../shared/responses.js';
import { enqueue } from '../shared/messages.mjs';
import { transaction } from '../shared/pg.mjs';
import { expire, readReservation } from './repository.mjs';

// Ciclo de vida da reserva: HELD -> CONFIRMED | RELEASED | EXPIRED.
// Cada ação decide, a partir do estado atual, o efeito permitido. Repetir uma ação
// já aplicada não muda nada; ações incompatíveis com o estado atual são recusadas.
const actions = {
  async confirm(client, record, payload) {
    if (record.orderId && payload.orderId && record.orderId !== payload.orderId) {
      fail(409, 'INVALID_STATE_TRANSITION', 'A reserva está vinculada a outro pedido.');
    }

    if (record.status === 'EXPIRED') {
      fail(410, 'RESERVATION_EXPIRED', 'O prazo da reserva terminou.');
    }

    if (record.status === 'RELEASED') {
      fail(409, 'INVALID_STATE_TRANSITION', 'Uma reserva liberada não pode ser confirmada.');
    }

    if (record.status === 'CONFIRMED' && !record.orderId && payload.orderId) {
      await client.query(
        `UPDATE reservations SET order_id = $2
         WHERE reservation_id = $1 AND status = 'CONFIRMED' AND order_id IS NULL`,
        [record.reservationId, payload.orderId],
      );
    }

    if (record.status === 'HELD') {
      const updated = await client.query(
        `UPDATE reservations SET status = 'CONFIRMED', confirmed_at = clock_timestamp(),
         order_id = COALESCE(order_id, $2)
         WHERE reservation_id = $1 AND status = 'HELD'
           AND expires_at > statement_timestamp()`,
        [record.reservationId, payload.orderId || null],
      );

      if (updated.rowCount !== 1) {
        fail(410, 'RESERVATION_EXPIRED', 'O prazo da reserva terminou.');
      }

      await client.query(
        `UPDATE seats SET status = 'SOLD' WHERE reservation_id = $1 AND status = 'HELD'`,
        [record.reservationId],
      );
    }
  },

  async release(client, record, payload) {
    if (record.orderId && payload.orderId && record.orderId !== payload.orderId) {
      fail(409, 'INVALID_STATE_TRANSITION', 'A reserva está vinculada a outro pedido.');
    }

    if (record.status === 'CONFIRMED') {
      fail(
        409,
        'INVALID_STATE_TRANSITION',
        'A liberação normal não cancela ingressos confirmados.',
      );
    }

    if (
      record.status === 'RELEASED' &&
      record.releasedAt &&
      payload.reason &&
      record.releaseReason !== payload.reason
    ) {
      fail(409, 'INVALID_STATE_TRANSITION', 'A reserva já foi liberada por outro motivo.');
    }

    if (record.status === 'HELD') {
      await client.query(
        `UPDATE reservations SET status = 'RELEASED', released_at = clock_timestamp(),
         release_reason = $2, order_id = COALESCE(order_id, $3)
         WHERE reservation_id = $1 AND status = 'HELD'`,
        [record.reservationId, payload.reason || null, payload.orderId || null],
      );

      await client.query(
        `UPDATE seats SET status = 'AVAILABLE', reservation_id = NULL
         WHERE reservation_id = $1 AND status = 'HELD'`,
        [record.reservationId],
      );
    }
  },

  async 'cancel-confirmed'(client, record, payload) {
    requireValue(record.status === 'CONFIRMED', 'A reserva precisa estar confirmada.');

    if (record.orderId && payload.orderId && record.orderId !== payload.orderId) {
      fail(409, 'INVALID_STATE_TRANSITION', 'A reserva está vinculada a outro pedido.');
    }

    if (
      record.cancellationReason &&
      payload.reason &&
      record.cancellationReason !== payload.reason
    ) {
      fail(409, 'INVALID_STATE_TRANSITION', 'O cancelamento já foi registrado por outro motivo.');
    }

    await client.query(
      `UPDATE reservations SET cancelled_at = COALESCE(cancelled_at, now()),
       cancellation_reason = COALESCE(cancellation_reason, $2)
       WHERE reservation_id = $1`,
      [record.reservationId, payload.reason || null],
    );
  },
};

export async function applyTransition(
  client,
  reservationId,
  action,
  payload = {},
  publishEvents = false,
  context = {},
) {
  requireValue(isUuid(reservationId), 'reservationId deve ser UUID.');

  requireValue(!payload.orderId || isUuid(payload.orderId), 'orderId deve ser UUID.');

  requireValue(
    payload.reason == null || (typeof payload.reason === 'string' && payload.reason.trim()),
    'Informe um motivo válido.',
  );

  await expire(client, publishEvents);

  const record = await readReservation(client, reservationId, true);

  if (!Object.hasOwn(actions, action)) {
    return notFound();
  }

  await actions[action](client, record, payload);

  const updated = await readReservation(client, reservationId);

  const changed =
    record.status !== updated.status ||
    record.cancelledAt !== updated.cancelledAt ||
    record.orderId !== updated.orderId;

  if (publishEvents && changed) {
    const types = {
      confirm: 'reservation.confirmed',
      release: 'reservation.released',
      'cancel-confirmed': 'reservation.cancelled',
    };

    const event = envelope(
      types[action],
      'reservations-service',
      updated.orderId || reservationId,
      {
        ...updated,
        ...(action === 'release' && { reason: updated.releaseReason || null }),
        ...(action === 'cancel-confirmed' && { reason: updated.cancellationReason || null }),
      },
      context,
    );

    await enqueue(client, 'etiquete.reservations.events', event);
  }

  return ok(updated);
}

export function createTransition(pool, publishEvents = false) {
  return async function transition(reservationId, action, payload = {}, context = {}) {
    return transaction(pool, (client) =>
      applyTransition(client, reservationId, action, payload, publishEvents, context),
    );
  };
}
