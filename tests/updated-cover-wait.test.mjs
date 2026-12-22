// Reza live 2026-12-23: (1) NaughtyBlog UPDATED marker polluted
// stars/label/filename (SexMex Estela Osorio); (2) NB preview flashed
// the low-quality thumb, then swapped to the HQ Pixhost JPG. Fix:
// strip leading UPDATED/UPDATE markers in extraction + stored meta,
// and present the preview once after a bounded in-place HQ wait.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  handleUpdate, draftKey, parseNaughtyBlogPage, stripUpdatedMarker,
  cleanMetaFields, sanitizeMetadata, filmFilename, coverSourceKey,
  magnetItemLabel,
} from '../worker.js';

test('stripUpdatedMarker: leading variants stripped, legit kept', () => {
  for (const [input, want] of [
    ['UPDATED Estela Osorio', 'Estela Osorio'],
    ['UPDATED - Estela Osorio', 'Estela Osorio'],
    ['Updated: Estela Osorio', 'Estela Osorio'],
    ['[UPDATED] Estela Osorio', 'Estela Osorio'],
    ['(updated) Estela Osorio', 'Estela Osorio'],
    ['UPDATE - Some Title', 'Some Title'],
    ['UPDATE: Some Title', 'Some Title'],
    ['UPDATED UPDATED Estela Osorio', 'Estela Osorio'],
    ['Estela Osorio', 'Estela Osorio'],
    ['My Updated Life', 'My Updated Life'],
    ['Update Your Profile', 'Update Your Profile'],
    ['UPDATED', 'UPDATED'],
    ['', ''],
  ]) assert.equal(stripUpdatedMarker(input), want, input);
});

const ESTELA_HTML = `<!doctype html><html><head>
<meta property="og:title" content="UPDATED Sex Mex - Estela Osorio - Hiring A Milf For Christmas">
</head><body><article>
<h1>UPDATED Sex Mex - Estela Osorio</h1>
<a href="https://pixhost.cc/show/8074/831378122_126769-1x.webp"><img src="https://t3.pixhost.cc/thumbs/8074/831378122_126769-1x.webp"></a>
<strong>UPDATED Estela Osorio - Hiring A Milf For Christmas</strong>
Released: December 21, 2026
Site: Sex Mex
Cast: Estela Osorio
</article></body></html>`;

test('extraction: UPDATED under-cover line -> clean stars/title/filename', () => {
  const m = parseNaughtyBlogPage(ESTELA_HTML,
    'https://www.naughtyblog.st/sex-mex-estela-osorio-19/');
  assert.deepEqual(m.stars, ['Estela Osorio']);
  assert.equal(m.title, 'Hiring A Milf For Christmas');
  assert.equal(m.underCoverLine, 'Estela Osorio - Hiring A Milf For Christmas');
  assert.equal(m.filename,
    '@Janfadaxxx Estela Osorio - Hiring A Milf For Christmas.mp4');
  assert.equal(m.studio, 'SexMex');
});

test('extraction: UPDATED in jina markdown + mid-title Updated kept', () => {
  const md = [
    'Title: UPDATED FakeHub - A One - My Updated Life',
    '# UPDATED FakeHub - A One',
    '![A One](https://t3.pixhost.cc/thumbs/1/x.webp)',
    '**UPDATED A One - My Updated Life**',
    'Released: December 22, 2026',
    'Site: FakeHub',
    'Cast: A One',
  ].join('\n');
  const m = parseNaughtyBlogPage(md, 'https://www.naughtyblog.st/fakehub-a-one/');
  assert.deepEqual(m.stars, ['A One']);
  assert.equal(m.title, 'My Updated Life');
  assert.equal(m.filename, '@Janfadaxxx A One - My Updated Life.mp4');
});

