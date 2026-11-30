import { setTimeout as sleep } from 'node:timers/promises';
import { envelope } from '../../shared/contracts.js';
import { transaction } from './pg.mjs';

export async function enqueue(client, topic, event) {
  await client.query(
    'INSERT INTO message_outbox (message_id, topic, envelope) VALUES ($1, $2, $3)',
    [event.messageId, topic, event],
  );
}

// A Inbox, a mudança de negócio e o evento de resultado usam o mesmo commit.
export function createProcessor(pool, service, execute) {
  return (message, context = {}) =>
    transaction(pool, async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [message.messageId]);

      const previous = await client.query(
        'SELECT envelope, failure FROM message_inbox WHERE message_id = $1',
        [message.messageId],
      );

      const stored = previous.rows[0];

      if (
        stored &&
        !(stored.failure && message.reprocessCount > (stored.envelope.reprocessCount || 0))
      ) {
        return stored.failure;
      }

      if (
        stored &&
        (stored.envelope.aggregateId !== message.aggregateId ||
          stored.envelope.messageType !== message.messageType)
      ) {
        return {
          status: 400,
          code: 'VALIDATION_ERROR',
          message: 'O reprocessamento deve preservar a operação original.',
        };
      }

      const result = await execute(client, message, context);

      // Permite persistir REFUND_PENDING/FAILED antes da próxima tentativa.
      if (result.retry && !context.lastAttempt) {
        return result.retry;
      }

      const event = envelope(result.type, service + '-service', message.aggregateId, result.body, {
        correlationId: message.correlationId,
        messageId: message.messageId,
      });

      await enqueue(client, 'etiquete.' + service + '.events', event);

      await client.query(
        `INSERT INTO message_inbox (message_id, envelope, failure) VALUES ($1, $2, $3)
       ON CONFLICT (message_id) DO UPDATE SET envelope = EXCLUDED.envelope,
         failure = EXCLUDED.failure, processed_at = now()`,
        [message.messageId, message, result.retry || null],
      );

      return result.retry;
    });
}

export function startPublisher(pool, publish) {
  const controller = new AbortController();

  async function publishNext(client) {
    const { rows } = await client.query(
      `SELECT position, topic, envelope FROM message_outbox
       WHERE published_at IS NULL ORDER BY position LIMIT 1 FOR UPDATE`,
    );

    if (!rows.length) {
      return false;
    }

    const row = rows[0];

    await publish(row.topic, row.envelope);
    await client.query('UPDATE message_outbox SET published_at = now() WHERE position = $1', [
      row.position,
    ]);

    return true;
  }

  async function drain() {
    while (!controller.signal.aborted) {
      try {
        if (await transaction(pool, publishNext)) {
          continue;
        }
      } catch (error) {
        console.error('Falha ao publicar Outbox:', error.message);
      }

      await sleep(100, undefined, { signal: controller.signal }).catch((error) => {
        if (error.name !== 'AbortError') {
          throw error;
        }
      });
    }
  }

  const running = drain();

  return async () => {
    controller.abort();
    await running;
  };
}
