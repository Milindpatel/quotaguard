import pg from 'pg';
import { migrate } from './migrate.js';
import { loadDotEnv } from '../config.js';

loadDotEnv();
const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/quotaguard',
});
try {
  const applied = await migrate(pool);
  console.log(applied.length ? `applied migrations: ${applied.join(', ')}` : 'database is up to date');
} finally {
  await pool.end();
}
