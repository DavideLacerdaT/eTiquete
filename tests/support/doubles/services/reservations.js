import { reservations, seats as seedSeats } from '../fixtures.js';
import {
  canonical,
  fail,
  isUuid,
  notFound,
  paginate,
  requireValue,
  uuid,
  validateItems,
} from '../../../../shared/contracts.js';
import { createStore, created, idempotency, ok } from '../core.js';

export function createReservations({ deps, now = Date.now }) {
  const store = createStore(reservations, 'reservationId');

  const once = idempotency();
  const admissionByReservation = new Map();

  const commandHolds = new Map();

  const seats = structuredClone(seedSeats);

  function expire() {
    for (const record of store.list()) {
      if (record.status === 'HELD' && Date.parse(record.expiresAt) <= now()) {
        record.status = 'EXPIRED';

        record.expiredAt = new Date(now()).toISOString();

        updateSeats(record, 'AVAILABLE');
      }
    }
  }

  function updateSeats(record, status) {
    for (const item of record.items) {
      for (const seatId of item.seatIds) {
        const seat = seats.find((s) => s.sessionId === item.sessionId && s.seatId === seatId);

        if (seat) {
          seat.status = status;
        }
      }
    }
  }

  function transition(id, action, payload = {}) {
    requireValue(!payload.orderId || isUuid(payload.orderId), 'orderId deve ser UUID.');

    requireValue(
      payload.reason == null || (typeof payload.reason === 'string' && payload.reason.trim()),
      'Informe um motivo válido.',
    );

    expire();

    const record = store.get(id);

    if (record.orderId && payload.orderId && record.orderId !== payload.orderId) {
      fail(409, 'INVALID_STATE_TRANSITION', 'A reserva está vinculada a outro pedido.');
    }

    if (action === 'confirm') {
      if (record.status === 'EXPIRED') {
        fail(410, 'RESERVATION_EXPIRED', 'O prazo da reserva terminou.');
      }

      if (record.status === 'RELEASED') {
        fail(409, 'INVALID_STATE_TRANSITION', 'Uma reserva liberada não pode ser confirmada.');
      }

      record.status = 'CONFIRMED';

      record.confirmedAt ||= new Date(now()).toISOString();

      record.orderId ||= payload.orderId;

      updateSeats(record, 'SOLD');
    } else if (action === 'release') {
      if (record.status === 'CONFIRMED') {
        fail(
          409,
          'INVALID_STATE_TRANSITION',
          'A liberação normal não cancela ingressos confirmados.',
        );
      }

      if (
        record.status === 'RELEASED' &&
        record.releasedAt &&
        payload.reason &&
        record.releaseReason !== payload.reason
      ) {
        fail(409, 'INVALID_STATE_TRANSITION', 'A reserva já foi liberada por outro motivo.');
      }

      if (record.status === 'HELD') {
        record.status = 'RELEASED';

        record.releasedAt = new Date(now()).toISOString();

        if (payload.reason) {
          record.releaseReason = payload.reason;
        }

        if (payload.orderId) {
          record.orderId = payload.orderId;
        }

        updateSeats(record, 'AVAILABLE');
      }
    } else if (action === 'cancel-confirmed') {
      // Extensão: mantém CONFIRMED terminal, marca cancelamento sem revenda automática.
      requireValue(record.status === 'CONFIRMED', 'A reserva precisa estar confirmada.');

      if (
        record.cancellationReason &&
        payload.reason &&
        record.cancellationReason !== payload.reason
      ) {
        fail(409, 'INVALID_STATE_TRANSITION', 'O cancelamento já foi registrado por outro motivo.');
      }

      record.cancelledAt ||= new Date(now()).toISOString();

      record.cancellationReason = payload.reason;
    } else {
      return notFound();
    }

    return ok(record);
  }

  const domain = {
    async handle(method, parts, body, context, query) {
      expire();

      if (
        method === 'GET' &&
        parts[0] === 'sessions' &&
        parts[2] === 'seats' &&
        parts.length === 3
      ) {
        const items = seats.filter((s) => s.sessionId === parts[1]);

        if (!items.length) {
          return notFound();
        }

        return ok({ sessionId: parts[1], seats: items });
      }

      if (method === 'GET' && parts.length === 1) {
        return ok(
          paginate(
            store
              .list()
              .filter((r) => !query.get('username') || r.username === query.get('username')),
            query,
          ),
        );
      }

      if (method === 'GET' && parts.length === 2) {
        const record = store.get(parts[1]);
        const admission = admissionByReservation.get(record.reservationId);

        if (
          context.admissionToken &&
          admission?.token &&
          context.admissionToken.toLowerCase() !== admission.token
        ) {
          fail(403, 'ADMISSION_REQUIRED', 'Use a mesma admissão que criou a reserva.');
        }

        return ok(record);
      }

      if (method === 'POST' && parts.length === 3 && ['confirm', 'release'].includes(parts[2])) {
        return transition(parts[1], parts[2], body);
      }

      if (method === 'POST' && parts.length === 1) {
        return once('hold', body, context, async () => {
          validateItems(body.items);

          requireValue(
            typeof body.username === 'string' &&
              body.username.trim().length >= 2 &&
              body.username.length <= 80,
            'Informe seu nome de usuário (2–80 caracteres).',
          );

          const ttl = body.expiresInSeconds ?? 600;

          requireValue(
            Number.isInteger(ttl) && ttl > 0 && ttl <= 600,
            'O prazo deve ser de 1 a 600 segundos.',
          );

          let admission;

          if (!context.internalCommand) {
            if (!context.admissionToken) {
              fail(403, 'ADMISSION_REQUIRED', 'A admissão é obrigatória.');
            }

            admission = (
              await deps.request(
                'admissions',
                'POST',
                '/admissions/validate',
                { token: context.admissionToken },
                context,
              )
            ).body;

            requireValue(
              body.items.some((item) => item.sessionId === admission.sessionId),
              'A admissão deve corresponder a uma sessão da compra.',
            );
          }

          expire(); // Não há await entre verificar e adquirir todos os assentos no simulador.

          const requested = body.items.flatMap((item) =>
            item.seatIds.map((seatId) =>
              seats.find((s) => s.sessionId === item.sessionId && s.seatId === seatId),
            ),
          );

          if (
            context.scenario === 'seat-conflict' ||
            requested.some((s) => !s || s.status !== 'AVAILABLE')
          ) {
            fail(
              409,
              'SEAT_UNAVAILABLE',
              'Um dos assentos acabou de ser reservado. Escolha outro lugar.',
            );
          }

          if (admission?.expiresAt && Date.parse(admission.expiresAt) <= now()) {
            fail(403, 'ADMISSION_REQUIRED', 'Entre na fila novamente para continuar.');
          }

          if (
            admission?.admissionTokenId &&
            store
              .list()
              .some(
                (reservation) =>
                  reservation.status === 'HELD' &&
                  admissionByReservation.get(reservation.reservationId)?.id ===
                    admission.admissionTokenId,
              )
          ) {
            fail(409, 'INVALID_STATE_TRANSITION', 'Esta admissão já tem uma reserva ativa.');
          }

          const requestedExpiry =
            now() +
            (['reservation-expired', 'late-payment'].includes(context.scenario)
              ? 5000
              : ttl * 1000);
          const admissionExpiry = admission?.expiresAt ? Date.parse(admission.expiresAt) : Infinity;

          const record = store.put({
            reservationId: context.commandReservationId || uuid(),
            username: body.username.trim(),
            items: structuredClone(body.items),
            status: 'HELD',
            amountCents: requested.reduce((sum, s) => sum + s.priceCents, 0),
            ...(context.commandOrderId && { orderId: context.commandOrderId }),
            expiresAt: new Date(Math.min(requestedExpiry, admissionExpiry)).toISOString(),
          });

          if (admission?.admissionTokenId) {
            admissionByReservation.set(record.reservationId, {
              id: admission.admissionTokenId,
              token: context.admissionToken.toLowerCase(),
            });
          }

          updateSeats(record, 'HELD');

          if (context.commandReservationId) {
            commandHolds.set(record.reservationId, canonical(body));
          }

          return created(record);
        });
      }

      return notFound();
    },
    async command(type, payload, context = {}) {
      if (type === 'reservation.hold') {
        requireValue(isUuid(payload.reservationId), 'reservationId deve ser UUID.');

        const { reservationId, orderId, ...body } = payload;

        requireValue(!orderId || isUuid(orderId), 'orderId deve ser UUID.');

        const existing = store.records.get(reservationId);

        if (existing) {
          if (commandHolds.get(reservationId) !== canonical(body)) {
            fail(409, 'IDEMPOTENCY_KEY_REUSED', 'A reserva já existe com outros dados.');
          }

          if (existing.orderId && orderId && existing.orderId !== orderId) {
            fail(409, 'INVALID_STATE_TRANSITION', 'A reserva está vinculada a outro pedido.');
          }

          expire();

          return structuredClone(existing);
        }

        return (
          await domain.handle(
            'POST',
            ['reservations'],
            body,
            {
              ...context,
              internalCommand: true,
              commandReservationId: reservationId,
              commandOrderId: orderId,
              idempotencyKey: `hold:${reservationId}`,
            },
            new URLSearchParams(),
          )
        ).body;
      }

      if (type === 'reservation.confirm') {
        return transition(payload.reservationId, 'confirm', payload).body;
      }

      if (type === 'reservation.release') {
        return transition(payload.reservationId, 'release', payload).body;
      }

      if (type === 'reservation.cancel') {
        return transition(payload.reservationId, 'cancel-confirmed', payload).body;
      }

      return notFound();
    },
  };

  return domain;
}
