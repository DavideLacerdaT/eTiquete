import { isUuid, notFound, paginate } from '../../shared/contracts.js';
import { ok } from '../../mocks/core.js';
import { openDatabase, transaction } from '../shared/pg.mjs';
import { createProcessor } from '../shared/messages.mjs';
import { createCommands } from './commands.mjs';
import { createReservationConsumer } from './consume.mjs';
import { createHold } from './hold.mjs';
import { expire, readReservation, seedDemo } from './repository.mjs';
import { createTransition } from './states.mjs';

async function listSeats(client, sessionId) {
  const { rows } = await client.query(
    `SELECT seat_id AS "seatId", section, seat_row AS "row", seat_number AS number,
     status, price_cents AS "priceCents" FROM seats
     WHERE session_id = $1 ORDER BY section, seat_row, seat_number`,
    [sessionId],
  );

  if (!rows.length) {
    return notFound();
  }

  return ok({
    sessionId,
    seats: rows.map((row) => ({ sessionId, ...row })),
  });
}

async function listReservations(client, query) {
  const { rows } = await client.query(
    `SELECT reservation_id FROM reservations
     WHERE ($1::text IS NULL OR username = $1)
     ORDER BY created_at DESC, reservation_id`,
    [query.get('username')],
  );

  const records = [];

  for (const row of rows) {
    records.push(await readReservation(client, row.reservation_id));
  }

  return ok(paginate(records, query));
}

// Fachada do serviço de Reservas: abre o banco, monta os módulos e roteia as requisições.
export async function openPostgresReservations(env, timeoutMs, deps, options = {}) {
  const publishEvents = env.MESSAGING_MODE === 'kafka';

  const pool = await openDatabase({
    label: 'Reservations',
    connectionString: env.RESERVATIONS_DATABASE_URL,
    database: 'reservation',
    timeoutMs,
    lockId: 3013,
    schemaUrl: new URL('./schema.sql', import.meta.url),
    messaging: publishEvents,
    seed: env.RESERVATIONS_SEED_DEMO === 'true' ? seedDemo : null,
  });

  const hold = createHold(pool, deps, publishEvents);

  const transition = createTransition(pool, publishEvents);

  const consume = publishEvents
    ? createProcessor(pool, 'reservations', createReservationConsumer(hold))
    : undefined;

  const handler = {
    async handle(method, parts, body, context, query = new URLSearchParams()) {
      if (method === 'POST' && parts.length === 1 && parts[0] === 'reservations') {
        return hold.handle(body, context);
      }

      if (method === 'POST' && parts.length === 3 && parts[0] === 'reservations') {
        return transition(parts[1], parts[2], body, context);
      }

      if (
        method === 'GET' &&
        ((parts[0] === 'sessions' && parts.length === 3) ||
          (parts[0] === 'reservations' && parts.length === 2)) &&
        !isUuid(parts[1])
      ) {
        return notFound();
      }

      return transaction(pool, async (client) => {
        await expire(client, publishEvents);

        if (
          method === 'GET' &&
          parts[0] === 'sessions' &&
          parts[2] === 'seats' &&
          parts.length === 3
        ) {
          return listSeats(client, parts[1]);
        }

        if (method === 'GET' && parts[0] === 'reservations' && parts.length === 2) {
          return ok(await readReservation(client, parts[1], false, context?.admissionToken));
        }

        if (method === 'GET' && parts[0] === 'reservations' && parts.length === 1) {
          return listReservations(client, query);
        }

        return notFound();
      });
    },

    command: createCommands({ pool, hold: hold.handle, transition, publishEvents }),
  };

  const expiryIntervalMs = options.expiryIntervalMs ?? 5_000;

  let expiryTask = null;

  function sweepExpiredReservations() {
    if (expiryTask) {
      return;
    }

    expiryTask = transaction(pool, (client) => expire(client, publishEvents))
      .catch((error) => {
        console.error('Reservations expiry:', error);
      })
      .finally(() => {
        expiryTask = null;
      });
  }

  const expiryTimer = setInterval(sweepExpiredReservations, expiryIntervalMs);

  expiryTimer.unref();

  sweepExpiredReservations();

  return {
    handler,
    pool,
    consume,
    async close() {
      clearInterval(expiryTimer);

      await expiryTask;

      await pool.end();
    },
    check: () => pool.query('SELECT 1'),
  };
}
