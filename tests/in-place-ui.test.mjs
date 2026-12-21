// Carter 2026-12-20: «حالت انیمیشنی» — callback screens edit the
// tapped message in place instead of sending a new message per tap
// (7 delete ticks = 7 messages). Plus manual «ساخت پست از ناتی‌بلاگ»
// add straight into the waiting-magnet queue with dedupe.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handleUpdate, draftKey, filmKeyFromNbUrl } from '../worker.js';

function mockEnv() {
  const store = new Map();
  return {
    BOT_TOKEN: 'tok', ADMIN_IDS: '1972699756', CHANNEL_ID: '-1005947719477',
    GH_REPO: 'rdanger7-prog/janfada-post-bot', GH_TOKEN: 'gh',
    RUNNER_KEY: 'runnerkey', AUTO_KEY: 'autokey',
    WORKER_URL: 'https://janfada-post-bot.r-danger7.workers.dev',
    POSTBOT_KV: {
      get: async (k) => store.get(k) ?? (k.startsWith('ops:cover:') ? '"checked"' : null), // live ops cover-gate: runner verdict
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
// opts.editError: description returned for edit* calls.
function mockFetch(calls, opts = {}) {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : {};
    calls.push({ url: String(url), body });
    if (String(url).includes('api.github.com')) {
      return { status: 204, text: async () => '', json: async () => ({}) };
    }
    if (opts.editError && /\/editMessage/.test(String(url))) {
      return { status: 400, text: async () => '',
        json: async () => ({ ok: false, description: opts.editError }) };
    }
    return { status: 200, text: async () => '',
      json: async () => ({ ok: true, result: { message_id: 777,
        photo: [{ file_id: 'ph1' }] } }) };
  };
  return () => { globalThis.fetch = realFetch; };
}
const U = 1972699756, CHAT = 555;
const ORIGIN = 'https://janfada-post-bot.r-danger7.workers.dev';
const msg = (extra) => ({ message: { from: { id: U }, chat: { id: CHAT }, ...extra } });
const cb = (data, photo = false) => ({
  callback_query: { id: '1', from: { id: U }, data,
    message: { chat: { id: CHAT }, message_id: 9,
      ...(photo ? { photo: [{ file_id: 'cov1' }] } : {}) } },
});
const sends = (calls) => calls.filter((c) => c.url.endsWith('/sendMessage'));
const edits = (calls) => calls.filter((c) => /\/editMessage/.test(c.url));
const lastKb = (calls) => calls.filter((c) => c.body.reply_markup)
  .at(-1).body.reply_markup.inline_keyboard.flat();

const EMPTY = { screenshot: '', teaser: '', video: '', direct: '' };
const LINKS = {
  screenshot: 'https://t.me/Janfadaxxxbot?start=s1',
  teaser: 'https://t.me/Janfadaxxxbot?start=t1',
  video: 'https://t.me/Janfadaxxxbot?start=v1',
  direct: 'https://t.me/Janfadaxxxbot?start=d1',
};
function seed(env, over = {}) {
  const draft = {
    jobId: over.jobId || 'brain1', links: { ...EMPTY },
    title: 'Vacation Sex Is Best', label: '', filmKey: over.filmKey || 'fk1',
    nbUrl: over.nbUrl || 'https://www.naughtyblog.st/brazzers-exxtra-abby-love-vacation/',
    brainCompany: 'Brazzers', brainSub: 'Brazzers Exxtra',
    meta: {
      studio: 'Brazzers', series: 'BrazzersExxtra', title: 'Vacation Sex Is Best',
      stars: ['Abby Love'], date: '2026-12-19', coverUrl: '', coverFileId: '',
      newRelease: true, spoiler: false, watermark: false, wmPos: 'tl',
      note: '', missing: [], filename: '@Janfadaxxx Abby Love - Vacation Sex Is Best.mp4',
    },
    metaStatus: 'ok', metaError: '', attachCandidates: [],
    waitingMagnet: true, publishState: '', scheduledAt: null,
    publishError: '', publishData: null, status: 'waiting_magnet',
    notified: true, claimedBy: null, createdAt: Date.now() - 60000,
    ...over,
  };
  env._store.set(draftKey(draft.jobId), JSON.stringify(draft));
  const idx = JSON.parse(env._store.get('queue:index') || '{"entries":[]}');
  idx.entries = [...idx.entries.filter((e) => e.id !== draft.jobId),
    { id: draft.jobId, status: draft.status, createdAt: draft.createdAt,
      filmKey: draft.filmKey }];
  env._store.set('queue:index', JSON.stringify(idx));
  return draft;
}

test('in-place: delete-select ticks edit same message, zero new messages', async () => {
  const env = mockEnv(); const calls = []; const restore = mockFetch(calls);
  try {
    seed(env); seed(env, { jobId: 'brain2', filmKey: 'fk2' });
    seed(env, { jobId: 'brain3', filmKey: 'fk3' });
    await handleUpdate(cb('magnet_select'), env, ORIGIN);
    await handleUpdate(cb('magnet_toggle:brain1'), env, ORIGIN);
    await handleUpdate(cb('magnet_toggle:brain2'), env, ORIGIN);
    await handleUpdate(cb('magnet_toggle:brain3'), env, ORIGIN);
    assert.equal(sends(calls).length, 0, 'no new message per tick');
    assert.ok(edits(calls).length >= 4, 'select + 3 ticks all edits');
    assert.ok(edits(calls).every((c) => c.body.message_id === 9),
      'same message animates');
    assert.ok(lastKb(calls).some((b) => /حذف انتخاب‌شده‌ها \(3\)/.test(b.text)),
      'count updated in same message');
    await handleUpdate(cb('magnet_delete_ask'), env, ORIGIN);
    await handleUpdate(cb('magnet_delete_confirm'), env, ORIGIN);
    assert.equal(sends(calls).length, 0, 'confirm/result also in place');
    assert.equal(env._store.get(draftKey('brain1')), undefined);
  } finally { restore(); }
});

test('in-place: queue/panel/settings navigation edits only', async () => {
  const env = mockEnv(); const calls = []; const restore = mockFetch(calls);
  try {
    seed(env, { waitingMagnet: false, status: 'pending', links: { ...LINKS } });
    for (const data of ['queue_list', 'queue_settings', 'queue_pause',
      'queue_pause', 'queue_list', 'magnet_list', 'panel']) {
      await handleUpdate(cb(data), env, ORIGIN);
    }
    assert.equal(sends(calls).length, 0, `no spam: ${JSON.stringify(sends(calls))}`);
    assert.ok(edits(calls).length >= 7);
    assert.ok(calls.some((c) => c.url.endsWith('/answerCallbackQuery')),
      'taps answered');
  } finally { restore(); }
});

test('in-place: brain panel, companies, company toggle edit only', async () => {
  const env = mockEnv(); const calls = []; const restore = mockFetch(calls);
  try {
    await handleUpdate(cb('brain_menu'), env, ORIGIN);
    await handleUpdate(cb('brain_toggle'), env, ORIGIN);
    await handleUpdate(cb('brain_toggle'), env, ORIGIN);
    await handleUpdate(cb('brain_companies'), env, ORIGIN);
    await handleUpdate(cb('brain_company:0'), env, ORIGIN);
    await handleUpdate(cb('brain_company_toggle:0'), env, ORIGIN);
    await handleUpdate(cb('brain_company_toggle:0'), env, ORIGIN);
    assert.equal(sends(calls).length, 0, 'brain screens in place');
    assert.ok(edits(calls).length >= 7);
  } finally { restore(); }
});

test('in-place: preview toggles (new/spoiler/watermark) edit photo message', async () => {
  const env = mockEnv(); const calls = []; const restore = mockFetch(calls);
  try {
    seed(env, { waitingMagnet: false, status: 'pending', links: { ...LINKS },
      meta: { studio: 'Brazzers', series: 'BrazzersExxtra',
        title: 'Vacation Sex Is Best', stars: ['Abby Love'],
        date: '2026-12-19', coverUrl: 'https://img.example/c.jpg',
        coverFileId: '', newRelease: true, spoiler: false,
        watermark: true, wmPos: 'tl', note: '', missing: [],
        filename: '@Janfadaxxx Abby Love - Vacation Sex Is Best.mp4' } });
    await handleUpdate(cb('queue_open:brain1'), env, ORIGIN);
    const afterOpen = calls.length;
    // preview is a photo now (message 777 in mock); toggles tap it
    const cbPhoto = (data) => ({
      callback_query: { id: '1', from: { id: U }, data,
        message: { chat: { id: CHAT }, message_id: 777,
          photo: [{ file_id: 'ph1' }] } },
    });
    await handleUpdate(cbPhoto('edit_new'), env, ORIGIN);
    await handleUpdate(cbPhoto('edit_spoiler'), env, ORIGIN);
    await handleUpdate(cbPhoto('edit_watermark'), env, ORIGIN); // off = instant
    const after = calls.slice(afterOpen);
    assert.equal(sends(after).length, 0, 'toggles send nothing new');
    assert.equal(after.filter((c) => c.url.endsWith('/sendPhoto')).length, 0,
      'no new photo message');
    assert.ok(edits(after).length >= 3, 'caption/media edits in place');
  } finally { restore(); }
});

test('in-place: identical edit (not modified) swallowed, no fallback spam', async () => {
  const env = mockEnv(); const calls = [];
  const restore = mockFetch(calls,
    { editError: 'Bad Request: message is not modified' });
  try {
    seed(env);
    await handleUpdate(cb('magnet_list'), env, ORIGIN);
    assert.equal(sends(calls).length, 0, 'identical edit = silence');
  } finally { restore(); }
});

test('in-place: edit failure falls back to exactly one fresh message', async () => {
  const env = mockEnv(); const calls = [];
  const restore = mockFetch(calls,
    { editError: 'Bad Request: message to edit not found' });
  try {
    seed(env);
    await handleUpdate(cb('magnet_list'), env, ORIGIN);
    assert.equal(sends(calls).length, 1, 'one fallback message only');
  } finally { restore(); }
});

test('nb_add: panel button, link -> waiting-magnet draft + extraction dispatched', async () => {
  const env = mockEnv(); const calls = []; const restore = mockFetch(calls);
  try {
    await handleUpdate(msg({ text: '/start' }), env, ORIGIN);
    assert.ok(lastKb(calls).some((b) => b.callback_data === 'nb_add'
      && /ساخت پست از ناتی‌بلاگ/.test(b.text)), 'panel button exists');
    const before = calls.length;
    await handleUpdate(cb('nb_add'), env, ORIGIN);
    assert.equal(sends(calls.slice(before)).length, 0, 'prompt edits in place');
    const url = 'https://www.naughtyblog.st/fake-college-katy-rose-daruma-rai/';
    await handleUpdate(msg({ text: url }), env, ORIGIN);
    const filmKey = await filmKeyFromNbUrl(url);
    const draft = JSON.parse(env._store.get(draftKey('nb' + filmKey)));
    assert.equal(draft.waitingMagnet, true);
    assert.equal(draft.status, 'waiting_magnet');
    assert.equal(draft.manualNb, true);
    assert.ok(calls.some((c) => c.body.client_payload?.kind === 'nb_extract'),
      'existing runner extraction dispatched');
    const idx = JSON.parse(env._store.get('queue:index'));
    assert.ok(idx.entries.some((e) => e.id === 'nb' + filmKey),
      'in magnet queue index');
  } finally { restore(); }
});

test('nb_add: duplicate (already waiting) told in Persian, no second draft', async () => {
  const env = mockEnv(); const calls = []; const restore = mockFetch(calls);
  try {
    const url = 'https://www.naughtyblog.st/fake-college-katy-rose-daruma-rai/';
    const filmKey = await filmKeyFromNbUrl(url);
    seed(env, { jobId: 'nb' + filmKey, filmKey, nbUrl: url });
    await handleUpdate(cb('nb_add'), env, ORIGIN);
    await handleUpdate(msg({ text: url }), env, ORIGIN);
    const all = calls.map((c) => c.body.text || '').join('\n');
    assert.match(all, /تکراریه/);
    assert.match(all, /صف انتظار مگنت/);
    assert.ok(!calls.some((c) => c.body.client_payload?.kind === 'nb_extract'),
      'no extraction for duplicate');
    const idx = JSON.parse(env._store.get('queue:index'));
    assert.equal(idx.entries.filter((e) => e.filmKey === filmKey).length, 1);
  } finally { restore(); }
});
