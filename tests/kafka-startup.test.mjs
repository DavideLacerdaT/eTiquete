import test from 'node:test';
import assert from 'node:assert/strict';
import { retryKafkaStartup } from '../services/shared/kafka-startup.mjs';

test('inicialização aguarda metadados transitórios sem ocultar falhas permanentes', async () => {
  let calls = 0;
  const result = await retryKafkaStartup(
    () => {
      calls++;
      if (calls < 3) {
        throw Object.assign(new Error('UNKNOWN_TOPIC_OR_PARTITION'), { retriable: true });
      }
      return 'ready';
    },
    { attempts: 3, delayMs: 0 },
  );
  assert.equal(result, 'ready');
  assert.equal(calls, 3);

  const permanent = new Error('TOPIC_AUTHORIZATION_FAILED');
  calls = 0;
  await assert.rejects(
    retryKafkaStartup(
      () => {
        calls++;
        throw permanent;
      },
      { attempts: 3, delayMs: 0 },
    ),
    (error) => error === permanent,
  );
  assert.equal(calls, 1);

  const unavailable = Object.assign(new Error('Broker indisponível'), { retriable: true });
  calls = 0;
  await assert.rejects(
    retryKafkaStartup(
      () => {
        calls++;
        throw unavailable;
      },
      { attempts: 3, delayMs: 0 },
    ),
    (error) => error === unavailable,
  );
  assert.equal(calls, 3);
});
