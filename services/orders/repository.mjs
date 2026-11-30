import { fail, notFound } from '../../shared/contracts.js';
import { accepted } from '../../mocks/core.js';
import { iso } from '../shared/pg.mjs';
import { labels, steps } from './states.mjs';

const orderColumns = `
  order_id AS "orderId", saga_id AS "sagaId", reservation_id AS "reservationId",
  payment_id AS "paymentId", username, items, amount_cents AS "amountCents", status,
  saga_status AS "sagaStatus", failure_code AS "failureCode", cancel_reason AS "cancelReason",
  notification_error AS "notificationError", last_error AS "lastError",
  correlation_id AS "correlationId", created_at AS "createdAt", confirmed_at AS "confirmedAt"
`;

function present(row) {
  const order = {
    orderId: row.orderId,
    sagaId: row.sagaId,
    reservationId: row.reservationId,
    username: row.username,
    items: row.items,
    amountCents: row.amountCents,
    status: row.status,
    sagaStatus: row.sagaStatus,
    createdAt: iso(row.createdAt),
  };

  if (row.paymentId) {
    order.paymentId = row.paymentId;
  }

  if (row.confirmedAt) {
    order.confirmedAt = iso(row.confirmedAt);
  }

  if (row.failureCode) {
    order.failureCode = row.failureCode;
  }

  if (row.correlationId) {
    order.correlationId = row.correlationId;
  }

  if (row.cancelReason) {
    order.cancelReason = row.cancelReason;
  }

  if (row.notificationError) {
    order.notificationError = row.notificationError;
  }

  if (row.lastError) {
    order.lastError = row.lastError;
  }

  return order;
}

// Devolve a resposta guardada quando a chave de idempotência já foi usada com o mesmo conteúdo.
export function replay(stored, fingerprint) {
  if (!stored) {
    return null;
  }

  if (stored.fingerprint !== fingerprint) {
    fail(409, 'IDEMPOTENCY_KEY_REUSED', 'Esta chave já foi usada com outro conteúdo.');
  }

  return accepted(stored.response);
}

export async function storeIdempotency(client, operation, key, fingerprint, response) {
  await client.query(
    `INSERT INTO order_idempotency (operation, idempotency_key, fingerprint, response)
     VALUES ($1, $2, $3, $4::jsonb)`,
    [operation, key, fingerprint, JSON.stringify(response)],
  );
}

export async function appendTimeline(client, orderId, status, occurredAt = null) {
  await client.query(
    `INSERT INTO order_timeline (order_id, position, status, label, occurred_at)
     VALUES (
       $1,
       (SELECT COALESCE(MAX(position), 0) + 1 FROM order_timeline WHERE order_id = $1),
       $2,
       $3,
       COALESCE($4::timestamptz, now())
     )`,
    [orderId, status, labels[status], occurredAt],
  );
}

export async function readOrder(client, orderId, lock = false) {
  const { rows } = await client.query(
    `SELECT ${orderColumns} FROM orders WHERE order_id = $1 ${lock ? 'FOR UPDATE' : ''}`,
    [orderId],
  );

  if (!rows.length) {
    return notFound();
  }

  return present(rows[0]);
}

export async function readIdempotency(client, operation, key) {
  const { rows } = await client.query(
    `SELECT fingerprint, response FROM order_idempotency
     WHERE operation = $1 AND idempotency_key = $2`,
    [operation, key],
  );

  return rows[0] || null;
}

export async function listOrders(client, username) {
  const { rows } = await client.query(
    `SELECT order_id FROM orders
     WHERE ($1::text IS NULL OR username = $1)
     ORDER BY created_at DESC, order_id DESC`,
    [username],
  );

  const records = [];

  for (const row of rows) {
    records.push(await readOrder(client, row.order_id));
  }

  return records;
}

export async function readTimeline(client, orderId) {
  const { rows } = await client.query(
    `SELECT status, label, occurred_at AS "occurredAt"
     FROM order_timeline WHERE order_id = $1 ORDER BY position`,
    [orderId],
  );

  return rows.map((row) => ({
    status: row.status,
    label: row.label,
    occurredAt: iso(row.occurredAt),
  }));
}

export async function seedDemo(client) {
  const { orders } = await import('../../mocks/fixtures/orders.js');

  for (const order of orders) {
    const inserted = await client.query(
      `INSERT INTO orders (
         order_id, saga_id, reservation_id, payment_id, username, items, amount_cents,
         status, saga_status, current_step, failure_code, created_at, confirmed_at
       ) VALUES (
         $1, $1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9, $10, $11, $12
       )
       ON CONFLICT (order_id) DO NOTHING
       RETURNING order_id`,
      [
        order.orderId,
        order.reservationId,
        order.paymentId,
        order.username,
        JSON.stringify(order.items),
        order.amountCents,
        order.status,
        order.sagaStatus,
        steps[order.status],
        order.failureCode || null,
        order.createdAt,
        order.confirmedAt || null,
      ],
    );

    if (!inserted.rows.length) {
      continue;
    }

    await client.query(
      `INSERT INTO order_timeline (order_id, position, status, label, occurred_at)
       VALUES ($1, 1, 'PENDING', $2, $3), ($1, 2, $4, $5, $6)`,
      [
        order.orderId,
        labels.PENDING,
        order.createdAt,
        order.status,
        labels[order.status],
        order.confirmedAt || order.createdAt,
      ],
    );
  }
}