test('stored meta repair: cleanMetaFields + sanitizeMetadata + label', () => {
  const polluted = {
    studio: 'SexMex', series: '', title: 'Hiring A Milf For Christmas',
    stars: ['UPDATED Estela Osorio'], date: '2026-12-21',
    coverUrl: 'https://t3.pixhost.cc/thumbs/8074/x.webp',
    underCoverLine: 'UPDATED Estela Osorio - Hiring A Milf For Christmas',
    filename: '@Janfadaxxx UPDATED Estela Osorio - Hiring A Milf For Christmas.mp4',
  };
  const clean = cleanMetaFields(polluted);
  assert.deepEqual(clean.stars, ['Estela Osorio']);
  assert.equal(clean.underCoverLine,
    'Estela Osorio - Hiring A Milf For Christmas');
  assert.equal(clean.filename,
    '@Janfadaxxx Estela Osorio - Hiring A Milf For Christmas.mp4');
  assert.equal(clean.coverUrl, polluted.coverUrl, 'cover untouched');
  const s = sanitizeMetadata(polluted);
  assert.deepEqual(s.stars, ['Estela Osorio']);
  assert.ok(!/UPDATED/.test(s.filename));
  assert.equal(magnetItemLabel({ meta: polluted }), 'SexMex • Estela Osorio');
  assert.equal(filmFilename(['UPDATED A One'], 'T', ''),
    '@Janfadaxxx A One - T.mp4');
});

// ---- cover wait harness (same mock shape as in-place-ui tests) ----
function mockEnv(over = {}) {
  const store = new Map();
  return {
    BOT_TOKEN: 'tok', ADMIN_IDS: '1972699756', CHANNEL_ID: '-1005947719477',
    GH_REPO: 'rdanger7-prog/janfada-post-bot', GH_TOKEN: 'gh',
    RUNNER_KEY: 'runnerkey', AUTO_KEY: 'autokey',
    WORKER_URL: 'https://janfada-post-bot.r-danger7.workers.dev',
    COVER_WAIT_MS: '5000', COVER_WAIT_POLL_MS: '40',
    ...over,
    POSTBOT_KV: {
      get: async (k) => store.get(k) ?? (k.startsWith('ops:cover:') ? '"checked"' : null),
      put: async (k, v) => store.set(k, v),
      delete: async (k) => store.delete(k),
      list: async ({ prefix }) => ({
        keys: [...store.keys()].filter((k) => k.startsWith(prefix))
          .map((name) => ({ name })), list_complete: true,
      }),
    },
    _store: store,
  };
}
function mockFetch(calls) {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : {};
    calls.push({ url: String(url), body });
    if (String(url).includes('api.github.com')) {
      return { status: 204, text: async () => '', json: async () => ({}) };
    }
    return { status: 200, text: async () => '',
      json: async () => ({ ok: true, result: { message_id: 777,
        photo: [{ file_id: 'ph1' }] } }) };
  };
  return () => { globalThis.fetch = realFetch; };
}
const U = 1972699756, CHAT = 555;
const ORIGIN = 'https://janfada-post-bot.r-danger7.workers.dev';
const cb = (data) => ({
  callback_query: { id: '1', from: { id: U }, data,
    message: { chat: { id: CHAT }, message_id: 9 } },
});
const THUMB = 'https://t3.pixhost.cc/thumbs/8074/831378122_126769-1x.webp';
const SHOW = 'https://pixhost.cc/show/8074/831378122_126769-1x.webp';
function seedWaiting(env, over = {}) {
  const meta = {
    studio: 'SexMex', series: '', title: 'Hiring A Milf For Christmas',
    stars: ['Estela Osorio'], date: '2026-12-21', coverUrl: THUMB,
    coverPixhostUrl: SHOW, coverFileId: '', newRelease: true,
    spoiler: false, watermark: true, wmPos: 'tl', note: '', missing: [],
    underCoverLine: 'Estela Osorio - Hiring A Milf For Christmas',
    filename: '@Janfadaxxx Estela Osorio - Hiring A Milf For Christmas.mp4',
  };
  const draft = {
    jobId: 'nbtest1',
    links: { screenshot: '', teaser: '', video: '', direct: '' },
    title: meta.title, label: '', filmKey: 'fkestela',
    nbUrl: 'https://www.naughtyblog.st/sex-mex-estela-osorio-19/',
    brainCompany: '', brainSub: '', manualNb: true, meta,
    metaStatus: 'ok', metaError: '', attachCandidates: [],
    waitingMagnet: true, publishState: '', scheduledAt: null,
    publishError: '', publishData: null, status: 'waiting_magnet',
    notified: true, claimedBy: null, createdAt: Date.now() - 60000,
    coverProcessing: {
      id: 'job1', status: 'processing',
      coverKey: coverSourceKey({ coverUrl: THUMB, coverPixhostUrl: SHOW, wmPos: 'tl' }),
      startedAt: Date.now(), lastDispatchAt: Date.now(), attempts: 1,
      error: '', notifiedAt: null,
    },
    ...over,
  };
  env._store.set(draftKey(draft.jobId), JSON.stringify(draft));
  env._store.set('queue:index', JSON.stringify({ entries: [
    { id: draft.jobId, status: draft.status, createdAt: draft.createdAt,
      filmKey: draft.filmKey }] }));
  return draft;
}
const photos = (calls) => calls.filter((c) => c.url.endsWith('/sendPhoto'));
const waitEdits = (calls) => calls.filter((c) =>
  /\/editMessageText/.test(c.url) && /آماده‌سازی کاور باکیفیت/.test(c.body.text || ''));

