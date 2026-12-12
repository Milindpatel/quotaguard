import { useState } from 'react';

interface Shot {
  i: number;
  status: number;
  ms: number;
}

/** Fires a burst of real requests through the gateway and shows how the limiter responded. */
export function Playground() {
  const [apiKey, setApiKey] = useState('');
  const [path, setPath] = useState('/api/orders');
  const [count, setCount] = useState(30);
  const [concurrency, setConcurrency] = useState(5);
  const [shots, setShots] = useState<Shot[]>([]);
  const [headers, setHeaders] = useState<[string, string][]>([]);
  const [running, setRunning] = useState(false);

  const fire = async () => {
    setRunning(true);
    setShots([]);
    const out: Shot[] = [];
    let next = 0;
    const worker = async () => {
      while (next < count) {
        const i = next++;
        const t = performance.now();
        const res = await fetch(path, { headers: apiKey ? { 'x-api-key': apiKey } : {} }).catch(() => null);
        out.push({ i, status: res?.status ?? 0, ms: performance.now() - t });
        if (res) {
          setHeaders(
            [...res.headers.entries()].filter(
              ([k]) =>
                k.startsWith('ratelimit') ||
                k.startsWith('x-ratelimit') ||
                k === 'retry-after' ||
                k.startsWith('x-quotaguard'),
            ),
          );
        }
        setShots([...out].sort((a, b) => a.i - b.i));
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, concurrency) }, worker));
    setRunning(false);
  };

  const by = (s: number) => shots.filter((x) => x.status === s).length;

  return (
    <section>
      <div className="card form">
        <header>
          <h2>Burst playground</h2>
          <span className="muted">sends real requests through the gateway</span>
        </header>
        <div className="grid">
          <label>
            API key
            <input value={apiKey} onChange={(e) => setApiKey(e.target.value)} placeholder="qg_… (blank = anonymous)" />
          </label>
          <label>
            Path
            <input value={path} onChange={(e) => setPath(e.target.value)} />
          </label>
          <label>
            Requests
            <input type="number" min={1} max={1000} value={count} onChange={(e) => setCount(Number(e.target.value))} />
          </label>
          <label>
            Concurrency
            <input
              type="number"
              min={1}
              max={50}
              value={concurrency}
              onChange={(e) => setConcurrency(Number(e.target.value))}
            />
          </label>
        </div>
        <button disabled={running} onClick={() => void fire()}>
          {running ? 'Firing…' : `Fire ${count} requests`}
        </button>
      </div>

      {shots.length > 0 && (
        <div className="card">
          <header>
            <h2>
              <span className="pill ok">{by(200)} × 200</span> <span className="pill bad">{by(429)} × 429</span>{' '}
              {shots.length - by(200) - by(429) > 0 && (
                <span className="pill">{shots.length - by(200) - by(429)} other</span>
              )}
            </h2>
          </header>
          <div className="shots" aria-label="request outcomes in order">
            {shots.map((s) => (
              <span
                key={s.i}
                title={`#${s.i + 1}: ${s.status} in ${s.ms.toFixed(1)}ms`}
                className={s.status === 200 ? 'shot ok' : s.status === 429 ? 'shot bad' : 'shot'}
              />
            ))}
          </div>
          <h3>Last response headers</h3>
          <pre>{headers.map(([k, v]) => `${k}: ${v}`).join('\n') || '(none — no policy matched)'}</pre>
        </div>
      )}
    </section>
  );
}
