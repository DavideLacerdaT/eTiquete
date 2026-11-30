import { readFile } from 'node:fs/promises';
import pg from 'pg';

export function iso(value) {
  return value?.toISOString() ?? null;
}

// Template Method do ciclo de transação: BEGIN, regra do chamador, COMMIT ou ROLLBACK.
export async function transaction(pool, action) {
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const result = await action(client);

    await client.query('COMMIT');

    return result;
  } catch (error) {
    await client.query('ROLLBACK');

    throw error;
  } finally {
    client.release();
  }
}

// Template Method da abertura de um serviço: pool, lock consultivo, schema e seed opcional.
// O chamador informa apenas o que varia (conexão, lock, schema e seed).
export async function openDatabase({
  label,
  connectionString,
  database,
  timeoutMs,
  lockId,
  schemaUrl,
  seed = null,
  messaging = false,
}) {
  const pool = new pg.Pool({
    connectionString,
    database,
    connectionTimeoutMillis: timeoutMs,
    statement_timeout: timeoutMs,
  });

  pool.on('error', (error) => console.error(`${label} PostgreSQL:`, error.message));

  try {
    await transaction(pool, async (client) => {
      await client.query('SELECT pg_advisory_xact_lock($1)', [lockId]);

      await client.query(await readFile(schemaUrl, 'utf8'));

      if (messaging) {
        await client.query(await readFile(new URL('./messages.sql', import.meta.url), 'utf8'));
      }

      if (seed) {
        await seed(client);
      }
    });
  } catch (error) {
    await pool.end();

    throw error;
  }

  return pool;
}
