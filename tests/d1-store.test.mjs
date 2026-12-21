// D1 storage migration tests (2026-12-19): real SQLite via node:sqlite
// behind a D1-shaped binding, legacy KV mock with call counters.
// Covers: empty-D1 boot before KV reset (zero KV touches), lazy legacy
// migration after reset, queue/settings/backup on D1, tombstones, TTL,
// idle-cron + one-film D1 query budget.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  storageFor, listQueueDrafts, driveJobs, driveQueue, handleUpdate,
  sendBackupFile, draftKey, KV_FALLBACK_AT,
} from '../worker.js';

const U = 1972699756, CHAT = 555;
const ORIGIN = 'https://janfada-post-bot.r-danger7.workers.dev';
const msg = (extra) => ({ message: { from: { id: U }, chat: { id: CHAT }, ...extra } });
const cb = (data) => ({
  callback_query: { id: '1', from: { id: U }, data, message: { chat: { id: CHAT }, message_id: 9 } },
});

function mockD1() {
  const db = new DatabaseSync(':memory:');
  const stats = { queries: 0, writes: 0 };
  const wrap = (sql, binds) => ({
    bind: (...b) => wrap(sql, b),
    first: async () => {
      stats.queries++;
      return db.prepare(sql).get(...binds) ?? null;
    },
    all: async () => {
      stats.queries++;
      return { results: db.prepare(sql).all(...binds) };
    },
    run: async () => {
      stats.queries++;
      if (/^\s*(INSERT|UPDATE|DELETE)/i.test(sql)) stats.writes++;
      db.prepare(sql).run(...binds);
      return { success: true };
    },
    _sql: sql, _binds: binds,
  });
  return {
    _db: db, _stats: stats,
    prepare: (sql) => wrap(sql, []),
    batch: async (stmts) => {
      for (const s of stmts) await s.run();
      return stmts.map(() => ({ success: true }));
    },
  };
}

function mockLegacyKv(seed = {}, { blocked = false } = {}) {
  const store = new Map(Object.entries(seed));
  const stats = { gets: 0, puts: 0, lists: 0, deletes: 0 };
  const guard = () => { if (blocked) throw new Error('KV daily limit'); };
  return {
    _store: store, _stats: stats,
    get: async (k) => { stats.gets++; guard(); return store.get(k) ?? (k.startsWith('ops:cover:') ? '"checked"' : null); },
    put: async (k, v) => { stats.puts++; guard(); store.set(k, v); },
    delete: async (k) => { stats.deletes++; guard(); store.delete(k); },
    list: async ({ prefix, limit = 1000, cursor }) => {
      stats.lists++; guard();
      const names = [...store.keys()].filter((k) => k.startsWith(prefix)).sort()
        .filter((k) => !cursor || k > cursor);
      const page = names.slice(0, limit);
      return {
        keys: page.map((name) => ({ name })),
        list_complete: names.length <= limit,
        ...(names.length > limit ? { cursor: page.at(-1) } : {}),
      };
    },
  };
}

function mockEnv({ kv, fallbackAt }) {
  return {
    BOT_TOKEN: 'test-token', ADMIN_IDS: String(U), CHANNEL_ID: '-1005947719477',
    GH_REPO: 'rdanger7-prog/janfada-post-bot', GH_TOKEN: 'gh', RUNNER_KEY: 'rk',
    WORKER_URL: ORIGIN,
    POSTBOT_DB: mockD1(), POSTBOT_KV: kv,
    ...(fallbackAt ? { KV_FALLBACK_AT: String(fallbackAt) } : {}),
  };
}

function mockFetch(calls) {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    let body = {};
    try { body = init.body ? JSON.parse(init.body) : {}; } catch { body = {}; }
    calls.push({ url: String(url), body, form: init.body instanceof FormData ? init.body : null });
    if (String(url).includes('api.github.com')) {
      return { status: 204, text: async () => '', json: async () => ({}) };
    }
    return {
      status: 200, text: async () => '',
      json: async () => ({ ok: true, result: { message_id: 777, photo: [{ file_id: 'P1' }] } }),
    };
  };
  return () => { globalThis.fetch = realFetch; };
}

