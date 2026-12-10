import { setTimeout as sleep } from 'node:timers/promises';
import { Kafka, logLevel } from 'kafkajs';
import { fail, isUuid, isUtcTimestamp, requireValue } from '../../shared/contracts.js';
import { createProcessor, startPublisher } from './messages.mjs';
import { retryKafkaStartup } from './kafka-startup.mjs';

export function validEnvelope(event) {
  if (
    !event ||
    !isUuid(event.messageId) ||
    !isUuid(event.aggregateId) ||
    !isUuid(event.correlationId) ||
    event.messageVersion !== 1 ||
    !(event.causationId === null || isUuid(event.causationId)) ||
    ![event.messageType, event.producer, event.aggregateType].every(
      (value) => typeof value === 'string' && value.length,
    ) ||
    !isUtcTimestamp(event.occurredAt) ||
    !event.payload ||
    typeof event.payload !== 'object' ||
    Array.isArray(event.payload)
  ) {
    return false;
  }

  if ('reprocessCount' in event || 'reprocessedAt' in event || 'reprocessedBy' in event) {
    return (
      Number.isSafeInteger(event.reprocessCount) &&
      event.reprocessCount > 0 &&
      typeof event.reprocessedBy === 'string' &&
      Boolean(event.reprocessedBy.trim()) &&
      isUtcTimestamp(event.reprocessedAt)
    );
  }

  return true;
}

