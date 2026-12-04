import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { env } from '../config/env.js';
import { logger } from '../utils/logger.js';
import { createMemoryStore } from './memoryStore.js';

let store = null;

const here = path.dirname(fileURLToPath(import.meta.url));

/** MongoDB when MONGODB_URI is set, else PostgreSQL when DATABASE_URL is set, else the local file store. */
export async function initStore() {
  if (store) return store;
  if (env.mongoUri) {
    try {
      const { createMongoStore } = await import('./mongoStore.js');
      store = await createMongoStore(env.mongoUri);
      logger.info('Connected to MongoDB');
      return store;
    } catch (err) {
      // Keep the app up (with temporary storage) rather than failing every request.
      if (env.isTest) throw err;
      logger.error(`Could not connect to MongoDB (${err.message}). Falling back to the local file store.`);
    }
  } else if (env.databaseUrl) {
    try {
      const { createPgStore } = await import('./pgStore.js');
      store = await createPgStore(env.databaseUrl);
      logger.info('Connected to PostgreSQL');
      return store;
    } catch (err) {
      if (env.isTest) throw err;
      logger.error(`Could not connect to PostgreSQL (${err.message}). Falling back to the local file store.`);
    }
  }
  store = createMemoryStore({
    file: env.isTest ? null : process.env.DATA_FILE ||
      // Serverless hosts (Vercel) only allow writes under /tmp.
      (process.env.VERCEL ? '/tmp/nova-db.json' : path.join(here, '../../data/dev-db.json')),
  });
  if (!env.mongoUri && !env.databaseUrl) logger.warn('No database configured: using the local file store (fine for demos, not for production)');
  return store;
}

export function getStore() {
  if (!store) throw new Error('Store not initialised');
  return store;
}

export function setStore(s) {
  store = s;
}
