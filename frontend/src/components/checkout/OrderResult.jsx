import React from 'react';
import { AlertCircle, Check, Clock3, X } from 'lucide-react';
import { Badge } from '../../ui.jsx';
import { orderMessage } from '../../services/order-status.js';
import OrderProgress from './OrderProgress.jsx';

export default function OrderResult({ order, timeline, tracking, onClose }) {
  const message = orderMessage(order);
  let Icon = Clock3;
  let color = 'blue';

  if (order.sagaStatus === 'MANUAL_INTERVENTION' || order.status === 'FAILED') {
    Icon = AlertCircle;
    color = 'pink';
  } else if (order.status === 'CONFIRMED') {
    Icon = Check;
    color = 'green';
  } else if (order.status === 'CANCELLED') {
    Icon = X;
    color = 'pink';
  }

  return (
    <div className="order-result">
      <div className="flow-state compact" role="status">
        <div className={`round-illustration ${color}`}>
          <Icon size={44} />
        </div>
        <Badge status={order.status} />
        <h3>{message.title}</h3>
        <p>{message.description}</p>
        <small className="order-reference">Pedido {order.orderId}</small>
      </div>

      <OrderProgress
        order={order}
        timeline={tracking?.timeline ?? timeline}
        payment={tracking?.payment}
        errors={tracking?.errors}
        refreshing={tracking?.refreshing}
        onRefresh={tracking?.refresh}
      />

      <button className="button primary" onClick={onClose}>
        Ver detalhes do pedido
      </button>
    </div>
  );
}
