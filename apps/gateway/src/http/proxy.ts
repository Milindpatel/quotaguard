import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Tenant } from '../domain/types.js';

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
  'content-length',
]);
/** Credentials meant for the gateway are never forwarded upstream. */
const STRIP_REQUEST = new Set(['x-api-key']);
/** fetch() transparently decompresses, so these would be wrong on the way back. */
const STRIP_RESPONSE = new Set(['content-encoding', 'content-length']);

export interface ProxyOptions {
  upstreamUrl: string;
  timeoutMs: number;
}

export async function forward(
  req: FastifyRequest,
  reply: FastifyReply,
  tenant: Tenant | null,
  opts: ProxyOptions,
): Promise<FastifyReply> {
  if (!opts.upstreamUrl) return mockUpstream(req, reply, tenant);

  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined || HOP_BY_HOP.has(k) || STRIP_REQUEST.has(k)) continue;
    if (k === 'authorization' && String(v).startsWith('Bearer qg_')) continue;
    headers.set(k, Array.isArray(v) ? v.join(', ') : v);
  }
  headers.set('x-forwarded-for', [req.headers['x-forwarded-for'], req.ip].filter(Boolean).join(', '));
  headers.set('x-forwarded-proto', req.protocol);
  if (tenant) headers.set('x-quotaguard-tenant', tenant.name);

  const hasBody = !['GET', 'HEAD'].includes(req.method) && Buffer.isBuffer(req.body) && req.body.length > 0;
  let res: Response;
  try {
    res = await fetch(opts.upstreamUrl.replace(/\/$/, '') + req.url, {
      method: req.method,
      headers,
      body: hasBody ? new Uint8Array(req.body as Buffer) : undefined,
      redirect: 'manual',
      signal: AbortSignal.timeout(opts.timeoutMs),
    });
  } catch (err) {
    const timedOut = err instanceof Error && err.name === 'TimeoutError';
    req.log.warn({ err }, 'upstream request failed');
    return reply
      .code(timedOut ? 504 : 502)
      .send({ error: timedOut ? 'upstream_timeout' : 'bad_gateway', message: 'upstream request failed' });
  }

  reply.code(res.status);
  res.headers.forEach((value, key) => {
    if (!HOP_BY_HOP.has(key) && !STRIP_RESPONSE.has(key)) reply.header(key, value);
  });
  return reply.send(Buffer.from(await res.arrayBuffer()));
}

/** Built-in upstream for demos and tests: echoes what the gateway would forward. */
function mockUpstream(req: FastifyRequest, reply: FastifyReply, tenant: Tenant | null): FastifyReply {
  return reply.code(200).send({
    upstream: 'mock',
    method: req.method,
    url: req.url,
    tenant: tenant?.name ?? null,
    bodyBytes: Buffer.isBuffer(req.body) ? req.body.length : 0,
    at: new Date().toISOString(),
  });
}
