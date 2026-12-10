import './support/database-isolation.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { openPostgresCatalog } from '../services/catalog/postgres.mjs';
import { openPostgresReservations } from '../services/reservations/postgres.mjs';
import { uuid } from '../shared/contracts.js';

test(
  'cadastro persiste idempotência e publica somente após todos os inventários, sem alterar lugares em reentrega',
  {
    skip: !process.env.CATALOG_TEST_DATABASE_URL || !process.env.RESERVATIONS_TEST_DATABASE_URL,
  },
  async (t) => {
    const catalogEnv = { CATALOG_DATABASE_URL: process.env.CATALOG_TEST_DATABASE_URL };
    let catalog = await openPostgresCatalog(catalogEnv, 5000);
    const reservations = await openPostgresReservations(
      { RESERVATIONS_DATABASE_URL: process.env.RESERVATIONS_TEST_DATABASE_URL },
      5000,
      {},
    );
    t.after(async () => {
      await catalog.close();
      await reservations.close();
    });
    const body = {
      title: 'Evento persistido',
      description: 'Detalhes',
      category: 'Música',
      venue: { name: 'Teatro', city: 'Salvador', address: 'Rua 1' },
      sessions: [1, 2].map((day) => ({
        startsAt: new Date(Date.now() + day * 86400000).toISOString(),
        priceCents: 5000,
        sections: [{ name: 'Plateia', rows: 2, seatsPerRow: 3 }],
      })),
    };
    const context = { idempotencyKey: uuid(), correlationId: uuid() };
    const create = (value = body) => catalog.handler.handle('POST', ['events'], value, context);
    const [first, second] = await Promise.all([create(), create()]);
    assert.deepEqual(first, second);
    assert.equal(first.body.status, 'PROVISIONING');
    await assert.rejects(create({ ...body, title: 'Outro' }), { code: 'IDEMPOTENCY_KEY_REUSED' });
    const read = () =>
      catalog.handler.handle('GET', ['events', first.body.eventId], {}, {}, new URLSearchParams());
    await assert.rejects(read(), { code: 'RESOURCE_NOT_FOUND' });
    const commands = (
      await catalog.pool.query(
        "SELECT envelope FROM message_outbox WHERE envelope->>'aggregateId' = $1 AND envelope->>'messageType' = 'catalog.session.created' ORDER BY position",
        [first.body.eventId],
      )
    ).rows.map((row) => row.envelope);
    assert.equal(commands.length, 2);
    await catalog.close();
    catalog = await openPostgresCatalog(catalogEnv, 5000);
    assert.deepEqual(await create(), first);
    async function deliver(command) {
      await Promise.all([reservations.consume(command), reservations.consume(command)]);
      const results = await reservations.pool.query(
        "SELECT envelope FROM message_outbox WHERE envelope->>'causationId' = $1",
        [command.messageId],
      );
      assert.equal(results.rowCount, 1);
      await Promise.all([
        catalog.consume(results.rows[0].envelope),
        catalog.consume(results.rows[0].envelope),
      ]);
    }
    await deliver(commands[0]);
    await assert.rejects(read(), { code: 'RESOURCE_NOT_FOUND' });
    await deliver(commands[1]);
    assert.equal((await read()).body.title, body.title);
    const seats = await reservations.handler.handle(
      'GET',
      ['sessions', commands[0].payload.sessionId, 'seats'],
      {},
      {},
      new URLSearchParams(),
    );
    assert.equal(seats.body.seats.length, 6);
    const revision = await catalog.pool.query('SELECT revision FROM catalog_revision');
    assert.equal(revision.rows[0].revision, '1');
    const conflicting = structuredClone(commands[0]);
    conflicting.messageId = uuid();
    conflicting.payload.seats[0].priceCents = 1;
    await assert.rejects(reservations.consume(conflicting), { code: 'VALIDATION_ERROR' });
    const unchanged = await reservations.handler.handle(
      'GET',
      ['sessions', commands[0].payload.sessionId, 'seats'],
      {},
      {},
      new URLSearchParams(),
    );
    assert.ok(unchanged.body.seats.every((seat) => seat.priceCents === 5000));
  },
);

test(
  'role do Catálogo não conecta ao banco de Pedidos',
  { skip: !process.env.CATALOG_TEST_DATABASE_URL },
  async () => {
    const connection = new URL(process.env.CATALOG_TEST_DATABASE_URL);
    if (connection.username !== 'catalog_app') {
      return;
    }
    connection.pathname = '/orders';
    const pool = new pg.Pool({ connectionString: connection.href });
    try {
      await assert.rejects(pool.query('SELECT 1'), { code: '42501' });
    } finally {
      await pool.end();
    }
  },
);
