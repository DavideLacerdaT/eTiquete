import { setTimeout as sleep } from 'node:timers/promises';
import { requireValue } from '../../shared/contracts.js';

// Simulação de pagamento exigida pelo projeto. Nenhuma credencial, cartão ou provedor externo.
export function createSimulatedPayment(env) {
  const result = env.SIMULATED_PAYMENT_RESULT || 'approve';
  const refund = env.SIMULATED_REFUND_RESULT || 'approve';
  const delay = Number(env.SIMULATED_PAYMENT_DELAY_MS || 0);
  const allowOverrides = env.SIMULATED_PAYMENT_OVERRIDES === 'true';
  if (
    !['approve', 'decline'].includes(result) ||
    !['approve', 'fail'].includes(refund) ||
    !Number.isInteger(delay) ||
    delay < 0 ||
    delay > 10000
  ) {
    throw new Error('Configuração de pagamento simulado inválida.');
  }
  return {
    async charge(simulation) {
      if (simulation !== undefined) {
        requireValue(
          allowOverrides && ['approve', 'decline', 'delay'].includes(simulation),
          'Controle de pagamento simulado não habilitado ou inválido.',
        );
        await sleep(simulation === 'delay' ? delay : 0);
        return simulation === 'decline' ? 'decline' : 'approve';
      }
      await sleep(delay);
      return result;
    },
    async refund() {
      return refund;
    },
  };
}
