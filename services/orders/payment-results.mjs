import { validatePaymentEvent } from '../../shared/payment-contract.js';
import { envelope } from '../../shared/contracts.js';
import { enqueue } from '../shared/messages.mjs';
import { transaction } from '../shared/pg.mjs';
import { readOrder } from './repository.mjs';

// O resultado pode chegar após o timeout da chamada Kafka ou após um cancelamento.
// O estorno volta pela Outbox, liberando o consumidor para receber seu resultado.
export function createPaymentResultHandler({ pool, deps, transition, notify }) {
  async function refundCancelled(order, event) {
    await transaction(pool, async (client) => {
      const inserted = await client.query(
        'INSERT INTO message_inbox (message_id, envelope) VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING message_id',
        [event.messageId, event],
      );
      if (inserted.rowCount) {
        await client.query(
          'UPDATE orders SET payment_id = COALESCE(payment_id, $2), updated_at = now() WHERE order_id = $1',
          [order.orderId, event.payload.paymentId],
        );
        await enqueue(client, 'etiquete.payments.commands', refundCommand(order, event));
      }
    });
  }

  function refundCommand(order, event) {
    return envelope(
      'payment.refund',
      'orders-service',
      order.orderId,
      {
        orderId: order.orderId,
        paymentId: event.payload.paymentId,
        reason: order.cancelReason || order.failureCode || order.status,
      },
      { correlationId: event.correlationId, messageId: event.messageId },
    );
  }

  async function completeCancellation(order, context, event) {
    const action = order.cancelReason ? 'reservation.cancel' : 'reservation.release';
    await deps.command(
      'reservations',
      action,
      {
        orderId: order.orderId,
        reservationId: order.reservationId,
        reason: order.cancelReason || order.failureCode,
      },
      context,
    );
    await transition(order.orderId, order.status, 'CANCELLED', 'COMPENSATED', {
      context,
      handledEvent: event,
    });
    await notify(order.orderId, context);
  }

  return async function handle(event) {
    if (
      ['payment.refund.failed', 'payment.charge.failed'].includes(event.messageType) &&
      event.payload.error
    ) {
      const expected =
        event.messageType === 'payment.refund.failed' ? 'REFUND_PENDING' : 'PAYMENT_PENDING';
      await pool.query(
        `UPDATE orders SET saga_status = 'MANUAL_INTERVENTION', current_step = 'manual_intervention',
         last_error = $2, updated_at = now() WHERE order_id = $1 AND status = $3`,
        [event.aggregateId, event.payload.error.code, expected],
      );
      return;
    }

    if (!['payment.succeeded', 'payment.failed', 'payment.refunded'].includes(event.messageType)) {
      return;
    }

    validatePaymentEvent(event.messageType, event.payload);
    const { orderId, paymentId } = event.payload;

    const exists = await pool.query(
      `SELECT 1 FROM orders WHERE order_id=$1 AND NOT EXISTS
      (SELECT 1 FROM message_inbox WHERE message_id=$2)`,
      [orderId, event.messageId],
    );
    if (!exists.rowCount) {
      return;
    }

    let order = await readOrder(pool, orderId);

    if (
      (order.paymentId && order.paymentId !== paymentId) ||
      (event.payload.amountCents !== undefined &&
        event.payload.amountCents !== order.amountCents) ||
      (event.payload.reservationId && event.payload.reservationId !== order.reservationId)
    ) {
      return;
    }

    if (order.status === 'CANCELLED' && event.messageType === 'payment.succeeded') {
      await refundCancelled(order, event);
      return;
    }

    const context = { correlationId: event.correlationId, messageId: event.messageId };

    if (order.status === 'REFUND_PENDING' && event.messageType === 'payment.refunded') {
      await completeCancellation(order, context, event);
      return;
    }

    if (order.status !== 'PAYMENT_PENDING' && order.status !== 'PAID') {
      return;
    }

    if (order.status === 'PAYMENT_PENDING' && event.messageType === 'payment.failed') {
      await deps.command(
        'reservations',
        'reservation.release',
        { orderId, reservationId: order.reservationId, reason: event.payload.failureCode },
        context,
      );
      await transition(orderId, 'PAYMENT_PENDING', 'CANCELLED', 'COMPENSATED', {
        paymentId,
        failureCode: event.payload.failureCode,
        context,
        handledEvent: event,
      });
      await notify(orderId, context);
      return;
    }

    if (event.messageType !== 'payment.succeeded') {
      return;
    }

    if (order.status === 'PAYMENT_PENDING') {
      order = await transition(orderId, 'PAYMENT_PENDING', 'PAID', 'RUNNING', {
        paymentId,
        context,
      });
    }

    try {
      await deps.command(
        'reservations',
        'reservation.confirm',
        { orderId, reservationId: order.reservationId },
        context,
      );
    } catch (error) {
      if (error.status >= 500) {
        throw error;
      }
      await transition(orderId, 'PAID', 'REFUND_PENDING', 'COMPENSATING', {
        failureCode: error.code,
        command: refundCommand({ ...order, failureCode: error.code }, event),
        context,
        handledEvent: event,
      });
      return;
    }

    await transition(orderId, 'PAID', 'CONFIRMED', 'COMPLETED', { context, handledEvent: event });
    await notify(orderId, context);
  };
}
