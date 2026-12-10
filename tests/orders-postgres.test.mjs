import './support/database-isolation.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { openPostgresOrders } from '../services/orders/postgres.mjs';
import { envelope, uuid } from '../shared/contracts.js';

const env = { ORDERS_DATABASE_URL: process.env.ORDERS_TEST_DATABASE_URL };
const skip = !env.ORDERS_DATABASE_URL;
async function setup(t) {
  const held = new Map();
  const deps = {
    request: async (service, method, path) => ({
      body: service === 'admissions' ? { valid: true } : held.get(path.split('/').at(-1)),
    }),
  };
  let db = await openPostgresOrders(env, 5000, deps);
  t.after(() => db.close());
  const read = async (id) => (await db.handler.handle('GET', ['orders', id])).body;
  async function create() {
    const reservation = {
      reservationId: uuid(),
      username: 'cliente',
      items: [{ sessionId: uuid(), seatIds: [uuid()] }],
      amountCents: 5000,
      status: 'HELD',
      expiresAt: new Date(Date.now() + 600000).toISOString(),
    };
    held.set(reservation.reservationId, reservation);
    const body = {
      reservationId: reservation.reservationId,
      username: reservation.username,
      items: reservation.items,
      paymentMethod: 'SIMULATED',
    };
    const context = { correlationId: uuid(), idempotencyKey: uuid(), admissionToken: 'admitted' };
    const responses = await Promise.all(
      Array.from({ length: 5 }, () => db.handler.handle('POST', ['orders'], body, context)),
    );
    responses.forEach((response) => assert.deepEqual(response, responses[0]));
    assert.equal(responses[0].status, 202);
    await assert.rejects(
      db.handler.handle('POST', ['orders'], { ...body, username: 'outro' }, context),
      { code: 'IDEMPOTENCY_KEY_REUSED' },
    );
    await assert.rejects(
      db.handler.handle('POST', ['orders'], body, { ...context, idempotencyKey: uuid() }),
      { code: 'INVALID_STATE_TRANSITION' },
    );
    return read(responses[0].body.orderId);
  }
  const outbox = async (id, type) =>
    (
      await db.pool.query(
        "SELECT envelope FROM message_outbox WHERE envelope->>'aggregateId' = $1 AND envelope->>'messageType' = $2",
        [id, type],
      )
    ).rows;
  return {
    get db() {
      return db;
    },
    create,
    read,
    outbox,
    async restart() {
      await db.close();
      db = await openPostgresOrders(env, 5000, deps);
    },
  };
}
function eventFor(order, type, extra = {}) {
  return envelope(
    type,
    type.startsWith('payment') ? 'payments-service' : 'reservations-service',
    order.orderId,
    {
      orderId: order.orderId,
      reservationId: order.reservationId,
      ...extra,
    },
    { correlationId: order.correlationId },
  );
}
function approved(order) {
  return eventFor(order, 'payment.succeeded', {
    paymentId: uuid(),
    amountCents: order.amountCents,
    paidAt: new Date().toISOString(),
  });
}

test(
  'SAGA transacional confirma somente depois de Reservas, tolera duplicatas e reinício e cancela após estorno',
  { skip },
  async (t) => {
    const app = await setup(t);
    let order = await app.create();
    assert.equal(order.status, 'PAYMENT_PENDING');
    assert.equal(order.sagaId, order.orderId);
    assert.equal((await app.outbox(order.orderId, 'payment.charge')).length, 1);
    const payment = approved(order);
    await Promise.all([app.db.consume(payment), app.db.consume(payment)]);
    order = await app.read(order.orderId);
    assert.equal(order.status, 'PAID');
    assert.equal((await app.outbox(order.orderId, 'reservation.confirm')).length, 1);
    await app.restart();
    await app.db.consume(payment);
    assert.equal((await app.outbox(order.orderId, 'reservation.confirm')).length, 1);
    const confirmation = eventFor(order, 'reservation.confirmed', {
      confirmedAt: new Date().toISOString(),
    });
    await Promise.all([app.db.consume(confirmation), app.db.consume(confirmation)]);
    order = await app.read(order.orderId);
    assert.equal(order.status, 'CONFIRMED');
    assert.equal((await app.outbox(order.orderId, 'order.confirmed')).length, 1);
    const context = { idempotencyKey: uuid(), correlationId: uuid() };
    const cancel = () =>
      app.db.handler.handle(
        'POST',
        ['orders', order.orderId, 'cancel'],
        { reason: 'CUSTOMER_REQUEST' },
        context,
      );
    const first = await cancel();
    assert.deepEqual(await cancel(), first);
    assert.equal((await app.outbox(order.orderId, 'payment.refund')).length, 1);
    const refund = eventFor(order, 'payment.refunded', {
      paymentId: order.paymentId,
      refundId: uuid(),
      amountCents: order.amountCents,
      refundedAt: new Date().toISOString(),
    });
    await app.db.consume(refund);
    assert.equal((await app.read(order.orderId)).status, 'REFUND_PENDING');
    assert.equal((await app.outbox(order.orderId, 'reservation.cancel')).length, 1);
    await app.db.consume(
      eventFor(order, 'reservation.cancelled', { cancelledAt: new Date().toISOString() }),
    );
    assert.equal((await app.read(order.orderId)).status, 'CANCELLED');
    assert.equal((await app.outbox(order.orderId, 'order.cancelled')).length, 1);
  },
);

test(
  'pagamento recusado só cancela após liberação, e pagamento tardio é estornado',
  { skip },
  async (t) => {
    const app = await setup(t);
    const order = await app.create();
    const paymentId = uuid();
    await app.db.consume(
      eventFor(order, 'payment.failed', {
        paymentId,
        failureCode: 'PAYMENT_DECLINED',
        failedAt: new Date().toISOString(),
      }),
    );
    assert.equal((await app.read(order.orderId)).status, 'PAYMENT_PENDING');
    await app.db.consume(eventFor(order, 'reservation.released'));
    assert.equal((await app.read(order.orderId)).status, 'CANCELLED');
    await app.db.consume(
      eventFor(order, 'payment.succeeded', {
        paymentId,
        amountCents: order.amountCents,
        paidAt: new Date().toISOString(),
      }),
    );
    assert.equal((await app.read(order.orderId)).status, 'CANCELLED');
    assert.equal((await app.outbox(order.orderId, 'payment.refund')).length, 1);
  },
);

test(
  'falha definitiva de confirmação gera estorno; erros transitórios preservam intervenção e dados incompatíveis são rejeitados',
  { skip },
  async (t) => {
    const app = await setup(t);
    const order = await app.create();
    const payment = approved(order);
    await assert.rejects(
      app.db.consume({ ...payment, payload: { ...payment.payload, amountCents: 1 } }),
      { code: 'VALIDATION_ERROR' },
    );
    await app.db.consume(payment);
    await app.db.consume(
      eventFor(order, 'reservation.confirm.failed', {
        error: { status: 410, code: 'RESERVATION_EXPIRED' },
      }),
    );
    assert.equal((await app.read(order.orderId)).status, 'REFUND_PENDING');
    assert.equal((await app.outbox(order.orderId, 'payment.refund')).length, 1);
    await app.db.consume(
      eventFor(order, 'payment.refund.failed', {
        error: { status: 503, code: 'DEPENDENCY_UNAVAILABLE' },
      }),
    );
    assert.equal((await app.read(order.orderId)).sagaStatus, 'MANUAL_INTERVENTION');
  },
);