const LINKS = {
  screenshot: 'https://t.me/Janfadaxxxbot?start=s1',
  teaser: 'https://t.me/Janfadaxxxbot?start=t1',
  video: 'https://t.me/Janfadaxxxbot?start=v1',
  direct: 'https://t.me/Janfadaxxxbot?start=d1',
};
function draftObj(jobId, over = {}) {
  return {
    jobId, links: { ...LINKS }, title: '', label: '', filmKey: null, nbUrl: '',
    meta: {
      studio: 'Brazzers', series: '', title: 'Queue Film', stars: ['A One'],
      date: '2026-12-18', coverUrl: '', coverFileId: '', newRelease: true,
      spoiler: false, wmPos: 'tl', note: '', missing: [],
    },
    metaStatus: 'ok', metaError: '', attachCandidates: [], waitingMagnet: false,
    publishState: '', scheduledAt: null, publishError: '', publishData: null,
    captchaAttempts: 0, captchaNextAt: null, captchaExhausted: false,
    status: 'pending', notified: true, claimedBy: null,
    createdAt: Date.now() - 60000, ...over,
  };
}
const indexOf = (drafts) => JSON.stringify({
  updatedAt: Date.now(),
  entries: drafts.map((d) => ({
    id: d.jobId, status: d.status, createdAt: d.createdAt, filmKey: d.filmKey || null,
  })),
});

test('d1: before KV reset boots on empty D1, queue empty, zero KV touches', async () => {
  const kv = mockLegacyKv({}, { blocked: true });
  const env = mockEnv({ kv }); // default fallback = 2026-12-20T00:00Z (future in test time? no:)
  env.KV_FALLBACK_AT = String(Date.now() + 3600e3); // simulate pre-reset
  const calls = []; const restore = mockFetch(calls);
  try {
    await handleUpdate(msg({ text: '/start' }), env, ORIGIN);
    const kb = calls.filter((c) => c.body.reply_markup).at(-1)
      .body.reply_markup.inline_keyboard.flat();
    assert.ok(kb.some((b) => b.text === '🗓 صف انتشار (0)'), 'empty queue counter');
    await handleUpdate(cb('queue_list'), env, ORIGIN);
    const texts = calls.map((c) => c.body.text || '').join('\n');
    assert.match(texts, /صف خالیه/);
    assert.deepEqual(await listQueueDrafts(env), []);
    await driveJobs(env, Date.UTC(2026, 11, 19, 10, 1)); // idle minute
    assert.deepEqual(kv._stats, { gets: 0, puts: 0, lists: 0, deletes: 0 },
      'KV never touched before reset');
  } finally { restore(); }
});

test('d1: new writes go to D1 only, never KV; TTL + delete tombstone', async () => {
  const kv = mockLegacyKv({ 'sess:9': '{"step":"old"}' });
  const env = mockEnv({ kv, fallbackAt: Date.now() - 1000 }); // post-reset
  const store = storageFor(env);
  await store.put('sess:1', '{"step":"new"}', { expirationTtl: 3600 });
  assert.equal(await store.get('sess:1'), '{"step":"new"}');
  assert.equal(kv._stats.puts, 0);
  // legacy session migrates lazily, then reads come from D1
  assert.equal(await store.get('sess:9'), '{"step":"old"}');
  const getsAfterMigrate = kv._stats.gets;
  assert.equal(await store.get('sess:9'), '{"step":"old"}');
  assert.equal(kv._stats.gets, getsAfterMigrate, 'second read is D1-only');
  // delete tombstones: legacy copy must not resurrect
  await store.delete('sess:9');
  assert.equal(await store.get('sess:9'), null);
  assert.equal(kv._stats.gets, getsAfterMigrate, 'tombstone avoids KV re-read');
  // absent key: one KV get ever
  assert.equal(await store.get('meta:nope'), null);
  const g = kv._stats.gets;
  assert.equal(await store.get('meta:nope'), null);
  assert.equal(kv._stats.gets, g);
  // expired D1 row reads as absent and does not resurrect KV
  await store.put('draft:exp', JSON.stringify(draftObj('exp')), { expirationTtl: 3600 });
  env.POSTBOT_DB._db.prepare(
    "UPDATE kv_store SET expires_at = ? WHERE key = 'draft:exp'").run(Date.now() - 1);
  kv._store.set('draft:exp', JSON.stringify(draftObj('exp')));
  assert.equal(await store.get('draft:exp'), null);
});

