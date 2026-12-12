import { createHash, randomBytes } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { PolicyInput, PolicyUpdate, TenantInput } from './domain/schemas.js';
import { AppError, notFound, type ApiKeyRecord, type Policy, type Tenant } from './domain/types.js';

/* eslint-disable @typescript-eslint/no-explicit-any */
const toIso = (d: any): string => (d instanceof Date ? d.toISOString() : String(d));

const mapTenant = (r: any): Tenant => ({ id: r.id, name: r.name, plan: r.plan, createdAt: toIso(r.created_at) });

const mapKey = (r: any): ApiKeyRecord => ({
  id: r.id,
  tenantId: r.tenant_id,
  prefix: r.prefix,
  label: r.label,
  createdAt: toIso(r.created_at),
  revokedAt: r.revoked_at ? toIso(r.revoked_at) : null,
});

const mapPolicy = (r: any): Policy => ({
  id: r.id,
  tenantId: r.tenant_id,
  name: r.name,
  description: r.description,
  methods: r.methods,
  pathPattern: r.path_pattern,
  identity: r.identity,
  limits: r.limits,
  mode: r.mode,
  failMode: r.fail_mode,
  priority: r.priority,
  enabled: r.enabled,
  version: r.version,
  createdAt: toIso(r.created_at),
  updatedAt: toIso(r.updated_at),
});
/* eslint-enable @typescript-eslint/no-explicit-any */

export const hashKey = (plaintext: string): Buffer => createHash('sha256').update(plaintext).digest();

/** Key format: qg_<8-char public prefix>_<32-byte secret>. Only the SHA-256 hash is stored. */
export function generateApiKey(): { plaintext: string; prefix: string } {
  const prefix = randomBytes(6).toString('base64url').slice(0, 8);
  const secret = randomBytes(32).toString('base64url');
  return { plaintext: `qg_${prefix}_${secret}`, prefix };
}

export interface ResolvedKey {
  keyId: string;
  tenant: Tenant;
}

export class Repo {
  constructor(private readonly pool: Pool) {}

