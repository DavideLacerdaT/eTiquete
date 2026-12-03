import assert from 'node:assert/strict';
import test from 'node:test';
import { envelope, uuid } from '../shared/contracts.js';
import { validEnvelope } from '../services/shared/domain-kafka.mjs';
import { openPostgresOrders } from '../services/orders/postgres.mjs';
import { openPostgresPayments } from '../services/payments/postgres.mjs';
import { openPostgresNotifications } from '../services/notifications/postgres.mjs';
import { notificationContent } from '../shared/notification-contract.js';
import { validateCharge, validatePaymentEvent } from '../shared/payment-contract.js';

const context = () => ({ correlationId: uuid(), idempotencyKey: uuid() });
const charge = () => ({
  orderId: uuid(),
  reservationId: uuid(),
  amountCents: 12000,
  currency: 'BRL',
  method: 'SIMULATED',
});

test('contratos de cobrança, confirmação e reprocessamento auditado', () => {
  const body = charge();
  validateCharge(body);
  for (const change of [
    { amountCents: 0 },
    { amountCents: 0.5 },
    { method: 'PIX' },
    { currency: 'USD' },
    { orderId: 'x' },
  ]) {
    assert.throws(() => validateCharge({ ...body, ...change }), { code: 'VALIDATION_ERROR' });
  }

  const event = envelope('payment.charge', 'orders-service', body.orderId, body);
  assert.ok(validEnvelope(event));
  assert.equal(validEnvelope({ ...event, occurredAt: '2026-11-19' }), false);
  assert.throws(
    () =>
      validatePaymentEvent('payment.refunded', {
        orderId: body.orderId,
        paymentId: uuid(),
        amountCents: 12000,
      }),
    { code: 'VALIDATION_ERROR' },
  );
  assert.equal(validEnvelope({ ...event, reprocessCount: 1 }), false);
  assert.ok(
    validEnvelope({
      ...event,
      reprocessCount: 1,
      reprocessedAt: new Date().toISOString(),
      reprocessedBy: 'operador',
    }),
  );
  assert.throws(
    () =>
      notificationContent({ orderId: body.orderId, username: 'marina', template: 'inexistente' }),
    { code: 'VALIDATION_ERROR' },
  );
});