test('d1: legacy queue returns after reset (index merge + lazy drafts), sorted', async () => {
  const now = Date.now();
  const old1 = draftObj('old1', { createdAt: now - 500000 });
  const old2 = draftObj('old2', {
    createdAt: now - 400000, publishState: 'scheduled', scheduledAt: now + 3600000,
    meta: { studio: 'PornPros', title: 'Sched', stars: ['B'], date: '2026-12-18', coverUrl: '' },
  });
  const kv = mockLegacyKv({
    [draftKey('old1')]: JSON.stringify(old1),
    [draftKey('old2')]: JSON.stringify(old2),
    'queue:index': indexOf([old1, old2]),
    'queue:settings': JSON.stringify({ intervalMin: 120, paused: false, startAt: null }),
  });
  const env = mockEnv({ kv, fallbackAt: now - 1000 });
  const store = storageFor(env);
  // A film added to D1 before the reset must survive the index merge.
  const fresh = draftObj('fresh1', { createdAt: now - 100000 });
  await store.put(draftKey('fresh1'), JSON.stringify(fresh), { expirationTtl: 7 * 86400 });
  await store.put('queue:index', indexOf([fresh]));
  const drafts = await listQueueDrafts(env);
  assert.deepEqual(drafts.map((d) => d.jobId), ['old1', 'old2', 'fresh1']);
  // settings migrated lazily (interval 120 kept)
  assert.match(await store.get('queue:settings'), /120/);
  // everything now in D1: KV can die, queue still loads
  kv._store.clear();
  const again = await listQueueDrafts(env);
  assert.deepEqual(again.map((d) => d.jobId), ['old1', 'old2', 'fresh1']);
  assert.equal(kv._stats.puts, 0, 'no KV writes ever');
});

test('d1: cron sweep migrates meta/nbjob/bk once; backup export from D1', async () => {
  const now = Date.now();
  const snap = (id) => JSON.stringify({
    v: 1, id, date: 1, text: `post ${id}`, entities: [], caption: '',
    captionEntities: [], media: null, spoiler: false, buttons: [], mediaGroupId: '',
  });
  const kv = mockLegacyKv({
    'meta:fk1': JSON.stringify({ filmKey: 'fk1', status: 'ready', meta: { studio: 'Brazzers', title: 'T' }, updatedAt: now }),
    'nbjob:fk2': JSON.stringify({ filmKey: 'fk2', status: 'done', createdAt: now, updatedAt: now }),
    'bk:post:10': snap(10), 'bk:post:11': snap(11),
    'bk:index': JSON.stringify([10, 11]),
    'cover:watch': JSON.stringify([]),
  });
  const env = mockEnv({ kv, fallbackAt: now - 1000 });
  const calls = []; const restore = mockFetch(calls);
  try {
    await driveJobs(env, now); // first cron minute after reset -> sweep
    const listsAfterSweep = kv._stats.lists;
    assert.equal(listsAfterSweep, 4, 'one KV list per prefix, total');
    await driveJobs(env, now + 60000);
    assert.equal(kv._stats.lists, listsAfterSweep, 'sweep sealed, no re-scan');
    const store = storageFor(env);
    assert.match(await store.get('meta:fk1'), /Brazzers/);
    assert.match(await store.get('bk:post:10'), /post 10/);
    // backup file built from D1 snapshots
    const data = await sendBackupFile(env, ORIGIN, { waitUntil() {} }, CHAT);
    assert.ok(data.count >= 2 && data.posts.some((p) => p.id === 10) && data.posts.some((p) => p.id === 11));
    assert.equal(kv._stats.puts, 0);
  } finally { restore(); }
});

