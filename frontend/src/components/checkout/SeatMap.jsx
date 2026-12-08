import React from 'react';
import { Check, X } from 'lucide-react';
import { Empty, Loading } from '../../ui.jsx';

export default function SeatMap({ seats, cart, sessionId, onToggleSeat, disabled = false }) {
  const sections = Object.groupBy(seats || [], (seat) => seat.section);

  return (
    <div className="seat-map">
      <div className="stage">PALCO</div>

      {!seats && <Loading />}

      {seats?.length === 0 && (
        <Empty title="Nenhum lugar disponível">Escolha outra sessão ou atualize o mapa.</Empty>
      )}

      {Object.entries(sections).map(([section, sectionSeats]) => (
        <section className="seat-section" key={section} aria-label={section}>
          <h3>{section}</h3>

          <div className="seat-grid">
            {Object.entries(Object.groupBy(sectionSeats, (seat) => seat.row)).map(
              ([row, rowSeats]) => (
                <div className="seat-row" key={row}>
                  <span>{row}</span>

                  {rowSeats.map((seat) => {
                    const selected = cart.some(
                      (item) => item.seatId === seat.seatId && item.sessionId === sessionId,
                    );
                    const available = seat.status === 'AVAILABLE';
                    let label = 'indisponível';

                    if (selected) {
                      label = 'escolhido';
                    } else if (available) {
                      label = 'disponível';
                    }

                    let content = <X size={13} aria-hidden="true" />;

                    if (selected) {
                      content = <Check size={13} aria-hidden="true" />;
                    } else if (available) {
                      content = seat.number;
                    }

                    return (
                      <button
                        key={seat.seatId}
                        className={`seat ${seat.status.toLowerCase()} ${selected ? 'selected' : ''}`}
                        disabled={disabled || !available}
                        aria-label={`Assento ${seat.row}${seat.number}, ${section}, ${label}`}
                        aria-pressed={selected}
                        onClick={() => onToggleSeat(seat)}
                      >
                        {content}
                      </button>
                    );
                  })}
                </div>
              ),
            )}
          </div>
        </section>
      ))}

      {seats?.length > 0 && !seats.some((seat) => seat.status === 'AVAILABLE') && (
        <p className="notice">
          Esta sessão está sem lugares disponíveis. Escolha outra sessão ou atualize o mapa.
        </p>
      )}

      <div className="seat-legend">
        <span>
          <i />
          Disponível
        </span>
        <span>
          <Check size={12} />
          Sua escolha
        </span>
        <span>
          <X size={12} />
          Indisponível
        </span>
      </div>
    </div>
  );
}
