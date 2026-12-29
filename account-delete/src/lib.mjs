/**
 * Account deletion logic for Kho Truyện Tranh (Comic Vault).
 *
 * The only source of truth for what gets deleted is this file: the app, the web page and the admin
 * screen only write `deletionRequests/{uid}/requestedAt`. After GRACE_DAYS this job deletes the
 * Firebase Auth account and every RTDB node holding data keyed by that uid.
 *
 * IMPORTANT: If you add a new RTDB node (or other store) with per-user data, add it to
 * [deleteUserData] and a test in test/lib.test.mjs, or the app breaks its deletion commitment.
 */

export const DAY = 24 * 60 * 60 * 1000;
export const GRACE_MS = (Number(process.env.GRACE_DAYS ?? 3) || 3) * DAY;
export const OVERDUE_MS = (Number(process.env.MAX_DAYS ?? 7) || 7) * DAY;
/** A run that started more than a day ago did not finish; allow its request record to be cleaned up. */
export const STARTED_STALE_MS = DAY;

export const NODE = 'deletionRequests';
export const USERS_NODE = 'users';
/** Admin accounts are protected on purpose: `admin/{uid}` is NEVER deleted here. */
export const KEEP_NODES = ['AppStatusV1', 'AllAnimeApp', 'ListChapterAnime', 'ListLinkPlayer', 'AppRelation1', 'admin', 'adminSecrets'];

/**
 * `workflow_dispatch` passes either a UID or an email in the `email` input (the admin app sends
 * a UID). Anything containing '@' is treated as an email, otherwise as a UID.
 */
export function parseTarget(raw) {
  const value = String(raw ?? '').trim();
  if (!value) return null;
  if (value.includes('@')) return { email: value.toLowerCase() };
  return { uid: value };
}

/** Pure decision for one `deletionRequests/{uid}` record. */
export function decideForRequest(request, now = Date.now(), graceMs = GRACE_MS, overdueMs = OVERDUE_MS) {
  if (!request || typeof request !== 'object') return { action: 'skip', reason: 'no request' };
  if (request.purgedAt != null) return { action: 'cleanup', reason: 'already purged on an earlier run' };
  if (request.startedAt != null) {
    if (now - Number(request.startedAt) >= STARTED_STALE_MS) {
      return { action: 'cleanup', reason: 'started long ago without purgedAt' };
    }
    return { action: 'skip', reason: 'purge in progress' };
  }
  const requestedAt = Number(request.requestedAt);
  if (!Number.isFinite(requestedAt)) return { action: 'skip', reason: 'missing requestedAt' };
  const age = now - requestedAt;
  if (age >= overdueMs) return { action: 'purge', reason: 'overdue (past the promised deadline)' };
  if (age >= graceMs) return { action: 'purge', reason: 'grace elapsed' };
  return { action: 'wait', reason: `still in grace (${Math.ceil((graceMs - age) / DAY)} days left)` };
}

/**
 * Resolves the uid for a manual/admin dispatch. A uid whose Auth account was already deleted still
 * resolves; a completely unknown email is an error so a typo does not silently succeed.
 */
export async function resolveUid(admin, target) {
  const auth = admin.auth();
  if ('uid' in target) {
    try {
      await auth.getUser(target.uid);
    } catch (e) {
      if (e?.code !== 'auth/user-not-found') throw e;
    }
    return target.uid;
  }
  const user = await auth.getUserByEmail(target.email);
  return user.uid;
}

/**
 * Deletes Firebase Auth + ALL per-user data. Idempotent: a second run after a partial failure is safe.
 * Never touches shared config / content nodes or `admin/{uid}`.
 */
export async function deleteUserData(admin, uid, log = () => {}) {
  const auth = admin.auth();
  const db = admin.database();
  const results = { auth: 'already gone', nodes: {} };

  try {
    await auth.deleteUser(uid);
    results.auth = 'deleted';
  } catch (e) {
    if (e?.code !== 'auth/user-not-found') throw e;
  }

  // Every node here holds data tied to a user account. In this app the only personal RTDB node
  // is `users/{uid}` (email, name, adsDisabledUntil). Add any new per-uid node here.
  for (const node of [USERS_NODE]) {
    await db.ref(`${node}/${uid}`).remove();
    results.nodes[node] = 'removed';
  }
  // Do not remove `deletionRequests/{uid}` yet: the admin screen shows `purgedAt`, and the next
  // scheduled run cleans up the record (decideForRequest -> cleanup).
  log(`kept ${NODE}/${uid} until the next run (purgedAt will be written)`);
  return results;
}