test('d1: scheduled queue publish + watermark-off escape on D1', async () => {
  const now = Date.now();
  const kv = mockLegacyKv({});
  const env = mockEnv({ kv, fallbackAt: now + 3600e3 });
  const store = storageFor(env);
  const due = draftObj('due1', {
    createdAt: now - 7200000, publishState: 'scheduled', scheduledAt: now - 1000,
    meta: {
      studio: 'Brazzers', title: 'Due Film', stars: ['A'], date: '2026-12-18',
      coverUrl: 'https://img.example.com/c.jpg', coverFileId: '', watermark: false,
      newRelease: true, spoiler: true, missing: [],
    },
  });
  await store.put(draftKey('due1'), JSON.stringify(due), { expirationTtl: 7 * 86400 });
  // live ops cover-gate: runner verdict for this cover
  const h = [...new Uint8Array(await crypto.subtle.digest('SHA-256',
    new TextEncoder().encode('https://img.example.com/c.jpg')))]
    .slice(0, 16).map((n) => n.toString(16).padStart(2, '0')).join('');
  await store.put('ops:cover:' + h, '"checked"');
  await store.put('queue:index', indexOf([due]));
  const calls = []; const restore = mockFetch(calls);
  try {
    const out = await driveQueue(env, now);
    assert.ok(out && !out.skipped, JSON.stringify(out));
    const photo = calls.find((c) => c.url.endsWith('/sendPhoto')
      && String(c.body.chat_id) === '-1005947719477');
    assert.ok(photo, 'published to channel');
    assert.equal(photo.body.has_spoiler, true);
    const after = JSON.parse(await store.get(draftKey('due1')));
    assert.equal(after.status, 'published');
  } finally { restore(); }
});

test('d1 budget: idle cron + one film query counts stay tiny', async () => {
  const now = Date.now();
  const kv = mockLegacyKv({}, { blocked: true });
  const env = mockEnv({ kv, fallbackAt: now + 3600e3 });
  const store = storageFor(env);
  const d = draftObj('b1', { createdAt: now - 60000 });
  await store.put(draftKey('b1'), JSON.stringify(d), { expirationTtl: 7 * 86400 });
  await store.put('queue:index', indexOf([d]));
  await store.put('brain:state', JSON.stringify({
    enabled: true, cap: 0, seeded: true, seen: [],
    lastDispatchAt: Date.UTC(2026, 11, 19, 10, 0), checkingSince: 0,
  }));
  const calls = []; const restore = mockFetch(calls);
  try {
    env.POSTBOT_DB._stats.queries = 0; env.POSTBOT_DB._stats.writes = 0;
    await driveJobs(env, Date.UTC(2026, 11, 19, 10, 1)); // idle minute, 1 queued film
    const idle = { ...env.POSTBOT_DB._stats };
    assert.ok(idle.queries <= 12, `idle cron queries=${idle.queries}`);
    assert.equal(idle.writes, 0, 'idle cron writes nothing');
    env.POSTBOT_DB._stats.queries = 0; env.POSTBOT_DB._stats.writes = 0;
    await handleUpdate(msg({ text: '/start' }), env, ORIGIN);
    await handleUpdate(cb('queue_list'), env, ORIGIN);
    const film = { ...env.POSTBOT_DB._stats };
    assert.ok(film.queries <= 20, `panel+queue queries=${film.queries}`);
    console.log(`budget: idle-cron=${JSON.stringify(idle)} panel+queue=${JSON.stringify(film)}`);
    assert.equal(KV_FALLBACK_AT, Date.UTC(2026, 11, 20, 0, 0, 0));
  } finally { restore(); }
});
