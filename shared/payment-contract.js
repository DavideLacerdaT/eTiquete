import { isUuid, isUtcTimestamp, requireValue } from './contracts.js';

export function validateCharge(body) {
  requireValue(
    isUuid(body.orderId) &&
      isUuid(body.reservationId) &&
      Number.isSafeInteger(body.amountCents) &&
      body.amountCents > 0 &&
      body.currency === 'BRL' &&
      body.method === 'SIMULATED',
    'Pagamento inválido.',
  );
}

export function validateRefund(body) {
  requireValue(
    isUuid(body.orderId) &&
      isUuid(body.paymentId) &&
      typeof body.reason === 'string' &&
      body.reason.trim(),
    'Estorno inválido.',
  );
}

export function validatePaymentEvent(type, payload) {
  requireValue(
    isUuid(payload.orderId) && isUuid(payload.paymentId),
    'Identificadores do resultado inválidos.',
  );
  if (type === 'payment.failed') {
    requireValue(
      typeof payload.failureCode === 'string' &&
        payload.failureCode.trim() &&
        isUtcTimestamp(payload.failedAt),
      'Recusa de pagamento inválida.',
    );
    return;
  }

  requireValue(
    Number.isSafeInteger(payload.amountCents) && payload.amountCents > 0,
    'Valor do resultado inválido.',
  );
  if (type === 'payment.refunded') {
    requireValue(
      isUuid(payload.refundId) && isUtcTimestamp(payload.refundedAt),
      'Confirmação de estorno inválida.',
    );
  } else {
    requireValue(
      type === 'payment.succeeded' && isUtcTimestamp(payload.paidAt),
      'Confirmação de pagamento inválida.',
    );
  }
}