test(
  'PostgreSQL preserva a resposta 202, serializa cobrança/estorno e deduplica a reentrega após reinício',
  { skip: !process.env.PAYMENTS_TEST_DATABASE_URL },
  async (t) => {
    const env = {
      PAYMENTS_DATABASE_URL: process.env.PAYMENTS_TEST_DATABASE_URL,
      MESSAGING_MODE: 'kafka',
    };
    let db = await openPostgresPayments(env, 5000);
    t.after(() => db.close());
    const body = charge();
    const ctx = context();
    const post = (data, key) => db.handler.handle('POST', ['payments'], data, key);
    const [first, exact, concurrent] = await Promise.all([
      post(body, ctx),
      post(body, ctx),
      post(body, context()),
    ]);
    assert.equal(first.status, 202);
    assert.equal(first.body.status, 'PENDING');
    assert.deepEqual(exact, first);
    assert.deepEqual(concurrent, first);
    await assert.rejects(post({ ...body, amountCents: 1 }, ctx), {
      code: 'IDEMPOTENCY_KEY_REUSED',
    });
    await assert.rejects(post({ ...body, amountCents: 1 }, context()), {
      code: 'IDEMPOTENCY_KEY_REUSED',
    });
    await assert.rejects(post(body, {}), { code: 'VALIDATION_ERROR' });

    const paymentId = first.body.paymentId;
    const read = async () => (await db.handler.handle('GET', ['payments', paymentId])).body;
    const queued = await db.pool.query(
      "SELECT envelope, published_at FROM message_outbox WHERE topic = 'etiquete.payments.commands' AND envelope->>'aggregateId' = $1",
      [body.orderId],
    );
    assert.equal(queued.rowCount, 1);
    assert.equal(queued.rows[0].published_at, null);
    const message = queued.rows[0].envelope;
    const pending = await db.pool.query(
      'SELECT amount_cents, currency, method, status FROM payments WHERE order_id = $1',
      [body.orderId],
    );
    assert.equal(pending.rowCount, 1);
    assert.equal(pending.rows[0].status, 'PENDING');
    assert.equal(Number(pending.rows[0].amount_cents), body.amountCents);
    assert.equal(pending.rows[0].currency, 'BRL');
    assert.equal(pending.rows[0].method, 'SIMULATED');
    await db.close();
    db = await openPostgresPayments(env, 5000);
    await Promise.all([db.consume(message, {}), db.consume(message, {})]);
    assert.equal((await read()).status, 'SUCCEEDED');
    assert.deepEqual(await post(body, ctx), first);
    const events = await db.pool.query(
      `SELECT e.envelope,
              e.xmin::text AS event_xmin,
              p.xmin::text AS payment_xmin,
              p.status,
              p.paid_at,
              p.failure_code,
              p.failed_at,
              p.amount_cents,
              p.currency,
              p.method,
              i.xmin::text AS inbox_xmin
       FROM message_outbox e
       JOIN payments p ON p.order_id = $2::uuid
       JOIN message_inbox i ON i.message_id = $1::uuid
       WHERE e.envelope->>'causationId' = $1::text
         AND e.envelope->>'messageType' = 'payment.succeeded'`,
      [message.messageId, body.orderId],
    );
    assert.equal(events.rowCount, 1);
    assert.equal(events.rows[0].envelope.messageType, 'payment.succeeded');
    assert.equal(events.rows[0].envelope.correlationId, ctx.correlationId);
    assert.equal(events.rows[0].status, 'SUCCEEDED');
    assert.ok(events.rows[0].paid_at);
    assert.equal(events.rows[0].failure_code, null);
    assert.equal(events.rows[0].failed_at, null);
    assert.equal(Number(events.rows[0].amount_cents), body.amountCents);
    assert.equal(events.rows[0].currency, 'BRL');
    assert.equal(events.rows[0].method, 'SIMULATED');
    assert.equal(events.rows[0].envelope.payload.amountCents, body.amountCents);
    assert.equal(events.rows[0].envelope.payload.currency, 'BRL');
    assert.equal(events.rows[0].envelope.payload.method, 'SIMULATED');
    assert.equal(events.rows[0].payment_xmin, events.rows[0].event_xmin);
    assert.equal(events.rows[0].inbox_xmin, events.rows[0].event_xmin);
    assert.equal(
      (await db.pool.query('SELECT payment_id FROM payments WHERE order_id = $1', [body.orderId]))
        .rowCount,
      1,
    );

    const refundBody = { paymentId, orderId: body.orderId, reason: 'CUSTOMER_REQUEST' };
    const refund = envelope('payment.refund', 'orders-service', body.orderId, refundBody);
    const key = context();
    const requestRefund = () =>
      db.handler.handle(
        'POST',
        ['payments', paymentId, 'refund'],
        { reason: 'CUSTOMER_REQUEST' },
        key,
      );
    const accepted = await requestRefund();
    assert.equal(accepted.body.status, 'REFUND_PENDING');
    await db.consume(refund, { scenario: 'refund-failed', lastAttempt: true });
    assert.equal((await read()).status, 'REFUND_PENDING');
    const reprocessed = {
      ...refund,
      reprocessedAt: new Date().toISOString(),
      reprocessCount: 1,
      reprocessedBy: 'operador',
    };
    await Promise.all([
      db.consume(reprocessed, {}),
      db.consume({ ...refund, messageId: uuid() }, {}),
    ]);
    const refunded = await read();
    assert.equal(refunded.status, 'REFUNDED');
    assert.ok(refunded.refundId);
    assert.deepEqual(await requestRefund(), accepted);
    assert.equal(
      (await db.pool.query('SELECT * FROM refunds WHERE payment_id=$1', [paymentId])).rowCount,
      1,
    );
    const refusedBody = charge();
    const refused = envelope('payment.charge', 'orders-service', refusedBody.orderId, refusedBody);
    await db.consume(refused, { scenario: 'payment-declined' });
    await db.consume(refused, { scenario: 'payment-declined' });
    const declinedRows = await db.pool.query('SELECT * FROM payments WHERE order_id=$1', [
      refusedBody.orderId,
    ]);
    assert.equal(declinedRows.rowCount, 1);
    const declined = declinedRows.rows[0];
    assert.equal(declined.status, 'FAILED');
    assert.ok(declined.failed_at);
    assert.equal(declined.failure_code, 'PAYMENT_DECLINED');
    assert.equal(Number(declined.amount_cents), refusedBody.amountCents);
    assert.equal(declined.currency, 'BRL');
    assert.equal(declined.method, 'SIMULATED');
    const failures = await db.pool.query(
      `SELECT envelope FROM message_outbox
       WHERE envelope->>'causationId' = $1 AND envelope->>'messageType' = 'payment.failed'`,
      [refused.messageId],
    );
    assert.equal(failures.rowCount, 1);
    assert.equal(failures.rows[0].envelope.payload.failureCode, 'PAYMENT_DECLINED');
    await assert.rejects(
      db.handler.handle(
        'POST',
        ['payments', declined.payment_id, 'refund'],
        { reason: 'CUSTOMER_REQUEST' },
        context(),
      ),
      { code: 'INVALID_STATE_TRANSITION' },
    );
  },
);

