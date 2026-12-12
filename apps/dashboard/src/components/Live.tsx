import { useEffect, useState } from 'react';
import { api, streamUrl, type StreamPayload } from '../api';
import { denialRate, sparkline, sum, tenantTable, type MinutePoint, type Outcome, type SecondPoint } from '../lib';

const SERIES: { key: Outcome; label: string; color: string }[] = [
  { key: 'allowed', label: 'Allowed', color: 'var(--ok)' },
  { key: 'denied', label: 'Denied (429)', color: 'var(--bad)' },
  { key: 'shadow_denied', label: 'Shadow would-deny', color: 'var(--warn)' },
  { key: 'unavailable', label: 'Fail-closed (503)', color: 'var(--muted)' },
];

function Chart({ points }: { points: SecondPoint[] }) {
  const W = 720;
  const H = 160;
  const max = Math.max(1, ...points.flatMap((p) => SERIES.map((s) => p.counts[s.key])));
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="chart" role="img" aria-label="Requests per second, last 60 seconds">
      {[0.25, 0.5, 0.75].map((f) => (
        <line key={f} x1={0} x2={W} y1={H * f} y2={H * f} className="grid" />
      ))}
      {SERIES.map((s) => (
        <polyline
          key={s.key}
          points={sparkline(
            points.map((p) => p.counts[s.key]),
            W,
            H,
            max,
          )}
          fill="none"
          stroke={s.color}
          strokeWidth={2}
          strokeLinejoin="round"
        />
      ))}
      <text x={4} y={14} className="axis">
        {max} rps
      </text>
    </svg>
  );
}

export function Live() {
  const [recent, setRecent] = useState<SecondPoint[]>([]);
  const [connected, setConnected] = useState(false);
  const [series, setSeries] = useState<MinutePoint[]>([]);
  const [error, setError] = useState('');

  useEffect(() => {
    const es = new EventSource(streamUrl());
    es.onopen = () => setConnected(true);
    es.onerror = () => setConnected(false);
    es.onmessage = (e) => setRecent((JSON.parse(e.data as string) as StreamPayload).recent);
    return () => es.close();
  }, []);

  useEffect(() => {
    let alive = true;
    const load = () =>
      api
        .stats(15)
        .then((r) => alive && (setSeries(r.series), setError('')))
        .catch((e: Error) => alive && setError(e.message));
    void load();
    const t = setInterval(load, 5000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, []);

  const last10 = sum(recent.slice(-10));
  const cluster = sum(series);
  const rate = denialRate(cluster);

  return (
    <section>
      <div className="tiles">
        <div className="tile">
          <span>Throughput (10s avg)</span>
          <strong>{((last10.allowed + last10.denied + last10.unmatched) / 10).toFixed(1)} rps</strong>
        </div>
        <div className="tile">
          <span>Denied, last 15m (cluster)</span>
          <strong>{cluster.denied.toLocaleString('en-US')}</strong>
        </div>
        <div className="tile">
          <span>Denial rate, last 15m</span>
          <strong>{rate === null ? '—' : `${rate.toFixed(1)}%`}</strong>
        </div>
        <div className="tile">
          <span>Shadow would-deny, 15m</span>
          <strong>{cluster.shadow_denied.toLocaleString('en-US')}</strong>
        </div>
      </div>

      <div className="card">
        <header>
          <h2>Live traffic · this instance</h2>
          <span className={connected ? 'pill ok' : 'pill bad'}>{connected ? 'streaming' : 'disconnected'}</span>
        </header>
        <Chart points={recent} />
        <ul className="legend">
          {SERIES.map((s) => (
            <li key={s.key}>
              <i style={{ background: s.color }} /> {s.label}
            </li>
          ))}
        </ul>
      </div>

      <div className="card">
        <header>
          <h2>Tenants · last 15 minutes, all instances</h2>
        </header>
        {error && <p className="error">{error}</p>}
        <table>
          <thead>
            <tr>
              <th>Tenant</th>
              <th className="num">Allowed</th>
              <th className="num">Denied</th>
              <th className="num">Shadow</th>
              <th className="num">Denial rate</th>
            </tr>
          </thead>
          <tbody>
            {tenantTable(series).map(({ tenant, counts }) => {
              const r = denialRate(counts);
              return (
                <tr key={tenant}>
                  <td>{tenant}</td>
                  <td className="num">{counts.allowed ?? 0}</td>
                  <td className="num">{counts.denied ?? 0}</td>
                  <td className="num">{counts.shadow_denied ?? 0}</td>
                  <td className="num">{r === null ? '—' : `${r.toFixed(1)}%`}</td>
                </tr>
              );
            })}
            {series.length > 0 && tenantTable(series).length === 0 && (
              <tr>
                <td colSpan={5} className="empty">
                  No traffic yet. Try the Playground tab.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
}
