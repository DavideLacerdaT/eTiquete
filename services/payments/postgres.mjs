import { setTimeout as sleep } from 'node:timers/promises';
import { envelope, fail, isUuid, notFound, requireValue } from '../../shared/contracts.js';
import { accepted, ok } from '../../mocks/core.js';
import { openDatabase, transaction } from '../shared/pg.mjs';
import { createProcessor, enqueue } from '../shared/messages.mjs';
import { processPayment } from './commands.mjs';
import { idempotent, readPayment, reserveCharge, reserveRefund, seedDemo } from './repository.mjs';

export async function openPostgresPayments(env, timeoutMs) {
  const pool = await openDatabase({
    label: 'Payments',
    database: 'payment',
    connectionString: env.PAYMENTS_DATABASE_URL,
    lockId: 3015,
    timeoutMs,
    schemaUrl: new URL('./schema.sql', import.meta.url),
    messaging: true,
    seed: env.PAYMENTS_SEED_DEMO === 'true' ? seedDemo : null,
  });

  const processMessage = createProcessor(pool, 'payments', processPayment);

  async function consume(message, context) {
    if (context.scenario === 'late-payment' && message.messageType === 'payment.charge') {
      await sleep(5500);
    }

    return processMessage(message, context);
  }

  async function handle(method, parts, body, context) {
    if (parts[0] !== 'payments' || (parts.length > 1 && !isUuid(parts[1]))) {
      return notFound();
    }

    if (method === 'GET' && parts.length === 2) {
      return ok(await readPayment(pool, parts[1]));
    }

    const charge = parts.length === 1;
    const refund = parts.length === 3 && parts[2] === 'refund';

    if (method !== 'POST' || !(charge || refund)) {
      return notFound();
    }

    requireValue(
      typeof context.idempotencyKey === 'string' && context.idempotencyKey.length > 0,
      'Idempotency-Key é obrigatório.',
    );

    if (env.MESSAGING_MODE !== 'kafka') {
      fail(503, 'DEPENDENCY_UNAVAILABLE', 'Configure Kafka para processar o pagamento.');
    }

    const operation = charge ? 'charge' : 'refund:' + parts[1];

    return transaction(pool, (client) =>
      idempotent(client, operation, context.idempotencyKey, body, async () => {
        let payment;
        let command;

        if (charge) {
          const result = await reserveCharge(client, body);
          payment = result.payment;

          if (result.created) {
            command = envelope(
              'payment.charge',
              'payments-service',
              payment.orderId,
              { ...body, orderId: payment.orderId, reservationId: payment.reservationId },
              context,
            );
          }
        } else {
          requireValue(
            typeof body.reason === 'string' && body.reason.trim(),
            'Informe o motivo do estorno.',
          );
          payment = await reserveRefund(client, parts[1]);

          if (payment.status !== 'REFUNDED') {
            command = envelope(
              'payment.refund',
              'payments-service',
              payment.orderId,
              { orderId: payment.orderId, paymentId: payment.paymentId, reason: body.reason },
              context,
            );
          }
        }

        if (command) {
          await enqueue(client, 'etiquete.payments.commands', command);
        }

        return accepted(
          charge ? payment : { paymentId: payment.paymentId, status: payment.status },
        );
      }),
    );
  }

  return {
    pool,
    handler: { handle },
    consume,
    close: () => pool.end(),
    check: () => pool.query('SELECT 1'),
  };
}
