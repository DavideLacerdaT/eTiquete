import './support/database-isolation.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import pg from 'pg';
import { openPostgresReservations } from '../services/reservations/postgres.mjs';
import { envelope, uuid } from '../shared/contracts.js';

test(
  'PostgreSQL adquire assentos atomicamente e persiste transições e idempotência',
  { skip: !process.env.RESERVATIONS_TEST_DATABASE_URL },
  async (t) => {
    const connectionString = process.env.RESERVATIONS_TEST_DATABASE_URL;

    const database = await openPostgresReservations(
      { RESERVATIONS_DATABASE_URL: connectionString },
      5000,
      {
        request: async () => ({ body: { sessionId } }),
      },
    );

    t.after(() => database.close());

    const pool = new pg.Pool({ connectionString });

    t.after(() => pool.end());

    const sessionId = uuid();

    const seatId = uuid();

    const secondSeatId = uuid();

    await pool.query(
      `INSERT INTO seats (session_id, seat_id, section, seat_row, seat_number, price_cents)
       VALUES ($1, $2, 'A', '01', '01', 12000), ($1, $3, 'A', '01', '02', 12000)`,
      [sessionId, seatId, secondSeatId],
    );

    const body = {
      username: 'marina',
      items: [{ sessionId, seatIds: [seatId] }],
      expiresInSeconds: 600,
    };

    const context = () => ({ idempotencyKey: uuid(), admissionToken: 'test-token' });

    const attempts = await Promise.allSettled(
      Array.from({ length: 8 }, () =>
        database.handler.handle('POST', ['reservations'], body, context()),
      ),
    );

    assert.equal(attempts.filter((attempt) => attempt.status === 'fulfilled').length, 1);

    assert.ok(
      attempts
        .filter((attempt) => attempt.status === 'rejected')
        .every((attempt) => attempt.reason.code === 'SEAT_UNAVAILABLE'),
    );

    const first = attempts.find((attempt) => attempt.status === 'fulfilled').value.body;

    assert.equal(first.status, 'HELD');

    await assert.rejects(
      database.handler.handle(
        'POST',
        ['reservations'],
        { ...body, items: [{ sessionId, seatIds: [seatId, secondSeatId] }] },
        context(),
      ),
      (error) => error.code === 'SEAT_UNAVAILABLE',
    );

    const seatMap = await database.handler.handle('GET', ['sessions', sessionId, 'seats']);

    assert.equal(seatMap.body.seats[0].status, 'HELD');

    assert.equal(seatMap.body.seats[1].status, 'AVAILABLE');

    const released = await database.handler.handle(
      'POST',
      ['reservations', first.reservationId, 'release'],
      {},
    );

    assert.ok(released.body.releasedAt);

    assert.equal(
      (await database.handler.handle('POST', ['reservations', first.reservationId, 'release'], {}))
        .body.status,
      'RELEASED',
    );

    assert.equal(
      (await database.handler.handle('GET', ['sessions', sessionId, 'seats'])).body.seats[0].status,
      'AVAILABLE',
    );

    const key = context();

    const held = (await database.handler.handle('POST', ['reservations'], body, key)).body;

    assert.equal(
      (await database.handler.handle('POST', ['reservations'], body, key)).body.reservationId,
      held.reservationId,
    );

    await assert.rejects(
      database.handler.handle('POST', ['reservations'], { ...body, username: 'outra' }, key),
      (error) => error.code === 'IDEMPOTENCY_KEY_REUSED',
    );

    const confirmedOrderId = uuid();

    const confirmed = (
      await database.handler.handle('POST', ['reservations', held.reservationId, 'confirm'], {
        orderId: confirmedOrderId,
      })
    ).body;

    assert.equal(confirmed.status, 'CONFIRMED');

    assert.equal(
      (
        await database.handler.handle('POST', ['reservations', held.reservationId, 'confirm'], {
          orderId: confirmedOrderId,
        })
      ).body.confirmedAt,
      confirmed.confirmedAt,
    );

    assert.equal(
      (await database.handler.handle('GET', ['sessions', sessionId, 'seats'])).body.seats[0].status,
      'SOLD',
    );

    await assert.rejects(
      database.handler.handle('POST', ['reservations', held.reservationId, 'release'], {}),
      (error) => error.code === 'INVALID_STATE_TRANSITION',
    );

    const short = (
      await database.handler.handle(
        'POST',
        ['reservations'],
        { ...body, items: [{ sessionId, seatIds: [secondSeatId] }], expiresInSeconds: 1 },
        context(),
      )
    ).body;

    await new Promise((resolve) => setTimeout(resolve, 1100));

    const expired = await database.handler.handle('GET', ['reservations', short.reservationId]);

    assert.equal(expired.body.status, 'EXPIRED');

    assert.ok(expired.body.expiredAt);

    assert.equal(
      (
        await database.handler.command('reservation.release', {
          orderId: uuid(),
          reservationId: short.reservationId,
          reason: 'RESERVATION_EXPIRED',
        })
      ).status,
      'EXPIRED',
    );

    assert.equal(
      (await database.handler.handle('GET', ['sessions', sessionId, 'seats'])).body.seats[1].status,
      'AVAILABLE',
    );

    await assert.rejects(
      database.handler.handle('POST', ['reservations', short.reservationId, 'confirm'], {}),
      (error) => error.code === 'RESERVATION_EXPIRED',
    );

    const commandBody = {
      reservationId: uuid(),
      username: 'marina',
      items: [{ sessionId, seatIds: [secondSeatId] }],
      expiresInSeconds: 600,
    };

    const command = (type, payload) => database.handler.command(type, payload, {});

    const commandHold = await command('reservation.hold', commandBody);

    assert.equal(commandHold.status, 'HELD');

    assert.deepEqual(await command('reservation.hold', commandBody), commandHold);

    await assert.rejects(
      command('reservation.hold', { ...commandBody, expiresInSeconds: 300 }),
      (error) => error.code === 'IDEMPOTENCY_KEY_REUSED',
    );

    assert.equal(
      (await database.handler.handle('GET', ['reservations', commandBody.reservationId])).body
        .expiresAt,
      commandHold.expiresAt,
    );
  },
);

