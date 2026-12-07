import { readConfig } from '../shared/config.js';
import { createDependencies } from '../shared/dependencies.js';
import { ApiError, fail, notFound, routeService } from '../shared/contracts.js';
import { createMockNetwork, factories } from '../mocks/network.js';
import { services } from '../mocks/fixtures.js';
import { createHttpServer } from './http.mjs';

const name = process.env.SERVICE_NAME || process.argv[2];

if (!services.includes(name)) {
  throw new Error(`Informe SERVICE_NAME: ${services.join(', ')}.`);
}

const config = readConfig(process.env);

const mock = createMockNetwork({
  scenario: config.scenario,
  deps: {
    request: (...args) => deps.request(...args),
    command: (...args) => deps.command(...args),
  },
});

let kafka;

const deps = createDependencies({
  config,
  mock,
  liveCommand: (...args) => {
    if (!kafka) {
      throw new Error('Configure MESSAGING_MODE=kafka para comandos reais.');
    }

    return kafka.command(...args);
  },
});

let persistent;

if (name === 'catalog' && config.dependencies.catalog.mode === 'live') {
  const { openPostgresCatalog } = await import('./catalog/postgres.mjs');

  persistent = await openPostgresCatalog(process.env, config.timeoutMs);
}

if (name === 'admissions' && config.dependencies.admissions.mode === 'live') {
  const { openPostgresAdmissions } = await import('./admissions/postgres.mjs');

  persistent = await openPostgresAdmissions(process.env, config.timeoutMs, deps);
}

if (name === 'reservations' && config.dependencies.reservations.mode === 'live') {
  const { openPostgresReservations } = await import('./reservations/postgres.mjs');

  persistent = await openPostgresReservations(process.env, config.timeoutMs, deps);
}

if (name === 'orders' && config.dependencies.orders.mode === 'live') {
  const { openPostgresOrders } = await import('./orders/postgres.mjs');

  persistent = await openPostgresOrders(process.env, config.timeoutMs, deps);
}

if (name === 'payments' && config.dependencies.payments.mode === 'live') {
  const { openPostgresPayments } = await import('./payments/postgres.mjs');
  persistent = await openPostgresPayments(process.env, config.timeoutMs);
}

if (name === 'notifications' && config.dependencies.notifications.mode === 'live') {
  const { openPostgresNotifications } = await import('./notifications/postgres.mjs');
  persistent = await openPostgresNotifications(process.env, config.timeoutMs, deps);
}

const handler = persistent?.handler ?? factories[name]({ deps });

let closeOrderEvents;

if (process.env.MESSAGING_MODE === 'kafka' && persistent?.consume) {
  const { startDomainKafka } = await import('./shared/domain-kafka.mjs');
  kafka = await startDomainKafka({
    name,
    persistent,
    scenario: config.scenario,
    brokers: (process.env.KAFKA_BROKERS || 'localhost:9092').split(','),
  });
} else if (process.env.MESSAGING_MODE === 'kafka') {
  const { createKafkaTransport } = await import('./kafka.mjs');

  const commandHandler = {
    command: (type, payload, context) =>
      handler.command?.(type, payload, { scenario: config.scenario, ...context }) ?? notFound(),
  };

  kafka = await createKafkaTransport({
    name,
    handler: commandHandler,
    brokers: (process.env.KAFKA_BROKERS || 'localhost:9092').split(','),
    timeoutMs: config.timeoutMs,
  });

  if (persistent?.handlePaymentResult) {
    const { startDomainKafka } = await import('./shared/domain-kafka.mjs');
    const transport = await startDomainKafka({
      name,
      brokers: (process.env.KAFKA_BROKERS || 'localhost:9092').split(','),
      persistent: { ...persistent, consume: persistent.handlePaymentResult },
      scenario: config.scenario,
    });
    closeOrderEvents = transport.close;
  } else if (persistent?.publishOrderEvents) {
    const { startPublisher } = await import('./shared/messages.mjs');
    closeOrderEvents = startPublisher(persistent.pool, kafka.publish);
  }
}

const server = createHttpServer(async ({ method, url, body, context }) => {
  if (url.pathname === '/health') {
    await persistent?.check();

    return {
      status: 200,
      body: {
        status: 'ok',
        service: name,
        implementation: persistent ? 'postgres' : 'development-simulator',
      },
    };
  }

  if (!url.pathname.startsWith('/api/v1/')) {
    return notFound();
  }

  if (routeService(url.pathname.slice('/api/v1'.length)) !== name) {
    return notFound();
  }

  try {
    return await handler.handle(
      method,
      url.pathname.slice('/api/v1/'.length).split('/').filter(Boolean),
      body || {},
      { scenario: config.scenario, ...context },
      url.searchParams,
    );
  } catch (error) {
    if (!persistent || error instanceof ApiError) {
      throw error;
    }

    if (
      /^(08|53|57P|ECONN|EHOST|ENET|ETIMEDOUT|ENOTFOUND)/.test(error.code) ||
      /connection.*(timeout|terminated)|timeout.*connect/i.test(error.message)
    ) {
      fail(503, 'DEPENDENCY_UNAVAILABLE', 'O banco de dados do serviço está indisponível.');
    }

    console.error(name, context.correlationId, error.code || error.name);
    fail(500, 'INTERNAL_ERROR', 'Falha inesperada no serviço.');
  }
});

const port = Number(process.env.PORT || 3011 + services.indexOf(name));

server.listen(port, process.env.HOST || '127.0.0.1', () =>
  console.log(
    `${name}: http://127.0.0.1:${server.address().port} (${persistent ? 'PostgreSQL' : 'simulador de desenvolvimento'})`,
  ),
);

process.on('SIGTERM', () => {
  server.close(async () => {
    await closeOrderEvents?.();
    await kafka?.close();
    await persistent?.close();
  });
});
