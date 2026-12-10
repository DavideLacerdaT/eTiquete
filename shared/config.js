import { services } from './services.js';
export function readConfig(env = {}) {
  for (const key of ['DATA_MODE', ...services.map((name) => name.toUpperCase() + '_MODE')]) {
    if (env[key] && env[key] !== 'live') {
      throw new Error(`${key}: os serviços usam somente integração real.`);
    }
  }
  if (
    env.MOCK_BASE_URL ||
    env.MOCK_SCENARIO ||
    (env.MESSAGING_MODE && env.MESSAGING_MODE !== 'kafka')
  ) {
    throw new Error('Remova a configuração de mocks. A mensageria usa Kafka.');
  }
  const dependencies = Object.fromEntries(
    services.map((name, index) => {
      const key = name.toUpperCase() + '_URL';
      const url = (env[key] || `http://127.0.0.1:${3011 + index}`).replace(/\/+$/, '');
      const parsed = new URL(url);
      if (
        !['http:', 'https:'].includes(parsed.protocol) ||
        parsed.username ||
        parsed.password ||
        parsed.search ||
        parsed.hash ||
        parsed.pathname !== '/'
      ) {
        throw new Error(`${key} deve ser uma origem HTTP sem credenciais.`);
      }
      return [name, { mode: 'live', url }];
    }),
  );
  const timeoutMs = Number(env.DEPENDENCY_TIMEOUT_MS || 10000);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60000) {
    throw new Error('DEPENDENCY_TIMEOUT_MS inválido.');
  }
  if (
    env.NODE_ENV === 'production' &&
    (!env.INTERNAL_API_TOKEN ||
      env.INTERNAL_API_TOKEN.length < 32 ||
      (!env.SERVICE_NAME && (!env.ADMIN_API_TOKEN || env.ADMIN_API_TOKEN.length < 32)))
  ) {
    throw new Error('Configure INTERNAL_API_TOKEN e ADMIN_API_TOKEN com pelo menos 32 caracteres.');
  }
  return {
    dependencies,
    timeoutMs,
    internalToken: env.INTERNAL_API_TOKEN,
    adminToken: env.ADMIN_API_TOKEN,
  };
}
