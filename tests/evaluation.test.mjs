import test from 'node:test';
import assert from 'node:assert/strict';
import { validateItems, uuid } from '../shared/contracts.js';
import { createSimulatedPayment } from '../services/payments/simulated.mjs';
import { verifyKit } from '../kit-avaliacao/etiquete/integrity.mjs';
import { once } from 'node:events';
import { createGateway } from '../services/gateway/server.mjs';
import { readConfig } from '../shared/config.js';

test('massa e cenários oficiais mantêm os hashes da origem', async () => {
  const manifest = await verifyKit(new URL('../kit-avaliacao/', import.meta.url));
  assert.equal(manifest.commit, '07ef200c101a72704803e37da8247a0d7e0d4152');
});

test('controle por pedido de pagamento simulado exige credencial administrativa no Gateway', async (t) => {
  let forwarded = 0;
  const gateway = createGateway(readConfig({ ADMIN_API_TOKEN: 'organizer-secret' }), {
    dependencies: {
      request: async () => {
        forwarded++;
        return { status: 202, body: { orderId: uuid() } };
      },
    },
  });
  gateway.listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  t.after(() => new Promise((resolve) => gateway.close(resolve)));
  const request = (token) =>
    fetch(`http://127.0.0.1:${gateway.address().port}/api/v1/orders`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': uuid(),
        ...(token && { Authorization: 'Bearer ' + token }),
      },
      body: JSON.stringify({ paymentSimulation: 'decline' }),
    });
  assert.equal((await request()).status, 401);
  assert.equal(forwarded, 0);
  assert.equal((await request('organizer-secret')).status, 202);
  assert.equal(forwarded, 1);
});

test('limite de quatro ingressos é global entre sessões e não permite duplicatas', () => {
  const items = [
    { sessionId: uuid(), seatIds: [uuid(), uuid()] },
    { sessionId: uuid(), seatIds: [uuid(), uuid()] },
  ];
  assert.equal(validateItems(items).length, 4);
  assert.throws(() => validateItems([...items, { sessionId: uuid(), seatIds: [uuid()] }]), {
    code: 'VALIDATION_ERROR',
  });
  assert.throws(() => validateItems([items[0], items[0]]), { code: 'VALIDATION_ERROR' });
});

test('pagamento simulado mistura aprovação e recusa somente com controle explicitamente habilitado', async () => {
  const normal = createSimulatedPayment({});
  await assert.rejects(normal.charge('decline'), { code: 'VALIDATION_ERROR' });
  assert.equal(await normal.charge(), 'approve');
  const simulator = createSimulatedPayment({
    SIMULATED_PAYMENT_OVERRIDES: 'true',
    SIMULATED_PAYMENT_DELAY_MS: '1',
  });
  assert.deepEqual(
    await Promise.all(['approve', 'decline', 'delay'].map((outcome) => simulator.charge(outcome))),
    ['approve', 'decline', 'approve'],
  );
  await assert.rejects(simulator.charge('invalid'), { code: 'VALIDATION_ERROR' });
});
