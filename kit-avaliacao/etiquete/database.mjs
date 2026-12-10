import { createHash } from 'node:crypto';
import pg from 'pg';
import { formatId } from './ids.js';

export const id = (value) =>
  formatId(
    createHash('sha256')
      .update('etiquete-kit:' + value)
      .digest('hex'),
  );

export function database(domain, readOnly = false) {
  const connectionString = process.env[domain.toUpperCase() + '_DATABASE_URL'];
  if (!connectionString || process.env.EVALUATION_STACK !== 'etiquete-carga') {
    throw new Error('Use somente a stack descartável etiquete-carga.');
  }
  return new pg.Pool({
    connectionString,
    max: 2,
    options: readOnly ? '-c default_transaction_read_only=on' : undefined,
  });
}
