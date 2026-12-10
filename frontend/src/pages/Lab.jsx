import React, { useRef, useState } from 'react';
import { gateway, customer, setCustomer } from '../api.js';
import { ErrorNotice } from '../ui.jsx';

export default function Lab() {
  const [token, setToken] = useState('');
  const [username, setUsername] = useState(customer);
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const locked = useRef(false);
  async function inspect(event) {
    event.preventDefault();
    if (locked.current) {
      return;
    }
    locked.current = true;
    setBusy(true);
    setError(null);
    try {
      setData(await gateway.services({ context: { accessToken: token } }));
    } catch (failure) {
      setError(failure);
    } finally {
      locked.current = false;
      setBusy(false);
    }
  }
  return (
    <section className="lab">
      <h1>Operação dos serviços</h1>
      <p>
        O catálogo e as compras usam os serviços integrados. O pagamento é simulado e não gera
        cobrança real.
      </p>
      <form
        className="panel event-form"
        onSubmit={(event) => {
          event.preventDefault();
          setCustomer(username.trim());
          window.location.reload();
        }}
      >
        <label>
          Nome usado nas compras
          <input
            required
            minLength={2}
            maxLength={80}
            value={username}
            onChange={(event) => setUsername(event.target.value)}
          />
        </label>
        <p className="muted">
          Este nome identifica as compras deste projeto acadêmico. Não é uma conta autenticada.
        </p>
        <button className="button primary" type="submit">
          Salvar nome
        </button>
      </form>
      <form className="panel event-form" onSubmit={inspect}>
        <label>
          Credencial de organizador
          <input
            type="password"
            required
            autoComplete="off"
            value={token}
            onChange={(event) => setToken(event.target.value)}
            disabled={busy}
          />
        </label>
        <button className="button primary" disabled={busy}>
          {busy ? 'Consultando…' : 'Consultar serviços'}
        </button>
        <ErrorNotice error={error} />
        {data && (
          <ul>
            {Object.entries(data.dependencies).map(([name, status]) => (
              <li key={name}>
                {name}: {status === 'ready' ? 'Disponível' : 'Indisponível'}
              </li>
            ))}
          </ul>
        )}
        {!data && !error && !busy && <p>Consulte para verificar a disponibilidade dos serviços.</p>}
      </form>
    </section>
  );
}
