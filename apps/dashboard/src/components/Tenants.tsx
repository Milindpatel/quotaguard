import { useCallback, useEffect, useState } from 'react';
import { api, type ApiKey, type Tenant } from '../api';

function TenantRow({ tenant, onChange }: { tenant: Tenant; onChange: () => void }) {
  const [keys, setKeys] = useState<ApiKey[]>([]);
  const [fresh, setFresh] = useState('');
  const load = useCallback(() => void api.keys(tenant.id).then(setKeys), [tenant.id]);
  useEffect(load, [load]);

  return (
    <div className="card">
      <header>
        <h2>
          {tenant.name} <span className="pill">{tenant.plan}</span>
        </h2>
        <div className="actions">
          <button
            onClick={() =>
              void api.createKey(tenant.id, 'dashboard').then((r) => {
                setFresh(r.key);
                load();
              })
            }
          >
            Issue API key
          </button>
          <button
            className="ghost danger"
            onClick={() => {
              if (confirm(`Delete tenant ${tenant.name} and all its keys and policies?`)) {
                void api.deleteTenant(tenant.id).then(onChange);
              }
            }}
          >
            Delete
          </button>
        </div>
      </header>
      {fresh && (
        <p className="notice">
          New key (shown once, copy it now): <code className="select">{fresh}</code>
        </p>
      )}
      <table>
        <thead>
          <tr>
            <th>Prefix</th>
            <th>Label</th>
            <th>Created</th>
            <th>Status</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {keys.map((k) => (
            <tr key={k.id} className={k.revokedAt ? 'disabled' : ''}>
              <td>
                <code>qg_{k.prefix}_…</code>
              </td>
              <td>{k.label}</td>
              <td>{new Date(k.createdAt).toLocaleString()}</td>
              <td>
                {k.revokedAt ? <span className="pill bad">revoked</span> : <span className="pill ok">active</span>}
              </td>
              <td className="actions">
                {!k.revokedAt && (
                  <button className="ghost danger" onClick={() => void api.revokeKey(k.id).then(load)}>
                    Revoke
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function Tenants() {
  const [tenants, setTenants] = useState<Tenant[]>([]);
  const [name, setName] = useState('');
  const [plan, setPlan] = useState('free');
  const [error, setError] = useState('');
  const load = useCallback(() => void api.tenants().then(setTenants, (e: Error) => setError(e.message)), []);
  useEffect(load, [load]);

  return (
    <section>
      <form
        className="card inline-form"
        onSubmit={(e) => {
          e.preventDefault();
          api.createTenant(name, plan).then(
            () => {
              setName('');
              setError('');
              load();
            },
            (err: Error) => setError(err.message),
          );
        }}
      >
        <input required value={name} onChange={(e) => setName(e.target.value)} placeholder="new-tenant-name" />
        <select value={plan} onChange={(e) => setPlan(e.target.value)}>
          <option>free</option>
          <option>pro</option>
          <option>enterprise</option>
        </select>
        <button type="submit">Create tenant</button>
        {error && <span className="error">{error}</span>}
      </form>
      {tenants.map((t) => (
        <TenantRow key={t.id} tenant={t} onChange={load} />
      ))}
    </section>
  );
}
