import { createServer } from 'node:http';
import { database, id } from './database.mjs';
import { locations } from './ids.js';

// Ferramenta de inspeção externa. Não participa de reservas, pedidos ou pagamentos.
const reservations = database('reservations', true);
const payments = database('payments', true);

const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url, 'http://observer');
    if (
      request.method !== 'GET' ||
      url.pathname !== '/_teste/vendas' ||
      request.headers['x-chave-teste'] !== process.env.EVALUATION_TOKEN
    ) {
      response.writeHead(404).end();
      return;
    }
    const eventId = url.searchParams.get('evento_id');
    if (!locations[eventId]) {
      response.writeHead(404).end();
      return;
    }
    const sessionId = id(eventId + ':session');
    const all = await reservations.query(
      `SELECT r.reservation_id, r.username, r.status, r.cancelled_at,
      ri.idempotency_key, rs.seat_id, s.section, s.seat_row, s.seat_number
      FROM reservations r JOIN reservation_seats rs USING (reservation_id)
      JOIN seats s ON s.session_id = rs.session_id AND s.seat_id = rs.seat_id
      LEFT JOIN reservation_idempotency ri ON ri.operation = 'hold' AND ri.response->>'reservationId' = r.reservation_id::text
      WHERE rs.session_id = $1 ORDER BY r.reservation_id, rs.seat_id`,
      [sessionId],
    );
    const records = new Map();
    const sales = [];
    for (const row of all.rows) {
      const label = `${locations[eventId]}-${row.section}-${row.seat_row}-${row.seat_number}`;
      const status = row.cancelled_at
        ? 'cancelada'
        : { HELD: 'reservada', CONFIRMED: 'confirmada', RELEASED: 'recusada', EXPIRED: 'expirada' }[
            row.status
          ];
      if (!records.has(row.reservation_id)) {
        records.set(row.reservation_id, {
          reserva_id: row.reservation_id,
          status,
          assento_ids: [],
          idempotency_key: row.idempotency_key,
        });
      }
      records.get(row.reservation_id).assento_ids.push(label);
      if (status === 'confirmada') {
        sales.push({
          reserva_id: row.reservation_id,
          assento_id: label,
          usuario_id: row.username,
          idempotency_key: row.idempotency_key,
        });
      }
    }
    const charges = await payments.query(
      `SELECT payment_id, reservation_id, amount_cents FROM payments WHERE status IN ('SUCCEEDED', 'REFUND_PENDING') AND reservation_id = ANY($1::uuid[])`,
      [[...records.keys()]],
    );
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(
      JSON.stringify({
        evento_id: eventId,
        vendas: sales,
        reservas: [...records.values()],
        pagamentos_aprovados: charges.rows.map((row) => ({
          reserva_id: row.reservation_id,
          valor: Number(row.amount_cents),
          idempotency_key: row.payment_id,
        })),
      }),
    );
  } catch (error) {
    console.error(error);
    response.writeHead(500).end(JSON.stringify({ error: error.message }));
  }
});
server.listen(8090, '0.0.0.0');
process.on('SIGTERM', () =>
  server.close(async () => {
    await Promise.all([reservations.end(), payments.end()]);
  }),
);
