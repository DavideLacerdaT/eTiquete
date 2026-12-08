import React from 'react';
import { Badge, date, ErrorNotice, Loading, time } from '../../ui.jsx';

export default function OrderProgress({
  order,
  timeline,
  payment,
  errors = {},
  refreshing,
  onRefresh,
}) {
  const retry = refreshing ? undefined : onRefresh;

  return (
    <section aria-label="Acompanhamento da compra">
      <ErrorNotice error={errors.order} retry={retry} />

      <h3>Histórico da compra</h3>

      <ErrorNotice error={errors.timeline} retry={retry} />

      {!timeline && !errors.timeline && <Loading />}

      {timeline?.length === 0 && <p className="muted">Nenhuma etapa registrada ainda.</p>}

      {timeline?.length > 0 && (
        <ol className="timeline">
          {timeline.map((item, index) => (
            <li key={`${item.occurredAt}-${index}`}>
              <span className="timeline-dot" aria-hidden="true" />

              <div>
                <strong>{item.label}</strong>
                <small>
                  {date(item.occurredAt)} · {time(item.occurredAt)}
                </small>
              </div>
            </li>
          ))}
        </ol>
      )}

      <ErrorNotice error={errors.payment} retry={retry} />

      {payment && (
        <div className="payment-summary">
          <span>Pagamento simulado</span>
          <Badge status={payment.status} />
        </div>
      )}

      {order.paymentId && !payment && !errors.payment && <Loading />}

      {order.sagaStatus === 'MANUAL_INTERVENTION' && (
        <button className="button secondary" disabled={refreshing} onClick={onRefresh}>
          {refreshing ? 'Consultando…' : 'Atualizar situação'}
        </button>
      )}
    </section>
  );
}
