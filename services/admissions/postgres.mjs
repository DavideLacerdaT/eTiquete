import { openDatabase, transaction } from '../shared/pg.mjs';
import { createAdmissionHandler, defaultCapacity } from '../../shared/admissions.js';

const columns = `
  admission_id AS "admissionTokenId", event_id AS "eventId", session_id AS "sessionId",
  idempotency_key AS "key", queue_sequence AS sequence, token,
  ready_at::double precision AS "readyAt", deadline::double precision AS deadline
`;

const lookupColumns = {
  token: 'token',
  key: 'idempotency_key',
  admissionTokenId: 'admission_id',
};

function repository(client) {
  return {
    async find(field, value) {
      const { rows } = await client.query(
        `SELECT ${columns} FROM admissions WHERE ${lookupColumns[field]} = $1`,
        [value],
      );
      return rows[0];
    },
    async insert(record) {
      const { rows } = await client.query(
        `INSERT INTO admissions (admission_id, event_id, session_id, idempotency_key, ready_at, deadline)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING ${columns}`,
        [
          record.admissionTokenId,
          record.eventId,
          record.sessionId,
          record.key,
          record.readyAt,
          record.deadline,
        ],
      );
      return rows[0];
    },
    update(record) {
      return client.query(
        'UPDATE admissions SET token = $2, deadline = $3 WHERE admission_id = $1',
        [record.admissionTokenId, record.token, record.deadline],
      );
    },
    async position(record, time) {
      const { rows } = await client.query(
        `SELECT count(*)::integer AS position FROM admissions
         WHERE token IS NULL AND deadline > $1 AND queue_sequence <= $2`,
        [time, record.sequence],
      );
      return rows[0].position;
    },
    async active(time) {
      const { rows } = await client.query(
        `SELECT count(*)::integer AS active, min(deadline)::double precision AS "nextExpiry"
         FROM admissions WHERE token IS NOT NULL AND deadline > $1`,
        [time],
      );
      return rows[0];
    },
    prune(cutoff) {
      return client.query('DELETE FROM admissions WHERE deadline <= $1', [cutoff]);
    },
  };
}

export async function openPostgresAdmissions(env, timeoutMs, deps) {
  const capacity = Number(env.ADMISSIONS_MAX_ACTIVE ?? defaultCapacity);

  if (!Number.isSafeInteger(capacity) || capacity < 1) {
    throw new Error('ADMISSIONS_MAX_ACTIVE deve ser um inteiro positivo.');
  }

  const pool = await openDatabase({
    label: 'Admissions',
    connectionString: env.ADMISSIONS_DATABASE_URL,
    database: 'admissions',
    timeoutMs,
    lockId: 3012,
    schemaUrl: new URL('./schema.sql', import.meta.url),
  });

  const handler = createAdmissionHandler({
    deps,
    capacity,
    run: (action) =>
      transaction(pool, async (client) => {
        await client.query('SELECT pg_advisory_xact_lock(3012)');
        const { rows } = await client.query(
          'SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::double precision AS now',
        );
        return action(repository(client), rows[0].now);
      }),
  });

  return { handler, close: () => pool.end(), check: () => pool.query('SELECT 1') };
}
