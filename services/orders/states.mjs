import { fail } from '../../shared/contracts.js';

// Textos exibidos na linha do tempo do pedido para cada status.
export const labels = {
  PENDING: 'Pedido recebido',
  RESERVED: 'Reserva validada',
  PAYMENT_PENDING: 'Pagamento em processamento',
  PAID: 'Pagamento aprovado',
  CONFIRMED: 'Ingressos confirmados',
  REFUND_PENDING: 'Estorno em processamento',
  CANCELLED: 'Compra cancelada',
  FAILED: 'Não foi possível concluir',
};

// Passo atual da SAGA associado a cada status.
export const steps = {
  PENDING: 'created',
  RESERVED: 'reserved',
  PAYMENT_PENDING: 'payment_pending',
  PAID: 'paid',
  CONFIRMED: 'confirmed',
  REFUND_PENDING: 'compensating',
  CANCELLED: 'compensated',
  FAILED: 'failed',
};

// Máquina de estados do pedido: cada status lista os próximos permitidos.
// CANCELLED e FAILED são terminais.
export const transitions = {
  PENDING: ['RESERVED', 'FAILED'],
  RESERVED: ['PAYMENT_PENDING', 'CANCELLED'],
  PAYMENT_PENDING: ['PAID', 'CANCELLED'],
  PAID: ['CONFIRMED', 'REFUND_PENDING'],
  CONFIRMED: ['REFUND_PENDING'],
  REFUND_PENDING: ['CANCELLED'],
};

export function assertTransition(from, to) {
  if (!transitions[from]?.includes(to)) {
    fail(409, 'INVALID_STATE_TRANSITION', 'A transição do pedido não é permitida.');
  }
}
