// Real Cloudflare D1 and R2 (workerd via Miniflare) for node:test suites.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Miniflare } from 'miniflare';

const MIGRATION = fileURLToPath(new URL('../../../migrations/0001_mention_router.sql', import.meta.url));

export interface WorkerdHarness {
  db: D1Database;
  logs: R2Bucket;
  dispose(): Promise<void>;
}

/** Fresh in-memory D1 (schema applied) and R2 bucket per call. */
export async function createWorkerdHarness(): Promise<WorkerdHarness> {
  const mf = new Miniflare({
    modules: true,
    script: 'export default { fetch() { return new Response("ok"); } }',
    d1Databases: ['DB'],
    r2Buckets: ['RUN_LOGS'],
  });
  try {
    return await setup(mf);
  } catch (error) {
    await mf.dispose();
    throw error;
  }
}

async function setup(mf: Miniflare): Promise<WorkerdHarness> {
  const db = (await mf.getD1Database('DB')) as unknown as D1Database;
  const sql = readFileSync(MIGRATION, 'utf8');
  const statements = sql
    .split('\n').map((line) => line.replace(/--.*$/, '')).join('\n')
    .split(';').map((s) => s.trim()).filter(Boolean);
  await db.batch(statements.map((s) => db.prepare(s)));
  const logs = (await mf.getR2Bucket('RUN_LOGS')) as unknown as R2Bucket;
  return { db, logs, dispose: () => mf.dispose() };
}
