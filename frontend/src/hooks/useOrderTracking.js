import { useCallback, useEffect, useRef, useState } from 'react';
import { newContext, orders, payments } from '../api.js';
import { isOrderSettled } from '../services/order-status.js';

// O pedido é a fonte da situação da compra. Falhas complementares não bloqueiam sua consulta.
export function useOrderTracking(orderId, { context, initialOrder = null } = {}) {
  const [ownContext] = useState(newContext);
  const requestContext = context || ownContext;
  const [order, setOrder] = useState(initialOrder);
  const [timeline, setTimeline] = useState(null);
  const [payment, setPayment] = useState(null);
  const [errors, setErrors] = useState({});
  const [refreshing, setRefreshing] = useState(false);
  const [version, setVersion] = useState(0);
  const activeRequest = useRef(null);

  const refresh = useCallback(() => setVersion((value) => value + 1), []);

  const acceptOrder = useCallback((current) => {
    // Uma leitura anterior ao cancelamento não pode restaurar o estado CONFIRMED.
    activeRequest.current?.abort();
    setOrder(current);
    setVersion((value) => value + 1);
  }, []);

  useEffect(() => {
    if (!orderId) {
      return;
    }

    const controller = new AbortController();
    const options = { context: requestContext, signal: controller.signal };
    activeRequest.current = controller;
    let timer;

    async function load() {
      setRefreshing(true);
      let current;

      try {
        current = await orders.get(orderId, options);

        if (controller.signal.aborted) {
          return;
        }

        setOrder(current);
        setErrors((previous) => ({ ...previous, order: null }));
      } catch (error) {
        if (!controller.signal.aborted) {
          setErrors((previous) => ({ ...previous, order: error }));
          setRefreshing(false);
        }

        return;
      }

      const [history, paymentResult] = await Promise.allSettled([
        orders.timeline(orderId, options),
        current.paymentId ? payments.get(current.paymentId, options) : Promise.resolve(null),
      ]);

      if (controller.signal.aborted) {
        return;
      }

      if (history.status === 'fulfilled') {
        setTimeline(history.value.items);
      }

      if (paymentResult.status === 'fulfilled') {
        setPayment(paymentResult.value);
      }

      setErrors({
        order: null,
        timeline: history.status === 'rejected' ? history.reason : null,
        payment: paymentResult.status === 'rejected' ? paymentResult.reason : null,
      });
      setRefreshing(false);

      if (!isOrderSettled(current)) {
        timer = setTimeout(load, 1200);
      }
    }

    load();

    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [orderId, requestContext, version]);

  return { order, timeline, payment, errors, refreshing, refresh, acceptOrder };
}
