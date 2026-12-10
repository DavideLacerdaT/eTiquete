import pg from 'pg';
import { randomUUID } from 'node:crypto';
import { after } from 'node:test';

// Cada processo de testes usa seus próprios schemas, sem tocar nos dados da stack.
const namespaces = [];
for (const name of [
  'CATALOG',
  'ADMISSIONS',
  'RESERVATIONS',
  'ORDERS',
  'PAYMENTS',
  'NOTIFICATIONS',
]) {
  const key = name + '_TEST_DATABASE_URL';
  if (!process.env[key]) {
    continue;
  }
  const original = process.env[key];
  const schema = 'test_' + randomUUID().replaceAll('-', '');
  const pool = new pg.Pool({ connectionString: original });
  await pool.query('CREATE SCHEMA "' + schema + '"');
  await pool.end();
  const connection = new URL(original);
  connection.searchParams.set('options', '-c search_path=' + schema);
  process.env[key] = connection.href;
  namespaces.push({ original, schema });
}
after(async () => {
  for (const { original, schema } of namespaces) {
    const pool = new pg.Pool({ connectionString: original });
    await pool.query('DROP SCHEMA "' + schema + '" CASCADE');
    await pool.end();
  }
});
