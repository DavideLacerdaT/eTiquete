import {
  canonical,
  envelope,
  fail,
  isUuid,
  requireValue,
  uuid,
  validateItems,
} from '../../shared/contracts.js';
import { accepted } from '../../mocks/core.js';
import { transaction } from '../shared/pg.mjs';
import {
  appendTimeline,
  readIdempotency,
  readOrder,
  replay,
  storeIdempotency,
} from './repository.mjs';
import { enqueue } from '../shared/messages.mjs';
import { applyTransition } from './transitions.mjs';
import { assertTransition } from './states.mjs';

function requireIdempotencyKey(context) {
  requireValue(
    typeof context.idempotencyKey === 'string' && context.idempotencyKey.length > 0,
    'Idempotency-Key é obrigatório.',
  );
}

function validateOrderBody(body) {
  validateItems(body.items);

  requireValue(
    isUuid(body.reservationId) &&
      typeof body.username === 'string' &&
      body.username.trim().length >= 2 &&
      body.username.trim().length <= 80 &&
      body.paymentMethod === 'SIMULATED',
    'Revise os dados do pedido.',
  );
}

function assertReservationUsable(reservation, body) {
  if (
    reservation.status === 'EXPIRED' ||
    (reservation.status === 'HELD' && Date.parse(reservation.expiresAt) <= Date.now())
  ) {
    fail(410, 'RESERVATION_EXPIRED', 'A reserva expirou. Selecione os lugares novamente.');
  }

  if (reservation.status !== 'HELD') {
    fail(409, 'INVALID_STATE_TRANSITION', 'A reserva não está ativa.');
  }

  requireValue(
    reservation.username === body.username &&
      canonical(reservation.items) === canonical(body.items),
    'O pedido deve conter os mesmos itens e usuário da reserva.',
  );

  requireValue(
    Number.isInteger(reservation.amountCents) && reservation.amountCents >= 0,
    'Revise os dados do pedido.',
  );
}

// Valida a admissão e a reserva no domínio de Reservas antes de criar o pedido.
async function loadReservation(deps, body, context) {
  if (!context.admissionToken) {
    fail(403, 'ADMISSION_REQUIRED', 'A admissão é obrigatória.');
  }

  await deps.request(
    'admissions',
    'POST',
    '/admissions/validate',
    { token: context.admissionToken },
    context,
  );

  const reservation = (
    await deps.request(
      'reservations',
      'GET',
      `/reservations/${body.reservationId}`,
      undefined,
      context,
    )
  ).body;

  assertReservationUsable(reservation, body);

  return reservation;
}

async function insertOrder(client, { body, context, reservation, fingerprint }) {
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
    `create:${context.idempotencyKey}`,
  ]);

  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
    `reservation:${body.reservationId}`,
  ]);

  const again = replay(
    await readIdempotency(client, 'create', context.idempotencyKey),
    fingerprint,
  );

  if (again) {
    return { response: again, startId: null };
  }

  const existing = await client.query('SELECT order_id FROM orders WHERE reservation_id = $1', [
    body.reservationId,
  ]);

  if (existing.rows.length) {
    fail(409, 'INVALID_STATE_TRANSITION', 'Esta reserva já está vinculada a um pedido.');
  }

  const orderId = uuid();

  await client.query(
    `INSERT INTO orders (
       order_id, saga_id, reservation_id, username, items, amount_cents,
       status, saga_status, current_step, correlation_id
     ) VALUES ($1, $1, $2, $3, $4::jsonb, $5, 'PENDING', 'RUNNING', 'created', $6)`,
    [
      orderId,
      body.reservationId,
      body.username,
      JSON.stringify(body.items),
      reservation.amountCents,
      context.correlationId || null,
    ],
  );

  const createdAt = (await readOrder(client, orderId)).createdAt;

  await appendTimeline(client, orderId, 'PENDING', createdAt);

  const order = await readOrder(client, orderId);

  await storeIdempotency(client, 'create', context.idempotencyKey, fingerprint, order);

  return { response: accepted(order), startId: orderId };
}

