import { enqueue } from '../shared/messages.mjs';
import { envelope, fail } from '../../shared/contracts.js';
import { transaction } from '../shared/pg.mjs';
import { appendTimeline, readOrder } from './repository.mjs';
import { assertTransition, steps } from './states.mjs';

// Aplica uma transição de status com trava de linha, e registra na linha do tempo.
// O UPDATE só acontece se o pedido ainda estiver no status de origem, então duas
// execuções concorrentes da SAGA nunca avançam o mesmo pedido duas vezes.
export async function applyTransition(
  client,
  orderId,
  from,
  status,
  sagaStatus,
  extra = {},
  publishOrderEvents = false,
) {
  assertTransition(from, status);

  const current = await readOrder(client, orderId, true);

  if (current.status !== from) {
    fail(409, 'INVALID_STATE_TRANSITION', 'A transição do pedido não é permitida.');
  }

  const confirmedAt = status === 'CONFIRMED' ? new Date().toISOString() : null;

  const { rowCount } = await client.query(
    `UPDATE orders
         SET status = $3,
             saga_status = $4,
             current_step = $5,
             failure_code = COALESCE($6, failure_code),
             cancel_reason = COALESCE($7, cancel_reason),
             confirmed_at = COALESCE($8::timestamptz, confirmed_at),
             payment_id = COALESCE($9::uuid, payment_id),
             attempts = attempts + 1,
             updated_at = now()
         WHERE order_id = $1
           AND status = $2
           AND ($3 <> 'CONFIRMED' OR payment_id IS NOT NULL)`,
    [
      orderId,
      from,
      status,
      sagaStatus,
      steps[status],
      extra.failureCode || null,
      extra.cancelReason || null,
      confirmedAt,
      extra.paymentId || null,
    ],
  );

  if (!rowCount) {
    fail(409, 'INVALID_STATE_TRANSITION', 'A transição do pedido não é permitida.');
  }

  await appendTimeline(client, orderId, status, confirmedAt);

  const order = await readOrder(client, orderId);

  if (extra.command) {
    await enqueue(client, 'etiquete.payments.commands', extra.command);
  }

  if (extra.handledEvent) {
    await client.query(
      'INSERT INTO message_inbox (message_id, envelope) VALUES ($1,$2) ON CONFLICT DO NOTHING',
      [extra.handledEvent.messageId, extra.handledEvent],
    );
  }

  if (publishOrderEvents && ['CONFIRMED', 'CANCELLED'].includes(status)) {
    const payload =
      status === 'CONFIRMED'
        ? {
            orderId,
            paymentId: order.paymentId,
            reservationId: order.reservationId,
            confirmedAt,
          }
        : {
            orderId,
            reason: order.cancelReason || order.failureCode,
            cancelledAt: new Date().toISOString(),
          };

    const event = envelope(
      status === 'CONFIRMED' ? 'order.confirmed' : 'order.cancelled',
      'orders-service',
      orderId,
      payload,
      extra.context || { correlationId: order.correlationId },
    );
    await enqueue(client, 'etiquete.orders.events', event);
  }

  return order;
}

export function createTransition(pool, publishOrderEvents = false) {
  return (orderId, from, status, sagaStatus, extra) =>
    transaction(pool, (client) =>
      applyTransition(client, orderId, from, status, sagaStatus, extra, publishOrderEvents),
    );
}

// Sinaliza que a SAGA parou e precisa de atenção humana. Nunca altera pedidos confirmados.
export async function markManual(pool, orderId, code) {
  await pool.query(
    `UPDATE orders
     SET saga_status = 'MANUAL_INTERVENTION',
         current_step = 'manual_intervention',
         last_error = $2,
         attempts = attempts + 1,
         updated_at = now()
     WHERE order_id = $1 AND status <> 'CONFIRMED'`,
    [orderId, code],
  );
}
