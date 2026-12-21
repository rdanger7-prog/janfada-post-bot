// Carter 2026-12-20: film size in caption, always integer MB
// (450MB / 1285MB, never GB), bilingual label, omitted when unknown.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCaption, formatFileSizeMB, sanitizeFileSize,
  handleInternalDraft, draftKey, hydrateDataLinks, publishQueuedDraft,
} from '../worker.js';

const MB = 1024 * 1024;
const base = {
  studio: 'Brazzers', series: 'BrazzersExxtra', title: 'Vacation Sex Is Best',
  date: '2026-12-19', stars: ['Abby Love'], newRelease: true, note: '',
  screenshots: 'https://example.com/s', teaser: 'https://example.com/t',
  qualityMode: 'single',
  downloads: [{ label: '', fileUrl: 'https://example.com/f', directUrl: 'https://example.com/d' }],
};

test('format: integer MB always, never GB, nearest, min 1MB', () => {
  assert.equal(formatFileSizeMB(450 * MB), '450MB');
  assert.equal(formatFileSizeMB(1285 * MB), '1285MB');
  assert.equal(formatFileSizeMB(450.4 * MB), '450MB');
  assert.equal(formatFileSizeMB(450.6 * MB), '451MB');
  assert.equal(formatFileSizeMB(1000), '1MB');
  assert.equal(formatFileSizeMB(0), '');
  assert.equal(formatFileSizeMB(-5), '');
  assert.equal(formatFileSizeMB('x'), '');
  assert.equal(formatFileSizeMB(undefined), '');
  assert.equal(sanitizeFileSize(450 * MB), 450 * MB);
  assert.equal(sanitizeFileSize(0), 0);
  assert.equal(sanitizeFileSize(99999999999), 0);
});

test('caption: size line after stars, before hashtags, code value', () => {
  const c = buildCaption({ ...base, fileSize: 450 * MB });
  assert.match(c, /📦 Size \| حجم:\n<code>450MB<\/code>/);
  assert.ok(c.indexOf('⭐ Porn Star') < c.indexOf('📦 Size'));
  assert.ok(c.indexOf('📦 Size') < c.indexOf('#Brazzers'));
  const big = buildCaption({ ...base, fileSize: 1285 * MB });
  assert.match(big, /<code>1285MB<\/code>/);
  assert.ok(!big.includes('GB'));
});

test('caption: unknown size omits line cleanly (manual post)', () => {
  for (const data of [base, { ...base, fileSize: 0 }, { ...base, fileSize: 'x' }]) {
    assert.ok(!buildCaption(data).includes('Size | حجم'));
  }
});

test('caption: multi-quality sizes per label; single download size fallback', () => {
  const multi = buildCaption({ ...base, downloads: [
    { label: '480p', fileUrl: 'https://e/f1', directUrl: 'https://e/d1', fileSize: 450 * MB },
    { label: '720p', fileUrl: 'https://e/f2', directUrl: 'https://e/d2', fileSize: 1285 * MB },
  ] });
  assert.match(multi, /📦 Size \| حجم \(480p\):\n<code>450MB<\/code>/);
  assert.match(multi, /📦 Size \| حجم \(720p\):\n<code>1285MB<\/code>/);
  const one = buildCaption({ ...base, downloads: [
    { label: '', fileUrl: 'https://e/f', directUrl: 'https://e/d', fileSize: 450 * MB },
  ] });
  assert.match(one, /📦 Size \| حجم:\n<code>450MB<\/code>/);
});

function mockEnv() {
  const store = new Map();
  return {
    BOT_TOKEN: 'test-token', ADMIN_IDS: '1972699756',
    CHANNEL_ID: '-1005947719477', GH_REPO: 'rdanger7-prog/janfada-post-bot',
    GH_TOKEN: 'gh', RUNNER_KEY: 'rk', AUTO_KEY: 'autokey',
    WORKER_URL: 'https://janfada-post-bot.r-danger7.workers.dev',
    POSTBOT_KV: {
      get: async (k) => store.get(k) ?? (k.startsWith('ops:cover:') ? '"checked"' : null), // live ops cover-gate: runner verdict
      put: async (k, v) => store.set(k, v),
      delete: async (k) => store.delete(k),
      list: async ({ prefix }) => ({
        keys: [...store.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })),
        list_complete: true,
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
    return { status: 200, text: async () => '', json: async () => ({ ok: true, result: { message_id: 777 } }) };
  };
  return () => { globalThis.fetch = realFetch; };
}
const links = {
  screenshot: 'https://t.me/b?start=f1', teaser: 'https://t.me/b?start=f2',
  video: 'https://t.me/b?start=f3', direct: 'https://t.me/b?start=d1',
};
const post = (env, body) => handleInternalDraft(new Request('https://x/internal/draft', {
  method: 'POST', headers: { 'x-auto-key': 'autokey', 'content-type': 'application/json' },
  body: JSON.stringify(body),
}), env);

test('draft: file_size stored, dedupe fills once and never overwrites', async () => {
  const env = mockEnv(); const calls = []; const restore = mockFetch(calls);
  try {
    await post(env, { job_id: 'sz1', links, title: 'T', file_size: 450 * MB });
    let draft = JSON.parse(env._store.get(draftKey('sz1')));
    assert.equal(draft.fileSize, 450 * MB);
    // dedupe re-POST with a different size must not overwrite
    await post(env, { job_id: 'sz1', links, title: 'T', file_size: 999 * MB });
    draft = JSON.parse(env._store.get(draftKey('sz1')));
    assert.equal(draft.fileSize, 450 * MB);
    // draft created without size, late size fills it (old-record rescue)
    await post(env, { job_id: 'sz2', links, title: 'T2' });
    draft = JSON.parse(env._store.get(draftKey('sz2')));
    assert.equal(draft.fileSize, 0);
    await post(env, { job_id: 'sz2', links, title: 'T2', file_size: 1285 * MB });
    draft = JSON.parse(env._store.get(draftKey('sz2')));
    assert.equal(draft.fileSize, 1285 * MB);
    // hydrate overlays authoritative size onto stale session data
    const data = hydrateDataLinks({ ...base, fileSize: 0 }, draft);
    assert.equal(data.fileSize, 1285 * MB);
    assert.match(buildCaption(data), /<code>1285MB<\/code>/);
  } finally { restore(); }
});

test('publish: queued draft caption carries size line (stale caption rebuilt)', async () => {
  const env = mockEnv(); const calls = []; const restore = mockFetch(calls);
  try {
    const draft = {
      jobId: 'szpub', status: 'pending', publishState: 'scheduled',
      links, fileSize: 450 * MB, meta: null, waitingMagnet: false,
      publishData: {
        data: { ...base, watermark: false, coverFileId: '', coverUrl: '' },
        caption: buildCaption(base), // stored before size existed
        spoiler: false, photoId: '',
      },
      createdAt: Date.now(),
    };
    env._store.set(draftKey('szpub'), JSON.stringify(draft));
    const out = await publishQueuedDraft(env, draft);
    assert.ok(!out.skipped && !out.waiting, JSON.stringify(out));
    const sent = calls.find((c) => c.url.endsWith('/sendMessage'));
    assert.ok(sent, 'channel message sent');
    assert.match(sent.body.text, /📦 Size \| حجم:\n<code>450MB<\/code>/);
  } finally { restore(); }
});
