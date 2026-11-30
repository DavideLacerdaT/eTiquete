const crypto = require('node:crypto');

const { state } = require('./state');

function expirar() {
  const agora = Date.now();

  for (const reserva of Object.values(state.reservas)) {
    if (reserva.status !== 'reservada' || reserva.expira > agora) {
      continue;
    }

    reserva.status = 'expirada';

    const disponibilidade = state.assentos[reserva.evento_id];

    if (!disponibilidade) {
      continue;
    }

    for (const assentoId of reserva.assento_ids) {
      if (disponibilidade[assentoId] === 'reservado') {
        disponibilidade[assentoId] = 'disponivel';
      }
    }
  }
}

function publica(reserva) {
  return {
    reserva_id: reserva.id,
    status: reserva.status,
    valor_total: reserva.valor,
    expira_em: new Date(reserva.expira).toISOString(),
  };
}

function reservar(corpo, chave) {
  expirar();

  if (chave && state.idemReserva[chave]) {
    return { status: 200, body: publica(state.reservas[state.idemReserva[chave]]) };
  }

  const eventoId = corpo.evento_id;

  const assentoIds = Array.isArray(corpo.assento_ids) ? corpo.assento_ids : [];

  const disponibilidade = state.assentos[eventoId];

  if (!disponibilidade) {
    return { status: 404, body: { erro: 'evento inexistente' } };
  }

  if (assentoIds.length === 0 || assentoIds.some((id) => disponibilidade[id] !== 'disponivel')) {
    return { status: 409, body: { erro: 'assento indisponivel' } };
  }

  for (const assentoId of assentoIds) {
    disponibilidade[assentoId] = 'reservado';
  }

  const reserva = {
    id: crypto.randomUUID(),
    evento_id: eventoId,
    usuario_id: corpo.usuario_id,
    assento_ids: assentoIds,
    status: 'reservada',
    valor: assentoIds.reduce((soma, id) => soma + state.precos[id], 0),
    chave,
    expira: Date.now() + state.config.ttl_reserva_segundos * 1000,
  };

  state.reservas[reserva.id] = reserva;

  if (chave) {
    state.idemReserva[chave] = reserva.id;
  }

  return { status: 201, body: publica(reserva) };
}

function listarAssentos(eventoId, setor) {
  expirar();

  const disponibilidade = state.assentos[eventoId];

  if (!disponibilidade) {
    return null;
  }

  const assentos = [];

  for (const [assentoId, status] of Object.entries(disponibilidade)) {
    if (!setor || state.setorDe[assentoId] === setor) {
      assentos.push({ assento_id: assentoId, status });
    }
  }

  return { evento_id: eventoId, setor: setor ?? null, assentos };
}

function vendasDoEvento(eventoId) {
  expirar();

  const reservasDoEvento = Object.values(state.reservas).filter(
    (reserva) => reserva.evento_id === eventoId,
  );

  const vendas = [];

  for (const reserva of reservasDoEvento) {
    if (reserva.status !== 'confirmada') {
      continue;
    }

    for (const assentoId of reserva.assento_ids) {
      vendas.push({
        reserva_id: reserva.id,
        assento_id: assentoId,
        usuario_id: reserva.usuario_id,
        idempotency_key: reserva.chave,
      });
    }
  }

  const pagamentos = state.pagamentos.filter((pagamento) => {
    const reserva = state.reservas[pagamento.reserva_id];

    return reserva && reserva.evento_id === eventoId;
  });

  const reservas = reservasDoEvento.map((reserva) => ({
    reserva_id: reserva.id,
    status: reserva.status,
    assento_ids: reserva.assento_ids,
    idempotency_key: reserva.chave,
  }));

  return { evento_id: eventoId, vendas, pagamentos_aprovados: pagamentos, reservas };
}

function responderAssentos(eventoId, setor) {
  const lista = listarAssentos(eventoId, setor);

  if (!lista) {
    return { status: 404, body: { erro: 'evento inexistente' } };
  }

  return { status: 200, body: lista };
}

function responderReserva(reservaId) {
  expirar();

  const reserva = state.reservas[reservaId];

  if (!reserva) {
    return { status: 404, body: { erro: 'reserva inexistente' } };
  }

  return { status: 200, body: publica(reserva) };
}

module.exports = {
  expirar,
  reservar,
  vendasDoEvento,
  responderAssentos,
  responderReserva,
};
