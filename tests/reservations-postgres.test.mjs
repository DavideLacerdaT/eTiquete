import assert from 'node:assert/strict';
import test from 'node:test';
import pg from 'pg';
import { openPostgresReservations } from '../services/reservations/postgres.mjs';
import { uuid } from '../shared/contracts.js';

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

    await database.handler.handle('POST', ['reservations', first.reservationId, 'release'], {});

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

    const confirmed = (
      await database.handler.handle('POST', ['reservations', held.reservationId, 'confirm'], {
        orderId: uuid(),
      })
    ).body;

    assert.equal(confirmed.status, 'CONFIRMED');

    assert.equal(
      (
        await database.handler.handle('POST', ['reservations', held.reservationId, 'confirm'], {
          orderId: uuid(),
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

    assert.equal(
      (await database.handler.handle('GET', ['reservations', short.reservationId])).body.status,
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
