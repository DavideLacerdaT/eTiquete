import { isUuid, notFound, requireValue } from '../../shared/contracts.js';
import { expire } from './repository.mjs';
import { applyTransition } from './states.mjs';
import { provisionInventory } from './inventory.mjs';

const transitions = {
  'reservation.confirm': { action: 'confirm', event: 'reservation.confirmed' },
  'reservation.release': { action: 'release', event: 'reservation.released' },
  'reservation.cancel': { action: 'cancel-confirmed', event: 'reservation.cancelled' },
};

export function createReservationConsumer(hold) {
  return async function processReservation(client, message, context = {}) {
    const { messageType, payload } = message;

    if (messageType === 'catalog.session.created') {
      return provisionInventory(client, message);
    }

    requireValue(isUuid(payload.reservationId), 'reservationId deve ser UUID.');

    requireValue(!payload.orderId || isUuid(payload.orderId), 'orderId deve ser UUID.');

    if (messageType === 'reservation.hold') {
      const { reservationId, orderId, ...body } = payload;

      const result = await hold.inTransaction(client, body, {
        ...context,
        internalCommand: true,
        commandReservationId: reservationId,
        commandOrderId: orderId,
        idempotencyKey: `hold:${reservationId}`,
        correlationId: message.correlationId,
      });

      return { type: 'reservation.held', body: result.body };
    }

    const transition = transitions[messageType];

    if (!transition) {
      return notFound();
    }

    requireValue(isUuid(payload.orderId), 'orderId deve ser UUID.');

    await expire(client, true);

    const result = await applyTransition(client, payload.reservationId, transition.action, payload);

    const type =
      messageType === 'reservation.release' && result.body.status === 'EXPIRED'
        ? 'reservation.expired'
        : transition.event;

    return {
      type,
      body: {
        ...result.body,
        ...(messageType === 'reservation.release' && { reason: result.body.releaseReason || null }),
        ...(messageType === 'reservation.cancel' && {
          reason: result.body.cancellationReason || null,
        }),
      },
    };
  };
}
