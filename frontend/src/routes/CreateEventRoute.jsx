import React, { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import { catalog, newContext } from '../api.js';
import { ErrorNotice } from '../ui.jsx';
import { paths } from './paths.js';

const emptySession = () => ({
  startsAt: '',
  price: '',
  section: 'Plateia',
  rows: '5',
  seatsPerRow: '10',
});
export default function CreateEventRoute() {
  const [fields, setFields] = useState({
    title: '',
    description: '',
    category: 'Música',
    venue: '',
    city: '',
    address: '',
  });
  const [sessions, setSessions] = useState([emptySession()]);
  const [token, setToken] = useState('');
  const [registration, setRegistration] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [version, setVersion] = useState(0);
  const [uncertain, setUncertain] = useState(false);
  const attempt = useRef(null);
  const lock = useRef(false);

  useEffect(() => {
    if (!registration || registration.status !== 'PROVISIONING') {
      return;
    }
    const controller = new AbortController();
    let timer;
    async function poll() {
      try {
        const next = await catalog.registration(registration.eventId, {
          signal: controller.signal,
          context: { accessToken: token },
        });
        if (controller.signal.aborted) {
          return;
        }
        setRegistration(next);
        setError(null);
        if (next.status === 'PROVISIONING') {
          timer = setTimeout(poll, 1500);
        }
      } catch (failure) {
        if (!controller.signal.aborted) {
          setError(failure);
        }
      }
    }
    poll();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [registration?.eventId, registration?.status, token, version]);

  function change(name, value) {
    setFields((previous) => ({ ...previous, [name]: value }));
  }
  function changeSession(index, name, value) {
    setSessions((previous) =>
      previous.map((session, position) =>
        position === index ? { ...session, [name]: value } : session,
      ),
    );
  }
  async function submit(event) {
    event.preventDefault();
    if (lock.current || registration) {
      return;
    }
    lock.current = true;
    setBusy(true);
    setError(null);
    try {
      if (!attempt.current) {
        const body = {
          title: fields.title,
          description: fields.description,
          category: fields.category,
          venue: { name: fields.venue, city: fields.city, address: fields.address },
          sessions: sessions.map((session) => {
            if (!/^\d+(?:[.,]\d{1,2})?$/.test(session.price)) {
              throw new Error('Informe o preço com até duas casas decimais.');
            }
            const [reais, centavos = ''] = session.price.replace(',', '.').split('.');
            return {
              startsAt: new Date(session.startsAt + ':00-03:00').toISOString(),
              priceCents: Number(reais) * 100 + Number(centavos.padEnd(2, '0')),
              sections: [
                {
                  name: session.section,
                  rows: Number(session.rows),
                  seatsPerRow: Number(session.seatsPerRow),
                },
              ],
            };
          }),
        };
        attempt.current = { body, context: newContext() };
      }
      const result = await catalog.create(attempt.current.body, {
        context: { ...attempt.current.context, accessToken: token },
      });
      setRegistration(result);
      setUncertain(false);
    } catch (failure) {
      setError(failure);
      const unknown = failure.status >= 500;
      setUncertain(unknown);
      if (!unknown) {
        attempt.current = null;
      }
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  const disabled = busy || uncertain || Boolean(registration);
  return (
    <section>
      <h1>Cadastrar evento</h1>
      <p>
        Informe o local e as sessões. O evento será publicado quando os lugares estiverem prontos.
      </p>
      <form className="panel event-form" onSubmit={submit}>
        <label>
          Credencial de organizador
          <input
            type="password"
            autoComplete="off"
            required
            value={token}
            onChange={(event) => setToken(event.target.value)}
            disabled={busy || Boolean(registration)}
          />
        </label>
        <fieldset disabled={disabled}>
          <legend>Sobre o evento</legend>
          <label>
            Título
            <input
              required
              maxLength={160}
              value={fields.title}
              onChange={(event) => change('title', event.target.value)}
            />
          </label>
          <label>
            Descrição
            <textarea
              required
              maxLength={5000}
              rows={4}
              value={fields.description}
              onChange={(event) => change('description', event.target.value)}
            />
          </label>
          <label>
            Categoria
            <select
              value={fields.category}
              onChange={(event) => change('category', event.target.value)}
            >
              {['Música', 'Teatro', 'Festival', 'Conferência', 'Outros'].map((category) => (
                <option key={category}>{category}</option>
              ))}
            </select>
          </label>
          <label>
            Nome do local
            <input
              required
              maxLength={160}
              value={fields.venue}
              onChange={(event) => change('venue', event.target.value)}
            />
          </label>
          <label>
            Cidade
            <input
              required
              maxLength={120}
              value={fields.city}
              onChange={(event) => change('city', event.target.value)}
            />
          </label>
          <label>
            Endereço
            <input
              required
              maxLength={300}
              value={fields.address}
              onChange={(event) => change('address', event.target.value)}
            />
          </label>
        </fieldset>
        {sessions.map((session, index) => (
          <fieldset key={index} disabled={disabled}>
            <legend>Sessão {index + 1}</legend>
            <div className="event-form-grid">
              <label>
                Data e hora (Bahia)
                <input
                  type="datetime-local"
                  required
                  value={session.startsAt}
                  onChange={(event) => changeSession(index, 'startsAt', event.target.value)}
                />
              </label>
              <label>
                Preço por ingresso (R$)
                <input
                  inputMode="decimal"
                  required
                  placeholder="50,00"
                  value={session.price}
                  onChange={(event) => changeSession(index, 'price', event.target.value)}
                />
              </label>
              <label>
                Setor
                <input
                  required
                  maxLength={60}
                  value={session.section}
                  onChange={(event) => changeSession(index, 'section', event.target.value)}
                />
              </label>
              <label>
                Fileiras
                <input
                  type="number"
                  min="1"
                  max="100"
                  required
                  value={session.rows}
                  onChange={(event) => changeSession(index, 'rows', event.target.value)}
                />
              </label>
              <label>
                Lugares por fileira
                <input
                  type="number"
                  min="1"
                  max="100"
                  required
                  value={session.seatsPerRow}
                  onChange={(event) => changeSession(index, 'seatsPerRow', event.target.value)}
                />
              </label>
            </div>
            <p className="muted">Até 1000 lugares por sessão.</p>
            {sessions.length > 1 && (
              <button
                type="button"
                className="text-button"
                onClick={() =>
                  setSessions((previous) => previous.filter((_, position) => position !== index))
                }
              >
                Remover sessão {index + 1}
              </button>
            )}
          </fieldset>
        ))}
        {!registration && (
          <button
            type="button"
            className="button"
            disabled={disabled || sessions.length >= 10}
            onClick={() => setSessions((previous) => [...previous, emptySession()])}
          >
            Adicionar sessão
          </button>
        )}
        <ErrorNotice
          error={error}
          retry={registration ? () => setVersion((value) => value + 1) : undefined}
        />
        {!registration && (
          <button className="button primary" type="submit" disabled={busy}>
            {busy ? 'Enviando…' : uncertain ? 'Verificar cadastro' : 'Cadastrar e publicar'}
          </button>
        )}
        {uncertain && (
          <p role="status">
            A resposta não chegou. Verifique o mesmo cadastro antes de alterar os dados.
          </p>
        )}
        {registration && (
          <div role="status" aria-live="polite">
            {registration.status === 'PROVISIONING' && (
              <p>Preparando os lugares… Você pode permanecer nesta página para acompanhar.</p>
            )}
            {registration.status === 'FAILED' && (
              <p>
                Não foi possível preparar todos os lugares. O cadastro foi preservado e precisa de
                revisão pelo organizador.
              </p>
            )}
            {registration.status === 'PUBLISHED' && (
              <p>
                Evento publicado. <Link to={paths.event(registration.eventId)}>Ver evento</Link>
              </p>
            )}
            <p className="muted">Identificador do cadastro: {registration.eventId}</p>
          </div>
        )}
      </form>
    </section>
  );
}
