import { notFound, uuid } from '../../shared/contracts.js';
import { validateRefund } from '../../shared/payment-contract.js';
import { readPayment, reserveCharge, reserveRefund } from './repository.mjs';

export async function processPayment(client, message, { simulator }) {
  const body = message.payload;

  if (message.messageType === 'payment.charge') {
    const { payment } = await reserveCharge(client, body);

    if (payment.status === 'PENDING') {
      if ((await simulator.charge(body.simulation)) === 'decline') {
        await client.query(
          "UPDATE payments SET status = 'FAILED', failed_at = now(), failure_code = 'PAYMENT_DECLINED' WHERE payment_id = $1",
          [payment.paymentId],
        );
      } else {
        await client.query(
          "UPDATE payments SET status = 'SUCCEEDED', paid_at = now() WHERE payment_id = $1",
          [payment.paymentId],
        );
      }
    }

    const result = await readPayment(client, payment.paymentId);

    if (result.status === 'FAILED') {
      return { type: 'payment.failed', body: result };
    }

    // Uma nova entrega da cobrança depois do estorno reproduz o resultado original.
    const { refundId, refundedAt, ...charge } = result;

    return { type: 'payment.succeeded', body: { ...charge, status: 'SUCCEEDED' } };
  }

  if (message.messageType === 'payment.refund') {
    validateRefund(body);

    const payment = await reserveRefund(client, body.paymentId, body.orderId);

    if (payment.status !== 'REFUNDED') {
      if ((await simulator.refund()) === 'fail') {
        const error = {
          status: 503,
          code: 'DEPENDENCY_UNAVAILABLE',
          message: 'O estorno precisa ser reprocessado.',
        };

        return { type: 'payment.refund.failed', body: { error }, retry: error };
      }

      await client.query(
        'INSERT INTO refunds (refund_id, payment_id, refunded_at) VALUES ($1,$2,now())',
        [uuid(), payment.paymentId],
      );
      await client.query("UPDATE payments SET status = 'REFUNDED' WHERE payment_id = $1", [
        payment.paymentId,
      ]);
    }

    return { type: 'payment.refunded', body: await readPayment(client, payment.paymentId) };
  }

  return notFound();
}
