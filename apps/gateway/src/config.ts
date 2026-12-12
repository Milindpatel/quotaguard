import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';

/** Loads .env from the working directory or the repo root (variables already set win). */
export function loadDotEnv(): void {
  for (const candidate of ['.env', '../../.env']) {
    const file = resolve(candidate);
    if (existsSync(file)) {
      process.loadEnvFile(file);
      return;
    }
  }
}

const bool = z
  .enum(['true', 'false', '1', '0', ''])
  .optional()
  .transform((v) => v === 'true' || v === '1');

const EnvSchema = z.object({
  PORT: z.coerce.number().int().min(0).max(65535).default(8080),
  HOST: z.string().default('0.0.0.0'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  DATABASE_URL: z.string().url().default('postgres://postgres:postgres@localhost:5432/quotaguard'),
  REDIS_URL: z.string().url().default('redis://localhost:6379/0'),
  ADMIN_TOKEN: z.string().min(16, 'ADMIN_TOKEN must be at least 16 characters'),
  /** Upstream service to proxy to. Empty = built-in mock upstream (demo/offline mode). */
  UPSTREAM_URL: z.string().url().or(z.literal('')).default(''),
  UPSTREAM_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),
  REQUIRE_API_KEY: bool,
  TRUST_PROXY: bool,
  REDIS_TIMEOUT_MS: z.coerce.number().int().positive().default(250),
  POLICY_REFRESH_MS: z.coerce.number().int().positive().default(30_000),
  DASHBOARD_DIR: z.string().optional(),
});

export type Config = z.infer<typeof EnvSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    const details = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid configuration:\n${details}`);
  }
  return parsed.data;
}
