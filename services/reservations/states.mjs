import { fail, isUuid, notFound, requireValue } from '../../shared/contracts.js';
import { ok } from '../../mocks/core.js';
import { transaction } from '../shared/pg.mjs';
import { expire, readReservation } from './repository.mjs';

// Ciclo de vida da reserva: HELD -> CONFIRMED | RELEASED | EXPIRED.
// Cada ação decide, a partir do estado atual, o efeito permitido. Repetir uma ação
// já aplicada não muda nada; ações incompatíveis com o estado atual são recusadas.
const actions = {
  async confirm(client, record, payload) {
    if (record.status === 'EXPIRED') {
      fail(410, 'RESERVATION_EXPIRED', 'O prazo da reserva terminou.');
    }

    if (record.status === 'RELEASED') {
      fail(409, 'INVALID_STATE_TRANSITION', 'Uma reserva liberada não pode ser confirmada.');
    }

    if (record.status === 'HELD') {
      await client.query(
        `UPDATE reservations SET status = 'CONFIRMED', confirmed_at = now(), order_id = $2
         WHERE reservation_id = $1`,
        [record.reservationId, payload.orderId || null],
      );

      await client.query(
        `UPDATE seats SET status = 'SOLD' WHERE reservation_id = $1 AND status = 'HELD'`,
        [record.reservationId],
      );
    }
  },

  async release(client, record) {
    if (record.status === 'CONFIRMED') {
      fail(
        409,
        'INVALID_STATE_TRANSITION',
        'A liberação normal não cancela ingressos confirmados.',
      );
    }

    if (record.status === 'HELD') {
      await client.query(`UPDATE reservations SET status = 'RELEASED' WHERE reservation_id = $1`, [
        record.reservationId,
      ]);

      await client.query(
        `UPDATE seats SET status = 'AVAILABLE', reservation_id = NULL
         WHERE reservation_id = $1 AND status = 'HELD'`,
        [record.reservationId],
      );
    }
  },

  async 'cancel-confirmed'(client, record, payload) {
    requireValue(record.status === 'CONFIRMED', 'A reserva precisa estar confirmada.');

    await client.query(
      `UPDATE reservations SET cancelled_at = COALESCE(cancelled_at, now()),
       cancellation_reason = COALESCE(cancellation_reason, $2)
       WHERE reservation_id = $1`,
      [record.reservationId, payload.reason || null],
    );
  },
};

export function createTransition(pool) {
  return async function transition(reservationId, action, payload = {}) {
    requireValue(isUuid(reservationId), 'reservationId deve ser UUID.');

    requireValue(!payload.orderId || isUuid(payload.orderId), 'orderId deve ser UUID.');

    return transaction(pool, async (client) => {
      await expire(client);

      const record = await readReservation(client, reservationId, true);

      if (!Object.hasOwn(actions, action)) {
        return notFound();
      }

      await actions[action](client, record, payload);

      return ok(await readReservation(client, reservationId));
    });
  };
}