/** Writes `purgedAt` so the admin app's `awaitDeleted(uid)` sees the result. */
export async function markPurged(admin, uid, now = Date.now()) {
  await admin.database().ref(`${NODE}/${uid}/purgedAt`).set(now);
}

/** Removes a finished request record so `deletionRequests` does not grow forever. */
export async function cleanupRequest(admin, uid) {
  await admin.database().ref(`${NODE}/${uid}`).remove();
}

/**
 * Runs one job iteration.
 *
 * - `target` (email or UID) = admin/manual immediate purge, bypassing grace. If no request record
 *   exists yet, one is created so `purgedAt` can be reported back to the admin screen.
 * - No `target` = scheduled scan of `deletionRequests`, purging those past grace and cleaning up
 *   records already marked `purgedAt` on an earlier run.
 * - `dryRun` = do not modify Auth / RTDB, only print what would happen.
 */
export async function run({ admin, now = Date.now(), dryRun = false, target = null, log = console.log }) {
  const db = admin.database();
  const summary = { scanned: 0, purged: 0, waiting: 0, cleaned: 0, skipped: 0, dryRun };

  if (target) {
    const uid = await resolveUid(admin, target);
    const snapshot = await db.ref(`${NODE}/${uid}`).once('value');
    const request = snapshot.val();
    if (dryRun) {
      log(`[dry_run] would purge uid=${uid} immediately (target=${Object.keys(target)[0]})`);
      return { ...summary, purged: 1 };
    }
    if (!request) {
      await db.ref(`${NODE}/${uid}/requestedAt`).set(now);
    } else if (request.startedAt != null && now - Number(request.startedAt) < STARTED_STALE_MS) {
      log(`uid=${uid}: purge already in progress`);
      return { ...summary, skipped: 1 };
    }
    await db.ref(`${NODE}/${uid}/startedAt`).set(now);
    const result = await deleteUserData(admin, uid, log);
    await markPurged(admin, uid, now);
    log(`purged uid=${uid} (target=${Object.keys(target)[0]}) auth=${result.auth} nodes=${Object.keys(result.nodes).join(',')}`);
    return { ...summary, purged: 1 };
  }

  const snapshot = await db.ref(NODE).once('value');
  const requests = snapshot.val() ?? {};
  for (const [uid, request] of Object.entries(requests)) {
    if (!uid || uid.length > 128 || uid.includes('/')) {
      log(`skipping invalid key in ${NODE}`);
      continue;
    }
    summary.scanned++;
    const decision = decideForRequest(request, now);
    if (decision.action === 'wait' || decision.action === 'skip') {
      summary[decision.action === 'wait' ? 'waiting' : 'skipped']++;
      log(`uid=${uid}: ${decision.action} — ${decision.reason}`);
      continue;
    }
    if (decision.action === 'cleanup') {
      if (dryRun) {
        log(`[dry_run] would remove ${NODE}/${uid} — ${decision.reason}`);
      } else {
        await cleanupRequest(admin, uid);
        log(`cleaned ${NODE}/${uid} — ${decision.reason}`);
      }
      summary.cleaned++;
      continue;
    }
    // purge: mark startedAt first so a user cannot cancel mid-purge, then delete and mark purgedAt.
    if (dryRun) {
      log(`[dry_run] would purge uid=${uid} — ${decision.reason}`);
      summary.purged++;
      continue;
    }
    await db.ref(`${NODE}/${uid}/startedAt`).set(now);
    try {
      const result = await deleteUserData(admin, uid, log);
      await markPurged(admin, uid, now);
      summary.purged++;
      log(`purged uid=${uid} — ${decision.reason}; auth=${result.auth}`);
    } catch (e) {
      // Let startedAt expire after STARTED_STALE_MS so a later run can retry / clean up,
      // and report the failure so the workflow is visible as failed in Actions.
      await db.ref(`${NODE}/${uid}/startedAt`).remove().catch(() => {});
      log(`FAILED purge uid=${uid}: ${e?.code ?? e?.message ?? e}`);
      throw e;
    }
  }
  return summary;
}