test(
  'PostgreSQL permite só uma reserva para assentos disputados entre instâncias',
  { skip: !process.env.RESERVATIONS_TEST_DATABASE_URL },
  async (t) => {
    const connectionString = process.env.RESERVATIONS_TEST_DATABASE_URL;

    const sessionId = uuid();

    const firstSeatId = uuid();

    const secondSeatId = uuid();

    const deps = {
      request: async () => ({ body: { sessionId } }),
    };

    const firstInstance = await openPostgresReservations(
      { RESERVATIONS_DATABASE_URL: connectionString },
      5000,
      deps,
    );

    t.after(() => firstInstance.close());

    const secondInstance = await openPostgresReservations(
      { RESERVATIONS_DATABASE_URL: connectionString },
      5000,
      deps,
    );

    t.after(() => secondInstance.close());

    const pool = new pg.Pool({ connectionString });

    t.after(() => pool.end());

    await pool.query(
      `INSERT INTO seats (session_id, seat_id, section, seat_row, seat_number, price_cents)
       VALUES ($1, $2, 'A', '01', '01', 12000), ($1, $3, 'A', '01', '02', 12000)`,
      [sessionId, firstSeatId, secondSeatId],
    );

    const attempts = await Promise.allSettled([
      firstInstance.handler.handle(
        'POST',
        ['reservations'],
        {
          username: 'primeira',
          items: [{ sessionId, seatIds: [firstSeatId, secondSeatId] }],
        },
        { idempotencyKey: uuid(), admissionToken: 'test-token' },
      ),
      secondInstance.handler.handle(
        'POST',
        ['reservations'],
        {
          username: 'segunda',
          items: [{ sessionId, seatIds: [secondSeatId, firstSeatId] }],
        },
        { idempotencyKey: uuid(), admissionToken: 'test-token' },
      ),
    ]);

    const winners = attempts.filter((attempt) => attempt.status === 'fulfilled');

    const losers = attempts.filter((attempt) => attempt.status === 'rejected');

    assert.equal(winners.length, 1);

    assert.equal(losers.length, 1);

    assert.equal(losers[0].reason.code, 'SEAT_UNAVAILABLE');

    const winnerId = winners[0].value.body.reservationId;

    const seats = await pool.query(
      `SELECT seat_id, status, reservation_id FROM seats
       WHERE session_id = $1 ORDER BY seat_id`,
      [sessionId],
    );

    assert.equal(seats.rows.length, 2);

    assert.ok(
      seats.rows.every((seat) => seat.status === 'HELD' && seat.reservation_id === winnerId),
    );

    const reservationSeats = await pool.query(
      `SELECT reservation_id FROM reservation_seats WHERE session_id = $1`,
      [sessionId],
    );

    assert.deepEqual(
      reservationSeats.rows.map((row) => row.reservation_id),
      [winnerId, winnerId],
    );

    const reservations = await pool.query(
      `SELECT reservation_id FROM reservations WHERE items @> $1::jsonb`,
      [JSON.stringify([{ sessionId }])],
    );

    assert.deepEqual(
      reservations.rows.map((row) => row.reservation_id),
      [winnerId],
    );
  },
);

