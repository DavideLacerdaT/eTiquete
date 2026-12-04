import React from 'react';
import { Check, ShieldCheck, Ticket } from 'lucide-react';
import { Countdown, date, money, time } from '../../ui.jsx';

export default function ReservationSummary({
  reservation,
  cart,
  expired,
  busy,
  uncertain,
  needsAdmission,
  onExpire,
  onRestart,
  onPay,
}) {
  let title = 'Seus lugares estão reservados.';
  let description = 'Conclua o pagamento simulado dentro do prazo. Nenhum valor real será cobrado.';
  let action = 'Confirmar e pagar';

  if (expired) {
    title = 'O tempo da reserva terminou.';
    description = 'Escolha seus assentos novamente para continuar.';
  }

  if (needsAdmission) {
    action = 'Renovar entrada e pagar';
  }

  if (uncertain) {
    title = 'Vamos verificar seu pedido.';
    description = 'A resposta do pedido não chegou. Verifique a mesma tentativa, mesmo após o prazo, para evitar uma segunda compra.';
    action = 'Verificar pedido';
  }

  if (busy) {
    action = 'Enviando…';
  }

  return (
    <div className="checkout-grid">
      <div className="flow-state compact">
        <div className="round-illustration green">
          <Ticket size={40} />
        </div>

        <h3>{title}</h3>

        <p>{description}</p>

        <Countdown expiresAt={reservation.expiresAt} onExpire={onExpire} />

        <span className="muted small-text">tempo restante da reserva</span>
      </div>

      <aside className="purchase-summary">
        <span className="eyebrow">RESUMO DA COMPRA</span>

        {cart.map((seat) => (
          <div className="cart-item" key={`${seat.sessionId}-${seat.seatId}`}>
            <div>
              <strong>{seat.eventTitle}</strong>

              <small>
                {seat.section} · {seat.row}
                {seat.number}
              </small>

              {seat.startsAt && (
                <small>
                  {date(seat.startsAt)} · {time(seat.startsAt)}
                </small>
              )}
            </div>

            <span>{money(seat.priceCents)}</span>
          </div>
        ))}

        <p>
          Em nome de <strong>{reservation.username}</strong>
        </p>

        <div className="payment-option">
          <Check size={18} /> Pagamento simulado
        </div>

        <div className="total">
          <span>Total</span>

          <strong>{money(reservation.amountCents)}</strong>
        </div>

        {expired && !uncertain ? (
          <button className="button primary full" disabled={busy} onClick={onRestart}>
            Escolher novamente
          </button>
        ) : (
          <button className="button primary full" disabled={busy} onClick={onPay}>
            {action}
          </button>
        )}

        <small className="secure">
          <ShieldCheck size={15} /> Confirmação acompanhada em tempo real
        </small>
      </aside>
    </div>
  );
}
