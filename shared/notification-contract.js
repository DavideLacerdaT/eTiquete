import { operationPath } from './http-contract.js';
import { isUuid, isUtcTimestamp, notFound, requireValue } from './contracts.js';

const templates = {
  ORDER_CONFIRMED: {
    title: 'Seu lugar está garantido!',
    message: 'Pagamento aprovado e ingressos confirmados. Aproveite o evento!',
  },
  ORDER_CANCELLED: {
    title: 'Cancelamento concluído',
    message: 'A compra foi cancelada e as compensações foram concluídas.',
  },
};

export function notificationContent(payload) {
  requireValue(
    isUuid(payload.orderId) && typeof payload.username === 'string' && payload.username.trim(),
    'Informe o pedido e o destinatário.',
  );

  requireValue(Object.hasOwn(templates, payload.template), 'Modelo de notificação inválido.');

  return templates[payload.template];
}

export async function notificationIntent(type, payload, context, deps) {
  requireValue(isUuid(payload.orderId), 'Pedido inválido.');

  let template;
  if (type === 'notification.send') {
    requireValue(
      payload.data && typeof payload.data === 'object' && !Array.isArray(payload.data),
      'Informe os dados da notificação.',
    );
    template = payload.template;
    if (payload.username !== undefined) {
      return payload;
    }
  } else if (type === 'order.confirmed') {
    requireValue(
      isUuid(payload.reservationId) &&
        isUuid(payload.paymentId) &&
        isUtcTimestamp(payload.confirmedAt),
      'Confirmação de pedido inválida.',
    );
    template = 'ORDER_CONFIRMED';
  } else if (type === 'order.cancelled') {
    requireValue(
      typeof payload.reason === 'string' &&
        payload.reason.trim() &&
        isUtcTimestamp(payload.cancelledAt),
      'Cancelamento de pedido inválido.',
    );
    template = 'ORDER_CANCELLED';
  } else {
    return notFound();
  }

  const { body } = await deps.request(
    'orders',
    'GET',
    operationPath('getOrder', { orderId: payload.orderId }),
    undefined,
    { correlationId: context.correlationId },
  );
  requireValue(
    isUuid(body.orderId) && body.orderId.toLowerCase() === payload.orderId.toLowerCase(),
    'Pedido incompatível com o evento.',
  );
  return { orderId: payload.orderId, username: body.username, template };
}
