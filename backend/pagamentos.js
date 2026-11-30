const { state } = require('./state');
const { expirar } = require('./reservas');

function esperar(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function respostaConfirmada(reserva) {
  return {
    status: 200,
    body: { reserva_id: reserva.id, status: 'confirmada', valor_cobrado: reserva.valor },
  };
}

function confirmar(reserva, chave) {
  reserva.status = 'confirmada';

  const disponibilidade = state.assentos[reserva.evento_id];

  if (disponibilidade) {
    for (const assentoId of reserva.assento_ids) {
      disponibilidade[assentoId] = 'vendido';
    }
  }

  state.pagamentos.push({
    reserva_id: reserva.id,
    valor: reserva.valor,
    idempotency_key: chave,
  });

  return respostaConfirmada(reserva);
}

function recusar(reserva) {
  reserva.status = 'recusada';

  const disponibilidade = state.assentos[reserva.evento_id];

  if (disponibilidade) {
    for (const assentoId of reserva.assento_ids) {
      if (disponibilidade[assentoId] === 'reservado') {
        disponibilidade[assentoId] = 'disponivel';
      }
    }
  }

  return { status: 402, body: { reserva_id: reserva.id, status: 'recusada' } };
}

function decidirPagamento(reservaId, simulacao, chave) {
  expirar();

  const reserva = state.reservas[reservaId];

  if (!reserva) {
    return { status: 409, body: { reserva_id: reservaId, status: null } };
  }

  if (reserva.status === 'confirmada') {
    return respostaConfirmada(reserva);
  }

  if (reserva.status !== 'reservada') {
    return { status: 409, body: { reserva_id: reservaId, status: reserva.status } };
  }

  if (simulacao === 'recusar') {
    return recusar(reserva);
  }

  return confirmar(reserva, chave);
}

async function executarPagamento(reservaId, simulacao, chave) {
  if (simulacao === 'atrasar') {
    expirar();

    const reserva = state.reservas[reservaId];

    if (reserva?.status !== 'reservada') {
      return decidirPagamento(reservaId, 'aprovar', chave);
    }

    await esperar(state.config.atraso_pagamento_ms);
  }

  return decidirPagamento(reservaId, simulacao === 'atrasar' ? 'aprovar' : simulacao, chave);
}

function pagar(reservaId, corpo, chave) {
  const simulacao = corpo.simulacao || 'aprovar';

  if (chave && state.idemPag[chave]) {
    return state.idemPag[chave];
  }

  const promessa = executarPagamento(reservaId, simulacao, chave);

  if (chave) {
    state.idemPag[chave] = promessa;
  }

  return promessa;
}

module.exports = { pagar };