test(
  'PostgreSQL aplica TTL padrão de dez minutos e libera hold expirado sem requisições',
  { skip: !process.env.RESERVATIONS_TEST_DATABASE_URL },
  async (t) => {
    const connectionString = process.env.RESERVATIONS_TEST_DATABASE_URL;

    const sessionId = uuid();

    const defaultSeatId = uuid();

    const shortSeatId = uuid();

    const database = await openPostgresReservations(
      { RESERVATIONS_DATABASE_URL: connectionString },
      5000,
      { request: async () => ({ body: { sessionId } }) },
      { expiryIntervalMs: 25 },
    );

    t.after(() => database.close());

    const pool = new pg.Pool({ connectionString });

    t.after(() => pool.end());

    await pool.query(
      `INSERT INTO seats (session_id, seat_id, section, seat_row, seat_number, price_cents)
       VALUES ($1, $2, 'A', '01', '01', 12000), ($1, $3, 'A', '01', '02', 12000)`,
      [sessionId, defaultSeatId, shortSeatId],
    );

    const hold = (seatId, expiresInSeconds) =>
      database.handler.handle(
        'POST',
        ['reservations'],
        {
          username: 'marina',
          items: [{ sessionId, seatIds: [seatId] }],
          ...(expiresInSeconds && { expiresInSeconds }),
        },
        { idempotencyKey: uuid(), admissionToken: 'test-token' },
      );

    const standard = (await hold(defaultSeatId)).body;

    const duration = await pool.query(
      `SELECT EXTRACT(EPOCH FROM expires_at - created_at) AS seconds
       FROM reservations WHERE reservation_id = $1`,
      [standard.reservationId],
    );

    assert.equal(Number(duration.rows[0].seconds), 600);

    const short = (await hold(shortSeatId, 1)).body;

    const deadline = Date.now() + 4_000;

    let reservation;

    while (Date.now() < deadline) {
      const result = await pool.query(
        `SELECT r.status, s.status AS seat_status, s.reservation_id
         FROM reservations r JOIN seats s ON s.session_id = $2 AND s.seat_id = $3
         WHERE r.reservation_id = $1`,
        [short.reservationId, sessionId, shortSeatId],
      );

      reservation = result.rows[0];

      if (reservation.status === 'EXPIRED') {
        break;
      }

      await new Promise((resolve) => setTimeout(resolve, 25));
    }

    assert.equal(reservation.status, 'EXPIRED');

    assert.equal(reservation.seat_status, 'AVAILABLE');

    assert.equal(reservation.reservation_id, null);

    await assert.rejects(
      database.handler.handle('POST', ['reservations', short.reservationId, 'confirm'], {}),
      (error) => error.code === 'RESERVATION_EXPIRED',
    );
  },
);

