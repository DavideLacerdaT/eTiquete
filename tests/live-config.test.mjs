import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { readConfig } from '../shared/config.js';
import { createDependencies } from '../shared/dependencies.js';
import { uuid } from '../shared/contracts.js';
import { validateEventRegistration } from '../shared/event-registration.js';

test('configuração recusa mocks e HTTP conserva correlação, idempotência e autenticação interna sem fallback', async () => {
  for (const env of [
    { DATA_MODE: 'mock' },
    { CATALOG_MODE: 'mock' },
    { MOCK_BASE_URL: 'http://hub' },
    { MESSAGING_MODE: 'mock' },
  ]) {
    assert.throws(() => readConfig(env));
  }
  assert.throws(() => readConfig({ NODE_ENV: 'production' }));
  let called;
  const deps = createDependencies({
    config: readConfig({ INTERNAL_API_TOKEN: 'service-token' }),
    fetchImpl: async (...args) => {
      called = args;
      throw new Error('offline');
    },
  });
  const context = {
    correlationId: uuid(),
    idempotencyKey: uuid(),
    admissionToken: 'admission',
    authorization: 'Bearer private-admin',
  };
  await assert.rejects(deps.request('orders', 'POST', '/orders', {}, context), {
    code: 'DEPENDENCY_UNAVAILABLE',
  });
  assert.equal(called[1].headers['X-Correlation-Id'], context.correlationId);
  assert.equal(called[1].headers['Idempotency-Key'], context.idempotencyKey);
  assert.equal(called[1].headers['X-Service-Token'], 'service-token');
  assert.equal(called[1].headers.Authorization, undefined);
});

test('cadastro valida datas, centavos, setores e limites de inventário', () => {
  const body = {
    title: 'Show',
    description: 'Descrição',
    category: 'Música',
    venue: { name: 'Teatro', city: 'Salvador', address: 'Rua 1' },
    sessions: [
      {
        startsAt: new Date(Date.now() + 86400000).toISOString(),
        priceCents: 1000,
        sections: [{ name: 'A', rows: 2, seatsPerRow: 3 }],
      },
    ],
  };
  assert.equal(validateEventRegistration(body).sessions[0].priceCents, 1000);
  for (const session of [
    { ...body.sessions[0], priceCents: 1.5 },
    { ...body.sessions[0], startsAt: '2020-01-01T00:00:00Z' },
    { ...body.sessions[0], sections: [{ name: 'A', rows: 100, seatsPerRow: 100 }] },
    {
      ...body.sessions[0],
      sections: [
        { name: 'A', rows: 1, seatsPerRow: 1 },
        { name: 'A', rows: 1, seatsPerRow: 1 },
      ],
    },
  ]) {
    assert.throws(() => validateEventRegistration({ ...body, sessions: [session] }), {
      code: 'VALIDATION_ERROR',
    });
  }
});

test('código entregue não importa simuladores de domínio nem fixtures de teste', async () => {
  async function inspect(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = directory + '/' + entry.name;
      if (entry.isDirectory()) {
        await inspect(path);
      } else if (/\.(js|jsx|mjs)$/.test(path)) {
        const source = await readFile(path, 'utf8');
        assert.doesNotMatch(
          source,
          /from\s+['"][^'"]*(?:mocks\/|tests\/support)|import\(['"][^'"]*(?:mocks\/|tests\/support)/,
          path,
        );
      }
    }
  }
  await inspect('services');
  await inspect('shared');
  await inspect('frontend/src');
});
