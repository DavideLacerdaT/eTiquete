import { canonical, fail, isUuid, notFound, requireValue } from '../../shared/contracts.js';
import { transaction } from '../shared/pg.mjs';
import { expire, readReservation } from './repository.mjs';

// Comandos assíncronos (Kafka) recebidos de outros serviços, como a SAGA de Pedidos.
export function createCommands({ pool, hold, transition }) {
  async function holdCommand(payload, context) {
    requireValue(isUuid(payload.reservationId), 'reservationId deve ser UUID.');

    const { reservationId, orderId, ...body } = payload;

    const existing = await transaction(pool, async (client) => {
      await expire(client);

      const { rows } = await client.query(
        `SELECT r.reservation_id, i.fingerprint FROM reservations r
         LEFT JOIN reservation_idempotency i
           ON i.operation = 'hold' AND i.idempotency_key = $2
         WHERE r.reservation_id = $1`,
        [reservationId, `hold:${reservationId}`],
      );

      return rows.length
        ? { record: await readReservation(client, reservationId), fingerprint: rows[0].fingerprint }
        : null;
    });

    if (existing) {
      if (existing.fingerprint !== canonical(body)) {
        fail(409, 'IDEMPOTENCY_KEY_REUSED', 'A reserva já existe com outros dados.');
      }

      return existing.record;
    }

    return (
      await hold(body, {
        ...context,
        internalCommand: true,
        commandReservationId: reservationId,
        idempotencyKey: `hold:${reservationId}`,
      })
    ).body;
  }

  const transitions = {
    'reservation.confirm': 'confirm',
    'reservation.release': 'release',
    'reservation.cancel': 'cancel-confirmed',
  };

  return async function command(type, payload, context = {}) {
    if (type === 'reservation.hold') {
      return holdCommand(payload, context);
    }

    if (Object.hasOwn(transitions, type)) {
      return (await transition(payload.reservationId, transitions[type], payload)).body;
    }

    return notFound();
  };
}
