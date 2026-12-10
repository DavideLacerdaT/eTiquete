import { envelope, requireValue } from '../../shared/contracts.js';
import { validatePaymentEvent } from '../../shared/payment-contract.js';
import { enqueue } from '../shared/messages.mjs';
import { transaction } from '../shared/pg.mjs';
import { readOrder } from './repository.mjs';
import { applyTransition } from './transitions.mjs';

// Inbox + alteração do pedido + próximo comando pertencem à mesma transação.
// Não há RPC Kafka nem Promises em memória aguardando confirmação de outro serviço.
export function createSaga({ pool }) {
  return async function consume(event) {
    const type = event.messageType;
    if (!/^(payment|reservation)\./.test(type) || !event.payload.orderId) {
      return;
    }
    return transaction(pool, async (client) => {
      const order = await readOrder(client, event.aggregateId, true);
      const previous = await client.query(
        'SELECT envelope FROM message_inbox WHERE message_id = $1',
        [event.messageId],
      );
      if (
        previous.rows.length &&
        !(event.reprocessCount > (previous.rows[0].envelope.reprocessCount || 0))
      ) {
        return;
      }
      requireValue(event.payload.orderId === order.orderId, 'Pedido incompatível com o agregado.');
      if (event.payload.reservationId) {
        requireValue(
          event.payload.reservationId === order.reservationId,
          'Reserva incompatível com o pedido.',
        );
      }
      if (event.payload.paymentId && order.paymentId) {
        requireValue(
          event.payload.paymentId === order.paymentId,
          'Pagamento incompatível com o pedido.',
        );
      }
      if (event.payload.amountCents !== undefined) {
        requireValue(
          event.payload.amountCents === order.amountCents,
          'Valor incompatível com o pedido.',
        );
      }
      const context = { correlationId: event.correlationId, messageId: event.messageId };
      const command = (service, messageType, payload) =>
        enqueue(
          client,
          'etiquete.' + service + '.commands',
          envelope(
            messageType,
            'orders-service',
            order.orderId,
            { orderId: order.orderId, ...payload },
            context,
          ),
        );
      const reservationCommand = (action) =>
        command('reservations', action, {
          reservationId: order.reservationId,
          reason: order.cancelReason || order.failureCode || event.payload.failureCode || null,
        });
      const transition = (status, sagaStatus, extra = {}) =>
        applyTransition(
          client,
          order.orderId,
          order.status,
          status,
          sagaStatus,
          { ...extra, context },
          true,
        );
      const markManual = (code) =>
        client.query(
          "UPDATE orders SET saga_status = 'MANUAL_INTERVENTION', current_step = 'manual_intervention', last_error = $2, updated_at = now() WHERE order_id = $1 AND status NOT IN ('CONFIRMED','CANCELLED')",
          [order.orderId, code],
        );

      if (['payment.succeeded', 'payment.failed', 'payment.refunded'].includes(type)) {
        validatePaymentEvent(type, event.payload);
      }
      if (type === 'payment.succeeded' && order.status === 'PAYMENT_PENDING') {
        await transition('PAID', 'RUNNING', { paymentId: event.payload.paymentId });
        await reservationCommand('reservation.confirm');
      } else if (type === 'payment.succeeded' && order.status === 'CANCELLED') {
        await command('payments', 'payment.refund', {
          paymentId: event.payload.paymentId,
          reason: 'LATE_PAYMENT',
        });
      } else if (type === 'payment.failed' && order.status === 'PAYMENT_PENDING') {
        await client.query(
          "UPDATE orders SET payment_id = $2, failure_code = $3, saga_status = 'COMPENSATING', current_step = 'compensating', updated_at = now() WHERE order_id = $1",
          [order.orderId, event.payload.paymentId, event.payload.failureCode],
        );
        await reservationCommand('reservation.release');
      } else if (type === 'reservation.confirmed' && order.status === 'PAID') {
        await transition('CONFIRMED', 'COMPLETED');
      } else if (
        type === 'reservation.confirm.failed' &&
        order.status === 'PAID' &&
        event.payload.error?.status < 500
      ) {
        await transition('REFUND_PENDING', 'COMPENSATING', {
          failureCode: event.payload.error.code,
        });
        await command('payments', 'payment.refund', {
          paymentId: order.paymentId,
          reason: event.payload.error.code,
        });
      } else if (type === 'payment.refunded' && order.status === 'REFUND_PENDING') {
        await reservationCommand(order.cancelReason ? 'reservation.cancel' : 'reservation.release');
      } else if (
        ['reservation.released', 'reservation.expired', 'reservation.cancelled'].includes(type) &&
        (order.status === 'REFUND_PENDING' ||
          (order.status === 'PAYMENT_PENDING' && order.failureCode))
      ) {
        await transition('CANCELLED', 'COMPENSATED');
      } else if (type.endsWith('.failed') && event.payload.error) {
        await markManual(event.payload.error.code);
      }
      await client.query(
        'INSERT INTO message_inbox (message_id, envelope) VALUES ($1,$2) ON CONFLICT (message_id) DO UPDATE SET envelope = EXCLUDED.envelope, processed_at = now()',
        [event.messageId, event],
      );
    });
  };
}