test(
  'PostgreSQL entrega uma confirmação por pedido/modelo, preserva falhas e filtra o destinatário',
  { skip: !process.env.NOTIFICATIONS_TEST_DATABASE_URL },
  async (t) => {
    const orderId = uuid();
    const username = 'cliente-' + uuid();
    const env = { NOTIFICATIONS_DATABASE_URL: process.env.NOTIFICATIONS_TEST_DATABASE_URL };
    const deps = {
      request: async (service, method, path) => {
        assert.deepEqual([service, method, path], ['orders', 'GET', '/orders/' + orderId]);
        return { body: { orderId, username } };
      },
    };
    let db = await openPostgresNotifications(env, 5000, deps);
    t.after(() => db.close());
    const send = envelope('notification.send', 'orders-service', orderId, {
      orderId,
      username,
      template: 'ORDER_CONFIRMED',
      data: {},
    });
    const list = async () =>
      (await db.handler.handle('GET', ['notifications'], {}, {}, new URLSearchParams({ username })))
        .body;
    await db.consume(send, { scenario: 'notification-failed', lastAttempt: true });
    const failed = (await list()).items[0];
    assert.equal(failed.status, 'FAILED');
    assert.equal(failed.sentAt, null);
    await db.close();
    db = await openPostgresNotifications(env, 5000, deps);
    const retried = {
      ...send,
      reprocessedAt: new Date().toISOString(),
      reprocessedBy: 'teste',
      reprocessCount: 1,
    };
    await Promise.all([
      db.consume(retried, {}),
      db.consume(
        envelope('order.confirmed', 'orders-service', orderId, {
          orderId,
          paymentId: uuid(),
          reservationId: uuid(),
          confirmedAt: new Date().toISOString(),
        }),
        {},
      ),
    ]);
    const after = await list();
    assert.equal(after.pagination.totalItems, 1);
    assert.equal(after.items[0].notificationId, failed.notificationId);
    assert.equal(after.items[0].status, 'SENT');
    assert.ok(after.items[0].sentAt);
    const cancel = envelope('order.cancelled', 'orders-service', orderId, {
      orderId,
      reason: 'CUSTOMER_REQUEST',
      cancelledAt: new Date().toISOString(),
    });
    await db.consume(cancel, {});
    assert.equal((await list()).items[0].template, 'ORDER_CANCELLED');
    assert.equal((await list()).pagination.totalItems, 2);
    const outside = await db.handler.handle(
      'GET',
      ['notifications'],
      {},
      {},
      new URLSearchParams({ username, page: '3', limit: '1' }),
    );
    assert.equal(outside.body.pagination.totalItems, 2);
    assert.deepEqual(outside.body.items, []);
    assert.deepEqual(
      (await db.handler.handle('GET', ['notifications', failed.notificationId])).body,
      after.items[0],
    );
    await assert.rejects(db.handler.handle('GET', ['notifications', uuid()]), {
      code: 'RESOURCE_NOT_FOUND',
    });
    await assert.rejects(db.handler.handle('POST', ['notifications']), {
      code: 'RESOURCE_NOT_FOUND',
    });
  },
);

test(
  'aprovação reentregue após cancelamento registra um estorno e preserva o pedido cancelado',
  { skip: !process.env.ORDERS_TEST_DATABASE_URL },
  async (t) => {
    const db = await openPostgresOrders(
      {
        ORDERS_DATABASE_URL: process.env.ORDERS_TEST_DATABASE_URL,
        MESSAGING_MODE: 'kafka',
        PAYMENTS_MODE: 'live',
      },
      5000,
      {},
    );
    t.after(() => db.close());
    const body = charge();
    await db.pool.query(
      `INSERT INTO orders(order_id,saga_id,reservation_id,username,items,amount_cents,status,saga_status,current_step,failure_code)
       VALUES ($1,$1,$2,'marina',$3,$4,'CANCELLED','COMPENSATED','compensated','RESERVATION_EXPIRED')`,
      [
        body.orderId,
        body.reservationId,
        JSON.stringify([{ sessionId: uuid(), seatIds: [uuid()] }]),
        body.amountCents,
      ],
    );
    const event = envelope('payment.succeeded', 'payments-service', body.orderId, {
      ...body,
      paymentId: uuid(),
      paidAt: new Date().toISOString(),
    });
    await Promise.all([db.handlePaymentResult(event), db.handlePaymentResult(event)]);
    const pending = await db.pool.query(
      "SELECT envelope FROM message_outbox WHERE envelope->>'causationId' = $1",
      [event.messageId],
    );
    assert.equal(pending.rowCount, 1);
    assert.equal(pending.rows[0].envelope.messageType, 'payment.refund');
    assert.equal(pending.rows[0].envelope.payload.paymentId, event.payload.paymentId);
    assert.equal(pending.rows[0].envelope.correlationId, event.correlationId);
    const order = (await db.handler.handle('GET', ['orders', body.orderId])).body;
    assert.equal(order.status, 'CANCELLED');
    assert.equal(order.paymentId, event.payload.paymentId);
  },
);
