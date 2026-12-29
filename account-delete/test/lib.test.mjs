import test from 'node:test';
import assert from 'node:assert/strict';
import { DAY, decideForRequest, deleteUserData, parseTarget, run } from '../src/lib.mjs';

/** Minimal in-memory fake of firebase-admin (Auth + Realtime Database). */
function fakeAdmin({ now = Date.now(), requests = {}, users = {}, authUsers = {} } = {}) {
  const state = {
    now,
    requests: structuredClone(requests),
    users: structuredClone(users),
    authUsers: structuredClone(authUsers),
    removedAuth: [],
    removedPaths: [],
  };
  const ref = (path) => ({
    once: async () => ({ val: () => {
      const clean = path.replace(/\/$/, '');
      if (clean === 'deletionRequests') return structuredClone(state.requests);
      const parts = clean.split('/');
      if (parts[0] === 'deletionRequests') {
        let cur = state.requests;
        for (const p of parts.slice(1)) {
          if (cur == null) return null;
          cur = cur[p];
        }
        return structuredClone(cur ?? null);
      }
      if (parts[0] === 'users' && parts.length === 2) return structuredClone(state.users[parts[1]] ?? null);
      return null;
    } }),
    set: async (value) => {
      const parts = path.split('/');
      if (parts[0] === 'deletionRequests') {
        state.requests[parts[1]] ??= {};
        if (parts.length === 3) state.requests[parts[1]][parts[2]] = value;
        else state.requests[parts[1]] = value;
      } else if (parts[0] === 'users' && parts.length === 2) {
        state.users[parts[1]] = value;
      } else throw new Error(`unexpected set ${path}`);
    },
    remove: async () => {
      state.removedPaths.push(path);
      const parts = path.split('/');
      if (parts[0] === 'deletionRequests' && parts.length === 2) delete state.requests[parts[1]];
      else if (parts[0] === 'deletionRequests' && parts.length === 3) delete state.requests[parts[1]]?.[parts[2]];
      else if (parts[0] === 'users' && parts.length === 2) delete state.users[parts[1]];
      else throw new Error(`unexpected remove ${path}`);
    },
  });
  const admin = {
    state,
    database: () => ({ ref }),
    auth: () => ({
      getUser: async (uid) => {
        if (!(uid in state.authUsers)) {
          const e = new Error('user not found'); e.code = 'auth/user-not-found'; throw e;
        }
        return state.authUsers[uid];
      },
      getUserByEmail: async (email) => {
        const found = Object.entries(state.authUsers).find(([, u]) => u.email === email);
        if (!found) {
          const e = new Error('user not found'); e.code = 'auth/user-not-found'; throw e;
        }
        return found[1];
      },
      deleteUser: async (uid) => {
        state.removedAuth.push(uid);
        if (!(uid in state.authUsers)) {
          const e = new Error('user not found'); e.code = 'auth/user-not-found'; throw e;
        }
        delete state.authUsers[uid];
      },
    }),
  };
  return admin;
}

test('parseTarget distinguishes UID from email', () => {
  assert.equal(parseTarget('  '), null);
  assert.deepEqual(parseTarget('abc123'), { uid: 'abc123' });
  assert.deepEqual(parseTarget(' User@Example.COM '), { email: 'user@example.com' });
});

test('decideForRequest respects grace / overdue / started / purged', () => {
  const now = 10 * DAY;
  assert.equal(decideForRequest(null, now).action, 'skip');
  assert.equal(decideForRequest({ requestedAt: now - 2 * DAY }, now).action, 'wait');
  assert.equal(decideForRequest({ requestedAt: now - 3 * DAY }, now).action, 'purge');
  assert.equal(decideForRequest({ requestedAt: now - 8 * DAY }, now).action, 'purge');
  assert.equal(decideForRequest({ requestedAt: now - 4 * DAY, startedAt: now - 1000 }, now).action, 'skip');
  assert.equal(decideForRequest({ requestedAt: now - 4 * DAY, startedAt: now - 2 * DAY }, now).action, 'cleanup');
  assert.equal(decideForRequest({ requestedAt: now - 4 * DAY, purgedAt: now - 1000 }, now).action, 'cleanup');
});

