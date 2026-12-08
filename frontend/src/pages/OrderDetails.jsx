import React, { useRef, useState } from 'react';
import { Ticket } from 'lucide-react';
import { orders, newContext } from '../api.js';
import { Badge, date, Dialog, ErrorNotice, Loading, money, time } from '../ui.jsx';
import { useOrderTracking } from '../hooks/useOrderTracking.js';
import { orderMessage } from '../services/order-status.js';
import OrderProgress from '../components/checkout/OrderProgress.jsx';

function OrderDetails({ orderId, onClose, events = [], eventError, retryEvents }) {
  const [cancelError, setCancelError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [cancelContext] = useState(newContext);
  const pendingCancel = useRef(false);
  const tracking = useOrderTracking(orderId, { context: cancelContext });
  const { order } = tracking;

  async function cancel() {
    if (pendingCancel.current) {
      return;
    }

    pendingCancel.current = true;
    setBusy(true);
    setCancelError(null);

    try {
      const current = await orders.cancel(orderId, { context: cancelContext });
      tracking.acceptOrder(current);
      setConfirmCancel(false);
    } catch (error) {
      setCancelError(error);
      // Uma resposta perdida pode esconder um estorno já iniciado.
      tracking.refresh();
    } finally {
      pendingCancel.current = false;
      setBusy(false);
    }
  }

  return (
    <Dialog title="Detalhes do seu pedido" onClose={onClose} dismissible={!busy}>
      <ErrorNotice error={eventError} retry={retryEvents} />
      <ErrorNotice error={cancelError} />

      {!order && <ErrorNotice error={tracking.errors.order} retry={tracking.refresh} />}

      {!order && !tracking.errors.order && <Loading />}

      {order && (
        <>
          <div className="detail-heading" role="status">
            <Badge status={order.status} />
            <strong>{money(order.amountCents)}</strong>
          </div>

          <p className="notice">{orderMessage(order).description}</p>

          {order.items.map((item) => {
            const event = events.find((candidate) =>
              candidate.sessions.some((session) => session.sessionId === item.sessionId),
            );
            const session = event?.sessions.find(
              (candidate) => candidate.sessionId === item.sessionId,
            );

            return (
              <div className="detail-event" key={item.sessionId}>
                <Ticket aria-hidden="true" />

                <div>
                  <h3>{event?.title || 'Evento'}</h3>
                  {session && (
                    <p>
                      {date(session.startsAt)} · {time(session.startsAt)}
                    </p>
                  )}
                  {event?.venue?.name && <p>{event.venue.name}</p>}
                  <p>
                    {item.seatIds.length} ingresso(s) · {order.username}
                  </p>
                </div>
              </div>
            );
          })}

          <small className="order-reference">Pedido {order.orderId}</small>

          <OrderProgress {...tracking} onRefresh={tracking.refresh} />

          {order.status === 'CONFIRMED' &&
            order.sagaStatus !== 'MANUAL_INTERVENTION' &&
            (confirmCancel ? (
              <div className="cancel-confirm">
                <h3>Cancelar seus ingressos?</h3>
                <p>
                  O cancelamento de {money(order.amountCents)} será concluído após a confirmação do
                  estorno.
                </p>

                <div className="actions">
                  <button
                    className="button secondary"
                    disabled={busy}
                    onClick={() => setConfirmCancel(false)}
                  >
                    Manter ingresso
                  </button>
                  <button className="button primary" disabled={busy} onClick={cancel}>
                    {busy ? 'Solicitando…' : 'Confirmar cancelamento'}
                  </button>
                </div>
              </div>
            ) : (
              <button className="button secondary full" onClick={() => setConfirmCancel(true)}>
                Solicitar cancelamento
              </button>
            ))}
        </>
      )}
    </Dialog>
  );
}

export default OrderDetails;