  private async tx<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      const out = await fn(c);
      await c.query('COMMIT');
      return out;
    } catch (err) {
      await c.query('ROLLBACK');
      throw err;
    } finally {
      c.release();
    }
  }

  private audit(
    c: PoolClient,
    actor: string,
    action: string,
    entity: string,
    id: string,
    before: unknown,
    after: unknown,
  ) {
    return c.query(
      'INSERT INTO audit_log(actor, action, entity, entity_id, before, after) VALUES ($1,$2,$3,$4,$5,$6)',
      [
        actor,
        action,
        entity,
        id,
        before === null ? null : JSON.stringify(before),
        after === null ? null : JSON.stringify(after),
      ],
    );
  }

  // ---------------------------------------------------------------- tenants

  async listTenants(): Promise<Tenant[]> {
    const { rows } = await this.pool.query('SELECT * FROM tenants ORDER BY name');
    return rows.map(mapTenant);
  }

  async getTenant(id: string): Promise<Tenant> {
    const { rows } = await this.pool.query('SELECT * FROM tenants WHERE id = $1', [id]);
    if (!rows[0]) throw notFound('tenant');
    return mapTenant(rows[0]);
  }

  createTenant(input: TenantInput, actor: string): Promise<Tenant> {
    return this.tx(async (c) => {
      const { rows } = await c.query('INSERT INTO tenants(name, plan) VALUES ($1, $2) RETURNING *', [
        input.name,
        input.plan,
      ]);
      const t = mapTenant(rows[0]);
      await this.audit(c, actor, 'create', 'tenant', t.id, null, t);
      return t;
    });
  }

  deleteTenant(id: string, actor: string): Promise<void> {
    return this.tx(async (c) => {
      const { rows } = await c.query('DELETE FROM tenants WHERE id = $1 RETURNING *', [id]);
      if (!rows[0]) throw notFound('tenant');
      await this.audit(c, actor, 'delete', 'tenant', id, mapTenant(rows[0]), null);
    });
  }

  // ---------------------------------------------------------------- api keys

  async createApiKey(tenantId: string, label: string, actor: string): Promise<{ key: string; record: ApiKeyRecord }> {
    await this.getTenant(tenantId);
    const { plaintext, prefix } = generateApiKey();
    return this.tx(async (c) => {
      const { rows } = await c.query(
        'INSERT INTO api_keys(tenant_id, prefix, key_hash, label) VALUES ($1,$2,$3,$4) RETURNING *',
        [tenantId, prefix, hashKey(plaintext), label],
      );
      const record = mapKey(rows[0]);
      await this.audit(c, actor, 'create', 'api_key', record.id, null, record);
      return { key: plaintext, record };
    });
  }

  async listApiKeys(tenantId: string): Promise<ApiKeyRecord[]> {
    const { rows } = await this.pool.query('SELECT * FROM api_keys WHERE tenant_id = $1 ORDER BY created_at', [
      tenantId,
    ]);
    return rows.map(mapKey);
  }

  revokeApiKey(id: string, actor: string): Promise<ApiKeyRecord> {
    return this.tx(async (c) => {
      const { rows } = await c.query(
        'UPDATE api_keys SET revoked_at = coalesce(revoked_at, now()) WHERE id = $1 RETURNING *',
        [id],
      );
      if (!rows[0]) throw notFound('api key');
      const rec = mapKey(rows[0]);
      await this.audit(c, actor, 'revoke', 'api_key', id, null, rec);
      return rec;
    });
  }

  async resolveApiKey(plaintext: string): Promise<ResolvedKey | null> {
    const { rows } = await this.pool.query(
      `SELECT k.id AS key_id, t.* FROM api_keys k JOIN tenants t ON t.id = k.tenant_id
       WHERE k.key_hash = $1 AND k.revoked_at IS NULL`,
      [hashKey(plaintext)],
    );
    const r = rows[0];
    return r ? { keyId: r.key_id as string, tenant: mapTenant(r) } : null;
  }

  // ---------------------------------------------------------------- policies

  async listPolicies(opts: { enabledOnly?: boolean } = {}): Promise<Policy[]> {
    const { rows } = await this.pool.query(
      `SELECT * FROM policies ${opts.enabledOnly ? 'WHERE enabled' : ''} ORDER BY priority, name`,
    );
    return rows.map(mapPolicy);
  }

  async getPolicy(id: string): Promise<Policy> {
    const { rows } = await this.pool.query('SELECT * FROM policies WHERE id = $1', [id]);
    if (!rows[0]) throw notFound('policy');
    return mapPolicy(rows[0]);
  }

  createPolicy(p: PolicyInput, actor: string): Promise<Policy> {
    return this.tx(async (c) => {
      const { rows } = await c.query(
        `INSERT INTO policies(tenant_id, name, description, methods, path_pattern, identity, limits, mode, fail_mode, priority, enabled)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
        [
          p.tenantId,
          p.name,
          p.description,
          p.methods,
          p.pathPattern,
          p.identity,
          JSON.stringify(p.limits),
          p.mode,
          p.failMode,
          p.priority,
          p.enabled,
        ],
      );
      const created = mapPolicy(rows[0]);
      await this.audit(c, actor, 'create', 'policy', created.id, null, created);
      return created;
    });
  }

  updatePolicy(id: string, p: PolicyUpdate, actor: string): Promise<Policy> {
    return this.tx(async (c) => {
      const cur = await c.query('SELECT * FROM policies WHERE id = $1 FOR UPDATE', [id]);
      if (!cur.rows[0]) throw notFound('policy');
      const before = mapPolicy(cur.rows[0]);
      if (before.version !== p.version) {
        throw new AppError(
          409,
          'version_conflict',
          `policy was modified (current version ${before.version}, you sent ${p.version})`,
        );
      }
      const { rows } = await c.query(
        `UPDATE policies SET name=$2, description=$3, methods=$4, path_pattern=$5, identity=$6, limits=$7,
           mode=$8, fail_mode=$9, priority=$10, enabled=$11, version=version+1, updated_at=now()
         WHERE id=$1 RETURNING *`,
        [
          id,
          p.name,
          p.description,
          p.methods,
          p.pathPattern,
          p.identity,
          JSON.stringify(p.limits),
          p.mode,
          p.failMode,
          p.priority,
          p.enabled,
        ],
      );
      const after = mapPolicy(rows[0]);
      await this.audit(c, actor, 'update', 'policy', id, before, after);
      return after;
    });
  }

  deletePolicy(id: string, actor: string): Promise<void> {
    return this.tx(async (c) => {
      const { rows } = await c.query('DELETE FROM policies WHERE id = $1 RETURNING *', [id]);
      if (!rows[0]) throw notFound('policy');
      await this.audit(c, actor, 'delete', 'policy', id, mapPolicy(rows[0]), null);
    });
  }

  async auditLog(limit = 50): Promise<unknown[]> {
    const { rows } = await this.pool.query('SELECT * FROM audit_log ORDER BY id DESC LIMIT $1', [limit]);
    return rows.map((r) => ({ ...r, id: Number(r.id), at: toIso(r.at) }));
  }
}
