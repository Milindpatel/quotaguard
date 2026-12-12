import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api, type Policy, type Tenant } from '../api';
import { describeLimit, parseLimit, type LimitSpec } from '../lib';

const ALGOS: LimitSpec['algorithm'][] = ['token_bucket', 'gcra', 'sliding_window', 'sliding_log', 'fixed_window'];

function PolicyForm({ tenants, onCreated }: { tenants: Tenant[]; onCreated: () => void }) {
  const [form, setForm] = useState({
    name: '',
    tenantId: '',
    pathPattern: '/api/**',
    methods: '',
    identity: 'api_key',
    algorithm: 'token_bucket' as LimitSpec['algorithm'],
    limit: '10/1s burst 20',
    mode: 'enforce',
    failMode: 'open',
  });
  const [error, setError] = useState('');
  const set = (k: keyof typeof form) => (e: { target: { value: string } }) => setForm({ ...form, [k]: e.target.value });

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const limits = form.limit
      .split(',')
      .map((part) => parseLimit(part, form.algorithm))
      .filter((l): l is LimitSpec => l !== null);
    if (limits.length === 0)
      return setError('Limit must look like "100/1m" or "10/1s burst 20" (comma-separate several)');
    try {
      await api.createPolicy({
        name: form.name,
        tenantId: form.tenantId || null,
        pathPattern: form.pathPattern,
        methods: form.methods
          ? form.methods
              .toUpperCase()
              .split(/[\s,]+/)
              .filter(Boolean)
          : [],
        identity: form.identity,
        limits,
        mode: form.mode as Policy['mode'],
        failMode: form.failMode as Policy['failMode'],
      });
      setError('');
      setForm({ ...form, name: '' });
      onCreated();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  return (
    <form className="card form" onSubmit={submit}>
      <header>
        <h2>New policy</h2>
      </header>
      <div className="grid">
        <label>
          Name
          <input required value={form.name} onChange={set('name')} placeholder="free-api" />
        </label>
        <label>
          Scope
          <select value={form.tenantId} onChange={set('tenantId')}>
            <option value="">Global (all tenants)</option>
            {tenants.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          Path pattern
          <input value={form.pathPattern} onChange={set('pathPattern')} />
        </label>
        <label>
          Methods <small>(blank = any)</small>
          <input value={form.methods} onChange={set('methods')} placeholder="GET, POST" />
        </label>
        <label>
          Identity
          <select value={form.identity} onChange={set('identity')}>
            <option value="api_key">per API key</option>
            <option value="tenant">per tenant</option>
            <option value="ip">per client IP</option>
            <option value="header:X-User-Id">per X-User-Id header</option>
          </select>
        </label>
        <label>
          Algorithm
          <select value={form.algorithm} onChange={set('algorithm')}>
            {ALGOS.map((a) => (
              <option key={a}>{a}</option>
            ))}
          </select>
        </label>
        <label>
          Limit(s)
          <input value={form.limit} onChange={set('limit')} />
        </label>
        <label>
          Mode
          <select value={form.mode} onChange={set('mode')}>
            <option value="enforce">enforce</option>
            <option value="shadow">shadow (observe only)</option>
          </select>
        </label>
        <label>
          If Redis is down
          <select value={form.failMode} onChange={set('failMode')}>
            <option value="open">fail open (allow)</option>
            <option value="local">fall back to local limiter</option>
            <option value="closed">fail closed (503)</option>
          </select>
        </label>
      </div>
      {error && <p className="error">{error}</p>}
      <button type="submit">Create policy</button>
    </form>
  );
}

export function Policies() {
  const [policies, setPolicies] = useState<Policy[]>([]);
  const [tenants, setTenants] = useState<Tenant[]>([]);
  const [error, setError] = useState('');

  const load = useCallback(() => {
    Promise.all([api.policies(), api.tenants()])
      .then(([p, t]) => {
        setPolicies(p);
        setTenants(t);
        setError('');
      })
      .catch((e: Error) => setError(e.message));
  }, []);
  useEffect(load, [load]);

  const tenantName = (id: string | null) => (id ? (tenants.find((t) => t.id === id)?.name ?? '?') : 'global');
  const act = (fn: () => Promise<unknown>) => () => fn().then(load, (e: Error) => setError(e.message));

  return (
    <section>
      <div className="card">
        <header>
          <h2>Policies</h2>
          <span className="muted">changes reach every gateway replica via Redis pub/sub</span>
        </header>
        {error && <p className="error">{error}</p>}
        <table>
          <thead>
            <tr>
              <th>Name</th>
              <th>Scope</th>
              <th>Route</th>
              <th>Identity</th>
              <th>Limits</th>
              <th>Mode</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {policies.map((p) => (
              <tr key={p.id} className={p.enabled ? '' : 'disabled'}>
                <td>
                  <strong>{p.name}</strong>
                  {p.description && <div className="muted small">{p.description}</div>}
                </td>
                <td>{tenantName(p.tenantId)}</td>
                <td>
                  <code>
                    {p.methods.length ? p.methods.join(',') : '*'} {p.pathPattern}
                  </code>
                </td>
                <td>{p.identity}</td>
                <td>
                  {p.limits.map((l, i) => (
                    <div key={i} className="small">
                      {describeLimit(l)}
                    </div>
                  ))}
                </td>
                <td>
                  <span className={`pill ${p.mode === 'shadow' ? 'warn' : 'ok'}`}>{p.mode}</span>
                  <div className="muted small">fail {p.failMode}</div>
                </td>
                <td className="actions">
                  <button className="ghost" onClick={act(() => api.updatePolicy({ ...p, enabled: !p.enabled }))}>
                    {p.enabled ? 'Disable' : 'Enable'}
                  </button>
                  <button
                    className="ghost danger"
                    onClick={act(async () => {
                      if (confirm(`Delete policy ${p.name}?`)) await api.deletePolicy(p.id);
                    })}
                  >
                    Delete
                  </button>
                </td>
              </tr>
            ))}
            {policies.length === 0 && (
              <tr>
                <td colSpan={7} className="empty">
                  No policies yet. Run <code>npm run seed</code> or create one below.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <PolicyForm tenants={tenants} onCreated={load} />
    </section>
  );
}
