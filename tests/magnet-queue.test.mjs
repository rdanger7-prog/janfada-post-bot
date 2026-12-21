// Carter live-test bugs 2026-12-20 (Phase 4 brain):
// 1 separate waiting-magnet queue + panel button, publish queue clean
// 2 «دادن مگنت» must not re-send the start panel (one prompt only)
// 3 label = sub-series • star(s), studio fallback
// 4 multi-select delete + dismissed tombstone (no re-add on scan)
// 5 scan-complete notification with added count
// 6 «ثبت» with 4 links on a brain item -> publish choice (stale
//   publishData snapshot must not hide merged links)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  handleUpdate, handleRunnerDone, draftKey, magnetItemLabel,
  hydrateDataLinks, panelKeyboard,
} from '../worker.js';

function mockEnv() {
  const store = new Map();
  return {
    BOT_TOKEN: 'test-token',
    ADMIN_IDS: '1972699756',
    CHANNEL_ID: '-1005947719477',
    GH_REPO: 'rdanger7-prog/janfada-post-bot',
    GH_TOKEN: 'gh-test',
    RUNNER_KEY: 'runnerkey',
    AUTO_KEY: 'autokey',
    WORKER_URL: 'https://janfada-post-bot.r-danger7.workers.dev',
    POSTBOT_KV: {
      get: async (k) => store.get(k) ?? (k.startsWith('ops:cover:') ? '"checked"' : null), // live ops cover-gate: runner verdict
      put: async (k, v) => store.set(k, v),
      delete: async (k) => store.delete(k),
      list: async ({ prefix }) => ({
        keys: [...store.keys()].filter((k) => k.startsWith(prefix))
          .map((name) => ({ name })),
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
const U = 1972699756, CHAT = 555;
const ORIGIN = 'https://janfada-post-bot.r-danger7.workers.dev';
const msg = (extra) => ({ message: { from: { id: U }, chat: { id: CHAT }, ...extra } });
const cb = (data) => ({
  callback_query: { id: '1', from: { id: U }, data, message: { chat: { id: CHAT }, message_id: 9 } },
});
// In-place UI: callback screens arrive as edits, not new messages.
const texts = (calls) => calls
  .filter((c) => /\/(sendMessage|editMessageText|editMessageCaption|sendPhoto|editMessageMedia)$/.test(c.url))
  .map((c) => c.body.text || c.body.caption || c.body.media?.caption || '');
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
    jobId: over.jobId || 'brain1', links: { ...EMPTY }, title: 'Vacation Sex Is Best',
    label: '', filmKey: over.filmKey || 'fk1',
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
    { id: draft.jobId, status: draft.status, createdAt: draft.createdAt, filmKey: draft.filmKey }];
  env._store.set('queue:index', JSON.stringify(idx));
  return draft;
}

test('bug3 label: sub-series • stars, studio fallback, multi-star join', () => {
  assert.equal(magnetItemLabel(seed(mockEnv())), 'Brazzers Exxtra • Abby Love');
  assert.equal(magnetItemLabel({
    brainSub: '', meta: { studio: 'EvilAngel', series: '', stars: ['Sadie Summers'] },
  }), 'EvilAngel • Sadie Summers');
  assert.equal(magnetItemLabel({
    brainSub: 'ZZ Series',
    meta: { stars: ['Anissa Kate', 'Blake Blossom'] },
  }), 'ZZ Series • Anissa Kate & Blake Blossom');
  assert.match(magnetItemLabel({
    brainSub: 'ZZ Series', meta: { stars: ['A', 'B', 'C', 'D'] },
  }), /ZZ Series • A, B & 2 نفر دیگه/);
});

test('bug6 hydrate: draft.links overlay stale publishData snapshot', () => {
  const stale = {
    studio: 'Brazzers', title: 'Vacation Sex Is Best', stars: ['Abby Love'],
    screenshots: '', teaser: '', downloads: [],
  };
  const out = hydrateDataLinks(stale, { links: LINKS, label: '' });
  assert.equal(out.screenshots, LINKS.screenshot);
  assert.equal(out.teaser, LINKS.teaser);
  assert.equal(out.downloads[0].fileUrl, LINKS.video);
  assert.equal(out.downloads[0].directUrl, LINKS.direct);
});

test('bug1+2: panel magnet button, separate list, magnet prompt = one message no panel', async () => {
  const env = mockEnv(); const calls = []; const restore = mockFetch(calls);
  try {
    seed(env);
    seed(env, { jobId: 'brain2', filmKey: 'fk2', brainSub: 'ZZ Series',
      nbUrl: 'https://www.naughtyblog.st/zz-series-x/',
      meta: { studio: 'Brazzers', series: 'ZZSeries', title: 'Gameshow',
        stars: ['Anissa Kate'], date: '2026-12-19', coverUrl: '', missing: [] } });
    // ready item in publish queue
    seed(env, { jobId: 'ready1', filmKey: 'fk3', waitingMagnet: false,
      status: 'pending', links: { ...LINKS }, brainSub: '' });
    await handleUpdate(msg({ text: '/start' }), env, ORIGIN);
    assert.ok(lastKb(calls).some((b) => b.text === '🧲 صف انتظار مگنت (2)'));
    assert.ok(lastKb(calls).some((b) => b.text === '🗓 صف انتشار (1)'));
    await handleUpdate(cb('queue_list'), env, ORIGIN);
    const pubBtns = lastKb(calls).filter((b) => b.callback_data.startsWith('queue_open:'));
    assert.deepEqual(pubBtns.map((b) => b.callback_data), ['queue_open:ready1']);
    await handleUpdate(cb('magnet_list'), env, ORIGIN);
    const magBtns = lastKb(calls).filter((b) => b.callback_data.startsWith('queue_open:'));
    assert.deepEqual(magBtns.map((b) => b.callback_data),
      ['queue_open:brain1', 'queue_open:brain2']);
    assert.match(magBtns[0].text, /Brazzers Exxtra • Abby Love/);
    assert.ok(!magBtns[0].text.includes('Vacation'), 'label is not film title');
    // bug2: tap دادن مگنت -> exactly one prompt, no start panel
    const before = calls.length;
    await handleUpdate(cb('brain_magnet:brain1'), env, ORIGIN);
    const sent = texts(calls.slice(before));
    assert.equal(sent.length, 1, `one prompt only, got: ${JSON.stringify(sent)}`);
    assert.match(sent[0], /مگنت این فیلم رو بفرست/);
    assert.ok(!sent.some((t) => t.includes('ربات پست‌ساز جانفدا')),
      'start panel not re-sent');
    const sess = JSON.parse(env._store.get(`sess:${U}`));
    assert.equal(sess.step, 'brain_magnet');
    assert.equal(sess.brainDraftJobId, 'brain1');
  } finally { restore(); }
});

test('bug4: bulk select delete + tombstone blocks brain re-add', async () => {
  const env = mockEnv(); const calls = []; const restore = mockFetch(calls);
  try {
    seed(env);
    seed(env, { jobId: 'brain2', filmKey: 'fk2',
      nbUrl: 'https://www.naughtyblog.st/zz-series-x/' });
    await handleUpdate(cb('magnet_select'), env, ORIGIN);
    await handleUpdate(cb('magnet_toggle:brain1'), env, ORIGIN);
    assert.ok(lastKb(calls).some((b) => /✅ Brazzers Exxtra/.test(b.text)));
    await handleUpdate(cb('magnet_delete_ask'), env, ORIGIN);
    assert.match(texts(calls).at(-1), /1 فیلم/);
    await handleUpdate(cb('magnet_delete_confirm'), env, ORIGIN);
    assert.equal(env._store.get(draftKey('brain1')), undefined, 'draft deleted');
    assert.ok(env._store.get(draftKey('brain2')), 'other item kept');
    const idx = JSON.parse(env._store.get('queue:index'));
    assert.ok(!idx.entries.some((e) => e.id === 'brain1'), 'index entry removed');
    const dis = JSON.parse(env._store.get('brain:dismissed'));
    assert.ok(dis.slugs.includes('brazzers-exxtra-abby-love-vacation'));
    assert.ok(dis.filmKeys.includes('fk1'));
    // next brain scan sees the same film again -> must not re-add
    env._store.set('brain:state', JSON.stringify({
      enabled: true, cap: 0, seeded: true, seen: [],
      lastDispatchAt: Date.now(), lastCheckAt: 0, lastFound: 0,
      lastError: '', checkingSince: Date.now(), checkId: 'chk1',
    }));
    const r = await handleRunnerDone(new Request('https://x/runner/done', {
      method: 'POST',
      headers: { 'x-runner-key': env.RUNNER_KEY, 'content-type': 'application/json' },
      body: JSON.stringify({
        kind: 'nb_brain', check_id: 'chk1',
        pages: [{ company: 'Brazzers', ok: true, entries: [{
          slug: 'brazzers-exxtra-abby-love-vacation',
          title: 'Brazzers Exxtra - Abby Love',
          headline: 'Abby Love - Vacation Sex Is Best',
          released: 'December 19, 2026',
        }] }],
      }),
    }), env);
    assert.equal(r.status, 200);
    assert.equal(env._store.get(draftKey('brain1')), undefined, 'not re-added');
    const drafts = [...env._store.keys()].filter((k) => k.startsWith('draft:'));
    assert.equal(drafts.length, 1, 'only brain2 remains');
  } finally { restore(); }
});

test('bug5: scan notification counts added films; zero = silent', async () => {
  const env = mockEnv(); const calls = []; const restore = mockFetch(calls);
  try {
    env._store.set('brain:state', JSON.stringify({
      enabled: true, cap: 0, seeded: true, seen: [],
      lastDispatchAt: Date.now(), lastCheckAt: 0, lastFound: 0,
      lastError: '', checkingSince: Date.now(), checkId: 'chk2',
    }));
    const done = (checkId, entries) => handleRunnerDone(
      new Request('https://x/runner/done', {
        method: 'POST',
        headers: { 'x-runner-key': env.RUNNER_KEY, 'content-type': 'application/json' },
        body: JSON.stringify({ kind: 'nb_brain', check_id: checkId,
          pages: [{ company: 'Brazzers', ok: true, entries }] }),
      }), env);
    await done('chk2', [
      { slug: 'zz-series-a-one-film', title: 'ZZ Series - A One',
        headline: 'A One - Film', released: 'December 19, 2026' },
      { slug: 'brazzers-exxtra-b-two-film', title: 'Brazzers Exxtra - B Two',
        headline: 'B Two - Film', released: 'December 19, 2026' },
    ]);
    const note = texts(calls).find((t) => t.includes('در انتظار مگنت اضافه شد'));
    assert.ok(note, 'notification sent');
    assert.match(note, /2 فیلم در انتظار مگنت اضافه شد/);
    assert.ok(lastKb(calls).some((b) => b.callback_data === 'magnet_list'));
    // zero new -> no notification spam
    const before = texts(calls).length;
    const st = JSON.parse(env._store.get('brain:state'));
    st.checkId = 'chk3'; st.checkingSince = Date.now();
    env._store.set('brain:state', JSON.stringify(st));
    await done('chk3', []);
    assert.ok(!texts(calls).slice(before)
      .some((t) => t.includes('اضافه شد')), 'zero found = no spam');
  } finally { restore(); }
});

test('bug6: ثبت on downloaded brain item with stale publishData -> publish choice', async () => {
  const env = mockEnv(); const calls = []; const restore = mockFetch(calls);
  try {
    // Abby-like record: 4 links merged, waitingMagnet false, but
    // publishData snapshot from watermark time has empty links.
    seed(env, {
      waitingMagnet: false, status: 'active', links: { ...LINKS },
      magnetGivenAt: Date.now() - 3600000,
      publishData: {
        data: {
          studio: 'Brazzers', series: 'BrazzersExxtra',
          title: 'Vacation Sex Is Best', stars: ['Abby Love'],
          date: '2026-12-19', coverUrl: '', coverFileId: '',
          screenshots: '', teaser: '', downloads: [],
          newRelease: true, spoiler: false, watermark: false, note: '',
        },
        caption: 'stale', spoiler: false, photoId: '',
      },
    });
    await handleUpdate(cb('queue_open:brain1'), env, ORIGIN);
    await handleUpdate(cb('edit_submit'), env, ORIGIN);
    const all = texts(calls).join('\n');
    assert.ok(!all.includes('اطلاعات فیلم ذخیره شد'),
      'old two-stage text must not appear');
    const kb = lastKb(calls);
    assert.ok(kb.some((b) => b.text === '🚀 همین حالا منتشر کن'),
      'publish-now offered');
    assert.ok(kb.some((b) => b.text === '🗓 بذار تو صف زمان‌بندی'),
      'schedule offered');
    // schedule path also sees authoritative links
    await handleUpdate(cb('queue_choice_schedule'), env, ORIGIN);
    const draft = JSON.parse(env._store.get(draftKey('brain1')));
    assert.equal(draft.publishState, 'scheduled');
    assert.equal(draft.publishData.data.screenshots, LINKS.screenshot);
    assert.equal(draft.publishData.data.downloads[0].directUrl, LINKS.direct);
  } finally { restore(); }
});

test('panel keyboard shape: magnet queue above publish queue', () => {
  const kb = panelKeyboard(4, true, 29).inline_keyboard.flat();
  assert.ok(kb.some((b) => b.text === '🧲 صف انتظار مگنت (29)'
    && b.callback_data === 'magnet_list'));
  assert.ok(kb.some((b) => b.text === '🗓 صف انتشار (4)'));
});
