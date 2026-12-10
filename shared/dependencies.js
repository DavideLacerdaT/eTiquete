import { ApiError, fail, uuid } from './contracts.js';
export function createDependencies({ config, fetchImpl = globalThis.fetch }) {
  return {
    async request(service, method, path, body, context = {}) {
      const dependency = config.dependencies[service];
      if (!dependency || !path.startsWith('/') || path.startsWith('//')) {
        throw new Error(`Dependência ou caminho inválido: ${service}`);
      }
      try {
        const response = await fetchImpl(`${dependency.url}/api/v1${path}`, {
          method,
          headers: {
            'Content-Type': 'application/json',
            'X-Correlation-Id': context.correlationId || uuid(),
            ...(config.internalToken && { 'X-Service-Token': config.internalToken }),
            ...(context.idempotencyKey && { 'Idempotency-Key': context.idempotencyKey }),
            ...(context.admissionToken && { 'X-Admission-Token': context.admissionToken }),
          },
          ...(body !== undefined && { body: JSON.stringify(body) }),
          signal: AbortSignal.timeout(config.timeoutMs),
        });
        const data = await response.json();
        if (!response.ok) {
          throw new ApiError(
            response.status,
            data.error?.code || 'DEPENDENCY_UNAVAILABLE',
            data.error?.message || 'Dependência indisponível.',
            data.error?.details,
          );
        }
        return { status: response.status, body: data };
      } catch (error) {
        if (error instanceof ApiError) {
          throw error;
        }
        fail(503, 'DEPENDENCY_UNAVAILABLE', `Não foi possível comunicar com ${service}.`, {
          service,
        });
      }
    },
  };
}
