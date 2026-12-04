export function isOrderSettled(order) {
  return (
    ['CONFIRMED', 'CANCELLED', 'FAILED'].includes(order.status) ||
    order.sagaStatus === 'MANUAL_INTERVENTION'
  );
}

export function orderMessage(order) {
  if (order.sagaStatus === 'MANUAL_INTERVENTION') {
    return {
      title: 'Seu pedido precisa de revisão.',
      description:
        'A compra está registrada. Aguarde a revisão da equipe e consulte a situação novamente antes de iniciar outra compra.',
    };
  }

  if (order.status === 'CONFIRMED') {
    return {
      title: 'Agora é só viver o momento.',
      description: 'Seus ingressos estão confirmados e disponíveis em Meus ingressos.',
    };
  }

  if (order.status === 'REFUND_PENDING') {
    return {
      title: 'Estamos acompanhando o estorno.',
      description:
        'O cancelamento será concluído após a confirmação do estorno e a atualização dos ingressos.',
    };
  }

  if (order.status === 'CANCELLED') {
    let description = 'Consulte o histórico e a situação do pagamento abaixo.';

    if (order.failureCode === 'PAYMENT_DECLINED') {
      description =
        'O pagamento foi recusado e os lugares foram liberados. Você pode iniciar uma nova compra.';
    } else if (order.cancelReason === 'CUSTOMER_REQUEST') {
      description = 'O estorno foi confirmado e seus ingressos foram cancelados.';
    }

    return { title: 'Sua compra foi cancelada.', description };
  }

  if (order.status === 'FAILED') {
    return {
      title: 'Não foi possível concluir a compra.',
      description:
        'Nenhum ingresso foi confirmado. Consulte o histórico e o pagamento antes de tentar uma nova compra.',
    };
  }

  return {
    title: 'Estamos cuidando de cada etapa.',
    description:
      'O pedido só é confirmado depois do pagamento e da confirmação dos assentos. Você pode acompanhar por esta página.',
  };
}
