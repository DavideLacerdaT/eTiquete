import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import kafkaJs from 'kafkajs';
import pg from 'pg';
import { createGateway } from '../services/gateway/server.mjs';
import { readConfig } from '../shared/config.js';
import { envelope, uuid } from '../shared/contracts.js';
import { id } from '../mocks/fixtures/identifiers.js';

const { Kafka, logLevel, ConfigResourceTypes } = kafkaJs;

const brokers = process.env.KAFKA_TEST_BROKERS;
const domains = ['orders', 'payments', 'notifications', 'reservations'];
const enabled =
  brokers && domains.every((name) => process.env[name.toUpperCase() + '_TEST_DATABASE_URL']);

async function until(read, accept) {
  const deadline = Date.now() + 30000;
  let value;
  do {
    value = await read();
    if (accept(value)) {
      return value;
    }
    await sleep(75);
  } while (Date.now() < deadline);
  assert.fail('Tempo de espera excedido. Último resultado: ' + JSON.stringify(value));
}

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port;
}

async function launch(name, env) {
  const child = spawn(process.execPath, ['services/server.mjs', name], {
    env: { ...process.env, ...env, PORT: '0', HOST: '127.0.0.1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (chunk) => {
    output = (output + chunk).slice(-6000);
  });
  child.stderr.on('data', (chunk) => {
    output = (output + chunk).slice(-6000);
  });
  const closed = once(child, 'close');

  async function close() {
    child.kill('SIGTERM');
    await closed;
  }

  try {
    const url = await until(() => {
      if (child.exitCode !== null) {
        throw new Error(output);
      }
      return output.match(/http:\/\/127\.0\.0\.1:\d+ \(PostgreSQL\)/)?.[0].split(' ')[0];
    }, Boolean);
    return { url, close };
  } catch (error) {
    await close();
    throw new Error(output || error.message, { cause: error });
  }
}

test(
  'Gateway, SAGA, PostgreSQL e Kafka processam compra, cancelamento e reprocessamento da DLQ',
  { skip: !enabled, timeout: 150000 },
  async (t) => {
    const env = {
      DATA_MODE: 'mock',
      RESERVATIONS_MODE: 'live',
      RESERVATIONS_SEED_DEMO: 'true',
      ORDERS_MODE: 'live',
      PAYMENTS_MODE: 'live',
      NOTIFICATIONS_MODE: 'live',
      MESSAGING_MODE: 'kafka',
      KAFKA_BROKERS: brokers,
      DEPENDENCY_TIMEOUT_MS: '15000',
      MOCK_SCENARIO: 'happy-path',
    };
    const running = new Map();
    const databases = [];
    const schema = 'integration_' + uuid().replaceAll('-', '');
    const hubConfig = readConfig(env);
    const hub = createGateway(hubConfig, { allowMockCommands: true });
    env.MOCK_BASE_URL = await listen(hub);
    let gateway;

    t.after(async () => {
      await Promise.all([...running.values()].map((service) => service.close()));
      await Promise.all(
        [hub, gateway]
          .filter(Boolean)
          .map((server) => new Promise((resolve) => server.close(resolve))),
      );
      for (const database of databases) {
        await database.query('DROP SCHEMA ' + schema + ' CASCADE');
        await database.end();
      }
    });

    for (const name of domains) {
      const prefix = name.toUpperCase();
      const url = new URL(process.env[prefix + '_TEST_DATABASE_URL']);
      const database = new pg.Pool({ connectionString: url.toString() });
      await database.query('CREATE SCHEMA ' + schema);
      databases.push(database);
      url.searchParams.set('options', '-csearch_path=' + schema);
      env[prefix + '_DATABASE_URL'] = url.toString();
    }

    async function start(name, scenario) {
      const previous = running.get(name);
      if (previous) {
        await previous.close();
      }
      const service = await launch(name, { ...env, MOCK_SCENARIO: scenario });
      running.set(name, service);
      env[name.toUpperCase() + '_URL'] = service.url;
      hubConfig.dependencies[name].url = service.url;
      return service.url;
    }

    await start('reservations', 'happy-path');
    await start('payments', 'happy-path');
    await start('orders', 'happy-path');
    await start('notifications', 'happy-path');
    const config = readConfig(env);
    gateway = createGateway(config);
    const url = await listen(gateway);
    const username = 'marina-' + uuid();
    const correlationId = uuid();

    async function api(method, path, body, extra = {}) {
      const response = await fetch(url + '/api/v1' + path, {
        method,
        headers: {
          'Content-Type': 'application/json',
          'X-Correlation-Id': correlationId,
          'Idempotency-Key': uuid(),
          ...extra,
        },
        body: body && JSON.stringify(body),
      });
      const value = await response.json();
      assert.ok(response.ok, JSON.stringify(value));
      assert.equal(response.headers.get('x-correlation-id'), correlationId);
      return value;
    }

    const sessionId = id(2, 1);
    const items = [{ sessionId, seatIds: [id(4, 1)] }];
    const admission = await api('POST', '/admissions', { eventId: id(1, 1), sessionId });
    const headers = { 'X-Admission-Token': admission.token };
    const held = await api('POST', '/reservations', { username, items }, headers);
    const order = await api(
      'POST',
      '/orders',
      { username, items, reservationId: held.reservationId, paymentMethod: 'SIMULATED' },
      headers,
    );
    const readOrder = () => api('GET', '/orders/' + order.orderId);
    const confirmed = await until(readOrder, (value) => value.status === 'CONFIRMED');
    const notices = () => api('GET', '/notifications?username=' + username);
    const first = await until(notices, (value) => value.items.length === 1);
    assert.equal(first.items[0].template, 'ORDER_CONFIRMED');
    assert.equal(first.items[0].status, 'SENT');
    assert.equal((await api('GET', '/payments/' + confirmed.paymentId)).status, 'SUCCEEDED');

    await api('POST', '/orders/' + order.orderId + '/cancel', { reason: 'CUSTOMER_REQUEST' });
    await until(readOrder, (value) => value.status === 'CANCELLED');
    const cancelled = await until(notices, (value) => value.items.length === 2);
    assert.equal(cancelled.items[0].template, 'ORDER_CANCELLED');
    assert.ok((await api('GET', '/payments/' + confirmed.paymentId)).refundId);

    const kafka = new Kafka({ brokers: brokers.split(','), logLevel: logLevel.ERROR });
    const producer = kafka.producer();
    const observer = kafka.consumer({ groupId: 'integration-' + uuid() });
    const dlq = [];
    await producer.connect();
    await observer.connect();
    t.after(async () => {
      await observer.disconnect();
      await producer.disconnect();
    });
    await observer.subscribe({
      topics: ['etiquete.notifications.dlq', 'etiquete.payments.dlq'],
      fromBeginning: true,
    });
    await observer.run({
      eachMessage: async ({ message }) => {
        dlq.push(JSON.parse(message.value.toString()));
      },
    });

    const admin = kafka.admin();
    await admin.connect();
    try {
      const retention = await admin.describeConfigs({
        resources: [
          {
            type: ConfigResourceTypes.TOPIC,
            name: 'etiquete.notifications.dlq',
            configNames: ['retention.ms'],
          },
        ],
      });
      const entry = retention.resources[0].configEntries.find(
        (item) => item.configName === 'retention.ms',
      );
      assert.equal(entry.configValue, '604800000');
    } finally {
      await admin.disconnect();
    }

    const invalid = uuid();
    await producer.send({
      topic: 'etiquete.notifications.commands',
      messages: [{ key: invalid, value: invalid }],
    });
    const invalidRecord = await until(() => dlq.find((item) => item.raw === invalid), Boolean);
    assert.equal(invalidRecord.attempts, 1);
    assert.equal(invalidRecord.reason, 'VALIDATION_ERROR');

    const paymentRequest = {
      orderId: uuid(),
      reservationId: uuid(),
      amountCents: 900,
      currency: 'BRL',
      method: 'SIMULATED',
    };
    const stableKey = { 'Idempotency-Key': uuid() };
    const acceptedPayment = await api('POST', '/payments', paymentRequest, stableKey);
    assert.equal(acceptedPayment.status, 'PENDING');
    const readPayment = () => api('GET', '/payments/' + acceptedPayment.paymentId);
    await until(readPayment, (value) => value.status === 'SUCCEEDED');
    assert.deepEqual(await api('POST', '/payments', paymentRequest, stableKey), acceptedPayment);
    const acceptedRefund = await api('POST', '/payments/' + acceptedPayment.paymentId + '/refund', {
      reason: 'CUSTOMER_REQUEST',
    });
    assert.equal(acceptedRefund.status, 'REFUND_PENDING');
    await until(readPayment, (value) => value.status === 'REFUNDED');

    async function purchase(seat, expiresInSeconds) {
      const customer = 'cliente-' + uuid();
      const selection = [{ sessionId, seatIds: [id(4, seat)] }];
      const token = await api('POST', '/admissions', { eventId: id(1, 1), sessionId });
      const admissionHeaders = { 'X-Admission-Token': token.token };
      const reservation = await api(
        'POST',
        '/reservations',
        { username: customer, items: selection, expiresInSeconds },
        admissionHeaders,
      );
      const accepted = await api(
        'POST',
        '/orders',
        {
          username: customer,
          items: selection,
          reservationId: reservation.reservationId,
          paymentMethod: 'SIMULATED',
        },
        admissionHeaders,
      );
      return () => api('GET', '/orders/' + accepted.orderId);
    }

    config.dependencies.payments.url = await start('payments', 'payment-declined');
    const declinedOrder = await purchase(3, 600);
    const declined = await until(declinedOrder, (value) => value.status === 'CANCELLED');
    assert.equal((await api('GET', '/payments/' + declined.paymentId)).status, 'FAILED');
    assert.equal((await api('GET', '/reservations/' + declined.reservationId)).status, 'RELEASED');

    config.dependencies.payments.url = await start('payments', 'late-payment');
    const lateOrder = await purchase(5, 2);
    const late = await until(lateOrder, (value) => value.status === 'CANCELLED');
    assert.equal((await api('GET', '/payments/' + late.paymentId)).status, 'REFUNDED');
    const timeline = await api('GET', '/orders/' + late.orderId + '/timeline');
    assert.ok(timeline.items.some((step) => step.status === 'REFUND_PENDING'));
    assert.ok(timeline.items.every((step) => step.status !== 'CONFIRMED'));

    config.dependencies.payments.url = await start('payments', 'refund-failed');
    const pendingOrder = await purchase(6, 600);
    const paid = await until(pendingOrder, (value) => value.status === 'CONFIRMED');
    await api('POST', '/orders/' + paid.orderId + '/cancel', { reason: 'CUSTOMER_REQUEST' });
    const pending = await until(
      pendingOrder,
      (value) => value.sagaStatus === 'MANUAL_INTERVENTION',
    );
    assert.equal(pending.status, 'REFUND_PENDING');
    const refundFailure = await until(
      () =>
        dlq.find(
          (row) => row.topic === 'etiquete.payments.commands' && row.raw.includes(paid.orderId),
        ),
      Boolean,
    );
    assert.equal(refundFailure.attempts, 3);
    const refund = JSON.parse(refundFailure.raw);
    config.dependencies.payments.url = await start('payments', 'happy-path');
    await producer.send({
      topic: refundFailure.topic,
      messages: [
        {
          key: paid.orderId,
          value: JSON.stringify({
            ...refund,
            reprocessedAt: new Date().toISOString(),
            reprocessedBy: 'teste',
            reprocessCount: 1,
          }),
        },
      ],
    });
    await until(pendingOrder, (value) => value.status === 'CANCELLED');
    assert.ok((await api('GET', '/reservations/' + paid.reservationId)).cancelledAt);

    config.dependencies.notifications.url = await start('notifications', 'notification-failed');
    const orderId = uuid();
    const send = envelope(
      'notification.send',
      'orders-service',
      orderId,
      { orderId, username, template: 'ORDER_CONFIRMED', data: {} },
      { correlationId },
    );
    const publish = (event) =>
      producer.send({
        topic: 'etiquete.notifications.commands',
        messages: [{ key: orderId, value: JSON.stringify(event) }],
      });
    await publish(send);
    const record = await until(
      () => dlq.find((item) => item.raw.includes(send.messageId)),
      Boolean,
    );
    assert.equal(record.attempts, 3);
    assert.equal(record.topic, 'etiquete.notifications.commands');
    assert.equal(record.reason, 'DELIVERY_FAILED');
    const failed = (await notices()).items.find((item) => item.orderId === orderId);
    assert.equal(failed.status, 'FAILED');

    config.dependencies.notifications.url = await start('notifications', 'happy-path');
    const reprocessed = {
      ...send,
      reprocessedAt: new Date().toISOString(),
      reprocessedBy: 'teste',
      reprocessCount: 1,
    };
    await publish(reprocessed);
    await publish(reprocessed);
    const recovered = await until(
      () => api('GET', '/notifications/' + failed.notificationId),
      (value) => value.status === 'SENT',
    );
    assert.equal(recovered.createdAt, failed.createdAt);
    assert.equal((await notices()).items.filter((item) => item.orderId === orderId).length, 1);
  },
);
