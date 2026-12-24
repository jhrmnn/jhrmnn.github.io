import { type D1Migration, applyD1Migrations, env } from 'cloudflare:test';
import type { Sender } from '../sender';

declare global {
  namespace Cloudflare {
    interface Env {
      DB: D1Database;
      SENDER: DurableObjectNamespace<Sender>;
      TEST_MIGRATIONS: D1Migration[];
    }
  }
}

await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
