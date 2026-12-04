import assert from 'node:assert/strict';
import test from 'node:test';
import pg from 'pg';
import { openPostgresOrders } from '../services/orders/postgres.mjs';
import { ApiError, envelope, uuid } from '../shared/contracts.js';

test(
  'PostgreSQL persiste pedido, SAGA, idempotência e transições',
  { skip: !process.env.ORDERS_TEST_DATABASE_URL },
  async (t) => {
    const connectionString = process.env.ORDERS_TEST_DATABASE_URL;

    const reservations = new Map();

    const charges = new Map();

    const commands = [];

    const database = await openPostgresOrders({ ORDERS_DATABASE_URL: connectionString }, 5000, {
      request: async (service, _method, path) => {
        if (service === 'admissions') {
          return { body: { valid: true } };
        }

        const reservationId = path.split('/').at(-1);

        return { body: reservations.get(reservationId) };
      },
      command: async (service, type, payload) => {
        commands.push({ service, type, payload });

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

    const releases = commands.filter(
      (command) =>
        command.type === 'reservation.release' && command.payload.orderId === declined.body.orderId,
    );

    assert.equal(releases.length, 1);

    assert.equal(releases[0].payload.reservationId, declinedReservation.reservationId);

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

function orderBody(reservation) {
  return {
    reservationId: reservation.reservationId,
    username: reservation.username,
    items: reservation.items,
    paymentMethod: 'SIMULATED',
  };
}

function context() {
  return {
    idempotencyKey: uuid(),
    admissionToken: 'test-token',
    correlationId: uuid(),
  };
}

function rememberReservation(reservations, amountCents = 8000) {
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

function kafkaDeps(reservations, commands) {
  return {
    request: async (service, _method, path) => {
      if (service === 'admissions') {
        return { body: { valid: true } };
      }

      const reservationId = path.split('/').at(-1);

      return { body: reservations.get(reservationId) };
    },
    command: async (service, type, payload) => {
      commands.push({ service, type, payload });

      return { status: 'SUCCEEDED' };
    },
  };
}

function callsOf(commands, type, orderId) {
  return commands.filter((command) => command.type === type && command.payload.orderId === orderId);
}

test(
  'PostgreSQL grava cobrança e estorno na mesma transação da SAGA',
  { skip: !process.env.ORDERS_TEST_DATABASE_URL },
  async (t) => {
    const reservations = new Map();

    const commands = [];

    const env = {
      ORDERS_DATABASE_URL: process.env.ORDERS_TEST_DATABASE_URL,
      MESSAGING_MODE: 'kafka',
      PAYMENTS_MODE: 'live',
    };

    const database = await openPostgresOrders(env, 5000, kafkaDeps(reservations, commands));

    t.after(async () => {
      await database.settled();

      await database.close();
    });

    const reservation = rememberReservation(reservations);

    const key = context();

    const created = await database.handler.handle('POST', ['orders'], orderBody(reservation), key);

    assert.equal(created.status, 202);

    assert.equal(created.body.status, 'PENDING');

    assert.deepEqual(
      await database.handler.handle('POST', ['orders'], orderBody(reservation), key),
      created,
    );

    await assert.rejects(
      database.handler.handle(
        'POST',
        ['orders'],
        { ...orderBody(reservation), username: 'outra' },
        key,
      ),
      (error) => error.code === 'IDEMPOTENCY_KEY_REUSED',
    );

    assert.equal(commands.length, 0);

    const stored = await database.pool.query(
      'SELECT status, saga_status, current_step FROM orders WHERE order_id = $1',
      [created.body.orderId],
    );

    assert.equal(stored.rows[0].status, 'PAYMENT_PENDING');

    assert.equal(stored.rows[0].saga_status, 'RUNNING');

    assert.equal(stored.rows[0].current_step, 'payment_pending');

    const written = await database.pool.query(
      `SELECT o.xmin::text AS order_xmin,
              m.xmin::text AS message_xmin,
              m.topic,
              m.published_at,
              m.envelope->>'messageType' AS type,
              m.envelope->'payload' AS payload,
              m.envelope->>'causationId' AS causation_id
       FROM orders o
       JOIN message_outbox m ON m.envelope->>'aggregateId' = o.order_id::text
       WHERE o.order_id = $1
       ORDER BY m.position`,
      [created.body.orderId],
    );

    assert.equal(written.rowCount, 2);

    assert.equal(written.rows[0].type, 'order.created');

    assert.equal(written.rows[0].topic, 'etiquete.orders.events');

    assert.equal(written.rows[1].type, 'payment.charge');

    assert.equal(written.rows[1].topic, 'etiquete.payments.commands');

    assert.equal(written.rows[1].payload.reservationId, reservation.reservationId);

    assert.equal(written.rows[1].payload.amountCents, reservation.amountCents);

    assert.equal(written.rows[1].payload.currency, 'BRL');

    assert.equal(written.rows[1].payload.method, 'SIMULATED');

    for (const row of written.rows) {
      assert.equal(row.message_xmin, row.order_xmin);

      assert.equal(row.published_at, null);
    }

    const createdMessageId = (
      await database.pool.query(
        `SELECT envelope->>'messageId' AS message_id
         FROM message_outbox
         WHERE envelope->>'aggregateId' = $1
           AND envelope->>'messageType' = 'order.created'`,
        [created.body.orderId],
      )
    ).rows[0].message_id;

    assert.equal(written.rows[1].causation_id, createdMessageId);

    const paymentId = uuid();

    await database.handlePaymentResult(
      envelope('payment.succeeded', 'payments-service', created.body.orderId, {
        orderId: created.body.orderId,
        reservationId: reservation.reservationId,
        paymentId,
        amountCents: reservation.amountCents,
        paidAt: new Date().toISOString(),
      }),
    );

    const confirmed = await database.handler.handle('GET', ['orders', created.body.orderId]);

    assert.equal(confirmed.body.status, 'CONFIRMED');

    assert.equal(confirmed.body.paymentId, paymentId);

    const cancelKey = context();

    const cancelBody = { reason: 'CUSTOMER_REQUEST' };

    const pending = await database.handler.handle(
      'POST',
      ['orders', created.body.orderId, 'cancel'],
      cancelBody,
      cancelKey,
    );

    assert.equal(pending.status, 202);

    assert.equal(pending.body.status, 'REFUND_PENDING');

    assert.deepEqual(
      await database.handler.handle(
        'POST',
        ['orders', created.body.orderId, 'cancel'],
        cancelBody,
        cancelKey,
      ),
      pending,
    );

    await database.handler.handle(
      'POST',
      ['orders', created.body.orderId, 'cancel'],
      cancelBody,
      context(),
    );

    const refunds = await database.pool.query(
      `SELECT o.xmin::text AS order_xmin,
              m.xmin::text AS message_xmin,
              m.published_at,
              m.envelope->'payload' AS payload
       FROM orders o
       JOIN message_outbox m ON m.envelope->>'aggregateId' = o.order_id::text
       WHERE o.order_id = $1
         AND m.envelope->>'messageType' = 'payment.refund'`,
      [created.body.orderId],
    );

    assert.equal(refunds.rowCount, 1);

    assert.equal(refunds.rows[0].message_xmin, refunds.rows[0].order_xmin);

    assert.notEqual(refunds.rows[0].order_xmin, written.rows[0].order_xmin);

    assert.equal(refunds.rows[0].published_at, null);

    assert.equal(refunds.rows[0].payload.paymentId, paymentId);

    assert.equal(refunds.rows[0].payload.reason, 'CUSTOMER_REQUEST');

    const refunded = await database.pool.query(
      'SELECT status, saga_status FROM orders WHERE order_id = $1',
      [created.body.orderId],
    );

    assert.equal(refunded.rows[0].status, 'REFUND_PENDING');

    assert.equal(refunded.rows[0].saga_status, 'COMPENSATING');
  },
);

test(
  'PostgreSQL ignora resultado financeiro repetido depois de reabrir o serviço',
  { skip: !process.env.ORDERS_TEST_DATABASE_URL },
  async (t) => {
    const reservations = new Map();

    const commands = [];

    const env = {
      ORDERS_DATABASE_URL: process.env.ORDERS_TEST_DATABASE_URL,
      MESSAGING_MODE: 'kafka',
      PAYMENTS_MODE: 'live',
    };

    const holder = {
      service: await openPostgresOrders(env, 5000, kafkaDeps(reservations, commands)),
    };

    t.after(async () => {
      if (!holder.service) {
        return;
      }

      await holder.service.settled();

      await holder.service.close();
    });

    async function reopen() {
      const previous = holder.service;

      holder.service = null;

      await previous.settled();

      await previous.close();

      holder.service = await openPostgresOrders(env, 5000, kafkaDeps(reservations, commands));
    }

    async function purchase() {
      const reservation = rememberReservation(reservations);

      const created = await holder.service.handler.handle(
        'POST',
        ['orders'],
        orderBody(reservation),
        context(),
      );

      return { reservation, orderId: created.body.orderId };
    }

    const approved = await purchase();

    const paymentId = uuid();

    const succeeded = envelope('payment.succeeded', 'payments-service', approved.orderId, {
      orderId: approved.orderId,
      reservationId: approved.reservation.reservationId,
      paymentId,
      amountCents: approved.reservation.amountCents,
      paidAt: new Date().toISOString(),
    });

    await holder.service.handlePaymentResult(succeeded);

    await holder.service.handlePaymentResult(succeeded);

    assert.equal(callsOf(commands, 'reservation.confirm', approved.orderId).length, 1);

    const confirmed = await holder.service.handler.handle('GET', ['orders', approved.orderId]);

    assert.equal(confirmed.body.status, 'CONFIRMED');

    const declined = await purchase();

    const failed = envelope('payment.failed', 'payments-service', declined.orderId, {
      orderId: declined.orderId,
      reservationId: declined.reservation.reservationId,
      paymentId: uuid(),
      amountCents: declined.reservation.amountCents,
      failureCode: 'PAYMENT_DECLINED',
      failedAt: new Date().toISOString(),
    });

    await holder.service.handlePaymentResult(failed);

    await holder.service.handlePaymentResult(failed);

    assert.equal(callsOf(commands, 'reservation.release', declined.orderId).length, 1);

    const released = await holder.service.handler.handle('GET', ['orders', declined.orderId]);

    assert.equal(released.body.status, 'CANCELLED');

    assert.equal(released.body.sagaStatus, 'COMPENSATED');

    const cancelKey = context();

    await holder.service.handler.handle(
      'POST',
      ['orders', approved.orderId, 'cancel'],
      { reason: 'CUSTOMER_REQUEST' },
      cancelKey,
    );

    const refunded = envelope('payment.refunded', 'payments-service', approved.orderId, {
      orderId: approved.orderId,
      reservationId: approved.reservation.reservationId,
      paymentId,
      amountCents: approved.reservation.amountCents,
      refundId: uuid(),
      refundedAt: new Date().toISOString(),
    });

    await holder.service.handlePaymentResult(refunded);

    await holder.service.handlePaymentResult(refunded);

    assert.equal(callsOf(commands, 'reservation.cancel', approved.orderId).length, 1);

    const cancelled = await holder.service.handler.handle('GET', ['orders', approved.orderId]);

    assert.equal(cancelled.body.status, 'CANCELLED');

    await reopen();

    await holder.service.handlePaymentResult(succeeded);

    await holder.service.handlePaymentResult(failed);

    await holder.service.handlePaymentResult(refunded);

    assert.equal(callsOf(commands, 'reservation.confirm', approved.orderId).length, 1);

    assert.equal(callsOf(commands, 'reservation.release', declined.orderId).length, 1);

    assert.equal(callsOf(commands, 'reservation.cancel', approved.orderId).length, 1);

    const inbox = await holder.service.pool.query(
      'SELECT message_id FROM message_inbox WHERE message_id = ANY($1::uuid[])',
      [[succeeded.messageId, failed.messageId, refunded.messageId]],
    );

    assert.equal(inbox.rowCount, 3);
  },
);

test(
  'PostgreSQL retoma a SAGA interrompida ao abrir o serviço',
  { skip: !process.env.ORDERS_TEST_DATABASE_URL },
  async (t) => {
    const reservations = new Map();

    const commands = [];

    const deps = {
      request: async (service, _method, path) => {
        if (service === 'admissions') {
          return { body: { valid: true } };
        }

        const reservationId = path.split('/').at(-1);

        return { body: reservations.get(reservationId) };
      },
      command: async (_service, type, payload) => {
        commands.push({ type, payload });

        if (type === 'payment.charge') {
          return { paymentId: uuid(), status: 'SUCCEEDED' };
        }

        return { status: 'SUCCEEDED' };
      },
    };

    const base = { ORDERS_DATABASE_URL: process.env.ORDERS_TEST_DATABASE_URL };

    const kafkaEnv = { ...base, MESSAGING_MODE: 'kafka', PAYMENTS_MODE: 'live' };

    const holder = { service: null };

    t.after(async () => {
      if (!holder.service) {
        return;
      }

      await holder.service.settled();

      await holder.service.close();
    });

    async function open(env) {
      if (holder.service) {
        await holder.service.settled();

        await holder.service.close();

        holder.service = null;
      }

      holder.service = await openPostgresOrders(env, 5000, deps);
    }

    async function messages(orderId, type) {
      const found = await holder.service.pool.query(
        `SELECT envelope FROM message_outbox
         WHERE envelope->>'aggregateId' = $1 AND envelope->>'messageType' = $2`,
        [orderId, type],
      );

      return found.rowCount;
    }

    await open(kafkaEnv);

    const waitingReservation = rememberReservation(reservations);

    const waiting = await holder.service.handler.handle(
      'POST',
      ['orders'],
      orderBody(waitingReservation),
      context(),
    );

    const waitingId = waiting.body.orderId;

    assert.equal(await messages(waitingId, 'payment.charge'), 1);

    const refundOrderId = uuid();

    const refundPaymentId = uuid();

    await holder.service.pool.query(
      `INSERT INTO orders (
         order_id, saga_id, reservation_id, payment_id, username, items, amount_cents,
         status, saga_status, current_step
       ) VALUES ($1, $1, $2, $3, 'marina', $4::jsonb, 9000, 'REFUND_PENDING', 'COMPENSATING', 'compensating')`,
      [
        refundOrderId,
        uuid(),
        refundPaymentId,
        JSON.stringify([{ sessionId: uuid(), seatIds: [uuid()] }]),
      ],
    );

    const refund = envelope('payment.refund', 'orders-service', refundOrderId, {
      orderId: refundOrderId,
      paymentId: refundPaymentId,
      reason: 'RESERVATION_EXPIRED',
    });

    await holder.service.pool.query(
      `INSERT INTO message_outbox (message_id, topic, envelope)
       VALUES ($1, 'etiquete.payments.commands', $2::jsonb)`,
      [refund.messageId, JSON.stringify(refund)],
    );

    assert.equal(await messages(refundOrderId, 'payment.refund'), 1);

    await open(kafkaEnv);

    assert.equal(await messages(waitingId, 'payment.charge'), 1);

    assert.equal(
      (await holder.service.handler.handle('GET', ['orders', waitingId])).body.status,
      'PAYMENT_PENDING',
    );

    assert.equal(callsOf(commands, 'payment.charge', waitingId).length, 0);

    assert.equal(await messages(refundOrderId, 'payment.refund'), 1);

    const paidReservation = rememberReservation(reservations);

    const paidId = uuid();

    await holder.service.pool.query(
      `INSERT INTO orders (
         order_id, saga_id, reservation_id, payment_id, username, items, amount_cents,
         status, saga_status, current_step
       ) VALUES ($1, $1, $2, $3, 'marina', $4::jsonb, 8000, 'PAID', 'RUNNING', 'paid')`,
      [paidId, paidReservation.reservationId, uuid(), JSON.stringify(paidReservation.items)],
    );

    const createdReservation = rememberReservation(reservations);

    const createdId = uuid();

    await holder.service.pool.query(
      `INSERT INTO orders (
         order_id, saga_id, reservation_id, username, items, amount_cents,
         status, saga_status, current_step
       ) VALUES ($1, $1, $2, 'marina', $3::jsonb, 7000, 'PENDING', 'RUNNING', 'created')`,
      [createdId, createdReservation.reservationId, JSON.stringify(createdReservation.items)],
    );

    const manualId = uuid();

    await holder.service.pool.query(
      `INSERT INTO orders (
         order_id, saga_id, reservation_id, username, items, amount_cents,
         status, saga_status, current_step, last_error
       ) VALUES (
         $1, $1, $2, 'marina', $3::jsonb, 6000, 'PAYMENT_PENDING', 'MANUAL_INTERVENTION',
         'manual_intervention', 'DEPENDENCY_UNAVAILABLE'
       )`,
      [manualId, uuid(), JSON.stringify([{ sessionId: uuid(), seatIds: [uuid()] }])],
    );

    await open(base);

    const created = await holder.service.handler.handle('GET', ['orders', createdId]);

    assert.equal(created.body.status, 'CONFIRMED');

    assert.equal(created.body.sagaStatus, 'COMPLETED');

    assert.equal(callsOf(commands, 'payment.charge', createdId).length, 1);

    const paid = await holder.service.handler.handle('GET', ['orders', paidId]);

    assert.equal(paid.body.status, 'CONFIRMED');

    assert.equal(callsOf(commands, 'reservation.confirm', paidId).length, 1);

    assert.equal(callsOf(commands, 'payment.charge', paidId).length, 0);

    const manual = await holder.service.handler.handle('GET', ['orders', manualId]);

    assert.equal(manual.body.status, 'PAYMENT_PENDING');

    assert.equal(manual.body.sagaStatus, 'MANUAL_INTERVENTION');

    await open(base);

    assert.equal(callsOf(commands, 'reservation.confirm', paidId).length, 1);

    assert.equal(callsOf(commands, 'payment.charge', paidId).length, 0);

    assert.equal(callsOf(commands, 'payment.charge', createdId).length, 1);
  },
);

test(
  'PostgreSQL marca intervenção manual quando o estorno falha de vez',
  { skip: !process.env.ORDERS_TEST_DATABASE_URL },
  async (t) => {
    const commands = [];

    const service = await openPostgresOrders(
      {
        ORDERS_DATABASE_URL: process.env.ORDERS_TEST_DATABASE_URL,
        MESSAGING_MODE: 'kafka',
        PAYMENTS_MODE: 'live',
      },
      5000,
      kafkaDeps(new Map(), commands),
    );

    t.after(async () => {
      await service.settled();

      await service.close();
    });

    const orderId = uuid();

    await service.pool.query(
      `INSERT INTO orders (
         order_id, saga_id, reservation_id, payment_id, username, items, amount_cents,
         status, saga_status, current_step
       ) VALUES ($1, $1, $2, $3, 'marina', $4::jsonb, 8000, 'REFUND_PENDING', 'COMPENSATING', 'compensating')`,
      [orderId, uuid(), uuid(), JSON.stringify([{ sessionId: uuid(), seatIds: [uuid()] }])],
    );

    await service.handlePaymentResult(
      envelope('payment.refund.failed', 'payments-service', orderId, {
        error: {
          status: 503,
          code: 'DEPENDENCY_UNAVAILABLE',
          message: 'O estorno precisa ser reprocessado.',
        },
      }),
    );

    const order = await service.handler.handle('GET', ['orders', orderId]);

    assert.equal(order.body.status, 'REFUND_PENDING');

    assert.equal(order.body.sagaStatus, 'MANUAL_INTERVENTION');

    assert.equal(order.body.lastError, 'DEPENDENCY_UNAVAILABLE');

    assert.equal(callsOf(commands, 'reservation.confirm', orderId).length, 0);
  },
);

test(
  'PostgreSQL estorna quando a confirmação da reserva é recusada',
  { skip: !process.env.ORDERS_TEST_DATABASE_URL },
  async (t) => {
    const reservations = new Map();

    const commands = [];

    const deps = kafkaDeps(reservations, commands);

    const succeed = deps.command;

    deps.command = async (service, type, payload) => {
      if (type === 'reservation.confirm') {
        commands.push({ service, type, payload });

        throw new ApiError(409, 'RESERVATION_EXPIRED', 'A reserva expirou.');
      }

      return succeed(service, type, payload);
    };

    const service = await openPostgresOrders(
      {
        ORDERS_DATABASE_URL: process.env.ORDERS_TEST_DATABASE_URL,
        MESSAGING_MODE: 'kafka',
        PAYMENTS_MODE: 'live',
      },
      5000,
      deps,
    );

    t.after(async () => {
      await service.settled();

      await service.close();
    });

    const reservation = rememberReservation(reservations);

    const created = await service.handler.handle(
      'POST',
      ['orders'],
      orderBody(reservation),
      context(),
    );

    const paymentId = uuid();

    await service.handlePaymentResult(
      envelope('payment.succeeded', 'payments-service', created.body.orderId, {
        orderId: created.body.orderId,
        reservationId: reservation.reservationId,
        paymentId,
        amountCents: reservation.amountCents,
        paidAt: new Date().toISOString(),
      }),
    );

    const order = await service.handler.handle('GET', ['orders', created.body.orderId]);

    assert.equal(order.body.status, 'REFUND_PENDING');

    assert.equal(order.body.sagaStatus, 'COMPENSATING');

    assert.notEqual(order.body.status, 'CONFIRMED');

    assert.equal(callsOf(commands, 'reservation.confirm', created.body.orderId).length, 1);

    const refunds = await service.pool.query(
      `SELECT envelope->'payload' AS payload
       FROM message_outbox
       WHERE envelope->>'aggregateId' = $1
         AND envelope->>'messageType' = 'payment.refund'`,
      [created.body.orderId],
    );

    assert.equal(refunds.rowCount, 1);

    assert.equal(refunds.rows[0].payload.paymentId, paymentId);

    assert.equal(refunds.rows[0].payload.reason, 'RESERVATION_EXPIRED');
  },
);
