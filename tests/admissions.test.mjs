import assert from 'node:assert/strict';
import test from 'node:test';
import { id } from './support/doubles/fixtures.js';
import { createMockNetwork } from './support/doubles/network.js';
import { uuid } from '../shared/contracts.js';

const entry = { eventId: id(1, 1), sessionId: id(2, 1) };
const code = (expected) => ({ code: expected });

function queue(net) {
  return {
    join: async (key = uuid()) =>
      (await net.api('POST', '/admissions', entry, { idempotencyKey: key })).body,
    get: async (record) => (await net.api('GET', `/admissions/${record.admissionTokenId}`)).body,
  };
}

test('fila obedece capacidade e ordem de chegada, inclusive com retries concorrentes', async () => {
  let now = Date.now();
  const net = createMockNetwork({ capacity: 1, now: () => now });
  const { join, get } = queue(net);
  const active = await join();
  const key = uuid();
  const [first, retry] = await Promise.all([join(key), join(key)]);
  const second = await join();

  assert.equal(active.status, 'ADMITTED');
  assert.equal(first.status, 'WAITING');
  assert.equal(first.admissionTokenId, retry.admissionTokenId);
  assert.equal(second.position, 2);
  assert.equal('token' in second, false);

  for (let i = 0; i < 11; i++) {
    now += 50_000;
    await get(first);
    await get(second);
  }

  now += 50_000;
  assert.equal((await get(second)).position, 2);
  const admitted = await get(first);
  assert.equal(admitted.status, 'ADMITTED');
  assert.equal((await get(second)).position, 1);
  assert.equal((await get(active)).status, 'EXPIRED');
  assert.equal('token' in (await get(active)), false);
  await assert.rejects(
    net.api('POST', '/admissions/validate', { token: active.token }),
    code('ADMISSION_REQUIRED'),
  );
});

test('fila descarta entradas abandonadas e admite a próxima na ordem', async () => {
  let now = Date.now();
  const net = createMockNetwork({ capacity: 1, now: () => now, scenario: 'queue' });
  const { join, get } = queue(net);
  const abandoned = await join();

  now += 30_000;
  const waiting = await join();
  assert.equal(waiting.position, 2);

  now += 30_000;
  assert.equal((await get(abandoned)).status, 'EXPIRED');
  assert.equal((await get(waiting)).status, 'ADMITTED');
});

test('checkout limita reservas ativas e só aceita o token que criou a reserva', async () => {
  let now = Date.now();
  const net = createMockNetwork({ now: () => now });
  const { join } = queue(net);
  const [own, other] = await Promise.all([join(), join()]);
  const context = (admissionToken) => ({ idempotencyKey: uuid(), admissionToken });
  const hold = (seat, token) =>
    net.api(
      'POST',
      '/reservations',
      { username: 'marina', items: [{ sessionId: entry.sessionId, seatIds: [id(4, seat)] }] },
      context(token),
    );

  now += 30_000;
  const { body: reservation } = await hold(1, own.token);
  assert.equal(reservation.expiresAt, own.expiresAt);
  await assert.rejects(hold(2, own.token), code('INVALID_STATE_TRANSITION'));

  await assert.rejects(
    net.api(
      'POST',
      '/orders',
      {
        reservationId: reservation.reservationId,
        username: reservation.username,
        items: reservation.items,
        paymentMethod: 'SIMULATED',
      },
      context(other.token),
    ),
    code('ADMISSION_REQUIRED'),
  );
});
