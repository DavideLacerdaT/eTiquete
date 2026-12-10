import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { uuid } from '../shared/contracts.js';
import { Kafka, logLevel } from 'kafkajs';

const base = process.env.INTEGRATION_BASE_URL;
const admin = process.env.ADMIN_API_TOKEN;

test(
  'Kafka envia envelope inválido para DLQ com origem, motivo e tentativa preservados',
  {
    skip: !process.env.KAFKA_TEST_BROKERS || !base,
    timeout: 30000,
  },
  async (t) => {
    const kafka = new Kafka({
      clientId: 'integration-dlq',
      brokers: process.env.KAFKA_TEST_BROKERS.split(','),
      logLevel: logLevel.ERROR,
    });
    const consumer = kafka.consumer({ groupId: 'integration-dlq-' + uuid() });
    const producer = kafka.producer();
    t.after(async () => {
      await consumer.disconnect();
      await producer.disconnect();
    });
    const marker = uuid();
    const raw = JSON.stringify({ marker });
    let timer;
    let resolveResult;
    const received = new Promise((resolve, reject) => {
      resolveResult = resolve;
      timer = setTimeout(() => reject(new Error('Mensagem não chegou à DLQ')), 25000);
    });
    t.after(() => clearTimeout(timer));
    await consumer.connect();
    await consumer.subscribe({ topic: 'etiquete.payments.dlq', fromBeginning: true });
    await consumer.run({
      eachMessage: async ({ message }) => {
        const record = JSON.parse(message.value.toString());
        if (record.raw === raw) {
          resolveResult(record);
        }
      },
    });
    await producer.connect();
    await producer.send({
      topic: 'etiquete.payments.commands',
      acks: -1,
      messages: [{ key: marker, value: raw }],
    });
    const record = await received;
    assert.equal(record.reason, 'VALIDATION_ERROR');
    assert.equal(record.topic, 'etiquete.payments.commands');
    assert.equal(record.attempts, 1);
    assert.equal(typeof record.partition, 'number');
    assert.equal(typeof record.offset, 'string');
  },
);
async function request(method, path, body, headers = {}) {
  const response = await fetch(base + '/api/v1' + path, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-Correlation-Id': uuid(), ...headers },
    ...(body !== undefined && { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(15000),
  });
  return { status: response.status, body: await response.json() };
}
async function until(load, predicate, description) {
  const deadline = Date.now() + 60000;
  let last;
  while (Date.now() < deadline) {
    last = await load();
    if (predicate(last)) {
      return last;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  assert.fail(description + ': ' + JSON.stringify(last));
}

test(
  'HTTP + PostgreSQL + Kafka: evento sem sementes, inventário, concorrência, compra, notificação e estorno',
  { skip: !base, timeout: 180000 },
  async () => {
    const name = 'Integração ' + uuid();
    const eventBody = {
      title: name,
      description: 'Evento registrado pelo teste integrado.',
      category: 'Música',
      venue: { name: 'Teatro de integração', city: 'Salvador', address: 'Rua dos testes, 10' },
      sessions: [0, 1].map((day) => ({
        startsAt: new Date(Date.now() + (day + 2) * 86400000).toISOString(),
        priceCents: 5000,
        sections: [{ name: 'Plateia', rows: 2, seatsPerRow: 3 }],
      })),
    };
    assert.equal(
      (await request('POST', '/events', eventBody, { 'Idempotency-Key': uuid() })).status,
      401,
    );
    const headers = { Authorization: 'Bearer ' + admin, 'Idempotency-Key': uuid() };
    const [first, replay] = await Promise.all([
      request('POST', '/events', eventBody, headers),
      request('POST', '/events', eventBody, headers),
    ]);
    assert.equal(first.status, 202, JSON.stringify(first.body));
    assert.deepEqual(first, replay);
    assert.equal(
      (await request('POST', '/events', { ...eventBody, title: 'Outro' }, headers)).status,
      409,
    );
    const eventId = first.body.eventId;
    const registration = await until(
      () => request('GET', '/event-registrations/' + eventId, undefined, headers),
      (result) => result.body.status === 'PUBLISHED',
      'Publicação não concluída',
    );
    assert.equal(registration.body.sessions.length, 2);
    const catalog = await request('GET', '/events?search=' + encodeURIComponent(name));
    assert.equal(catalog.body.items.length, 1, JSON.stringify(catalog.body));
    const sessions = (await request('GET', '/events/' + eventId + '/sessions')).body.items;
    const sessionId = sessions[0].sessionId;
    const seats = (await request('GET', '/sessions/' + sessionId + '/seats')).body.seats;
    assert.equal(seats.length, 6);
    assert.ok(seats.every((seat) => seat.status === 'AVAILABLE'));
    const clients = await Promise.all(
      [1, 2].map(async (index) => {
        const admission = await request(
          'POST',
          '/admissions',
          { eventId, sessionId },
          { 'Idempotency-Key': uuid() },
        );
        assert.equal(admission.status, 202);
        assert.equal(admission.body.status, 'ADMITTED');
        return {
          username: 'cliente-' + index + '-' + uuid(),
          headers: {
            'X-Admission-Token': admission.body.token,
            'Idempotency-Key': uuid(),
            'X-Correlation-Id': uuid(),
          },
        };
      }),
    );
    const items = [{ sessionId, seatIds: [seats[0].seatId] }];
    const attempts = await Promise.all(
      clients.map((client) =>
        request('POST', '/reservations', { username: client.username, items }, client.headers),
      ),
    );
    assert.equal(
      attempts.filter((result) => result.status === 201).length,
      1,
      JSON.stringify(attempts),
    );
    assert.equal(attempts.filter((result) => result.status === 409).length, 1);
    const winner = attempts.findIndex((result) => result.status === 201);
    const client = clients[winner];
    const reservation = attempts[winner].body;
    assert.deepEqual(
      await request('POST', '/reservations', { username: client.username, items }, client.headers),
      attempts[winner],
    );
    const tooMany = await request(
      'POST',
      '/reservations',
      {
        username: client.username,
        items: [{ sessionId, seatIds: seats.slice(0, 5).map((seat) => seat.seatId) }],
      },
      { ...client.headers, 'Idempotency-Key': uuid() },
    );
    assert.equal(tooMany.status, 400);
    for (const path of [
      '/reservations/' + reservation.reservationId + '/confirm',
      '/payments',
      '/admissions/validate',
    ]) {
      assert.equal((await request('POST', path, {}, client.headers)).status, 404);
    }
    const orderHeaders = { ...client.headers, 'Idempotency-Key': uuid() };
    const body = {
      username: client.username,
      items,
      reservationId: reservation.reservationId,
      paymentMethod: 'SIMULATED',
    };
    const pending = await request('POST', '/orders', body, orderHeaders);
    assert.equal(pending.status, 202, JSON.stringify(pending.body));
    assert.deepEqual(await request('POST', '/orders', body, orderHeaders), pending);
    const orderId = pending.body.orderId;
    const confirmed = (
      await until(
        () => request('GET', '/orders/' + orderId),
        (result) => result.body.status === 'CONFIRMED',
        'Compra não confirmou',
      )
    ).body;
    assert.equal(confirmed.sagaId, orderId);
    assert.equal(
      (await request('GET', '/payments/' + confirmed.paymentId)).body.method,
      'SIMULATED',
    );
    assert.equal(
      (await request('GET', '/reservations/' + reservation.reservationId)).body.status,
      'CONFIRMED',
    );
    const notificationsPath = '/notifications?username=' + encodeURIComponent(client.username);
    await until(
      () => request('GET', notificationsPath),
      (result) =>
        result.body.items?.some(
          (item) => item.orderId === orderId && item.template === 'ORDER_CONFIRMED',
        ),
      'Notificação não chegou',
    );
    const cancellationHeaders = { 'Idempotency-Key': uuid() };
    const cancelled = await request(
      'POST',
      '/orders/' + orderId + '/cancel',
      { reason: 'CUSTOMER_REQUEST' },
      cancellationHeaders,
    );
    assert.equal(cancelled.status, 202);
    assert.deepEqual(
      await request(
        'POST',
        '/orders/' + orderId + '/cancel',
        { reason: 'CUSTOMER_REQUEST' },
        cancellationHeaders,
      ),
      cancelled,
    );
    await until(
      () => request('GET', '/orders/' + orderId),
      (result) => result.body.status === 'CANCELLED',
      'Cancelamento não concluiu',
    );
    assert.equal(
      (await request('GET', '/payments/' + confirmed.paymentId)).body.status,
      'REFUNDED',
    );
    await until(
      () => request('GET', notificationsPath),
      (result) =>
        result.body.items?.some(
          (item) => item.orderId === orderId && item.template === 'ORDER_CANCELLED',
        ),
      'Notificação de cancelamento não chegou',
    );
    await mkdir('.local', { recursive: true });
    await writeFile(
      '.local/integration-state.json',
      JSON.stringify({
        eventId,
        orderId,
        paymentId: confirmed.paymentId,
        reservationId: reservation.reservationId,
        username: client.username,
      }),
    );
  },
);
