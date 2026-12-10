export class ApiError extends Error {
  constructor(status, code, message, details = {}) {
    super(message);

    Object.assign(this, { status, code, details });
  }
}

export function uuid() {
  if (globalThis.crypto.randomUUID) {
    return globalThis.crypto.randomUUID();
  }

  // O acesso inicial pelo IP em HTTP disponibiliza getRandomValues, mas não randomUUID.
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');

  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join('-');
}

export function fail(status, code, message, details) {
  throw new ApiError(status, code, message, details);
}

export function requireValue(condition, message = 'Revise os campos informados.') {
  if (!condition) {
    fail(400, 'VALIDATION_ERROR', message);
  }
}

export const isUuid = (value) =>
  typeof value === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);

export function isUtcTimestamp(value) {
  return (
    typeof value === 'string' &&
    /T.*(?:Z|\+00:00)$/.test(value) &&
    Number.isFinite(Date.parse(value))
  );
}

export function validateItems(items) {
  requireValue(Array.isArray(items) && items.length > 0, 'Informe os ingressos.');

  const keys = [];

  for (const item of items) {
    requireValue(
      isUuid(item.sessionId) && Array.isArray(item.seatIds) && item.seatIds.length > 0,
      'Sessão e assentos são obrigatórios.',
    );

    for (const seatId of item.seatIds) {
      requireValue(isUuid(seatId), 'Assento inválido.');

      keys.push(`${item.sessionId}:${seatId}`);
    }
  }

  requireValue(keys.length <= 4, 'Cada compra permite até 4 ingressos.');

  requireValue(new Set(keys).size === keys.length, 'Não repita o mesmo assento.');

  return keys;
}

export function canonical(value) {
  if (Array.isArray(value)) {
    return `[${value.map(canonical).join(',')}]`;
  }

  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
      .join(',')}}`;
  }

  return JSON.stringify(value);
}

export function paginationParams(query) {
  const page = Number(query.get('page') || 1);

  const limit = Number(query.get('limit') || 20);

  requireValue(
    Number.isInteger(page) && page >= 1 && Number.isInteger(limit) && limit >= 1 && limit <= 100,
    'Paginação inválida.',
  );

  return { page, limit };
}

export function paginate(items, query) {
  const { page, limit } = paginationParams(query);

  return {
    items: items.slice((page - 1) * limit, page * limit),
    pagination: {
      page,
      limit,
      totalItems: items.length,
      totalPages: Math.ceil(items.length / limit),
    },
  };
}

export const notFound = () => fail(404, 'RESOURCE_NOT_FOUND', 'Recurso não encontrado.');

export function envelope(messageType, producer, aggregateId, payload, context = {}) {
  return {
    messageId: uuid(),
    messageType,
    messageVersion: 1,
    occurredAt: new Date().toISOString(),
    producer,
    correlationId: context.correlationId || uuid(),
    causationId: context.messageId || null,
    aggregateType:
      payload.orderId === aggregateId || /^(payment|notification)\./.test(messageType)
        ? 'Order'
        : messageType.split('.')[0].replace(/^./, (c) => c.toUpperCase()),
    aggregateId,
    payload,
  };
}

export function routeService(path) {
  const route = path.split('?')[0];

  if (/^\/sessions\/[^/]+\/seats$/.test(route)) {
    return 'reservations';
  }

  if (/^\/(events|sessions)(\/|$)/.test(route)) {
    return 'catalog';
  }

  return ['admissions', 'reservations', 'orders', 'payments', 'notifications'].find(
    (name) => route === `/${name}` || route.startsWith(`/${name}/`),
  );
}

export const errorBody = (error, correlationId) => ({
  error: {
    code: error.code || 'INTERNAL_ERROR',
    message: error.code ? error.message : 'Falha inesperada no serviço.',
    details: error.details || {},
    correlationId,
  },
});
