import { fail } from '../../shared/contracts.js';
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

  async function runSaga(orderId, context) {
    const run = { orderId, context };

    try {
      await runSteps(purchaseSteps, run);
    } catch (error) {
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
    try {
      await runSteps(cancellationSteps, { orderId, context, reason });
    } catch (error) {
      await markManual(pool, orderId, error.code || 'DEPENDENCY_UNAVAILABLE');
    }
  }

  return {
    runSaga,
    runCancellation,
    handlePaymentResult: createPaymentResultHandler({ pool, deps, transition, notify }),
  };
}
