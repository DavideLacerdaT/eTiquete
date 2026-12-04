import { envelope, fail } from '../../shared/contracts.js';
import { enqueue } from '../shared/messages.mjs';
import { transaction } from '../shared/pg.mjs';
import { createPaymentResultHandler } from './payment-results.mjs';
import { readOrder } from './repository.mjs';
import { createTransition, markManual } from './transitions.mjs';

// Cada passo da SAGA é um comando com nome e `execute(run)`. O `run` carrega o que os passos
// compartilham (pedido, pagamento e contexto da requisição). Um passo devolve STOP para
// encerrar a sequência sem erro, depois de tratar sozinho o desvio.
const STOP = Symbol('stop');

async function runSteps(steps, run) {
  for (const step of steps) {
    if ((await step.execute(run)) === STOP) {
      return STOP;
    }
  }

  return undefined;
}

export function createSaga({ pool, deps, publishOrderEvents, notifyByEvent }) {
  const transition = createTransition(pool, publishOrderEvents);

  const readById = (orderId) => readOrder(pool, orderId);

  const send = (service, type, payload, run) => deps.command(service, type, payload, run.context);

  async function notify(orderId, context) {
    if (notifyByEvent) {
      return;
    }

    const order = await readById(orderId);

    let template = 'ORDER_CANCELLED';

    if (order.status === 'CONFIRMED') {
      template = 'ORDER_CONFIRMED';
    }

    try {
      await deps.command(
        'notifications',
        'notification.send',
        {
          orderId: order.orderId,
          username: order.username,
          template,
          data: { amountCents: order.amountCents },
        },
        context,
      );
    } catch (error) {
      await pool.query(
        `UPDATE orders SET notification_error = $2, updated_at = now() WHERE order_id = $1`,
        [orderId, error.code || 'DELIVERY_FAILED'],
      );
    }
  }

  const notifyStep = {
    name: 'notify',
    execute: (run) => notify(run.orderId, run.context),
  };

  // Compensação: estorna o pagamento (se houve), libera a reserva e cancela o pedido.
  const compensationSteps = [
    {
      name: 'read-order',
      execute: async (run) => {
        run.current = await readById(run.orderId);
      },
    },
    {
      name: 'refund-payment',
      execute: async (run) => {
        if (run.payment?.status !== 'SUCCEEDED') {
          return;
        }

        await transition(run.orderId, 'PAID', 'REFUND_PENDING', 'COMPENSATING');

        await send(
          'payments',
          'payment.refund',
          {
            orderId: run.orderId,
            paymentId: run.payment.paymentId,
            reason: 'RESERVATION_EXPIRED',
          },
          run,
        );
      },
    },
    {
      name: 'release-reservation',
      execute: (run) =>
        send(
          'reservations',
          'reservation.release',
          {
            orderId: run.orderId,
            reservationId: run.current.reservationId,
            reason: run.current.failureCode || null,
          },
          run,
        ),
    },
    {
      name: 'cancel-order',
      execute: async (run) => {
        const latest = await readById(run.orderId);

        await transition(run.orderId, latest.status, 'CANCELLED', 'COMPENSATED');
      },
    },
    notifyStep,
  ];

  async function compensate(orderId, context, payment) {
    try {
      await runSteps(compensationSteps, { orderId, context, payment });
    } catch (error) {
      await markManual(pool, orderId, error.code || 'DEPENDENCY_UNAVAILABLE');
    }
  }

  // Compra: reserva validada, cobrança, confirmação da reserva e do pedido.
  const purchaseSteps = [
    {
      name: 'reserve',
      execute: (run) => transition(run.orderId, 'PENDING', 'RESERVED', 'RUNNING'),
    },
    {
      name: 'start-payment',
      execute: async (run) => {
        await transition(run.orderId, 'RESERVED', 'PAYMENT_PENDING', 'RUNNING');

        run.order = await readById(run.orderId);
      },
    },
    {
      name: 'charge',
      execute: async (run) => {
        run.payment = await send(
          'payments',
          'payment.charge',
          {
            orderId: run.orderId,
            reservationId: run.order.reservationId,
            amountCents: run.order.amountCents,
            currency: 'BRL',
            method: 'SIMULATED',
          },
          run,
        );

        const failureCode =
          run.payment.status === 'SUCCEEDED' ? null : run.payment.failureCode || 'PAYMENT_DECLINED';

        const stored = await pool.query(
          `UPDATE orders
           SET payment_id = $2, failure_code = COALESCE($3, failure_code), updated_at = now()
           WHERE order_id = $1 AND status = 'PAYMENT_PENDING'
           RETURNING order_id`,
          [run.orderId, run.payment.paymentId, failureCode],
        );

        if (!stored.rowCount) {
          fail(409, 'INVALID_STATE_TRANSITION', 'A transição do pedido não é permitida.');
        }

        if (run.payment.status !== 'SUCCEEDED') {
          await compensate(run.orderId, run.context, run.payment);

          return STOP;
        }

        return undefined;
      },
    },
    {
      name: 'mark-paid',
      execute: (run) => transition(run.orderId, 'PAYMENT_PENDING', 'PAID', 'RUNNING'),
    },
    {
      name: 'confirm-reservation',
      execute: (run) =>
        send(
          'reservations',
          'reservation.confirm',
          { orderId: run.orderId, reservationId: run.order.reservationId },
          run,
        ),
    },
    {
      name: 'confirm-order',
      execute: (run) => transition(run.orderId, 'PAID', 'CONFIRMED', 'COMPLETED'),
    },
    notifyStep,
  ];

  async function lockOrder(orderId) {
    const client = await pool.connect();

    try {
      await client.query('SELECT pg_advisory_lock(hashtext($1::text))', [`saga:${orderId}`]);
    } catch (error) {
      client.release();

      throw error;
    }

    return async () => {
      try {
        await client.query('SELECT pg_advisory_unlock(hashtext($1::text))', [`saga:${orderId}`]);
      } finally {
        client.release();
      }
    };
  }

  // A compra inteira fica sob a mesma trava da retomada, para uma reabertura não cobrar de novo.
  async function executePurchase(orderId, context, fromName) {
    const start = purchaseSteps.findIndex((step) => step.name === fromName);
    const run = { orderId, context, order: await readById(orderId) };

    try {
      await runSteps(purchaseSteps.slice(start), run);
    } catch (error) {
      if (error.code === 'INVALID_STATE_TRANSITION') {
        return;
      }

      if (!run.payment && error.status >= 500) {
        await markManual(pool, orderId, error.code || 'DEPENDENCY_UNAVAILABLE');

        return;
      }

      await pool.query(
        `UPDATE orders
         SET failure_code = COALESCE(failure_code, $2), updated_at = now()
         WHERE order_id = $1`,
        [orderId, error.code || 'DEPENDENCY_UNAVAILABLE'],
      );

      await compensate(orderId, context, run.payment);
    }
  }

  async function runSaga(orderId, context, held) {
    const unlock = held || (await lockOrder(orderId));

    try {
      const current = await readById(orderId);

      if (current.status !== 'PENDING' || current.sagaStatus !== 'RUNNING') {
        return;
      }

      await executePurchase(orderId, context, 'reserve');
    } finally {
      await unlock();
    }
  }

  async function outboxHas(messageType, orderId) {
    try {
      const found = await pool.query(
        `SELECT 1 FROM message_outbox
         WHERE envelope->>'messageType' = $1 AND envelope->>'aggregateId' = $2
         LIMIT 1`,
        [messageType, orderId],
      );

      return found.rowCount > 0;
    } catch (error) {
      if (error.code === '42P01') {
        return false;
      }

      throw error;
    }
  }

  function refundEnvelope(order, reason, context) {
    return envelope(
      'payment.refund',
      'orders-service',
      order.orderId,
      {
        orderId: order.orderId,
        paymentId: order.paymentId,
        reason,
      },
      context,
    );
  }

  // Confirmação recusada: um estorno e REFUND_PENDING. Não libera a reserva antes do resultado.
  async function refundOnce(order, failureCode, context) {
    if (await outboxHas('payment.refund', order.orderId)) {
      return;
    }

    if (publishOrderEvents) {
      await transition(order.orderId, 'PAID', 'REFUND_PENDING', 'COMPENSATING', {
        failureCode,
        command: refundEnvelope(order, failureCode, context),
        context,
      });

      return;
    }

    await transition(order.orderId, 'PAID', 'REFUND_PENDING', 'COMPENSATING', {
      failureCode,
      context,
    });

    await send(
      'payments',
      'payment.refund',
      { orderId: order.orderId, paymentId: order.paymentId, reason: failureCode },
      { context },
    );
  }

  async function resumePaid(order, context) {
    const reservation = (
      await deps.request(
        'reservations',
        'GET',
        `/reservations/${order.reservationId}`,
        undefined,
        context,
      )
    ).body;

    if (reservation.status === 'HELD') {
      try {
        await send(
          'reservations',
          'reservation.confirm',
          { orderId: order.orderId, reservationId: order.reservationId },
          { context },
        );
      } catch (error) {
        if (error.status >= 500) {
          await markManual(pool, order.orderId, error.code || 'DEPENDENCY_UNAVAILABLE');

          return;
        }

        await refundOnce(order, error.code || 'RESERVATION_EXPIRED', context);

        return;
      }
    } else if (reservation.status !== 'CONFIRMED') {
      await refundOnce(order, 'RESERVATION_EXPIRED', context);

      return;
    }

    try {
      await transition(order.orderId, 'PAID', 'CONFIRMED', 'COMPLETED', { context });
    } catch (error) {
      if (error.code === 'INVALID_STATE_TRANSITION') {
        return;
      }

      throw error;
    }

    await notify(order.orderId, context);
  }

  async function resumePayment(order, context) {
    if (order.paymentId) {
      if (order.failureCode) {
        await compensate(order.orderId, context, {
          status: 'FAILED',
          paymentId: order.paymentId,
        });

        return;
      }

      await executePurchase(order.orderId, context, 'mark-paid');

      return;
    }

    if (await outboxHas('payment.charge', order.orderId)) {
      return;
    }

    await executePurchase(order.orderId, context, 'charge');
  }

  async function resumeRefund(order, context) {
    if (!publishOrderEvents || (await outboxHas('payment.refund', order.orderId))) {
      return;
    }

    const command = refundEnvelope(
      order,
      order.cancelReason || order.failureCode || 'COMPENSATION',
      context,
    );

    await transaction(pool, (client) => enqueue(client, 'etiquete.payments.commands', command));
  }

  async function resume(orderId) {
    const unlock = await lockOrder(orderId);

    try {
      const order = await readById(orderId);

      if (!['RUNNING', 'COMPENSATING'].includes(order.sagaStatus)) {
        return;
      }

      const context = { correlationId: order.correlationId };

      if (order.status === 'PENDING') {
        await executePurchase(orderId, context, 'reserve');

        return;
      }

      if (order.status === 'RESERVED') {
        await executePurchase(orderId, context, 'start-payment');

        return;
      }

      if (order.status === 'PAYMENT_PENDING') {
        await resumePayment(order, context);

        return;
      }

      if (order.status === 'PAID') {
        await resumePaid(order, context);

        return;
      }

      if (order.status === 'REFUND_PENDING') {
        await resumeRefund(order, context);
      }
    } finally {
      await unlock();
    }
  }

  // Pedidos interrompidos voltam do passo gravado. Intervenção manual fica parada.
  async function recover() {
    const { rows } = await pool.query(
      `SELECT order_id FROM orders
       WHERE saga_status IN ('RUNNING', 'COMPENSATING')
         AND status NOT IN ('CONFIRMED', 'CANCELLED', 'FAILED')
       ORDER BY created_at, order_id`,
    );

    for (const row of rows) {
      try {
        await resume(row.order_id);
      } catch (error) {
        await markManual(pool, row.order_id, error.code || 'DEPENDENCY_UNAVAILABLE');
      }
    }
  }

  // Cancelamento pedido pelo cliente: estorno, cancelamento dos ingressos e do pedido.
  const cancellationSteps = [
    {
      name: 'read-order',
      execute: async (run) => {
        run.order = await readById(run.orderId);
      },
    },
    {
      name: 'refund-payment',
      execute: (run) =>
        send(
          'payments',
          'payment.refund',
          { orderId: run.orderId, paymentId: run.order.paymentId, reason: run.reason },
          run,
        ),
    },
    {
      name: 'cancel-reservation',
      execute: (run) =>
        send(
          'reservations',
          'reservation.cancel',
          { orderId: run.orderId, reservationId: run.order.reservationId, reason: run.reason },
          run,
        ),
    },
    {
      name: 'cancel-order',
      execute: (run) => transition(run.orderId, 'REFUND_PENDING', 'CANCELLED', 'COMPENSATED'),
    },
    notifyStep,
  ];

  async function runCancellation(orderId, context, reason) {
    const unlock = await lockOrder(orderId);

    try {
      const current = await readById(orderId);

      if (current.status !== 'REFUND_PENDING' || current.sagaStatus !== 'COMPENSATING') {
        return;
      }

      await runSteps(cancellationSteps, { orderId, context, reason });
    } catch (error) {
      await markManual(pool, orderId, error.code || 'DEPENDENCY_UNAVAILABLE');
    } finally {
      await unlock();
    }
  }

  return {
    hold: lockOrder,
    runSaga,
    runCancellation,
    recover,
    handlePaymentResult: createPaymentResultHandler({ pool, deps, transition, notify }),
  };
}