test('cover wait: HQ lands -> waiting in place, ONE preview with HQ', async () => {
  const env = mockEnv(); const calls = []; const restore = mockFetch(calls);
  try {
    const draft = seedWaiting(env);
    setTimeout(() => {
      const d = JSON.parse(env._store.get(draftKey(draft.jobId)));
      d.coverPhotoId = 'HQFILE';
      d.coverPhotoKey = d.coverProcessing.coverKey;
      d.coverProcessing = { ...d.coverProcessing, status: 'ready' };
      d.coverDiag = 'Pixhost: کاور کامل 960x544 (WEBP) گرفته و JPG شد؛ گیت +۱۸ رد شد';
      env._store.set(draftKey(draft.jobId), JSON.stringify(d));
    }, 150);
    await handleUpdate(cb('queue_open:nbtest1'), env, ORIGIN);
    assert.equal(waitEdits(calls).length, 1, 'waiting state edited in place');
    assert.equal(waitEdits(calls)[0].body.message_id, 9, 'same message');
    assert.equal(photos(calls).length, 1, 'exactly one preview photo');
    assert.equal(photos(calls)[0].body.photo, 'HQFILE', 'HQ cover, not thumb');
    assert.ok(!photos(calls).some((c) => c.body.photo === THUMB),
      'thumb never flashed');
  } finally { restore(); }
});

test('cover wait: HQ fails -> one preview with thumb + diagnostic', async () => {
  const env = mockEnv(); const calls = []; const restore = mockFetch(calls);
  try {
    const draft = seedWaiting(env);
    setTimeout(() => {
      const d = JSON.parse(env._store.get(draftKey(draft.jobId)));
      d.coverProcessing = { ...d.coverProcessing, status: 'failed',
        error: 'Pixhost ناموفق (fetch)؛ کاور قبلی استفاده شد' };
      env._store.set(draftKey(draft.jobId), JSON.stringify(d));
    }, 150);
    await handleUpdate(cb('queue_open:nbtest1'), env, ORIGIN);
    assert.equal(waitEdits(calls).length, 1);
    assert.equal(photos(calls).length, 1, 'posting never blocked');
    assert.equal(photos(calls)[0].body.photo, THUMB, 'previous cover');
    assert.match(photos(calls)[0].body.caption, /کاور باکیفیت آماده نشد/);
  } finally { restore(); }
});

test('cover wait: timeout -> thumb + diagnostic, bounded', async () => {
  const env = mockEnv({ COVER_WAIT_MS: '250' });
  const calls = []; const restore = mockFetch(calls);
  try {
    seedWaiting(env);
    const t0 = Date.now();
    await handleUpdate(cb('queue_open:nbtest1'), env, ORIGIN);
    assert.ok(Date.now() - t0 < 3000, 'bounded wait');
    assert.equal(photos(calls).length, 1);
    assert.equal(photos(calls)[0].body.photo, THUMB);
    assert.match(photos(calls)[0].body.caption, /دیر رسید/);
  } finally { restore(); }
});

test('cover wait: manual cover replace during wait wins, no clobber', async () => {
  const env = mockEnv(); const calls = []; const restore = mockFetch(calls);
  try {
    seedWaiting(env);
    setTimeout(() => {
      const sess = JSON.parse(env._store.get(`sess:${U}`));
      sess.data.coverFileId = 'MANUAL1';
      sess.data.coverUrl = '';
      sess.data.title = 'Edited By Reza';
      env._store.set(`sess:${U}`, JSON.stringify(sess));
    }, 150);
    await handleUpdate(cb('queue_open:nbtest1'), env, ORIGIN);
    assert.equal(photos(calls).length, 0,
      'wait aborted; newer manual-cover screen owns the chat');
    const sess = JSON.parse(env._store.get(`sess:${U}`));
    assert.equal(sess.data.coverFileId, 'MANUAL1');
    assert.equal(sess.data.title, 'Edited By Reza', 'edits preserved');
  } finally { restore(); }
});
