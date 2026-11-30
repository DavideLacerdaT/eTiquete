const { carregar, resetar } = require('./state');
const { reservar, vendasDoEvento, responderAssentos, responderReserva } = require('./reservas');
const { pagar } = require('./pagamentos');

const metodosComCorpo = new Set(['POST', 'PUT', 'PATCH']);

function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];

    request.on('data', (chunk) => chunks.push(chunk));

    request.on('end', () => resolve(Buffer.concat(chunks)));

    request.on('error', reject);
  });
}

function send(response, status, body) {
  const payload = JSON.stringify(body);

  response.writeHead(status, { 'Content-Type': 'application/json' });

  response.end(payload);
}

async function lerJson(request, response) {
  if (!metodosComCorpo.has(request.method)) {
    return {};
  }

  const raw = await readBody(request);

  if (raw.length === 0) {
    return {};
  }

  try {
    return JSON.parse(raw.toString('utf8'));
  } catch {
    send(response, 400, { erro: 'json invalido' });

    return null;
  }
}

function tratarHealth() {
  return { status: 200, body: { status: 'ok', service: 'backend' } };
}

function tratarReset() {
  resetar();

  return { status: 200, body: { ok: true } };
}

function tratarCarga(ctx) {
  carregar(ctx.body);

  return { status: 201, body: { ok: true } };
}

function tratarReservas(ctx) {
  return reservar(ctx.body, ctx.chave);
}

function tratarVendas(ctx) {
  return { status: 200, body: vendasDoEvento(ctx.url.searchParams.get('evento_id')) };
}

const rotasFixas = {
  'GET /health': tratarHealth,
  'POST /_teste/reset': tratarReset,
  'POST /_teste/carga': tratarCarga,
  'POST /reservas': tratarReservas,
  'GET /_teste/vendas': tratarVendas,
};

function rotaParametrica(ctx) {
  const { method, parts } = ctx;

  if (method === 'GET' && parts[0] === 'eventos' && parts[2] === 'assentos') {
    return responderAssentos(parts[1], ctx.url.searchParams.get('setor'));
  }

  if (method === 'GET' && parts[0] === 'reservas' && parts.length === 2) {
    return responderReserva(parts[1]);
  }

  if (method === 'POST' && parts[0] === 'reservas' && parts[2] === 'pagamento') {
    return pagar(parts[1], ctx.body, ctx.chave);
  }

  return null;
}

function despachar(request, url, parts, body) {
  const ctx = {
    method: request.method,
    url,
    parts,
    body,
    chave: request.headers['idempotency-key'],
  };

  const fixa = rotasFixas[`${ctx.method} ${url.pathname}`];

  if (fixa) {
    return fixa(ctx);
  }

  return rotaParametrica(ctx);
}

async function tratarRequisicao(request, response) {
  const url = new URL(request.url, 'http://localhost');

  const parts = url.pathname.split('/').filter(Boolean);

  const body = await lerJson(request, response);

  if (body === null) {
    return;
  }

  const resultado = await despachar(request, url, parts, body);

  if (!resultado) {
    send(response, 404, { erro: 'rota inexistente' });

    return;
  }

  send(response, resultado.status, resultado.body);
}

module.exports = { tratarRequisicao };
