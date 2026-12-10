import { readConfig } from '../shared/config.js';
import { createDependencies } from '../shared/dependencies.js';
import { ApiError, fail, notFound } from '../shared/contracts.js';
import { matchHttpOperation } from '../shared/http-contract.js';
import { services } from '../shared/services.js';
import { createHttpServer } from './http.mjs';
import { requireToken } from './shared/auth.mjs';
import { startDomainKafka } from './shared/domain-kafka.mjs';

const name = process.env.SERVICE_NAME || process.argv[2];
if (!services.includes(name)) {
  throw new Error(`Informe SERVICE_NAME: ${services.join(', ')}.`);
}
const config = readConfig(process.env);
const deps = createDependencies({ config });
const module = await import(`./${name}/postgres.mjs`);
const open = Object.values(module).find((value) => typeof value === 'function');
const persistent = await open(process.env, config.timeoutMs, deps);
let kafka;
try {
  if (persistent.consume || persistent.publishEvents) {
    kafka = await startDomainKafka({
      name,
      persistent,
      brokers: (process.env.KAFKA_BROKERS || 'localhost:9092').split(','),
      partitions: Number(process.env.KAFKA_TOPIC_PARTITIONS || 12),
    });
  }
} catch (error) {
  await persistent.close();
  throw error;
}

const server = createHttpServer(async ({ method, url, body, context }) => {
  if (method === 'GET' && url.pathname === '/health') {
    await persistent.check();
    await kafka?.check();
    return { status: 200, body: { status: 'ok', service: name, implementation: 'postgres' } };
  }
  if (!url.pathname.startsWith('/api/v1/')) {
    return notFound();
  }
  requireToken(context.serviceToken, config.internalToken);
  const pathname = url.pathname.slice('/api/v1'.length);
  const match = matchHttpOperation(method, pathname);
  if (!match || match[1].service !== name) {
    return notFound();
  }
  try {
    return await persistent.handler.handle(
      method,
      pathname.split('/').filter(Boolean),
      body || {},
      context,
      url.searchParams,
    );
  } catch (error) {
    if (error instanceof ApiError) {
      throw error;
    }
    if (
      /^(08|53|57P|ECONN|EHOST|ENET|ETIMEDOUT|ENOTFOUND)/.test(error.code) ||
      /connection.*(timeout|terminated)|timeout.*connect/i.test(error.message)
    ) {
      fail(503, 'DEPENDENCY_UNAVAILABLE', 'O banco de dados do serviço está indisponível.');
    }
    console.error(
      JSON.stringify({
        service: name,
        correlationId: context.correlationId,
        error: error.code || error.name,
      }),
    );
    fail(500, 'INTERNAL_ERROR', 'Falha inesperada no serviço.');
  }
});

const port = Number(process.env.PORT || 3011 + services.indexOf(name));
server.listen(port, process.env.HOST || '127.0.0.1', () =>
  console.log(`${name}: porta ${port}, PostgreSQL e Kafka`),
);
let stopping = false;
async function stop() {
  if (stopping) {
    return;
  }
  stopping = true;
  const deadline = setTimeout(() => process.exit(1), 25000).unref();
  await new Promise((resolve) => server.close(resolve));
  await kafka?.close();
  await persistent.close();
  clearTimeout(deadline);
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