test(
  'PostgreSQL persiste compensação e preserva assento confirmado contra liberação',
  { skip: !process.env.RESERVATIONS_TEST_DATABASE_URL },
  async (t) => {
    const connectionString = process.env.RESERVATIONS_TEST_DATABASE_URL;

    const sessionId = uuid();

    const seatId = uuid();

    const database = await openPostgresReservations(
      { RESERVATIONS_DATABASE_URL: connectionString },
      5000,
      { request: async () => ({ body: { sessionId } }) },
    );

    t.after(() => database.close());

    const pool = new pg.Pool({ connectionString });

    t.after(() => pool.end());

    await pool.query(
      `INSERT INTO seats (session_id, seat_id, section, seat_row, seat_number, price_cents)
       VALUES ($1, $2, 'A', '01', '01', 12000)`,
      [sessionId, seatId],
    );

    const hold = async () =>
      (
        await database.handler.handle(
          'POST',
          ['reservations'],
          { username: 'marina', items: [{ sessionId, seatIds: [seatId] }] },
          { idempotencyKey: uuid(), admissionToken: 'test-token' },
        )
      ).body;

    const first = await hold();

    const release = {
      orderId: uuid(),
      reservationId: first.reservationId,
      reason: 'PAYMENT_DECLINED',
    };

    const released = await database.handler.command('reservation.release', release);

    assert.equal(released.status, 'RELEASED');

    assert.equal(released.orderId, release.orderId);

    assert.equal(released.releaseReason, release.reason);

    assert.ok(released.releasedAt);

    assert.deepEqual(await database.handler.command('reservation.release', release), released);

    await assert.rejects(
      database.handler.command('reservation.release', { ...release, orderId: uuid() }),
      (error) => error.code === 'INVALID_STATE_TRANSITION',
    );

    await assert.rejects(
      database.handler.command('reservation.release', { ...release, reason: 'OTHER' }),
      (error) => error.code === 'INVALID_STATE_TRANSITION',
    );

    await assert.rejects(
      database.handler.command('reservation.confirm', release),
      (error) => error.code === 'INVALID_STATE_TRANSITION',
    );

    assert.equal(
      (
        await pool.query('SELECT status FROM seats WHERE session_id=$1 AND seat_id=$2', [
          sessionId,
          seatId,
        ])
      ).rows[0].status,
      'AVAILABLE',
    );

    const second = await hold();

    const confirm = { orderId: uuid(), reservationId: second.reservationId };

    const confirmed = await database.handler.command('reservation.confirm', confirm);

    assert.equal(confirmed.status, 'CONFIRMED');

    assert.equal(confirmed.orderId, confirm.orderId);

    assert.ok(confirmed.confirmedAt);

    assert.deepEqual(await database.handler.command('reservation.confirm', confirm), confirmed);

    await assert.rejects(
      database.handler.command('reservation.confirm', { ...confirm, orderId: uuid() }),
      (error) => error.code === 'INVALID_STATE_TRANSITION',
    );

    await assert.rejects(
      database.handler.command('reservation.release', { ...confirm, reason: 'CANCEL' }),
      (error) => error.code === 'INVALID_STATE_TRANSITION',
    );

    const cancelled = await database.handler.command('reservation.cancel', {
      ...confirm,
      reason: 'CUSTOMER_REQUEST',
    });

    assert.ok(cancelled.cancelledAt);

    assert.equal(cancelled.status, 'CONFIRMED');

    assert.equal(
      (
        await pool.query('SELECT status FROM seats WHERE session_id=$1 AND seat_id=$2', [
          sessionId,
          seatId,
        ])
      ).rows[0].status,
      'SOLD',
    );
  },
);

