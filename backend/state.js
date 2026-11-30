const state = {
  config: { ttl_reserva_segundos: 20, atraso_pagamento_ms: 3000 },
  usuarios: [],
  assentos: {},
  precos: {},
  setorDe: {},
  reservas: {},
  idemReserva: {},
  idemPag: {},
  pagamentos: [],
};

function carregar(dados) {
  state.config = dados.config || { ttl_reserva_segundos: 20, atraso_pagamento_ms: 3000 };

  state.usuarios = dados.usuarios || [];

  state.assentos = {};

  state.precos = {};

  state.setorDe = {};

  state.reservas = {};

  state.idemReserva = {};

  state.idemPag = {};

  state.pagamentos = [];

  const locais = {};

  for (const local of dados.locais || []) {
    locais[local.local_id] = local;
  }

  for (const evento of dados.eventos || []) {
    const local = locais[evento.local_id];

    const disponibilidade = {};

    for (const setor of local.setores) {
      for (const assentoId of setor.assentos) {
        disponibilidade[assentoId] = 'disponivel';

        state.precos[assentoId] = setor.preco;

        state.setorDe[assentoId] = setor.setor;
      }
    }

    state.assentos[evento.evento_id] = disponibilidade;
  }
}

function resetar() {
  state.reservas = {};

  state.idemReserva = {};

  state.idemPag = {};

  state.pagamentos = [];

  for (const disponibilidade of Object.values(state.assentos)) {
    for (const assentoId of Object.keys(disponibilidade)) {
      disponibilidade[assentoId] = 'disponivel';
    }
  }
}

module.exports = { state, carregar, resetar };
