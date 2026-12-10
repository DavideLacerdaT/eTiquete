import React, { useCallback, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import Checkout from '../Checkout.jsx';
import ResourceState from '../components/ResourceState.jsx';
import { useResource } from '../hooks/useResource.js';
import { loadCatalog, loadEvent } from '../services/catalog-view.js';
import { Empty } from '../ui.jsx';
import { paths } from './paths.js';

const loadEvents = (options) => loadCatalog({}, options);

export default function CheckoutRoute() {
  const { eventId } = useParams();
  const navigate = useNavigate();
  const [createdOrder, setCreatedOrder] = useState(null);
  const catalog = useResource(loadEvents);

  const loader = useCallback((options) => loadEvent(eventId, options), [eventId]);

  const resource = useResource(loader);
  const close = useCallback(() => {
    navigate(
      createdOrder?.eventId === eventId ? paths.order(createdOrder.orderId) : paths.event(eventId),
    );
  }, [navigate, eventId, createdOrder]);

  const complete = useCallback((orderId) => setCreatedOrder({ eventId, orderId }), [eventId]);

  return (
    <>
      <div className="page-intro">
        <h1>Escolha seus ingressos</h1>
        <p>Reserve até quatro lugares antes de confirmar o pedido.</p>
      </div>

      <Link className="text-button" to={paths.event(eventId)}>
        Voltar ao evento
      </Link>

      <ResourceState resource={resource}>
        {(event) =>
          event.sessions.length ? (
            <Checkout
              key={eventId}
              initialEvent={event}
              events={[
                event,
                ...(catalog.data || []).filter(
                  (item) => item.eventId !== eventId && item.sessions.length > 0,
                ),
              ]}
              catalogError={catalog.error}
              retryCatalog={catalog.retry}
              onClose={close}
              onComplete={complete}
            />
          ) : (
            <Empty title="Nenhuma sessão disponível">Escolha outro evento para continuar.</Empty>
          )
        }
      </ResourceState>
    </>
  );
}