test(
  'PostgreSQL serializa confirmação e compensação simultâneas da mesma reserva',
  { skip: !process.env.RESERVATIONS_TEST_DATABASE_URL },
  async (t) => {
    const connectionString = process.env.RESERVATIONS_TEST_DATABASE_URL;

    const sessionId = uuid();

    const seatId = uuid();

    const deps = { request: async () => ({ body: { sessionId } }) };

    const firstInstance = await openPostgresReservations(
      { RESERVATIONS_DATABASE_URL: connectionString },
      5000,
      deps,
    );

    t.after(() => firstInstance.close());

    const secondInstance = await openPostgresReservations(
      { RESERVATIONS_DATABASE_URL: connectionString },
      5000,
      deps,
    );

    t.after(() => secondInstance.close());

    const pool = new pg.Pool({ connectionString });

    t.after(() => pool.end());

    await pool.query(
      `INSERT INTO seats (session_id, seat_id, section, seat_row, seat_number, price_cents)
       VALUES ($1, $2, 'A', '01', '01', 12000)`,
      [sessionId, seatId],
    );

    const held = (
      await firstInstance.handler.handle(
        'POST',
        ['reservations'],
        { username: 'marina', items: [{ sessionId, seatIds: [seatId] }] },
        { idempotencyKey: uuid(), admissionToken: 'test-token' },
      )
    ).body;

    const orderId = uuid();

    const attempts = await Promise.allSettled([
      firstInstance.handler.command('reservation.confirm', {
        orderId,
        reservationId: held.reservationId,
      }),
      secondInstance.handler.command('reservation.release', {
        orderId,
        reservationId: held.reservationId,
        reason: 'PAYMENT_DECLINED',
      }),
    ]);

    assert.equal(attempts.filter((attempt) => attempt.status === 'fulfilled').length, 1);

    assert.equal(attempts.filter((attempt) => attempt.status === 'rejected').length, 1);

    assert.equal(
      attempts.find((attempt) => attempt.status === 'rejected').reason.code,
      'INVALID_STATE_TRANSITION',
    );

    const state = (await firstInstance.handler.handle('GET', ['reservations', held.reservationId]))
      .body;

    const seat = await pool.query(
      'SELECT status, reservation_id FROM seats WHERE session_id=$1 AND seat_id=$2',
      [sessionId, seatId],
    );

    if (state.status === 'CONFIRMED') {
      assert.ok(state.confirmedAt);

      assert.equal(seat.rows[0].status, 'SOLD');

      assert.equal(seat.rows[0].reservation_id, held.reservationId);
    } else {
      assert.equal(state.status, 'RELEASED');

      assert.ok(state.releasedAt);

      assert.equal(seat.rows[0].status, 'AVAILABLE');

      assert.equal(seat.rows[0].reservation_id, null);
    }
  },
);

