import { cert, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getDatabase } from 'firebase-admin/database';
import { parseTarget, run } from './lib.mjs';

const rawServiceAccount = process.env.FIREBASE_SERVICE_ACCOUNT;
if (!rawServiceAccount) {
  console.error('Missing FIREBASE_SERVICE_ACCOUNT secret (service account JSON with Auth + RTDB admin rights).');
  process.exit(1);
}
const databaseURL = process.env.FIREBASE_DATABASE_URL
  || 'https://smanga-b69ce-default-rtdb.asia-southeast1.firebasedatabase.app';

initializeApp({
  credential: cert(JSON.parse(rawServiceAccount)),
  databaseURL,
});

const admin = { auth: () => getAuth(), database: () => getDatabase() };
const dryRun = String(process.env.DRY_RUN ?? 'true').toLowerCase() === 'true';
const target = parseTarget(process.env.TARGET);

const summary = await run({ admin, dryRun, target });
console.log('delete-accounts summary:', JSON.stringify({ ...summary, target: target ? Object.keys(target)[0] : 'schedule' }));
