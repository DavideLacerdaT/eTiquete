import { createMockTransport } from './support/transport.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { renderToString } from 'react-dom/server';
import { JSDOM } from 'jsdom';
import { createServer } from 'vite';
import { createMockNetwork } from './support/doubles/network.js';
import { events as fixtureEvents, sessions } from './support/doubles/fixtures.js';
import { ApiError } from '../shared/contracts.js';
import { createApiClient } from '../frontend/src/services/http-client.js';
import { createCatalogService } from '../frontend/src/services/catalog.js';
import { createAdmissionsService } from '../frontend/src/services/admissions.js';
import { createReservationsService } from '../frontend/src/services/reservations.js';
import { createOrdersService } from '../frontend/src/services/orders.js';
import { createPaymentsService } from '../frontend/src/services/payments.js';

const events = fixtureEvents.map((event) => ({
  ...event,
  sessions: sessions.filter((session) => session.eventId === event.eventId),
}));

test('checkout e acompanhamento preservam contratos durante falhas e concorrência', async (t) => {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/' });
  const previous = new Map();
  const globals = {
    window: dom.window,
    document: dom.window.document,
    localStorage: dom.window.localStorage,
    HTMLElement: dom.window.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: true,
  };

  for (const [key, value] of Object.entries(globals)) {
    previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }

  const { createRoot } = await import('react-dom/client');
  const server = await createServer({
    configFile: 'frontend/vite.config.js',
    server: { middlewareMode: true, watch: null },
    appType: 'custom',
  });

  let root;
  let checkout;
  let network;
  let requests;
  let completed;

  try {
    const api = await server.ssrLoadModule('/src/api.js');
    const { useCheckout } = await server.ssrLoadModule('/src/hooks/useCheckout.js');
    const { default: OrderDetails } = await server.ssrLoadModule('/src/pages/OrderDetails.jsx');
    const { default: SeatMap } = await server.ssrLoadModule('/src/components/checkout/SeatMap.jsx');
    const { default: OrderResult } = await server.ssrLoadModule(
      '/src/components/checkout/OrderResult.jsx',
    );

    function Probe() {
      checkout = useCheckout({
        initialEvent: events[0],
        events,
        onComplete: (id) => completed.push(id),
      });
      return null;
    }

    async function waitFor(predicate, message) {
      for (let attempt = 0; attempt < 250; attempt += 1) {
        if (predicate()) {
          return;
        }

        await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
      }

      assert.fail(message);
    }

    async function unmount() {
      if (root) {
        await act(async () => root.unmount());
        root = null;
      }

      await network?.settled();
    }

    async function setup(options = {}) {
      await unmount();
      network = createMockNetwork({ delay: 10, ...options });
      requests = [];
      completed = [];
      const transport = createMockTransport(network);
      const request = createApiClient((operation) => {
        requests.push(
          structuredClone({
            method: operation.method,
            path: operation.path,
            body: operation.body,
            context: operation.context,
          }),
        );
        return transport(operation);
      });

      Object.assign(api.catalog, createCatalogService(request));
      Object.assign(api.admissions, createAdmissionsService(request));
      Object.assign(api.reservations, createReservationsService(request));
      Object.assign(api.orders, createOrdersService(request));
      Object.assign(api.payments, createPaymentsService(request));
      root = createRoot(document.getElementById('root'));
      await act(async () => root.render(React.createElement(Probe)));
      await waitFor(() => checkout.seats, 'Mapa não carregou.');
    }

    async function selectOne() {
      const seat = checkout.seats.find((item) => item.status === 'AVAILABLE');
      await act(async () => checkout.toggleSeat(seat));
      return seat;
    }

    async function reserve() {
      await selectOne();
      await act(async () => checkout.beginAdmission());
      assert.equal(checkout.stage, 'held');
    }

    await t.test(
      'limite global de quatro ingressos e identidade do assento por sessão',
      async () => {
        await setup();
        const first = await selectOne();
        const firstSession = checkout.sessionId;
        const secondSession = events[0].sessions[1].sessionId;
        const originalSeats = api.catalog.seats;

        api.catalog.seats = async (...args) => {
          const result = await originalSeats(...args);
          result.seats.find((seat) => seat.status === 'AVAILABLE').seatId = first.seatId;
          return result;
        };

        await act(async () => checkout.selectSession(secondSession));
        await waitFor(() => checkout.seats, 'Segunda sessão não carregou.');
        await selectOne();
        assert.equal(checkout.cart.length, 2);
        assert.equal(checkout.cart[0].seatId, checkout.cart[1].seatId);
        assert.notEqual(checkout.cart[0].sessionId, checkout.cart[1].sessionId);
        assert.ok(checkout.cart.every((seat) => seat.startsAt));

        const more = checkout.seats.filter(
          (seat) => seat.status === 'AVAILABLE' && seat.seatId !== first.seatId,
        );
        for (const seat of more.slice(0, 2)) {
          await act(async () => checkout.toggleSeat(seat));
        }
        assert.equal(checkout.cart.length, 4);
        await act(async () => checkout.toggleSeat(more[2]));
        assert.equal(checkout.cart.length, 4);
        assert.match(checkout.error.message, /até 4 ingressos/);

        await act(async () => checkout.removeSeat(first.seatId, firstSession));
        assert.equal(checkout.cart.length, 3);
        assert.equal(checkout.cart[0].sessionId, secondSession);
        assert.equal(
          checkout.total,
          checkout.cart.reduce((sum, seat) => sum + seat.priceCents, 0),
        );
      },
    );

    await t.test(
      'mapa usa setores e fileiras do contrato e distingue vazio e indisponível',
      async () => {
        const render = (seats) =>
          renderToString(
            React.createElement(SeatMap, {
              seats,
              cart: [],
              sessionId: events[0].sessions[0].sessionId,
              onToggleSeat() {},
            }),
          );
        const seats = [
          { seatId: 'one', section: 'Balcão', row: '03', number: '12', status: 'AVAILABLE' },
          { seatId: 'two', section: 'Frisas', row: 'Z', number: '01', status: 'SOLD' },
        ];
        const markup = render(seats);
        assert.match(markup, /Assento 0312, Balcão, disponível/);
        assert.match(markup, /Assento Z01, Frisas, indisponível/);
        assert.equal((markup.match(/<button/g) || []).length, 2);
        assert.match(render([]), /Nenhum lugar disponível/);
        assert.match(render([seats[1]]), /sem lugares disponíveis/);
      },
    );

    await t.test(
      'respostas perdidas e duplo envio reutilizam corpo, correlação e chave mesmo após TTL',
      async () => {
        await setup();
        await selectOne();
        const createReservation = api.reservations.create;
        let loseReservation = true;
        let releaseResponse;
        const pendingResponse = new Promise((resolve) => {
          releaseResponse = resolve;
        });

        api.reservations.create = async (...args) => {
          const result = await createReservation(...args);

          if (loseReservation) {
            loseReservation = false;
            await pendingResponse;
            throw new ApiError(503, 'DEPENDENCY_UNAVAILABLE', 'Resposta perdida.');
          }

          return result;
        };

        let firstAttempt;
        await act(async () => {
          firstAttempt = checkout.beginAdmission();
          checkout.beginAdmission();
          await new Promise((resolve) => setTimeout(resolve, 20));
        });
        assert.equal(checkout.busy, true);
        const originalUsername = checkout.username;
        await act(async () => {
          checkout.updateUsername('outro');
          checkout.removeSeat(checkout.cart[0].seatId, checkout.sessionId);
        });
        assert.equal(checkout.username, originalUsername);
        assert.equal(checkout.cart.length, 1);

        await act(async () => {
          releaseResponse();
          await firstAttempt;
        });
        assert.equal(checkout.reservationUncertain, true);
        await act(async () => checkout.beginAdmission());
        assert.equal(checkout.stage, 'held');

        const createOrder = api.orders.create;
        let loseOrder = true;
        api.orders.create = async (...args) => {
          const result = await createOrder(...args);

          if (loseOrder) {
            loseOrder = false;
            throw new ApiError(503, 'DEPENDENCY_UNAVAILABLE', 'Resposta do pedido perdida.');
          }

          return result;
        };

        await act(async () => checkout.submitOrder());
        assert.equal(checkout.orderUncertain, true);
        await act(async () => checkout.markExpired());
        await act(async () => checkout.restartSelection());
        assert.equal(checkout.stage, 'held');
        await act(async () => Promise.all([checkout.submitOrder(), checkout.submitOrder()]));
        assert.equal(checkout.stage, 'order');
        assert.equal(completed.length, 1);

        const holds = requests.filter(
          (request) => request.path === '/reservations' && request.method === 'POST',
        );
        const orders = requests.filter(
          (request) => request.path === '/orders' && request.method === 'POST',
        );
        assert.equal(holds.length, 2);
        assert.equal(orders.length, 2);
        assert.deepEqual(holds[0], holds[1]);
        assert.deepEqual(orders[0], orders[1]);
        assert.notEqual(holds[0].context.idempotencyKey, orders[0].context.idempotencyKey);
        assert.equal(holds[0].context.correlationId, orders[0].context.correlationId);
        assert.equal(holds[0].context.admissionToken, orders[0].context.admissionToken);
        await waitFor(
          () => checkout.order?.status === 'CONFIRMED',
          'Pedido repetido não confirmou.',
        );
        assert.equal(checkout.order.sagaId, checkout.order.orderId);
        assert.equal(
          network.messages.filter((message) => message.messageType === 'payment.charge').length,
          1,
        );
      },
    );

    await t.test('fila recupera falha de consulta e só reserva após admissão', async () => {
      let now = Date.now();
      await setup({ scenario: 'queue', now: () => now });
      await selectOne();
      await act(async () => checkout.beginAdmission());
      assert.equal(checkout.stage, 'waiting');
      assert.equal(requests.filter((request) => request.path === '/reservations').length, 0);
      const getAdmission = api.admissions.get;
      let failOnce = true;
      api.admissions.get = async (...args) => {
        if (failOnce) {
          failOnce = false;
          throw new ApiError(503, 'DEPENDENCY_UNAVAILABLE', 'Fila indisponível.');
        }

        return getAdmission(...args);
      };
      now += 9000;
      await waitFor(() => checkout.error, 'Falha da fila não foi exposta.');
      await waitFor(() => checkout.stage === 'held', 'Fila não se recuperou.');
      assert.equal(checkout.error, null);
      assert.equal(requests.filter((request) => request.path === '/reservations').length, 1);
    });

    await t.test('conflito permite outra tentativa e reserva vencida não cria pedido', async () => {
      await setup({ scenario: 'seat-conflict' });
      await selectOne();
      await act(async () => checkout.beginAdmission());
      assert.equal(checkout.error.code, 'SEAT_UNAVAILABLE');
      assert.equal(checkout.stage, 'select');
      assert.equal(checkout.reservationUncertain, false);
      network.setScenario('happy-path');
      const createReservation = api.reservations.create;
      api.reservations.create = async (...args) => ({
        ...(await createReservation(...args)),
        expiresAt: new Date(Date.now() - 1000).toISOString(),
      });
      await act(async () => checkout.beginAdmission());
      assert.equal(checkout.expired, true);
      await act(async () => checkout.submitOrder());
      assert.equal(requests.filter((request) => request.path === '/orders').length, 0);
      await act(async () => checkout.restartSelection());
      assert.equal(checkout.stage, 'select');
      assert.equal(checkout.cart.length, 0);
      assert.equal(checkout.reservation, null);
      const holds = requests.filter((request) => request.path === '/reservations');
      assert.notEqual(holds[0].context.idempotencyKey, holds[1].context.idempotencyKey);
    });

    await t.test('admissão recusada no pedido exige reiniciar a seleção', async () => {
      await setup();
      await reserve();
      const createOrder = api.orders.create;
      let rejectOnce = true;
      const contexts = [];
      api.orders.create = async (body, options) => {
        contexts.push({ ...options.context });

        if (rejectOnce) {
          rejectOnce = false;
          throw new ApiError(403, 'ADMISSION_REQUIRED', 'Renove a entrada.');
        }

        return createOrder(body, options);
      };
      await act(async () => checkout.submitOrder());
      assert.equal(checkout.expired, true);
      await act(async () => checkout.submitOrder());
      assert.equal(checkout.stage, 'held');
      assert.equal(requests.filter((request) => request.path === '/reservations').length, 1);
      assert.equal(contexts.length, 1);
      await act(async () => checkout.restartSelection());
      assert.equal(checkout.stage, 'select');
      assert.equal(checkout.reservation, null);
    });

    await t.test('timeline e pagamento indisponíveis não impedem acompanhar o pedido', async () => {
      await setup();
      await reserve();
      const timeline = api.orders.timeline;
      const payment = api.payments.get;
      api.orders.timeline = async () => {
        throw new Error('Histórico indisponível.');
      };
      api.payments.get = async () => {
        throw new Error('Pagamento indisponível.');
      };
      await act(async () => checkout.submitOrder());
      await waitFor(
        () => checkout.order?.status === 'CONFIRMED',
        'Falha complementar bloqueou a confirmação.',
      );
      await waitFor(() => checkout.tracking.errors.payment, 'Falha do pagamento não apareceu.');
      assert.ok(checkout.tracking.errors.timeline);
      api.orders.timeline = timeline;
      api.payments.get = payment;
      await act(async () => checkout.tracking.refresh());
      await waitFor(
        () => checkout.tracking.payment?.status === 'SUCCEEDED',
        'Pagamento não se recuperou.',
      );
      assert.ok(checkout.tracking.timeline.length > 0);
      assert.equal(checkout.tracking.errors.timeline, null);
      assert.equal(checkout.tracking.errors.payment, null);
    });

    await t.test('recusa termina cancelada e não mantém mensagem de processamento', async () => {
      await setup({ scenario: 'payment-declined' });
      await reserve();
      await act(async () => checkout.submitOrder());
      await waitFor(() => checkout.order?.status === 'CANCELLED', 'Recusa não foi compensada.');
      const markup = renderToString(
        React.createElement(OrderResult, {
          order: checkout.order,
          tracking: checkout.tracking,
          onClose() {},
        }),
      );
      assert.match(markup, /pagamento foi recusado/);
      assert.doesNotMatch(markup, /Estamos cuidando/);
      assert.equal(
        network.messages.filter((message) => message.messageType === 'reservation.release').length,
        1,
      );
    });

    await t.test(
      'cancelamento perdido preserva chave, exibe estorno e aguarda conclusão',
      async () => {
        await setup();
        await reserve();
        await act(async () => checkout.submitOrder());
        await waitFor(() => checkout.order?.status === 'CONFIRMED', 'Compra não confirmou.');
        const orderId = checkout.order.orderId;
        await act(async () => root.unmount());
        root = createRoot(document.getElementById('root'));
        const cancelOrder = api.orders.cancel;
        let loseResponse = true;
        let releaseCancel;
        const pendingCancel = new Promise((resolve) => {
          releaseCancel = resolve;
        });
        const cancelContexts = [];
        const command = network.command.bind(network);
        let finishRefund;
        const refundPending = new Promise((resolve) => {
          finishRefund = resolve;
        });
        network.command = async (...args) => {
          if (args[1] === 'payment.refund') {
            await refundPending;
          }
          return command(...args);
        };

        api.orders.cancel = async (id, options) => {
          cancelContexts.push({ ...options.context });

          if (loseResponse) {
            loseResponse = false;
            await pendingCancel;
            throw new ApiError(503, 'DEPENDENCY_UNAVAILABLE', 'Cancelamento sem resposta.');
          }

          return cancelOrder(id, options);
        };

        const button = (text) =>
          [...document.querySelectorAll('button')].find((item) => item.textContent.includes(text));
        await act(async () =>
          root.render(React.createElement(OrderDetails, { orderId, events, onClose() {} })),
        );
        await waitFor(() => button('Solicitar cancelamento'), 'Pedido não carregou.');
        await act(async () => button('Solicitar cancelamento').click());
        const confirmButton = button('Confirmar cancelamento');
        await act(async () => {
          confirmButton.click();
          confirmButton.click();
        });
        assert.equal(cancelContexts.length, 1);
        assert.equal(document.querySelector('button[aria-label="Fechar"]').disabled, true);
        await act(async () => releaseCancel());
        await waitFor(() => button('Confirmar cancelamento'), 'Cancelamento não permitiu repetir.');
        await act(async () => button('Confirmar cancelamento').click());
        assert.equal(cancelContexts.length, 2);
        assert.deepEqual(cancelContexts[0], cancelContexts[1]);
        try {
          await waitFor(
            () => document.body.textContent.includes('Estorno pendente'),
            'Estorno pendente não apareceu.',
          );
        } finally {
          finishRefund();
        }
        await waitFor(
          () => document.body.textContent.includes('seus ingressos foram cancelados'),
          'Cancelamento não concluiu.',
        );
        assert.equal(button('Solicitar cancelamento'), undefined);
        assert.equal(
          network.messages.filter((message) => message.messageType === 'payment.refund').length,
          1,
        );
      },
    );

    await t.test(
      'intervenção manual pausa polling, permite atualização e desmontagem aborta leituras',
      async () => {
        await setup({ scenario: 'refund-failed' });
        await reserve();
        await act(async () => checkout.submitOrder());
        await waitFor(() => checkout.order?.status === 'CONFIRMED', 'Compra não confirmou.');
        const orderId = checkout.order.orderId;
        await act(async () => api.orders.cancel(orderId, { context: api.newContext() }));
        await act(async () => network.settled());
        await act(async () => checkout.tracking.refresh());
        await waitFor(
          () => checkout.order?.sagaStatus === 'MANUAL_INTERVENTION',
          'Revisão manual não apareceu.',
        );
        assert.equal(checkout.order.status, 'REFUND_PENDING');
        const count = requests.length;
        await act(async () => new Promise((resolve) => setTimeout(resolve, 1300)));
        assert.equal(requests.length, count, 'Polling deveria pausar para intervenção manual.');
        let readSignal;
        api.orders.get = (_id, options) => {
          readSignal = options.signal;
          return new Promise((_resolve, reject) =>
            options.signal.addEventListener('abort', () => reject(options.signal.reason), {
              once: true,
            }),
          );
        };
        await act(async () => checkout.tracking.refresh());
        assert.equal(readSignal.aborted, false);
        await unmount();
        assert.equal(readSignal.aborted, true);
      },
    );
  } finally {
    if (root) {
      await act(async () => root.unmount());
    }

    await network?.settled();
    await server.close();
    dom.window.close();

    for (const [key, descriptor] of previous) {
      if (descriptor) {
        Object.defineProperty(globalThis, key, descriptor);
      } else {
        delete globalThis[key];
      }
    }
  }
});
