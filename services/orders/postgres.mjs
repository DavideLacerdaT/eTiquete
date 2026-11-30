import { isUuid, notFound, paginate } from '../../shared/contracts.js';
import { ok, taskRunner } from '../../mocks/core.js';
import { openDatabase, transaction } from '../shared/pg.mjs';
import { createCommands } from './commands.mjs';
import { listOrders, readOrder, readTimeline, seedDemo } from './repository.mjs';
import { createSaga } from './saga.mjs';

// Fachada do serviço de Pedidos: abre o banco, monta os módulos e roteia as requisições.
export async function openPostgresOrders(env, timeoutMs, deps) {
  const pool = await openDatabase({
    label: 'Orders',
    connectionString: env.ORDERS_DATABASE_URL,
    database: 'orders',
    timeoutMs,
    lockId: 3014,
    schemaUrl: new URL('./schema.sql', import.meta.url),
    seed: env.ORDERS_SEED_DEMO === 'true' ? seedDemo : null,
  });

  const tasks = taskRunner();

  const saga = createSaga({ pool, deps });

  const { createOrder, cancelOrder } = createCommands({ pool, deps, saga, tasks });

  const handler = {
    async handle(method, parts, body, context, query = new URLSearchParams()) {
      if (method === 'POST' && parts.length === 1 && parts[0] === 'orders') {
        return createOrder(body, context);
      }

      if (
        method === 'POST' &&
        parts[0] === 'orders' &&
        parts[2] === 'cancel' &&
        parts.length === 3
      ) {
        return cancelOrder(parts[1], body, context);
      }

      if (parts[0] !== 'orders') {
        return notFound();
      }

      if (parts.length > 1 && !isUuid(parts[1])) {
        return notFound();
      }

      return transaction(pool, async (client) => {
        if (method === 'GET' && parts.length === 1) {
          const records = await listOrders(client, query.get('username') || null);

          return ok(paginate(records, query));
        }

        if (method === 'GET' && parts.length === 2) {
          return ok(await readOrder(client, parts[1]));
        }

        if (method === 'GET' && parts[2] === 'timeline' && parts.length === 3) {
          await readOrder(client, parts[1]);

          return ok({ orderId: parts[1], items: await readTimeline(client, parts[1]) });
        }

        return notFound();
      });
    },
  };

  return {
    handler,
    close: () => pool.end(),
    check: () => pool.query('SELECT 1'),
    settled: () => tasks.settled(),
  };
}