test(
  'PostgreSQL persiste comandos e eventos de reserva na Inbox e Outbox',
  { skip: !process.env.RESERVATIONS_TEST_DATABASE_URL },
  async (t) => {
    const env = {
      RESERVATIONS_DATABASE_URL: process.env.RESERVATIONS_TEST_DATABASE_URL,
      MESSAGING_MODE: 'kafka',
    };

    const sessionId = uuid();

    const deps = { request: async () => ({ body: { sessionId } }) };

    const holder = {
      database: await openPostgresReservations(env, 5000, deps, { expiryIntervalMs: 25 }),
    };

    t.after(() => holder.database.close());

    const seatIds = [uuid(), uuid(), uuid()];

    await holder.database.pool.query(
      `INSERT INTO seats (session_id, seat_id, section, seat_row, seat_number, price_cents)
       VALUES ($1, $2, 'A', '01', '01', 12000),
              ($1, $3, 'A', '01', '02', 12000),
              ($1, $4, 'A', '01', '03', 12000)`,
      [sessionId, ...seatIds],
    );

    const eventCount = async (messageId) =>
      (
        await holder.database.pool.query(
          `SELECT envelope FROM message_outbox
           WHERE envelope->>'causationId' = $1`,
          [messageId],
        )
      ).rows;

    async function held(seatId, expiresInSeconds = 600) {
      const orderId = uuid();

      const reservationId = uuid();

      const command = envelope('reservation.hold', 'orders-service', orderId, {
        orderId,
        reservationId,
        username: 'marina',
        items: [{ sessionId, seatIds: [seatId] }],
        expiresInSeconds,
      });

      await holder.database.consume(command, {});

      assert.equal((await eventCount(command.messageId)).length, 1);

      return { orderId, reservationId, correlationId: command.correlationId };
    }

    const first = await held(seatIds[0]);

    const confirm = envelope('reservation.confirm', 'orders-service', first.orderId, {
      orderId: first.orderId,
      reservationId: first.reservationId,
    });

    await holder.database.consume(confirm, {});

    const confirmed = await holder.database.handler.handle('GET', [
      'reservations',
      first.reservationId,
    ]);

    assert.equal(confirmed.body.status, 'CONFIRMED');

    assert.equal(
      (await eventCount(confirm.messageId))[0].envelope.messageType,
      'reservation.confirmed',
    );

    await holder.database.close();

    holder.database = await openPostgresReservations(env, 5000, deps, { expiryIntervalMs: 25 });

    await holder.database.consume(confirm, {});

    assert.equal((await eventCount(confirm.messageId)).length, 1);

    const inbox = await holder.database.pool.query(
      'SELECT message_id FROM message_inbox WHERE message_id = $1',
      [confirm.messageId],
    );

    assert.equal(inbox.rowCount, 1);

    const second = await held(seatIds[1]);

    const release = envelope('reservation.release', 'orders-service', second.orderId, {
      orderId: second.orderId,
      reservationId: second.reservationId,
      reason: 'PAYMENT_DECLINED',
    });

    await holder.database.consume(release, {});

    assert.equal(
      (await eventCount(release.messageId))[0].envelope.messageType,
      'reservation.released',
    );

    assert.equal(
      (await holder.database.handler.handle('GET', ['reservations', second.reservationId])).body
        .releaseReason,
      'PAYMENT_DECLINED',
    );

    const third = await held(seatIds[2], 1);

    await new Promise((resolve) => setTimeout(resolve, 1100));

    const expired = await holder.database.handler.handle('GET', [
      'reservations',
      third.reservationId,
    ]);

    assert.equal(expired.body.status, 'EXPIRED');

    const expiryEvents = await holder.database.pool.query(
      `SELECT envelope FROM message_outbox
       WHERE envelope->>'messageType' = 'reservation.expired'
         AND envelope->'payload'->>'reservationId' = $1`,
      [third.reservationId],
    );

    assert.equal(expiryEvents.rowCount, 1);

    assert.equal(expiryEvents.rows[0].envelope.aggregateId, third.orderId);

    assert.equal(expiryEvents.rows[0].envelope.payload.expiredAt, expired.body.expiredAt);

    assert.equal(expiryEvents.rows[0].envelope.correlationId, third.correlationId);

    const releaseExpired = envelope('reservation.release', 'orders-service', third.orderId, {
      orderId: third.orderId,
      reservationId: third.reservationId,
      reason: 'RESERVATION_EXPIRED',
    });

    await holder.database.consume(releaseExpired, {});

    const releaseResult = await eventCount(releaseExpired.messageId);

    assert.equal(releaseResult.length, 1);

    assert.equal(releaseResult[0].envelope.messageType, 'reservation.expired');

    assert.equal(releaseResult[0].envelope.payload.status, 'EXPIRED');

    const httpHold = await holder.database.handler.handle(
      'POST',
      ['reservations'],
      { username: 'marina', items: [{ sessionId, seatIds: [seatIds[2]] }] },
      { idempotencyKey: uuid(), admissionToken: 'test-token', correlationId: uuid() },
    );

    const httpCreated = await holder.database.pool.query(
      `SELECT envelope FROM message_outbox
       WHERE envelope->>'messageType' = 'reservation.held'
         AND envelope->'payload'->>'reservationId' = $1`,
      [httpHold.body.reservationId],
    );

    assert.equal(httpCreated.rowCount, 1);

    assert.equal(httpCreated.rows[0].envelope.aggregateId, httpHold.body.reservationId);

    const httpConfirmed = await holder.database.handler.handle(
      'POST',
      ['reservations', httpHold.body.reservationId, 'confirm'],
      { orderId: uuid() },
      { correlationId: uuid() },
    );

    assert.equal(httpConfirmed.body.status, 'CONFIRMED');

    const httpEvent = await holder.database.pool.query(
      `SELECT envelope FROM message_outbox
       WHERE envelope->>'messageType' = 'reservation.confirmed'
         AND envelope->'payload'->>'reservationId' = $1`,
      [httpHold.body.reservationId],
    );

    assert.equal(httpEvent.rowCount, 1);

    assert.equal(httpEvent.rows[0].envelope.aggregateId, httpConfirmed.body.orderId);
  },
);
