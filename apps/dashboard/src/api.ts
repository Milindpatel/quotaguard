import type { LimitSpec, MinutePoint, SecondPoint } from './lib';

export interface Tenant {
  id: string;
  name: string;
  plan: string;
  createdAt: string;
}

export interface ApiKey {
  id: string;
  tenantId: string;
  prefix: string;
  label: string;
  createdAt: string;
  revokedAt: string | null;
}

export interface Policy {
  id: string;
  tenantId: string | null;
  name: string;
  description: string;
  methods: string[];
  pathPattern: string;
  identity: string;
  limits: LimitSpec[];
  mode: 'enforce' | 'shadow';
  failMode: 'open' | 'closed' | 'local';
  priority: number;
  enabled: boolean;
  version: number;
  updatedAt: string;
}

export interface AuditEntry {
  id: number;
  actor: string;
  action: string;
  entity: string;
  entity_id: string;
  at: string;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly body: { error?: string; message?: string; issues?: { path: string; message: string }[] },
  ) {
    super(body.issues?.map((i) => `${i.path}: ${i.message}`).join('; ') || body.message || `HTTP ${status}`);
  }
}

const TOKEN_KEY = 'quotaguard.adminToken';

export function getToken(): string {
  try {
    return sessionStorage.getItem(TOKEN_KEY) ?? '';
  } catch {
    return '';
  }
}

export function setToken(token: string): void {
  try {
    sessionStorage.setItem(TOKEN_KEY, token);
  } catch {
    /* storage unavailable: token lives for this page only */
  }
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    headers: {
      authorization: `Bearer ${getToken()}`,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (res.status === 204) return undefined as T;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, data);
  return data as T;
}

export const api = {
  tenants: () => call<Tenant[]>('GET', '/admin/tenants'),
  createTenant: (name: string, plan: string) => call<Tenant>('POST', '/admin/tenants', { name, plan }),
  deleteTenant: (id: string) => call<void>('DELETE', `/admin/tenants/${id}`),
  keys: (tenantId: string) => call<ApiKey[]>('GET', `/admin/tenants/${tenantId}/keys`),
  createKey: (tenantId: string, label: string) =>
    call<{ key: string; record: ApiKey }>('POST', `/admin/tenants/${tenantId}/keys`, { label }),
  revokeKey: (id: string) => call<ApiKey>('DELETE', `/admin/keys/${id}`),
  policies: () => call<Policy[]>('GET', '/admin/policies'),
  createPolicy: (p: Partial<Policy>) => call<Policy>('POST', '/admin/policies', p),
  updatePolicy: (p: Policy) => {
    // The update schema takes the editable fields plus `version` for optimistic concurrency.
    const { name, description, methods, pathPattern, identity, limits, mode, failMode, priority, enabled, version } = p;
    const body = {
      name,
      description,
      methods,
      pathPattern,
      identity,
      limits,
      mode,
      failMode,
      priority,
      enabled,
      version,
    };
    return call<Policy>('PUT', `/admin/policies/${p.id}`, body);
  },
  deletePolicy: (id: string) => call<void>('DELETE', `/admin/policies/${id}`),
  stats: (minutes: number) => call<{ series: MinutePoint[] }>('GET', `/admin/stats?minutes=${minutes}`),
  audit: () => call<AuditEntry[]>('GET', '/admin/audit?limit=100'),
};

export function streamUrl(): string {
  return `/admin/stream?token=${encodeURIComponent(getToken())}`;
}

export type StreamPayload = { recent: SecondPoint[]; policies: number };
