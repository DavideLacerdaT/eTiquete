import { fail } from '../../shared/contracts.js';
import { transaction } from '../shared/pg.mjs';
import { appendTimeline, readOrder } from './repository.mjs';
import { assertTransition, steps } from './states.mjs';

// Aplica uma transição de status com trava de linha, e registra na linha do tempo.
// O UPDATE só acontece se o pedido ainda estiver no status de origem, então duas
// execuções concorrentes da SAGA nunca avançam o mesmo pedido duas vezes.
export function createTransition(pool) {
  return async function transition(orderId, from, status, sagaStatus, extra = {}) {
    assertTransition(from, status);

    return transaction(pool, async (client) => {
      const current = await readOrder(client, orderId, true);

      if (current.status !== from) {
        fail(409, 'INVALID_STATE_TRANSITION', 'A transição do pedido não é permitida.');
      }

      const confirmedAt = status === 'CONFIRMED' ? new Date().toISOString() : null;

      const { rowCount } = await client.query(
        `UPDATE orders
         SET status = $3,
             saga_status = $4,
             current_step = $5,
             failure_code = COALESCE($6, failure_code),
             cancel_reason = COALESCE($7, cancel_reason),
             confirmed_at = COALESCE($8::timestamptz, confirmed_at),
             attempts = attempts + 1,
             updated_at = now()
         WHERE order_id = $1
           AND status = $2
           AND ($3 <> 'CONFIRMED' OR payment_id IS NOT NULL)`,
        [
          orderId,
          from,
          status,
          sagaStatus,
          steps[status],
          extra.failureCode || null,
          extra.cancelReason || null,
          confirmedAt,
        ],
      );

      if (!rowCount) {
        fail(409, 'INVALID_STATE_TRANSITION', 'A transição do pedido não é permitida.');
      }

      await appendTimeline(client, orderId, status, confirmedAt);

      return readOrder(client, orderId);
    });
  };
}

// Sinaliza que a SAGA parou e precisa de atenção humana. Nunca altera pedidos confirmados.
export async function markManual(pool, orderId, code) {
  await pool.query(
    `UPDATE orders
     SET saga_status = 'MANUAL_INTERVENTION',
         current_step = 'manual_intervention',
         last_error = $2,
         attempts = attempts + 1,
         updated_at = now()
     WHERE order_id = $1 AND status <> 'CONFIRMED'`,
    [orderId, code],
  );
}
