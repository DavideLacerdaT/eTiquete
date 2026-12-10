import React from 'react';
import { Minus, ShieldCheck } from 'lucide-react';
import { date, ErrorNotice, money, time } from '../../ui.jsx';
import SeatMap from './SeatMap.jsx';

export default function SeatSelection({
  events,
  eventId,
  event,
  sessionId,
  seats,
  seatError,
  onReloadSeats,
  cart,
  username,
  total,
  busy,
  locked,
  uncertain,
  onSelectEvent,
  onSessionChange,
  onToggleSeat,
  onRemoveSeat,
  onUsernameChange,
  onReserve,
}) {
  let action = 'Reservar meus lugares';

  if (uncertain) {
    action = 'Verificar reserva';
  }

  if (busy) {
    action = 'Reservando…';
  }

  return (
    <div className="checkout-grid">
      <div>
        <div className="form-row">
          <label>
            Evento
            <select
              disabled={locked}
              value={eventId}
              onChange={(event) => onSelectEvent(event.target.value)}
            >
              {events.map((item) => (
                <option key={item.eventId} value={item.eventId}>
                  {item.title}
                </option>
              ))}
            </select>
          </label>

          <label>
            Sessão
            <select
              disabled={locked}
              value={sessionId}
              onChange={(e) => onSessionChange(e.target.value)}
            >
              {event.sessions.map((session) => (
                <option key={session.sessionId} value={session.sessionId}>
                  {date(session.startsAt)} · {time(session.startsAt)}
                </option>
              ))}
            </select>
          </label>
        </div>

        <ErrorNotice error={seatError} retry={locked ? undefined : onReloadSeats} />

        {!seatError && (
          <SeatMap
            seats={seats}
            cart={cart}
            sessionId={sessionId}
            disabled={locked}
            onToggleSeat={onToggleSeat}
          />
        )}

        <button className="text-button" disabled={locked || !seats} onClick={onReloadSeats}>
          Atualizar lugares
        </button>

        <p className="muted small-text">
          A disponibilidade é confirmada ao reservar. Até 4 ingressos por compra.
        </p>
      </div>

      <aside className="purchase-summary">
        <h3>Resumo da compra</h3>

        {!cart.length ? (
          <p className="muted">Escolha seus assentos no mapa para continuar.</p>
        ) : (
          cart.map((seat) => (
            <div className="cart-item" key={`${seat.sessionId}-${seat.seatId}`}>
              <div>
                <strong>{seat.eventTitle}</strong>

                <small>
                  {seat.section} · {seat.row}
                  {seat.number}
                </small>

                <small>
                  {date(seat.startsAt)} · {time(seat.startsAt)}
                </small>
              </div>

              <button
                className="icon-button"
                aria-label={`Remover ${seat.row}${seat.number} de ${seat.eventTitle}, ${date(seat.startsAt)} às ${time(seat.startsAt)}`}
                disabled={locked}
                onClick={() => onRemoveSeat(seat.seatId, seat.sessionId)}
              >
                <Minus size={16} />
              </button>
            </div>
          ))
        )}

        <label>
          Nome de usuário
          <input
            value={username}
            disabled={locked}
            minLength={2}
            maxLength={80}
            onChange={(event) => onUsernameChange(event.target.value)}
            autoComplete="username"
            placeholder="Como podemos chamar você?"
          />
        </label>

        <div className="total">
          <span>Total</span>

          <strong>{money(total)}</strong>
        </div>

        <button
          className="button primary full"
          disabled={!cart.length || username.trim().length < 2 || busy}
          onClick={onReserve}
        >
          {action}
        </button>

        {uncertain && (
          <p className="notice">
            A resposta da reserva não chegou. Verifique a mesma tentativa antes de alterar os
            lugares.
          </p>
        )}

        <small className="secure">
          <ShieldCheck size={15} /> Reserva por até 10 minutos
        </small>
      </aside>
    </div>
  );
}
