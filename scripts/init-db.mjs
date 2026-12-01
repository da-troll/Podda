import 'dotenv/config';
import { createDb, initDB } from '../worker/db.mjs';

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('DATABASE_URL is required');
  process.exit(1);
}

const db = createDb(url);
try {
  await initDB(db);
  console.log('[podda] Database schema initialized');
} finally {
  await db.close();
}