export async function startDomainKafka({ name, brokers, persistent, partitions = 12 }) {
  requireValue(
    Number.isInteger(partitions) && partitions >= 1 && partitions <= 128,
    'Número de partições Kafka inválido.',
  );
  const kafka = new Kafka({
    clientId: 'etiquete-' + name,
    brokers,
    logLevel: logLevel.ERROR,
    connectionTimeout: 3000,
    requestTimeout: 5000,
  });
  const prefix = 'etiquete.' + name;
  const commands = prefix + '.commands';
  const retry = prefix + '.retry';
  const dlq = prefix + '.dlq';
  const orderEvents = 'etiquete.orders.events';
  const paymentEvents = 'etiquete.payments.events';
  const reservationEvents = 'etiquete.reservations.events';
  const catalogEvents = 'etiquete.catalog.events';
  const subscriptions = {
    catalog: [reservationEvents],
    orders: [paymentEvents, reservationEvents],
    reservations: [commands, catalogEvents],
    payments: [commands],
    notifications: [commands, orderEvents],
  };
  const topics = [...subscriptions[name], retry];
  const supportedCommands = {
    reservations: [
      'reservation.hold',
      'reservation.confirm',
      'reservation.release',
      'reservation.cancel',
    ],
    payments: ['payment.charge', 'payment.refund'],
    notifications: ['notification.send'],
    orders: [],
    catalog: [],
  }[name];

  const admin = kafka.admin();
  await admin.connect();

  try {
    await retryKafkaStartup(() =>
      admin.createTopics({
        topics: [
          ...[...new Set([...topics, prefix + '.events'])].map((topic) => ({
            topic,
            numPartitions: partitions,
          })),
          {
            topic: dlq,
            numPartitions: partitions,
            configEntries: [{ name: 'retention.ms', value: String(7 * 24 * 60 * 60 * 1000) }],
          },
        ],
      }),
    );
    // A criação concorrente pode terminar antes de os líderes aparecerem nos metadados.
    await retryKafkaStartup(async () => {
      const metadata = await admin.fetchTopicMetadata({ topics });
      if (
        metadata.topics.length !== topics.length ||
        metadata.topics.some(
          (topic) =>
            !topic.partitions.length || topic.partitions.some((partition) => partition.leader < 0),
        )
      ) {
        throw Object.assign(new Error('Os tópicos Kafka ainda estão inicializando.'), {
          retriable: true,
        });
      }
    });
  } finally {
    await admin.disconnect();
  }

  const producer = kafka.producer({ idempotent: true, maxInFlightRequests: 1 });

  const groups = {
    reservations: 'reservations-processor',
    notifications: 'notifications-dispatcher',
    orders: 'orders-saga',
    payments: 'payments-processor',
    catalog: 'catalog-inventory',
  };
  const consumer = kafka.consumer({ groupId: groups[name] });
  let ready = false;
  consumer.on(consumer.events.GROUP_JOIN, () => {
    ready = true;
  });
  consumer.on(consumer.events.CRASH, () => {
    ready = false;
  });
  consumer.on(consumer.events.DISCONNECT, () => {
    ready = false;
  });
  consumer.on(consumer.events.STOP, () => {
    ready = false;
  });

  const publish = (topic, event) =>
    producer.send({
      topic,
      acks: -1,
      messages: [
        {
          key: event.aggregateId,
          value: JSON.stringify(event),
          headers: {
            correlationId: event.correlationId,
            messageType: event.messageType,
            messageVersion: '1',
            ...(event.causationId && { causationId: event.causationId }),
          },
        },
      ],
    });

  const recordFailure = createProcessor(
    persistent.pool,
    name,
    async (_client, event, { error }) => ({
      type: event.messageType + '.failed',
      body: { ...event.payload, error },
      retry: error,
    }),
  );

  async function handle({ topic, partition, message }) {
    const raw = message.value?.toString() ?? null;
    const headers = message.headers || {};
    const original =
      topic === retry
        ? {
            topic: headers.originalTopic?.toString(),
            partition: Number(headers.originalPartition),
            offset: headers.originalOffset?.toString(),
          }
        : { topic, partition, offset: message.offset };
    const attempt = topic === retry ? Number(headers.attempt) : 1;

    let event;
    let failure;
    let processed = false;

    try {
      try {
        event = JSON.parse(raw);
      } catch {
        requireValue(false, 'Envelope Kafka inválido.');
      }

      requireValue(
        validEnvelope(event) && message.key?.toString() === event.aggregateId,
        'Envelope Kafka inválido.',
      );
      requireValue(
        Number.isInteger(attempt) &&
          attempt >= 1 &&
          attempt <= 3 &&
          topics.includes(original.topic) &&
          original.topic !== retry,
        'Metadados de retry inválidos.',
      );

      if (
        original.topic === orderEvents &&
        !['order.confirmed', 'order.cancelled'].includes(event.messageType)
      ) {
        return;
      }

      if (original.topic === catalogEvents && event.messageType !== 'catalog.session.created') {
        return;
      }
      if (
        name === 'catalog' &&
        !['inventory.ready', 'catalog.session.created.failed'].includes(event.messageType)
      ) {
        return;
      }
      if (name === 'orders' && original.topic === reservationEvents && !event.payload.orderId) {
        return;
      }

      if (original.topic === commands) {
        requireValue(
          supportedCommands.includes(event.messageType),
          'Comando incompatível com o tópico.',
        );
      }

      requireValue(
        event.payload.orderId === event.aggregateId ||
          ([
            'inventory.ready',
            'catalog.session.created',
            'catalog.session.created.failed',
          ].includes(event.messageType) &&
            event.payload.eventId === event.aggregateId) ||
          (name === 'reservations' &&
            event.messageType === 'reservation.hold' &&
            event.payload.reservationId === event.aggregateId) ||
          (original.topic === paymentEvents && event.payload.error),
        'Pedido incompatível com o agregado.',
      );

      if (topic === retry) {
        const due = Number(headers.retryAt);
        requireValue(Number.isSafeInteger(due), 'Prazo de retry inválido.');
        await sleep(Math.max(0, due - Date.now()));
      }

      failure = await persistent.consume(event, { lastAttempt: attempt === 3 });
      processed = true;
    } catch (error) {
      failure = {
        status: error.status || 503,
        code: error.status ? error.code : 'DEPENDENCY_UNAVAILABLE',
        message: error.status ? error.message : 'Processamento indisponível.',
      };
    }

    console.info(
      JSON.stringify({
        timestamp: new Date().toISOString(),
        service: name,
        level: failure ? 'error' : 'info',
        message: event?.messageType || 'INVALID_ENVELOPE',
        messageId: event?.messageId,
        correlationId: event?.correlationId,
        causationId: event?.causationId,
        orderId: event?.aggregateId,
        paymentId: event?.payload?.paymentId,
        reservationId: event?.payload?.reservationId,
        attempt,
        error: failure?.code,
      }),
    );

    if (!failure) {
      return;
    }

    const key = message.key;
    const occurredAt = new Date().toISOString();

    if (failure.status >= 500 && attempt < 3) {
      // Mesma base e multiplicador do backoff padrão do KafkaJS.
      await producer.send({
        topic: retry,
        acks: -1,
        messages: [
          {
            key,
            value: raw,
            headers: {
              originalTopic: original.topic,
              originalPartition: String(original.partition),
              originalOffset: original.offset,
              attempt: String(attempt + 1),
              retryAt: String(Date.now() + 300 * 2 ** (attempt - 1)),
            },
          },
        ],
      });
      return;
    }

    let persistenceError;

    try {
      if (
        !processed &&
        validEnvelope(event) &&
        ((original.topic === commands && supportedCommands.includes(event.messageType)) ||
          (name === 'reservations' && original.topic === catalogEvents))
      ) {
        await recordFailure(event, { error: failure, lastAttempt: true });
      }

      if (
        original.topic === paymentEvents &&
        validEnvelope(event) &&
        failure.status >= 500 &&
        event.aggregateId === event.payload.orderId
      ) {
        await persistent.processingFailed?.(event, failure);
      }
    } catch (error) {
      // A DLQ também conserva falhas que impediram a gravação no banco do consumidor.
      persistenceError = error.code || 'DEPENDENCY_UNAVAILABLE';
    }

    await producer.send({
      topic: dlq,
      acks: -1,
      messages: [
        {
          key,
          value: JSON.stringify({
            ...original,
            attempts: Number.isInteger(attempt) ? attempt : 1,
            occurredAt,
            reason: failure.code,
            persistenceError,
            raw,
          }),
        },
      ],
    });
  }

  try {
    await producer.connect();
    await consumer.connect();
    await retryKafkaStartup(() => consumer.subscribe({ topics, fromBeginning: true }));

    await consumer.run({
      autoCommit: false,
      partitionsConsumedConcurrently: partitions,
      eachMessage: async (record) => {
        await handle(record);
        await consumer.commitOffsets([
          {
            topic: record.topic,
            partition: record.partition,
            offset: (BigInt(record.message.offset) + 1n).toString(),
          },
        ]);
      },
    });
  } catch (error) {
    await Promise.allSettled([consumer.disconnect(), producer.disconnect()]);
    throw error;
  }

  const stopPublisher = startPublisher(persistent.pool, publish);

  return {
    async check() {
      if (!ready) {
        fail(503, 'DEPENDENCY_UNAVAILABLE', 'O consumidor Kafka não está pronto.');
      }
      const probe = kafka.admin();
      try {
        await probe.connect();
        await probe.fetchTopicMetadata({ topics: [prefix + '.events'] });
      } catch {
        fail(503, 'DEPENDENCY_UNAVAILABLE', 'O broker Kafka está indisponível.');
      } finally {
        await probe.disconnect();
      }
    },
    async close() {
      await consumer.disconnect();
      await stopPublisher();
      await producer.disconnect();
    },
  };
}
