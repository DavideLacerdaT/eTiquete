import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  admissions,
  catalog,
  customer,
  newContext,
  orders,
  reservations,
  setCustomer,
} from '../api.js';
import { useOrderTracking } from './useOrderTracking.js';
import { useResource } from './useResource.js';

function uncertainResult(error) {
  return !error.status || error.status >= 500;
}

// Estado e chamadas da compra ficam aqui; os componentes de etapa apenas apresentam dados.
export function useCheckout({ initialEvent, events, onComplete }) {
  const [eventId, setEventId] = useState(initialEvent.eventId);
  const [sessionId, setSessionId] = useState(initialEvent.sessions[0]?.sessionId || '');
  const [cart, setCart] = useState([]);
  const [username, setUsername] = useState(customer);
  const [stage, setStage] = useState('select');
  const [admission, setAdmission] = useState(null);
  const [reservation, setReservation] = useState(null);
  const [createdOrder, setCreatedOrder] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [expired, setExpired] = useState(false);
  const [reservationUncertain, setReservationUncertain] = useState(false);
  const [orderUncertain, setOrderUncertain] = useState(false);
  const [needsAdmission, setNeedsAdmission] = useState(false);
  const [purchaseContext] = useState(newContext);
  const reserveAttempt = useRef(null);
  const orderContext = useRef(newContext(purchaseContext.correlationId));
  const pendingWrite = useRef(false);
  const submitted = useRef(false);
  const admissionPurpose = useRef('reservation');
  const mounted = useRef(true);

  const event = events.find((item) => item.eventId === eventId) || initialEvent;
  const locked = busy || reservationUncertain;
  const tracking = useOrderTracking(createdOrder?.orderId, { context: purchaseContext });
  const order = tracking.order || createdOrder;

  const items = useMemo(
    () =>
      Object.entries(Object.groupBy(cart, (seat) => seat.sessionId)).map(
        ([selectedSessionId, selected]) => ({
          sessionId: selectedSessionId,
          seatIds: selected.map((seat) => seat.seatId),
        }),
      ),
    [cart],
  );

  const total = cart.reduce((sum, seat) => sum + seat.priceCents, 0);
  const markExpired = useCallback(() => setExpired(true), []);
  const loadSeats = useCallback(
    (options) =>
      sessionId
        ? catalog.seats(sessionId, { ...options, context: purchaseContext })
        : Promise.resolve({ seats: [] }),
    [sessionId, purchaseContext],
  );
  const seatResource = useResource(loadSeats);
  const seats = seatResource.data?.seats ?? null;

  useEffect(() => {
    mounted.current = true;

    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    if (!seats || stage !== 'select' || locked) {
      return;
    }

    // Uma atualização do mapa pode invalidar a escolha, mas nunca altera uma escrita em dúvida.
    setCart((previous) =>
      previous.flatMap((selected) => {
        if (selected.sessionId !== sessionId) {
          return [selected];
        }

        const current = seats.find((seat) => seat.seatId === selected.seatId);
        return current?.status === 'AVAILABLE' ? [{ ...selected, ...current }] : [];
      }),
    );
  }, [seats, sessionId, stage, locked]);

  async function write(action) {
    if (pendingWrite.current) {
      return;
    }

    pendingWrite.current = true;
    setBusy(true);
    setError(null);

    try {
      await action();
    } catch (failure) {
      if (mounted.current) {
        setError(failure);
      }
    } finally {
      pendingWrite.current = false;

      if (mounted.current) {
        setBusy(false);
      }
    }
  }

  async function holdSeats(token) {
    if (!reserveAttempt.current) {
      reserveAttempt.current = {
        body: { username: username.trim(), items, expiresInSeconds: 600 },
        context: { ...newContext(purchaseContext.correlationId), admissionToken: token },
      };
    }

    const attempt = reserveAttempt.current;

    try {
      const result = await reservations.create(attempt.body, { context: attempt.context });

      if (!mounted.current) {
        return;
      }

      orderContext.current.admissionToken = attempt.context.admissionToken;
      setReservation(result);
      setReservationUncertain(false);
      setExpired(result.status !== 'HELD' || Date.parse(result.expiresAt) <= Date.now());
      setStage('held');
    } catch (failure) {
      if (uncertainResult(failure)) {
        setReservationUncertain(true);
      } else {
        reserveAttempt.current = null;
        setReservationUncertain(false);

        if (failure.code === 'SEAT_UNAVAILABLE') {
          seatResource.retry();
        }
      }

      setStage('select');
      throw failure;
    }
  }

  async function sendOrder(token) {
    if (!orderUncertain && Date.parse(reservation.expiresAt) <= Date.now()) {
      setExpired(true);
      setStage('held');
      return;
    }

    if (token) {
      orderContext.current.admissionToken = token;
    }

    try {
      const result = await orders.create(
        {
          reservationId: reservation.reservationId,
          username: reservation.username,
          items: reservation.items,
          paymentMethod: 'SIMULATED',
        },
        { context: orderContext.current },
      );

      if (!mounted.current) {
        return;
      }

      submitted.current = true;
      setOrderUncertain(false);
      setNeedsAdmission(false);
      setCustomer(reservation.username);
      setCreatedOrder(result);
      setStage('order');
      onComplete(result.orderId);
    } catch (failure) {
      setOrderUncertain(uncertainResult(failure));
      setStage('held');

      if (failure.code === 'RESERVATION_EXPIRED') {
        setExpired(true);
      }

      if (failure.code === 'ADMISSION_REQUIRED') {
        setNeedsAdmission(true);
        // A recusa explícita não criou um pedido; a nova admissão inicia outra tentativa.
        orderContext.current = newContext(purchaseContext.correlationId);
      }

      throw failure;
    }
  }

  async function finishAdmission(result) {
    if (admissionPurpose.current === 'order') {
      await sendOrder(result.token);
    } else {
      await holdSeats(result.token);
    }
  }

  async function requestAdmission(purpose) {
    admissionPurpose.current = purpose;
    const first = cart[0];
    const chosenEvent = events.find((item) =>
      item.sessions.some((session) => session.sessionId === first.sessionId),
    );
    const result = await admissions.create(
      { eventId: chosenEvent.eventId, sessionId: first.sessionId },
      { context: purchaseContext },
    );

    if (!mounted.current) {
      return;
    }

    setAdmission(result);

    if (result.status === 'ADMITTED') {
      await finishAdmission(result);
    } else if (result.status === 'WAITING') {
      setStage('waiting');
    } else {
      throw new Error('Sua admissão expirou. Entre na fila novamente.');
    }
  }

  useEffect(() => {
    if (stage !== 'waiting' || !admission) {
      return;
    }

    const controller = new AbortController();
    let timer;

    async function poll() {
      try {
        const result = await admissions.get(admission.admissionTokenId, {
          context: purchaseContext,
          signal: controller.signal,
        });

        if (controller.signal.aborted) {
          return;
        }

        setError(null);
        setAdmission(result);

        if (result.status === 'ADMITTED') {
          await write(() => finishAdmission(result));
          return;
        }

        if (result.status === 'EXPIRED') {
          setStage(admissionPurpose.current === 'order' ? 'held' : 'select');
          setError(new Error('Sua admissão expirou. Entre na fila novamente.'));
          return;
        }
      } catch (failure) {
        if (!controller.signal.aborted) {
          setError(failure);
        }
      }

      if (!controller.signal.aborted) {
        timer = setTimeout(poll, 1200);
      }
    }

    timer = setTimeout(poll, 1200);

    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [stage, admission?.admissionTokenId]);

  function toggleSeat(seat) {
    if (
      pendingWrite.current ||
      reservationUncertain ||
      stage !== 'select' ||
      seat.status !== 'AVAILABLE'
    ) {
      return;
    }

    setError(null);
    const selected = cart.some(
      (item) => item.seatId === seat.seatId && item.sessionId === sessionId,
    );

    if (selected) {
      removeSeat(seat.seatId, sessionId);
    } else if (cart.length < 2) {
      const session = event.sessions.find((item) => item.sessionId === sessionId);
      setCart([
        ...cart,
        { ...seat, sessionId, eventTitle: event.title, startsAt: session.startsAt },
      ]);
    } else {
      setError(new Error('Você pode escolher até 2 ingressos, inclusive de sessões diferentes.'));
    }
  }

  function beginAdmission() {
    if (stage !== 'select' || !cart.length || username.trim().length < 2) {
      return;
    }

    return write(() => (reserveAttempt.current ? holdSeats() : requestAdmission('reservation')));
  }

  function submitOrder() {
    if (stage !== 'held' || !reservation || submitted.current || (expired && !orderUncertain)) {
      return;
    }

    return write(() => (needsAdmission ? requestAdmission('order') : sendOrder()));
  }

  function selectEvent(nextEventId) {
    if (locked) {
      return;
    }

    const nextEvent = events.find((item) => item.eventId === nextEventId);
    setEventId(nextEvent.eventId);
    setSessionId(nextEvent.sessions[0]?.sessionId || '');
  }

  function selectSession(value) {
    if (!locked) {
      setSessionId(value);
    }
  }

  function removeSeat(seatId, selectedSessionId) {
    if (!locked) {
      setCart(
        cart.filter((seat) => !(seat.seatId === seatId && seat.sessionId === selectedSessionId)),
      );
      setError(null);
    }
  }

  function updateUsername(value) {
    if (!locked) {
      setUsername(value);
    }
  }

  function restartSelection() {
    if (pendingWrite.current || orderUncertain) {
      return;
    }

    setStage('select');
    setExpired(false);
    setReservation(null);
    setAdmission(null);
    setError(null);
    setCart([]);
    setNeedsAdmission(false);
    seatResource.retry();
    reserveAttempt.current = null;
    orderContext.current = newContext(purchaseContext.correlationId);
    submitted.current = false;
  }

  return {
    eventId,
    sessionId,
    event,
    seats,
    cart,
    username,
    total,
    stage,
    admission,
    reservation,
    order,
    tracking,
    busy,
    locked,
    error,
    expired,
    reservationUncertain,
    orderUncertain,
    needsAdmission,
    seatError: seatResource.error,
    selectEvent,
    selectSession,
    toggleSeat,
    removeSeat,
    updateUsername,
    beginAdmission,
    submitOrder,
    markExpired,
    reloadSeats: seatResource.retry,
    restartSelection,
  };
}
