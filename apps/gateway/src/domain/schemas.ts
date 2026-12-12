import { ALGORITHMS } from '@quotaguard/limiter';
import { z } from 'zod';
import { compilePattern } from '../policy/matcher.js';

export const HTTP_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] as const;

export const LimitSpecSchema = z
  .object({
    algorithm: z.enum(ALGORITHMS),
    limit: z.number().int().positive().max(1_000_000),
    windowMs: z
      .number()
      .int()
      .min(100)
      .max(31 * 24 * 3600 * 1000),
    burst: z.number().int().positive().max(1_000_000).optional(),
  })
  .refine((s) => s.algorithm !== 'sliding_log' || s.limit <= 10_000, {
    message: 'sliding_log stores one entry per request; use limit <= 10000 or another algorithm',
    path: ['limit'],
  })
  .refine((s) => s.burst === undefined || s.algorithm === 'token_bucket' || s.algorithm === 'gcra', {
    message: 'burst only applies to token_bucket and gcra',
    path: ['burst'],
  });

export const IdentitySchema = z.union([
  z.enum(['api_key', 'tenant', 'ip']),
  z.string().regex(/^header:[A-Za-z0-9-]{1,64}$/, 'identity must be api_key, tenant, ip or header:<Name>'),
]);

const PathPatternSchema = z
  .string()
  .min(1)
  .max(256)
  .superRefine((p, ctx) => {
    try {
      compilePattern(p);
    } catch (err) {
      ctx.addIssue({ code: 'custom', message: (err as Error).message });
    }
  });

export const PolicyInputSchema = z.object({
  tenantId: z.uuid().nullable().default(null),
  name: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,62}$/, 'name must be lowercase letters, digits, "-" or "_" (max 63)'),
  description: z.string().max(500).default(''),
  methods: z
    .array(z.enum(HTTP_METHODS))
    .max(HTTP_METHODS.length)
    .default([])
    .transform((m) => [...new Set(m)]),
  pathPattern: PathPatternSchema,
  identity: IdentitySchema.default('api_key'),
  limits: z.array(LimitSpecSchema).min(1).max(5),
  mode: z.enum(['enforce', 'shadow']).default('enforce'),
  failMode: z.enum(['open', 'closed', 'local']).default('open'),
  priority: z.number().int().min(0).max(10_000).default(100),
  enabled: z.boolean().default(true),
});

export const PolicyUpdateSchema = PolicyInputSchema.omit({ tenantId: true }).extend({
  /** Optimistic concurrency token: the version the client last read. */
  version: z.number().int().positive(),
});

export const TenantInputSchema = z.object({
  name: z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}$/, 'name must be 2-63 chars of lowercase letters, digits and "-"'),
  plan: z.enum(['free', 'pro', 'enterprise']).default('free'),
});

export const ApiKeyInputSchema = z.object({ label: z.string().max(100).default('') });

export const ExplainInputSchema = z.object({
  method: z.enum(HTTP_METHODS),
  path: z.string().startsWith('/'),
  apiKey: z.string().optional(),
});

export const ResetInputSchema = z.object({ identity: z.string().min(1).max(256) });

export type PolicyInput = z.infer<typeof PolicyInputSchema>;
export type PolicyUpdate = z.infer<typeof PolicyUpdateSchema>;
export type TenantInput = z.infer<typeof TenantInputSchema>;
export type Identity = z.infer<typeof IdentitySchema>;
