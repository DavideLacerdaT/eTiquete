import { readFile } from 'node:fs/promises';
import { Kafka, logLevel } from 'kafkajs';
import { envelope, requireValue, uuid } from '../shared/contracts.js';
import { validEnvelope } from './shared/domain-kafka.mjs';

const args = process.argv.slice(2);
const file = args[0];
const operator = args[1];
requireValue(
  file && operator && operator.trim().length <= 120,
  'Uso: node services/replay-dlq.mjs arquivo.json operador [--publish]',
);
const deadLetter = JSON.parse(await readFile(file, 'utf8'));
requireValue(
  /^etiquete\.(catalog|reservations|orders|payments|notifications)\.(commands|events)$/.test(
    deadLetter.topic,
  ),
  'Tópico original inválido.',
);
const original = JSON.parse(deadLetter.raw);
requireValue(validEnvelope(original), 'Envelope inválido: corrija a origem antes de reprocessar.');
const event = {
  ...original,
  reprocessCount: (original.reprocessCount || 0) + 1,
  reprocessedAt: new Date().toISOString(),
  reprocessedBy: operator.trim(),
};
const metadata = {
  topic: deadLetter.topic,
  messageId: event.messageId,
  messageType: event.messageType,
  correlationId: event.correlationId,
  reprocessCount: event.reprocessCount,
  reprocessedBy: event.reprocessedBy,
};
if (!args.includes('--publish')) {
  console.log(JSON.stringify({ action: 'preview', ...metadata }));
} else {
  const kafka = new Kafka({
    clientId: 'etiquete-replay-' + uuid(),
    brokers: (process.env.KAFKA_BROKERS || 'localhost:9092').split(','),
    logLevel: logLevel.ERROR,
  });
  const producer = kafka.producer({ idempotent: true, maxInFlightRequests: 1 });
  await producer.connect();
  try {
    const audit = envelope(
      'operation.message.replayed',
      'operations',
      event.aggregateId,
      metadata,
      { correlationId: event.correlationId, messageId: event.messageId },
    );
    await producer.send({
      topic: 'etiquete.operations.events',
      acks: -1,
      messages: [{ key: event.aggregateId, value: JSON.stringify(audit) }],
    });
    await producer.send({
      topic: deadLetter.topic,
      acks: -1,
      messages: [{ key: event.aggregateId, value: JSON.stringify(event) }],
    });
    console.log(JSON.stringify({ action: 'published', ...metadata }));
  } finally {
    await producer.disconnect();
  }
}
