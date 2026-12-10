import { notFound, isUuid, paginationParams, uuid } from '../../shared/contracts.js';
import { notificationContent, notificationIntent } from '../../shared/notification-contract.js';
import { ok } from '../../shared/responses.js';
import { createProcessor } from '../shared/messages.mjs';
import { openDatabase, transaction, iso } from '../shared/pg.mjs';

function present(row) {
  return {
    notificationId: row.notification_id,
    orderId: row.order_id,
    username: row.username,
    template: row.template,
    title: row.title,
    message: row.message,
    status: row.status,
    createdAt: iso(row.created_at),
    sentAt: iso(row.sent_at),
    failureCode: row.failure_code,
  };
}

async function deliver(client, _event, { payload }) {
  const content = notificationContent(payload);
  // A entrega é a caixa de entrada da aplicação, persistida neste domínio.

  const { rows } = await client.query(
    `INSERT INTO notifications (notification_id, order_id, username, template, title, message, status, sent_at, failure_code)
     VALUES ($1,$2,$3,$4,$5,$6,'SENT',now(),NULL)
     ON CONFLICT (order_id, template) DO UPDATE SET
       status = EXCLUDED.status, sent_at = EXCLUDED.sent_at, failure_code = EXCLUDED.failure_code
     WHERE notifications.status = 'FAILED'
     RETURNING *`,
    [uuid(), payload.orderId, payload.username, payload.template, content.title, content.message],
  );

  let record = rows[0];

  if (!record) {
    const previous = await client.query(
      'SELECT * FROM notifications WHERE order_id = $1 AND template = $2',
      [payload.orderId, payload.template],
    );
    record = previous.rows[0];
  }

  const body = present(record);

  return { type: 'notification.sent', body };
}

export async function openPostgresNotifications(env, timeoutMs, deps) {
  const pool = await openDatabase({
    label: 'Notifications',
    database: 'notification',
    connectionString: env.NOTIFICATIONS_DATABASE_URL,
    lockId: 3016,
    timeoutMs,
    schemaUrl: new URL('./schema.sql', import.meta.url),
    messaging: true,
  });

  const processMessage = createProcessor(pool, 'notifications', deliver);

  async function consume(event, context) {
    const payload = await notificationIntent(event.messageType, event.payload, event, deps);
    return processMessage(event, { ...context, payload });
  }

  async function handle(method, parts, body, context, query = new URLSearchParams()) {
    if (method !== 'GET' || parts[0] !== 'notifications') {
      return notFound();
    }

    if (parts.length === 2 && isUuid(parts[1])) {
      const { rows } = await pool.query('SELECT * FROM notifications WHERE notification_id = $1', [
        parts[1],
      ]);
      return ok(present(rows[0] || notFound()));
    }

    if (parts.length !== 1) {
      return notFound();
    }

    const { page, limit } = paginationParams(query);
    const username = query.get('username') || null;

    return transaction(pool, async (client) => {
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');

      const filter = ' FROM notifications WHERE ($1::text IS NULL OR username = $1)';
      const count = await client.query('SELECT count(*) AS total' + filter, [username]);
      const totalItems = Number(count.rows[0].total);
      const offset = Math.min((page - 1) * limit, totalItems);
      const { rows } = await client.query(
        'SELECT *' + filter + ' ORDER BY created_at DESC, notification_id DESC LIMIT $2 OFFSET $3',
        [username, limit, offset],
      );

      return ok({
        items: rows.map(present),
        pagination: { page, limit, totalItems, totalPages: Math.ceil(totalItems / limit) },
      });
    });
  }

  return {
    pool,
    consume,
    handler: { handle },
    close: () => pool.end(),
    check: () => pool.query('SELECT 1'),
  };
}
