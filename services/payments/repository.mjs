import { canonical, fail, notFound, uuid } from '../../shared/contracts.js';
import { validateCharge } from '../../shared/payment-contract.js';
import { iso } from '../shared/pg.mjs';

export async function readPayment(client, id, lock = false) {
  const { rows } = await client.query(
    `SELECT p.*, r.refund_id, r.refunded_at FROM payments p
     LEFT JOIN refunds r ON r.payment_id = p.payment_id
     WHERE p.payment_id = $1 ` + (lock ? 'FOR UPDATE OF p' : ''),
    [id],
  );

  const row = rows[0];

  if (!row) {
    return notFound();
  }

  return {
    paymentId: row.payment_id,
    orderId: row.order_id,
    reservationId: row.reservation_id,
    amountCents: Number(row.amount_cents),
    currency: row.currency,
    method: row.method,
    status: row.status,
    ...(row.paid_at && { paidAt: iso(row.paid_at) }),
    ...(row.failed_at && { failedAt: iso(row.failed_at) }),
    ...(row.failure_code && { failureCode: row.failure_code }),
    ...(row.refund_id && { refundId: row.refund_id, refundedAt: iso(row.refunded_at) }),
  };
}

export async function reserveCharge(client, body) {
  validateCharge(body);

  const result = await client.query(
    `INSERT INTO payments (payment_id, order_id, reservation_id, amount_cents, currency, method, status)
     VALUES ($1, $2, $3, $4, $5, $6, 'PENDING')
     ON CONFLICT (order_id) DO NOTHING RETURNING payment_id`,
    [uuid(), body.orderId, body.reservationId, body.amountCents, body.currency, body.method],
  );

  const { rows } = await client.query(
    'SELECT payment_id FROM payments WHERE order_id = $1 FOR UPDATE',
    [body.orderId],
  );

  const payment = await readPayment(client, rows[0].payment_id);

  if (
    payment.amountCents !== body.amountCents ||
    payment.reservationId !== body.reservationId.toLowerCase()
  ) {
    fail(409, 'IDEMPOTENCY_KEY_REUSED', 'O pedido já possui uma cobrança com outros valores.');
  }

  return { payment, created: result.rowCount > 0 };
}

export async function reserveRefund(client, id, orderId) {
  // Uma segunda leitura após a trava enxerga o estorno commitado por outra transação.
  const payment = await readPayment(client, id, true);

  if (orderId && payment.orderId !== orderId.toLowerCase()) {
    fail(409, 'INVALID_STATE_TRANSITION', 'O pagamento pertence a outro pedido.');
  }

  if (!['SUCCEEDED', 'REFUND_PENDING', 'REFUNDED'].includes(payment.status)) {
    fail(409, 'INVALID_STATE_TRANSITION', 'Somente pagamentos aprovados podem ser estornados.');
  }

  if (payment.status === 'SUCCEEDED') {
    await client.query("UPDATE payments SET status = 'REFUND_PENDING' WHERE payment_id = $1", [id]);
  }

  return readPayment(client, id);
}

export async function idempotent(client, operation, key, body, action) {
  const fingerprint = canonical(body);

  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [operation + ':' + key]);

  const { rows } = await client.query(
    'SELECT fingerprint, response FROM payment_idempotency WHERE operation = $1 AND idempotency_key = $2',
    [operation, key],
  );

  if (rows.length) {
    if (rows[0].fingerprint !== fingerprint) {
      fail(409, 'IDEMPOTENCY_KEY_REUSED', 'Esta chave já foi usada com outro conteúdo.');
    }

    return rows[0].response;
  }

  const result = await action();

  await client.query(
    'INSERT INTO payment_idempotency (operation, idempotency_key, fingerprint, response) VALUES ($1, $2, $3, $4)',
    [operation, key, fingerprint, result],
  );

  return result;
}

export async function seedDemo(client) {
  const { payments } = await import('../../mocks/fixtures/payments.js');

  for (const p of payments) {
    await client.query(
      `INSERT INTO payments (payment_id, order_id, reservation_id, amount_cents, currency, method, status, paid_at, failed_at, failure_code)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT DO NOTHING`,
      [
        p.paymentId,
        p.orderId,
        p.reservationId,
        p.amountCents,
        p.currency,
        p.method,
        p.status,
        p.paidAt,
        p.failedAt,
        p.failureCode,
      ],
    );
  }
}
