/** Ordered, append-only schema migrations. Embedded so the build has no asset copying step. */
export const MIGRATIONS: { version: number; name: string; sql: string }[] = [
  {
    version: 1,
    name: 'init',
    sql: `
      CREATE TABLE tenants (
        id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        name        text NOT NULL UNIQUE CHECK (name ~ '^[a-z0-9][a-z0-9-]{1,62}$'),
        plan        text NOT NULL DEFAULT 'free',
        created_at  timestamptz NOT NULL DEFAULT now()
      );

      CREATE TABLE api_keys (
        id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        prefix      text NOT NULL UNIQUE,
        key_hash    bytea NOT NULL UNIQUE,
        label       text NOT NULL DEFAULT '',
        created_at  timestamptz NOT NULL DEFAULT now(),
        revoked_at  timestamptz
      );
      CREATE INDEX api_keys_tenant_idx ON api_keys(tenant_id);

      CREATE TABLE policies (
        id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id    uuid REFERENCES tenants(id) ON DELETE CASCADE,
        name         text NOT NULL,
        description  text NOT NULL DEFAULT '',
        methods      text[] NOT NULL DEFAULT '{}',
        path_pattern text NOT NULL,
        identity     text NOT NULL,
        limits       jsonb NOT NULL,
        mode         text NOT NULL CHECK (mode IN ('enforce', 'shadow')),
        fail_mode    text NOT NULL CHECK (fail_mode IN ('open', 'closed', 'local')),
        priority     integer NOT NULL DEFAULT 100,
        enabled      boolean NOT NULL DEFAULT true,
        version      integer NOT NULL DEFAULT 1,
        created_at   timestamptz NOT NULL DEFAULT now(),
        updated_at   timestamptz NOT NULL DEFAULT now(),
        UNIQUE NULLS NOT DISTINCT (tenant_id, name)
      );

      CREATE TABLE audit_log (
        id         bigserial PRIMARY KEY,
        actor      text NOT NULL,
        action     text NOT NULL,
        entity     text NOT NULL,
        entity_id  uuid,
        before     jsonb,
        after      jsonb,
        at         timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX audit_log_entity_idx ON audit_log(entity, entity_id);
    `,
  },
];