// Pedido de cancelamento: só compras confirmadas passam para REFUND_PENDING.
async function requestCancellation(client, { orderId, body, context, operation, fingerprint }) {
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
    `${operation}:${context.idempotencyKey}`,
  ]);

  const again = replay(
    await readIdempotency(client, operation, context.idempotencyKey),
    fingerprint,
  );

  if (again) {
    return { response: again, start: false };
  }

  const order = await readOrder(client, orderId, true);

  if (order.status === 'REFUND_PENDING' || (order.status === 'CANCELLED' && order.cancelReason)) {
    await storeIdempotency(client, operation, context.idempotencyKey, fingerprint, order);

    return { response: accepted(order), start: false };
  }

  if (order.status !== 'CONFIRMED') {
    fail(409, 'INVALID_STATE_TRANSITION', 'Somente compras confirmadas podem ser canceladas.');
  }

  assertTransition(order.status, 'REFUND_PENDING');

  const { rowCount } = await client.query(
    `UPDATE orders
     SET status = 'REFUND_PENDING',
         saga_status = 'COMPENSATING',
         current_step = 'compensating',
         cancel_reason = $2,
         attempts = attempts + 1,
         updated_at = now()
     WHERE order_id = $1 AND status = 'CONFIRMED'`,
    [orderId, body.reason],
  );

  if (!rowCount) {
    fail(409, 'INVALID_STATE_TRANSITION', 'Somente compras confirmadas podem ser canceladas.');
  }

  await appendTimeline(client, orderId, 'REFUND_PENDING');

  const pending = await readOrder(client, orderId);

  await storeIdempotency(client, operation, context.idempotencyKey, fingerprint, pending);

  return { response: accepted(pending), start: true };
}

// Comandos de escrita do serviço de Pedidos. A SAGA começa em segundo plano (`tasks`)
// depois que a transação do pedido foi confirmada.
export function createCommands({ pool, deps, saga, tasks, paymentsByEvent }) {
  async function createOrder(body, context) {
    requireIdempotencyKey(context);

    const fingerprint = canonical(body);

    const repeated = replay(
      await readIdempotency(pool, 'create', context.idempotencyKey),
      fingerprint,
    );

    if (repeated) {
      return repeated;
    }

    validateOrderBody(body);

    const reservation = await loadReservation(deps, body, context);

    let created;

    try {
      created = await transaction(pool, async (client) => {
        const outcome = await insertOrder(client, { body, context, reservation, fingerprint });
        if (outcome.startId && paymentsByEvent) {
          const order = outcome.response.body;
          const created = envelope(
            'order.created',
            'orders-service',
            order.orderId,
            {
              orderId: order.orderId,
              username: order.username,
              items: order.items,
              amountCents: order.amountCents,
            },
            context,
          );
          await enqueue(client, 'etiquete.orders.events', created);
          await applyTransition(client, order.orderId, 'PENDING', 'RESERVED', 'RUNNING');
          const command = envelope(
            'payment.charge',
            'orders-service',
            order.orderId,
            {
              orderId: order.orderId,
              reservationId: order.reservationId,
              amountCents: order.amountCents,
              currency: 'BRL',
              method: 'SIMULATED',
            },
            { ...context, messageId: created.messageId },
          );
          await applyTransition(client, order.orderId, 'RESERVED', 'PAYMENT_PENDING', 'RUNNING', {
            command,
          });
        }
        return outcome;
      });
    } catch (error) {
      if (error?.code === '23505' && error.constraint === 'orders_reservation_unique') {
        fail(409, 'INVALID_STATE_TRANSITION', 'Esta reserva já está vinculada a um pedido.');
      }

      throw error;
    }

    if (created.startId && !paymentsByEvent) {
      const held = await saga.hold(created.startId);

      tasks.run(() => saga.runSaga(created.startId, context, held));
    }

    return created.response;
  }

  async function cancelOrder(orderId, body, context) {
    requireValue(isUuid(orderId), 'orderId deve ser UUID.');

    requireIdempotencyKey(context);

    requireValue(body.reason === 'CUSTOMER_REQUEST', 'Informe o motivo CUSTOMER_REQUEST.');

    const operation = `cancel:${orderId}`;

    const fingerprint = canonical(body);

    const repeated = replay(
      await readIdempotency(pool, operation, context.idempotencyKey),
      fingerprint,
    );

    if (repeated) {
      return repeated;
    }

    const outcome = await transaction(pool, async (client) => {
      const result = await requestCancellation(client, {
        orderId,
        body,
        context,
        operation,
        fingerprint,
      });
      if (result.start && paymentsByEvent) {
        const command = envelope(
          'payment.refund',
          'orders-service',
          orderId,
          { orderId, paymentId: result.response.body.paymentId, reason: body.reason },
          context,
        );
        await enqueue(client, 'etiquete.payments.commands', command);
      }
      return result;
    });

    if (outcome.start && !paymentsByEvent) {
      tasks.run(() => saga.runCancellation(orderId, context, body.reason));
    }

    return outcome.response;
  }

  return { createOrder, cancelOrder };
}
