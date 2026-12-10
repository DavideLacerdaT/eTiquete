import { pathToFileURL } from 'node:url';
import { createHttpServer } from '../http.mjs';
import { readConfig } from '../../shared/config.js';
import { createDependencies } from '../../shared/dependencies.js';
import { notFound, fail } from '../../shared/contracts.js';
import { API_BASE_PATH, matchHttpOperation } from '../../shared/http-contract.js';
import { requireToken } from '../shared/auth.mjs';

export function createGateway(config = readConfig(process.env), options = {}) {
  const deps = options.dependencies || createDependencies({ config });
  async function health() {
    const entries = await Promise.all(
      Object.entries(config.dependencies).map(async ([name, dep]) => {
        try {
          const response = await fetch(dep.url + '/health', {
            signal: AbortSignal.timeout(Math.min(config.timeoutMs, 3000)),
          });
          return [name, response.ok ? 'ready' : 'unavailable'];
        } catch {
          return [name, 'unavailable'];
        }
      }),
    );
    return Object.fromEntries(entries);
  }
  return createHttpServer(async ({ method, url, body, context }) => {
    if (method === 'GET' && url.pathname === '/health') {
      const dependencies = await health();
      const ready = Object.values(dependencies).every((status) => status === 'ready');
      return {
        status: ready ? 200 : 503,
        body: { status: ready ? 'ok' : 'degraded', service: 'gateway', dependencies },
      };
    }
    if (!url.pathname.startsWith(`${API_BASE_PATH}/`)) {
      return notFound();
    }
    const match = matchHttpOperation(method, url.pathname.slice(API_BASE_PATH.length));
    if (!match || match[1].internal) {
      return notFound();
    }
    if (match[1].admin || body?.paymentSimulation !== undefined) {
      requireToken(context.authorization?.replace(/^Bearer /, ''), config.adminToken);
    }
    if (match[1].service === 'gateway') {
      return { status: 200, body: { service: 'gateway', dependencies: await health() } };
    }
    if (match[1].idempotent && (!context.idempotencyKey || context.idempotencyKey.length > 128)) {
      fail(400, 'VALIDATION_ERROR', 'Idempotency-Key é obrigatório e deve ter até 128 caracteres.');
    }
    return deps.request(
      match[1].service,
      method,
      url.pathname.slice(API_BASE_PATH.length) + url.search,
      body,
      context,
    );
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = createGateway();
  const port = Number(process.env.PORT || 3001);
  server.listen(port, process.env.HOST || '127.0.0.1', () => console.log(`Gateway: porta ${port}`));
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.on(signal, () => server.close());
  }
}