test('scheduled run waits for grace, purges after 3 days, cleans up on the next run', async () => {
  const now = 10 * DAY;
  const admin = fakeAdmin({
    now,
    requests: {
      fresh: { requestedAt: now - DAY },
      old: { requestedAt: now - 4 * DAY },
    },
    users: { fresh: { email: 'fresh@example.com' }, old: { email: 'old@example.com' } },
    authUsers: { fresh: { uid: 'fresh' }, old: { uid: 'old' } },
  });
  const logs = [];
  const first = await run({ admin, now, log: (m) => logs.push(m) });
  assert.deepEqual({ waiting: first.waiting, purged: first.purged, cleaned: first.cleaned },
    { waiting: 1, purged: 1, cleaned: 0 });
  assert.deepEqual(admin.state.requests.fresh, { requestedAt: now - DAY });
  assert.equal(admin.state.requests.old.requestedAt, now - 4 * DAY);
  assert.ok(admin.state.requests.old.startedAt === now);
  assert.ok(admin.state.requests.old.purgedAt === now);
  assert.equal(admin.state.users.old, undefined);
  assert.equal(admin.state.authUsers.old, undefined);
  assert.ok(!admin.state.removedPaths.includes('deletionRequests/old'));

  const second = await run({ admin, now: now + DAY, log: (m) => logs.push(m) });
  assert.equal(second.cleaned, 1);
  assert.equal(admin.state.requests.old, undefined);
  assert.equal(admin.state.requests.fresh.requestedAt, now - DAY);
});

test('dry_run never mutates Auth or RTDB', async () => {
  const now = 10 * DAY;
  const admin = fakeAdmin({
    requests: { old: { requestedAt: now - 5 * DAY }, done: { requestedAt: now - 8 * DAY, purgedAt: now - DAY } },
    users: { old: { email: 'old@example.com' } },
    authUsers: { old: { uid: 'old' } },
  });
  const before = JSON.stringify({ r: admin.state.requests, u: admin.state.users, a: admin.state.authUsers });
  const summary = await run({ admin, now, dryRun: true, log: () => {} });
  assert.equal(summary.purged, 1);
  assert.equal(summary.cleaned, 1);
  assert.equal(JSON.stringify({ r: admin.state.requests, u: admin.state.users, a: admin.state.authUsers }), before);
});

test('manual dispatch by email or UID purges immediately and reports purgedAt', async () => {
  const now = 10 * DAY;
  const admin = fakeAdmin({
    now,
    requests: {},
    users: { u1: { email: 'u1@example.com', adsDisabledUntil: 123 } },
    authUsers: { u1: { uid: 'u1', email: 'u1@example.com' } },
  });
  const summary = await run({ admin, now, target: parseTarget('U1@example.com'), log: () => {} });
  assert.equal(summary.purged, 1);
  assert.equal(admin.state.users.u1, undefined);
  assert.equal(admin.state.authUsers.u1, undefined);
  assert.equal(admin.state.requests.u1.purgedAt, now);

  const second = fakeAdmin({
    now,
    requests: { u2: { requestedAt: now - 1000 } },
    users: { u2: { email: 'u2@example.com' } },
    authUsers: { u2: { uid: 'u2', email: 'u2@example.com' } },
  });
  await run({ admin: second, now, target: parseTarget('u2'), log: () => {} });
  assert.equal(second.state.authUsers.u2, undefined);
  assert.equal(second.state.requests.u2.purgedAt, now);
});

test('deleteUserData deletes only Auth + users/{uid}, never admin or shared config', async () => {
  const admin = fakeAdmin({
    users: { u1: { email: 'u1@example.com' } },
    authUsers: { u1: { uid: 'u1' } },
  });
  const result = await deleteUserData(admin, 'u1', () => {});
  assert.equal(result.auth, 'deleted');
  assert.deepEqual(admin.state.removedPaths, ['users/u1']);
  assert.deepEqual(admin.state.removedAuth, ['u1']);
});

test('deleteUserData tolerates an Auth account already deleted', async () => {
  const admin = fakeAdmin({ users: { u1: { email: 'u1@example.com' } } });
  const result = await deleteUserData(admin, 'u1', () => {});
  assert.equal(result.auth, 'already gone');
  assert.deepEqual(admin.state.removedPaths, ['users/u1']);
});
