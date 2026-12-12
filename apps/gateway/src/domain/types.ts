import type { LimitSpec } from '@quotaguard/limiter';

export interface Tenant {
  id: string;
  name: string;
  plan: string;
  createdAt: string;
}

export interface ApiKeyRecord {
  id: string;
  tenantId: string;
  prefix: string;
  label: string;
  createdAt: string;
  revokedAt: string | null;
}

export type PolicyMode = 'enforce' | 'shadow';
export type FailMode = 'open' | 'closed' | 'local';

export interface Policy {
  id: string;
  tenantId: string | null;
  name: string;
  description: string;
  methods: string[];
  pathPattern: string;
  identity: string;
  limits: LimitSpec[];
  mode: PolicyMode;
  failMode: FailMode;
  priority: number;
  enabled: boolean;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export class AppError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'AppError';
  }
}

export const notFound = (what: string) => new AppError(404, 'not_found', `${what} not found`);
