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
        'SELECT reservation_id FROM reservations WHERE reservation_id = $1',
        [reservationId],
      );

      return rows.length ? readReservation(client, reservationId) : null;
    });

    if (existing) {
      if (
        existing.username !== body.username ||
        canonical(existing.items) !== canonical(body.items)
      ) {
        fail(409, 'IDEMPOTENCY_KEY_REUSED', 'A reserva já existe com outros dados.');
      }

      return existing;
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
