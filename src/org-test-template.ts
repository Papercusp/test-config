import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import postgres from 'postgres';
// eslint-disable-next-line import/no-relative-packages -- exercise the boot-path migration runner
import { applyPendingMigrations } from '../../papercusp/packages/embedded-postgres-server/src/migration-runner.js';

const SQL_DIR = fileURLToPath(new URL('../../papercusp/libs/db/sql/', import.meta.url));

// The baseline references these roles and extensions before later migrations run.
const FRAMEWORK_PREREQS_DDL = `
  DO $pg$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'harness_app') THEN
      CREATE ROLE harness_app LOGIN PASSWORD 'harness_app_pwd';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'harness_admin') THEN
      CREATE ROLE harness_admin LOGIN SUPERUSER PASSWORD 'harness_admin_pwd';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'harness_zero') THEN
      CREATE ROLE harness_zero LOGIN REPLICATION NOSUPERUSER BYPASSRLS PASSWORD 'harness_zero_pwd';
    END IF;
  END $pg$;
  CREATE EXTENSION IF NOT EXISTS pgcrypto;
  CREATE EXTENSION IF NOT EXISTS pg_trgm;
  CREATE EXTENSION IF NOT EXISTS vector;
`;

let cachedKey: string | undefined;

/** Share a template only when every migration name and its contents match. */
export function orgTemplateKey(): string {
  if (cachedKey) return cachedKey;
  const hash = createHash('sha1');
  for (const name of readdirSync(SQL_DIR).filter((name) => name.endsWith('.sql')).sort()) {
    hash.update(name).update('\0').update(readFileSync(resolve(SQL_DIR, name)));
  }
  cachedKey = hash.digest('hex').slice(0, 16);
  return cachedKey;
}

export async function provisionOrgTemplate(url: string): Promise<{ migrationCount: number }> {
  const client = postgres(url, { max: 1, onnotice: () => {} });
  try {
    await client.unsafe(FRAMEWORK_PREREQS_DDL);
    const result = await applyPendingMigrations({ client, sqlDir: SQL_DIR });
    return { migrationCount: result.totalKnown };
  } finally {
    await client.end({ timeout: 5 });
  }
}
