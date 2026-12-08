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
  const [purchaseContext] = useState(newContext);

  const admissionContext = useRef(newContext(purchaseContext.correlationId));
  const admissionSession = useRef(null);

  const reserveContext = useRef(newContext(purchaseContext.correlationId));

  const admissionAttempt = useRef(null);
  const reserveAttempt = useRef(null);
  const orderContext = useRef(newContext(purchaseContext.correlationId));
  const pendingWrite = useRef(false);
  const submitted = useRef(false);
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

        if (failure.code === 'ADMISSION_REQUIRED') {
          admissionAttempt.current = null;
        }

        if (failure.code === 'SEAT_UNAVAILABLE') {
          seatResource.retry();
        }
      }

      setStage('select');
      throw failure;
    }
  }

  async function sendOrder() {
    if (!orderUncertain && Date.parse(reservation.expiresAt) <= Date.now()) {
      setExpired(true);
      setStage('held');
      return;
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
      setCustomer(reservation.username);
      setCreatedOrder(result);
      setStage('order');
      onComplete(result.orderId);
    } catch (failure) {
      setOrderUncertain(uncertainResult(failure));
      setStage('held');

      if (['RESERVATION_EXPIRED', 'ADMISSION_REQUIRED'].includes(failure.code)) {
        setExpired(true);
      }

      throw failure;
    }
  }

  async function requestAdmission() {
    const first = cart[0];
    const chosenEvent = events.find((item) =>
      item.sessions.some((session) => session.sessionId === first.sessionId),
    );
    if (admissionAttempt.current?.sessionId !== first.sessionId) {
      admissionAttempt.current = {
        sessionId: first.sessionId,
        context: newContext(purchaseContext.correlationId),
      };
    }

    const result = await admissions.create(
      { eventId: chosenEvent.eventId, sessionId: first.sessionId },
      { context: admissionAttempt.current.context },
    );

    if (!mounted.current) {
      return;
    }

    setAdmission(result);

    if (result.status === 'ADMITTED') {
      await holdSeats(result.token);
    } else if (result.status === 'WAITING') {
      setStage('waiting');
    } else {
      admissionAttempt.current = null;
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
          await write(() => holdSeats(result.token));
          return;
        }

        if (result.status === 'EXPIRED') {
          admissionContext.current = newContext(purchaseContext.correlationId);
          admissionAttempt.current = null;
          setStage('select');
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

    reserveContext.current = newContext(purchaseContext.correlationId);
  }

  async function holdSeats(token) {
    setBusy(true);

    try {
      reserveContext.current.admissionToken = token;

      orderContext.current.admissionToken = token;

      const result = await reservations.create(
        { username: username.trim(), items, expiresInSeconds: 600 },
        { context: reserveContext.current },
      );

      setReservation(result);

      setStage('held');

      setError(null);
    } catch (e) {
      setError(e);

      if (e.code === 'ADMISSION_REQUIRED') {
        admissionContext.current = newContext(purchaseContext.correlationId);
      }

      if (e.code === 'SEAT_UNAVAILABLE') {
        reserveContext.current = newContext(purchaseContext.correlationId);
      }

      setStage('select');
    } finally {
      setBusy(false);
    }
  }

  function beginAdmission() {
    if (stage !== 'select' || !cart.length || username.trim().length < 2) {
      return;
    }

    setBusy(true);

    setError(null);

    try {
      const first = cart[0];

      const chosenEvent = events.find((e) =>
        e.sessions.some((s) => s.sessionId === first.sessionId),
      );

      if (admissionSession.current !== first.sessionId) {
        admissionContext.current = newContext(purchaseContext.correlationId);
        admissionSession.current = first.sessionId;
      }

      const result = await admissions.create(
        { eventId: chosenEvent.eventId, sessionId: first.sessionId },
        { context: admissionContext.current },
      );

      setAdmission(result);

      if (result.status === 'ADMITTED') {
        await holdSeats(result.token);
      } else if (result.status === 'WAITING') {
        setStage('waiting');
      } else {
        admissionContext.current = newContext(purchaseContext.correlationId);
        setError(new Error('Sua admissão expirou. Entre na fila novamente.'));
      }
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
    return write(() => (reserveAttempt.current ? holdSeats() : requestAdmission()));
  }

  function submitOrder() {
    if (stage !== 'held' || !reservation || submitted.current || (expired && !orderUncertain)) {
      return;
    }

    setBusy(true);

    setError(null);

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

      submitted.current = true;

      setCustomer(reservation.username);

      setOrder(result);

      setStage('order');

      onComplete(result.orderId);
    } catch (e) {
      setError(e);

      if (e.status === 410 || e.code === 'ADMISSION_REQUIRED') {
        setExpired(true);
      }
    } finally {
      setBusy(false);
    }
    return write(sendOrder);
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
    setAdmission(null);
    setReservation(null);
    reloadSeats();
    admissionContext.current = newContext(purchaseContext.correlationId);
    reserveContext.current = newContext(purchaseContext.correlationId);
    admissionAttempt.current = null;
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
