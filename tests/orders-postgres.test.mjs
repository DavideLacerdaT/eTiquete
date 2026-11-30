import assert from 'node:assert/strict';
import test from 'node:test';
import pg from 'pg';
import { openPostgresOrders } from '../services/orders/postgres.mjs';
import { uuid } from '../shared/contracts.js';

test(
  'PostgreSQL persiste pedido, SAGA, idempotência e transições',
  { skip: !process.env.ORDERS_TEST_DATABASE_URL },
  async (t) => {
    const connectionString = process.env.ORDERS_TEST_DATABASE_URL;

    const reservations = new Map();

    const charges = new Map();

    const database = await openPostgresOrders({ ORDERS_DATABASE_URL: connectionString }, 5000, {
      request: async (service, _method, path) => {
        if (service === 'admissions') {
          return { body: { valid: true } };
        }

        const reservationId = path.split('/').at(-1);

        return { body: reservations.get(reservationId) };
      },
      command: async (_service, type, payload) => {
        if (type === 'payment.charge') {
          return charges.get(payload.reservationId);
        }

        return { status: 'SUCCEEDED' };
      },
    });

    t.after(async () => {
      await database.settled();

      await database.close();
    });

    const pool = new pg.Pool({ connectionString, database: 'orders' });

    t.after(() => pool.end());

    function heldReservation(amountCents = 8000) {
      const reservationId = uuid();

      const reservation = {
        reservationId,
        username: 'marina',
        items: [{ sessionId: uuid(), seatIds: [uuid()] }],
        status: 'HELD',
        amountCents,
        expiresAt: new Date(Date.now() + 600000).toISOString(),
      };

      reservations.set(reservationId, reservation);

      return reservation;
    }

    function orderBody(reservation) {
      return {
        reservationId: reservation.reservationId,
        username: reservation.username,
        items: reservation.items,
        paymentMethod: 'SIMULATED',
      };
    }

    const context = () => ({
      idempotencyKey: uuid(),
      admissionToken: 'test-token',
      correlationId: uuid(),
    });

    const reservation = heldReservation();

    const paymentId = uuid();

    charges.set(reservation.reservationId, { paymentId, status: 'SUCCEEDED' });

    const key = context();

    const created = await database.handler.handle('POST', ['orders'], orderBody(reservation), key);

    assert.equal(created.status, 202);

    assert.equal(created.body.sagaId, created.body.orderId);

    assert.equal(created.body.status, 'PENDING');

    assert.equal(created.body.sagaStatus, 'RUNNING');

    assert.equal(created.body.amountCents, 8000);

    const repeated = await database.handler.handle('POST', ['orders'], orderBody(reservation), key);

    assert.equal(repeated.body.orderId, created.body.orderId);

    assert.equal(repeated.body.status, 'PENDING');

    await assert.rejects(
      database.handler.handle(
        'POST',
        ['orders'],
        { ...orderBody(reservation), username: 'outra' },
        key,
      ),
      (error) => error.code === 'IDEMPOTENCY_KEY_REUSED',
    );

    await assert.rejects(
      database.handler.handle('POST', ['orders'], orderBody(reservation), context()),
      (error) => error.code === 'INVALID_STATE_TRANSITION',
    );

    await database.settled();

    const confirmed = await database.handler.handle('GET', ['orders', created.body.orderId]);

    assert.equal(confirmed.body.status, 'CONFIRMED');

    assert.equal(confirmed.body.sagaStatus, 'COMPLETED');

    assert.equal(confirmed.body.paymentId, paymentId);

    assert.equal(confirmed.body.sagaId, confirmed.body.orderId);

    const timeline = await database.handler.handle('GET', [
      'orders',
      created.body.orderId,
      'timeline',
    ]);

    assert.equal(timeline.body.items[0].status, 'PENDING');

    assert.equal(timeline.body.items.at(-1).status, 'CONFIRMED');

    assert.equal(timeline.body.items.at(-1).label, 'Ingressos confirmados');

    const stored = await pool.query(
      'SELECT saga_id, current_step, attempts, payment_id FROM orders WHERE order_id = $1',
      [created.body.orderId],
    );

    assert.equal(stored.rows[0].saga_id, created.body.orderId);

    assert.equal(stored.rows[0].current_step, 'confirmed');

    assert.ok(stored.rows[0].attempts >= 1);

    await assert.rejects(
      pool.query(`UPDATE orders SET saga_status = 'RUNNING' WHERE order_id = $1`, [
        created.body.orderId,
      ]),
      (error) => error.code === '23514',
    );

    const declinedReservation = heldReservation(16000);

    charges.set(declinedReservation.reservationId, {
      paymentId: uuid(),
      status: 'FAILED',
      failureCode: 'PAYMENT_DECLINED',
    });

    const declined = await database.handler.handle(
      'POST',
      ['orders'],
      orderBody(declinedReservation),
      context(),
    );

    await database.settled();

    const cancelled = await database.handler.handle('GET', ['orders', declined.body.orderId]);

    assert.equal(cancelled.body.status, 'CANCELLED');

    assert.equal(cancelled.body.sagaStatus, 'COMPENSATED');

    assert.equal(cancelled.body.failureCode, 'PAYMENT_DECLINED');

    await assert.rejects(
      database.handler.handle(
        'POST',
        ['orders', declined.body.orderId, 'cancel'],
        { reason: 'CUSTOMER_REQUEST' },
        context(),
      ),
      (error) => error.code === 'INVALID_STATE_TRANSITION',
    );
  },
);
