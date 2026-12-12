import { useEffect, useState } from 'react';
import { api, getToken, setToken, type AuditEntry } from './api';
import { Live } from './components/Live';
import { Playground } from './components/Playground';
import { Policies } from './components/Policies';
import { Tenants } from './components/Tenants';

const TABS = ['Live', 'Policies', 'Tenants', 'Playground', 'Audit'] as const;
type Tab = (typeof TABS)[number];

function Audit() {
  const [rows, setRows] = useState<AuditEntry[]>([]);
  useEffect(() => void api.audit().then(setRows), []);
  return (
    <div className="card">
      <header>
        <h2>Audit log</h2>
      </header>
      <table>
        <thead>
          <tr>
            <th>When</th>
            <th>Actor</th>
            <th>Action</th>
            <th>Entity</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id}>
              <td>{new Date(r.at).toLocaleString()}</td>
              <td>{r.actor}</td>
              <td>{r.action}</td>
              <td>
                {r.entity} <code className="muted">{r.entity_id?.slice(0, 8)}</code>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Login({ onDone }: { onDone: () => void }) {
  const [token, setValue] = useState('');
  const [error, setError] = useState('');
  return (
    <form
      className="card login"
      onSubmit={(e) => {
        e.preventDefault();
        setToken(token);
        api.policies().then(onDone, () => setError('That token was rejected.'));
      }}
    >
      <h2>Admin token</h2>
      <p className="muted">The value of ADMIN_TOKEN from your gateway environment.</p>
      <input type="password" value={token} onChange={(e) => setValue(e.target.value)} autoFocus />
      {error && <p className="error">{error}</p>}
      <button type="submit">Sign in</button>
    </form>
  );
}

export function App() {
  const [tab, setTab] = useState<Tab>('Live');
  // No stored token -> show the login form immediately; otherwise verify it.
  const [authed, setAuthed] = useState<boolean | null>(() => (getToken() ? null : false));

  useEffect(() => {
    if (!getToken()) return;
    api.policies().then(
      () => setAuthed(true),
      () => setAuthed(false),
    );
  }, []);

  return (
    <div className="shell">
      <nav>
        <div className="brand">
          <svg viewBox="0 0 32 32" width="22" height="22" aria-hidden>
            <path d="M8 22V10h4v12zm6 0V14h4v8zm6 0v-5h4v5z" fill="currentColor" />
          </svg>
          quotaguard
        </div>
        {authed &&
          TABS.map((t) => (
            <button key={t} className={t === tab ? 'tab active' : 'tab'} onClick={() => setTab(t)}>
              {t}
            </button>
          ))}
      </nav>
      <main>
        {authed === false && <Login onDone={() => setAuthed(true)} />}
        {authed && tab === 'Live' && <Live />}
        {authed && tab === 'Policies' && <Policies />}
        {authed && tab === 'Tenants' && <Tenants />}
        {authed && tab === 'Playground' && <Playground />}
        {authed && tab === 'Audit' && <Audit />}
      </main>
    </div>
  );
}
