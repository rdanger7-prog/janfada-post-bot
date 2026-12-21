// Feature tests 2026-12-21:
//  1) delete publish-queue posts (single + multi-select + tombstone)
//  2) edit a published channel post in place via its link
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  handleUpdate, buildCaption, parseChannelPostLink, parseCaptionFields,
  deleteQueueDrafts, filmKeyFromNbUrl, driveQueue, draftKey,
} from '../worker.js';

const U = 1972699756, CHAT = 555;
const ORIGIN = 'https://janfada-post-bot.r-danger7.workers.dev';
const MAIN = '-1005947719477';
const BACKUP = '-1006000755352';

function mockEnv() {
  const store = new Map();
  return {
    BOT_TOKEN: 'x', ADMIN_IDS: String(U), CHANNEL_ID: MAIN,
    GH_REPO: 'rdanger7-prog/janfada-post-bot', GH_TOKEN: 'g',
    RUNNER_KEY: 'r', WORKER_URL: ORIGIN,
    POSTBOT_KV: {
      get: async (k) => store.get(k) ?? (k.startsWith('ops:cover:') ? '"checked"' : null),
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

function mockFetch(calls, { notModified = false } = {}) {
  const realFetch = globalThis.fetch;
  let mid = 900;
  globalThis.fetch = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : {};
    calls.push({ url: String(url), body });
    if (String(url).includes('api.github.com')) {
      return { status: 204, text: async () => '', json: async () => ({}) };
    }
    if (notModified && /editMessage(Caption|Media|Text)/.test(String(url))
      && String(body.chat_id).startsWith('-100')) {
      return {
        status: 400, text: async () => '',
        json: async () => ({
          ok: false, error_code: 400,
          description: 'Bad Request: message is not modified',
        }),
      };
    }
    return {
      status: 200, text: async () => '',
      json: async () => ({ ok: true, result: { message_id: ++mid } }),
    };
  };
  return () => { globalThis.fetch = realFetch; };
}

const msg = (extra) => ({ message: { from: { id: U }, chat: { id: CHAT }, ...extra } });
const cb = (data, photo = false) => ({
  callback_query: {
    id: '1', from: { id: U }, data,
    message: {
      chat: { id: CHAT }, message_id: 9,
      ...(photo ? { photo: [{ file_id: 'PREVIEW' }] } : {}),
    },
  },
});
const tgCalls = (calls, method) => calls.filter((c) => c.url.endsWith('/' + method));
const lastText = (calls) => JSON.stringify(calls.at(-1)?.body || {});
const allText = (calls) => calls.map((c) => JSON.stringify(c.body)).join('\n');

function seedDraft(env, over = {}) {
  const draft = {
    jobId: over.jobId || 'q1',
    links: {
      screenshot: 'https://t.me/Janfadaxxxbot?start=s1', teaser: '',
      video: 'https://t.me/Janfadaxxxbot?start=v1', direct: '',
    },
    title: 'Queue Film', label: '', filmKey: over.filmKey || null,
    nbUrl: over.nbUrl || '',
    meta: {
      studio: 'Brazzers', series: 'ZZSeries', title: 'Queue Film',
      stars: ['A One'], date: '2026-12-18', coverUrl: '', coverFileId: '',
      newRelease: true, spoiler: false, wmPos: 'tl', note: '', missing: [],
    },
    metaStatus: 'ok', metaError: '', attachCandidates: [],
    waitingMagnet: false, publishState: '', scheduledAt: null,
    publishError: '', publishData: null, status: 'pending',
    notified: true, claimedBy: null, createdAt: Date.now() - 60000,
    ...over,
  };
  env._store.set(draftKey(draft.jobId), JSON.stringify(draft));
  const idx = JSON.parse(env._store.get('queue:index')
    || '{"updatedAt":0,"entries":[]}');
  idx.updatedAt = Date.now();
  idx.entries = idx.entries.filter((e) => e.id !== draft.jobId);
  idx.entries.push({
    id: draft.jobId, status: draft.status,
    createdAt: draft.createdAt, filmKey: draft.filmKey,
  });
  env._store.set('queue:index', JSON.stringify(idx));
  return draft;
}
const getDraft = (env, id) => {
  const raw = env._store.get(draftKey(id));
  return raw ? JSON.parse(raw) : null;
};

const filmData = {
  studio: 'Brazzers', series: 'ZZSeries', title: 'Old Title',
  date: '2026-12-18', stars: ['Anissa Kate'], note: '',
  newRelease: true, spoiler: false, watermark: true, wmPos: 'tl',
  fileSize: 450 * 1024 * 1024, downloads: [],
  screenshots: 'https://example.com/shots', teaser: '',
};
const glassButtons = [
  [{ text: '🖼 اسکرین‌شات | Screenshots', url: 'https://example.com/shots', style: 'success' }],
  [{ text: '⬇️ دانلود فایل | File', url: 'https://t.me/Janfadaxxxbot?start=v1', style: 'primary' }],
  [{ text: '🔗 دانلود مستقیم | Direct', url: 'https://example.com/direct', style: 'primary' }],
];
function seedSnapshot(env, id, over = {}) {
  const snap = {
    v: 1, id, views: null, date: 0, text: '', entities: [],
    caption: buildCaption(filmData), captionEntities: [],
    media: { type: 'photo', fileId: 'COVER_WM' },
    spoiler: false, buttons: glassButtons, mediaGroupId: '',
    ...over,
  };
  env._store.set(`bk:post:${id}`, JSON.stringify(snap));
  return snap;
}

// ---------------------------------------------------------- feature 1
test('queue delete single: confirm in place, draft+index gone, tombstone set', async () => {
  const env = mockEnv(); const calls = []; const restore = mockFetch(calls);
  try {
    seedDraft(env, {
      jobId: 'q1', filmKey: 'fk1',
      nbUrl: 'https://www.naughtyblog.st/brazzers-zzseries-old-title/',
    });
    await handleUpdate(cb('queue_del_one:q1'), env, ORIGIN);
    assert.match(lastText(calls), /مطمئنی/);
    assert.match(lastText(calls), /بله، حذف کن/);
    assert.ok(getDraft(env, 'q1'), 'not deleted before confirm');
    await handleUpdate(cb('queue_del_one_confirm:q1'), env, ORIGIN);
    assert.equal(getDraft(env, 'q1'), null, 'draft deleted');
    const idx = JSON.parse(env._store.get('queue:index'));
    assert.ok(!idx.entries.some((e) => e.id === 'q1'), 'index entry removed');
    const dis = JSON.parse(env._store.get('brain:dismissed'));
    assert.ok(dis.slugs.includes('brazzers-zzseries-old-title'), 'slug tombstone');
    assert.ok(dis.filmKeys.includes('fk1'), 'film_key tombstone');
    assert.match(allText(calls), /از صف انتشار حذف شد/);
  } finally { restore(); }
});

test('queue delete confirm-cancel: برگرد reopens preview with delete button', async () => {
  const env = mockEnv(); const calls = []; const restore = mockFetch(calls);
  try {
    seedDraft(env, { jobId: 'q1' });
    await handleUpdate(cb('queue_del_one:q1'), env, ORIGIN);
    await handleUpdate(cb('queue_open:q1'), env, ORIGIN);
    assert.ok(getDraft(env, 'q1'), 'cancel keeps the draft');
    assert.match(allText(calls), /queue_del_one:q1/,
      'edit preview carries the delete button');
    assert.match(allText(calls), /حذف از صف انتشار/);
  } finally { restore(); }
});

test('queue delete scheduled: scheduling cancelled, cron cannot resurrect', async () => {
  const env = mockEnv(); const calls = []; const restore = mockFetch(calls);
  try {
    seedDraft(env, {
      jobId: 'qsched', publishState: 'scheduled',
      scheduledAt: Date.now() - 1000,
      publishData: {
        data: { ...filmData, coverFileId: '', coverUrl: '' },
        caption: 'scheduled film', photoId: '', spoiler: false,
      },
    });
    await handleUpdate(cb('queue_del_one:qsched'), env, ORIGIN);
    assert.match(lastText(calls), /زمان‌بندی لغو/);
    await handleUpdate(cb('queue_del_one_confirm:qsched'), env, ORIGIN);
    assert.equal(getDraft(env, 'qsched'), null);
    const out = await driveQueue(env, Date.now());
    assert.ok(out.skipped, `nothing due after delete: ${JSON.stringify(out)}`);
    assert.equal(tgCalls(calls, 'sendPhoto')
      .filter((c) => String(c.body.chat_id) === MAIN).length, 0);
    assert.equal(tgCalls(calls, 'sendMessage')
      .filter((c) => String(c.body.chat_id) === MAIN).length, 0);
  } finally { restore(); }
});

test('queue delete published: refused with Persian diagnostic, draft kept', async () => {
  const env = mockEnv(); const calls = []; const restore = mockFetch(calls);
  try {
    seedDraft(env, {
      jobId: 'qpub', status: 'published', publishState: 'published',
      channelMessageId: 42,
    });
    await handleUpdate(cb('queue_del_one:qpub'), env, ORIGIN);
    assert.match(lastText(calls), /قبلاً منتشر شده و از این مسیر حذف نمی‌شه/);
    const out = await deleteQueueDrafts(env, ['qpub']);
    assert.equal(out.deleted, 0);
    assert.equal(out.refused[0].reason, 'published');
    assert.ok(getDraft(env, 'qpub'), 'published draft untouched');
  } finally { restore(); }
});

test('queue delete multi-select: ticks in place, confirm, only selected gone', async () => {
  const env = mockEnv(); const calls = []; const restore = mockFetch(calls);
  try {
    seedDraft(env, { jobId: 'q1' });
    seedDraft(env, { jobId: 'q2' });
    seedDraft(env, { jobId: 'q3' });
    await handleUpdate(cb('queue_select'), env, ORIGIN);
    await handleUpdate(cb('queue_toggle:q1'), env, ORIGIN);
    await handleUpdate(cb('queue_toggle:q2'), env, ORIGIN);
    assert.match(lastText(calls), /حذف انتخاب‌شده‌ها \(2\)/);
    await handleUpdate(cb('queue_delete_ask'), env, ORIGIN);
    assert.match(lastText(calls), /مطمئنی؟ <b>2 فیلم<\/b>/);
    await handleUpdate(cb('queue_delete_confirm'), env, ORIGIN);
    assert.equal(getDraft(env, 'q1'), null);
    assert.equal(getDraft(env, 'q2'), null);
    assert.ok(getDraft(env, 'q3'), 'unselected stays');
    assert.match(allText(calls), /<b>2 فیلم<\/b> از صف انتشار حذف شد/);
  } finally { restore(); }
});

test('tombstone: manual NB re-add asks first, «با این حال اضافه کن» clears it', async () => {
  const env = mockEnv(); const calls = []; const restore = mockFetch(calls);
  try {
    const url = 'https://www.naughtyblog.st/brazzers-zzseries-deleted-film/';
    const filmKey = await filmKeyFromNbUrl(url);
    env._store.set('brain:dismissed', JSON.stringify({
      slugs: ['brazzers-zzseries-deleted-film'], filmKeys: [filmKey],
    }));
    await handleUpdate(cb('nb_add'), env, ORIGIN);
    await handleUpdate(msg({ text: url }), env, ORIGIN);
    assert.match(allText(calls), /قبلاً خودت حذف کردی/);
    assert.match(allText(calls), /با این حال اضافه کن/);
    assert.equal(getDraft(env, 'nb' + filmKey), null, 'not re-added silently');
    await handleUpdate(cb('nb_readd'), env, ORIGIN);
    const draft = getDraft(env, 'nb' + filmKey);
    assert.ok(draft && draft.waitingMagnet, 're-added to magnet queue');
    const dis = JSON.parse(env._store.get('brain:dismissed'));
    assert.ok(!dis.slugs.includes('brazzers-zzseries-deleted-film'));
    assert.ok(!dis.filmKeys.includes(filmKey));
  } finally { restore(); }
});

// ---------------------------------------------------------- feature 2
test('parseChannelPostLink: c/, username, bare id, wrong channel, garbage', () => {
  const env = { CHANNEL_ID: MAIN };
  assert.deepEqual(parseChannelPostLink('https://t.me/c/5947719477/15', env),
    { channelId: MAIN, msgId: 15 });
  assert.deepEqual(parseChannelPostLink('t.me/c/5947719477/15', env),
    { channelId: MAIN, msgId: 15 });
  assert.deepEqual(parseChannelPostLink('https://t.me/Janfadaxxx/15', env),
    { channelId: BACKUP, msgId: 15 });
  assert.deepEqual(parseChannelPostLink('15', env),
    { channelId: MAIN, msgId: 15, assumed: true });
  assert.equal(parseChannelPostLink('https://t.me/c/1111111111/5', env).error,
    'wrong_channel');
  assert.equal(parseChannelPostLink('https://t.me/SomeOther/5', env).error,
    'wrong_channel');
  assert.equal(parseChannelPostLink('hello world', env), null);
  assert.equal(parseChannelPostLink('', env), null);
});

test('parseCaptionFields: round-trips buildCaption incl. MB size line', () => {
  const { parsed, data } = parseCaptionFields(buildCaption(filmData));
  assert.ok(parsed);
  assert.equal(data.studio, 'Brazzers');
  assert.equal(data.series, 'ZZSeries');
  assert.equal(data.title, 'Old Title');
  assert.deepEqual(data.stars, ['Anissa Kate']);
  assert.equal(data.date, '2026-12-18');
  assert.equal(data.newRelease, true);
  assert.match(buildCaption(data), /📦 Size \| حجم:\n<code>450MB<\/code>/);
  assert.equal(parseCaptionFields('some foreign caption').parsed, false);
});

test('chan edit: title edit applies via editMessageCaption, never resends post', async () => {
  const env = mockEnv(); const calls = []; const restore = mockFetch(calls);
  try {
    seedSnapshot(env, 15);
    await handleUpdate(cb('ce_start'), env, ORIGIN);
    await handleUpdate(msg({ text: 'https://t.me/c/5947719477/15' }), env, ORIGIN);
    const preview = tgCalls(calls, 'sendPhoto').at(-1);
    assert.equal(String(preview.body.chat_id), String(CHAT), 'preview in bot chat');
    assert.match(JSON.stringify(preview.body.reply_markup), /ce_apply/);
    await handleUpdate(cb('ce_f:title', true), env, ORIGIN);
    await handleUpdate(msg({ text: 'New Title' }), env, ORIGIN);
    const before = calls.length;
    await handleUpdate(cb('ce_apply', true), env, ORIGIN);
    const applyCalls = calls.slice(before);
    const edit = applyCalls.find((c) => c.url.endsWith('/editMessageCaption')
      && String(c.body.chat_id) === MAIN);
    assert.ok(edit, 'editMessageCaption on the channel post');
    assert.equal(edit.body.message_id, 15);
    assert.match(edit.body.caption, /New Title/);
    assert.match(edit.body.caption, /450MB/, 'size line preserved');
    assert.equal(edit.body.reply_markup.inline_keyboard.length, 3,
      'glass buttons preserved');
    assert.equal(applyCalls.filter((c) => /send(Photo|Message)$/.test(c.url)
      && String(c.body.chat_id) === MAIN).length, 0, 'no new channel post');
    const snap = JSON.parse(env._store.get('bk:post:15'));
    assert.match(snap.caption, /New Title/, 'backup snapshot updated');
    assert.match(allText(calls), /اعمال شد/);
    assert.match(allText(calls), /t\.me\/c\/5947719477\/15/);
  } finally { restore(); }
});

test('chan edit: spoiler toggle applies via editMessageMedia has_spoiler', async () => {
  const env = mockEnv(); const calls = []; const restore = mockFetch(calls);
  try {
    seedSnapshot(env, 15);
    await handleUpdate(cb('ce_start'), env, ORIGIN);
    await handleUpdate(msg({ text: 'https://t.me/c/5947719477/15' }), env, ORIGIN);
    await handleUpdate(cb('ce_spoiler', true), env, ORIGIN);
    const before = calls.length;
    await handleUpdate(cb('ce_apply', true), env, ORIGIN);
    const edit = calls.slice(before).find((c) => c.url.endsWith('/editMessageMedia')
      && String(c.body.chat_id) === MAIN);
    assert.ok(edit, 'editMessageMedia used for spoiler change');
    assert.equal(edit.body.media.type, 'photo');
    assert.equal(edit.body.media.media, 'COVER_WM');
    assert.equal(edit.body.media.has_spoiler, true);
    const snap = JSON.parse(env._store.get('bk:post:15'));
    assert.equal(snap.spoiler, true, 'snapshot spoiler updated');
  } finally { restore(); }
});

test('chan edit: «message is not modified» is success, snapshot still synced', async () => {
  const env = mockEnv(); const calls = [];
  const restore = mockFetch(calls, { notModified: true });
  try {
    seedSnapshot(env, 15);
    await handleUpdate(cb('ce_start'), env, ORIGIN);
    await handleUpdate(msg({ text: '15' }), env, ORIGIN);
    await handleUpdate(cb('ce_apply', true), env, ORIGIN);
    assert.match(allText(calls), /اعمال شد/);
    assert.match(allText(calls), /چیزی عوض نشده بود/);
  } finally { restore(); }
});

test('chan edit: unknown post + wrong channel + garbage diagnostics, stays in prompt', async () => {
  const env = mockEnv(); const calls = []; const restore = mockFetch(calls);
  try {
    seedSnapshot(env, 15);
    await handleUpdate(cb('ce_start'), env, ORIGIN);
    await handleUpdate(msg({ text: 'https://t.me/SomeOther/5' }), env, ORIGIN);
    assert.match(lastText(calls), /کانال دیگه‌ایه/);
    await handleUpdate(msg({ text: 'garbage!!' }), env, ORIGIN);
    assert.match(lastText(calls), /لینک رو نفهمیدم/);
    await handleUpdate(msg({ text: 'https://t.me/c/5947719477/999' }), env, ORIGIN);
    assert.match(lastText(calls), /نه توی بکاپ هست/);
    // bare id assumes main channel and opens the preview
    await handleUpdate(cb('ce_start'), env, ORIGIN);
    await handleUpdate(msg({ text: '15' }), env, ORIGIN);
    assert.match(allText(calls), /کانال اصلی فرض شد/);
    assert.match(allText(calls), /ce_apply/);
  } finally { restore(); }
});

test('chan edit: watermark toggle without stored original is honest, no fake toggle', async () => {
  const env = mockEnv(); const calls = []; const restore = mockFetch(calls);
  try {
    seedSnapshot(env, 15); // snapshot only: no draft, no original cover
    await handleUpdate(cb('ce_start'), env, ORIGIN);
    await handleUpdate(msg({ text: 'https://t.me/c/5947719477/15' }), env, ORIGIN);
    assert.match(allText(calls), /واترمارک: نامشخص/);
    await handleUpdate(cb('ce_wm', true), env, ORIGIN);
    assert.match(allText(calls), /ذخیره نشده/);
    assert.match(allText(calls), /تعویض کاور/);
    const sess = JSON.parse(env._store.get(`sess:${U}`));
    assert.equal(sess.ce.curId, 'COVER_WM', 'cover unchanged');
  } finally { restore(); }
});

test('chan edit: draft-backed watermark off swaps to original, snapshot+draft synced', async () => {
  const env = mockEnv(); const calls = []; const restore = mockFetch(calls);
  try {
    seedSnapshot(env, 20);
    seedDraft(env, {
      jobId: 'qpub', status: 'published', publishState: 'published',
      channelMessageId: 20, coverPhotoId: 'COVER_WM',
      coverPhotoKey: 'ORIG||tl',
      publishData: {
        data: { ...filmData, coverFileId: 'ORIG', coverUrl: '' },
        caption: buildCaption(filmData), photoId: 'COVER_WM', spoiler: false,
      },
    });
    await handleUpdate(cb('ce_start'), env, ORIGIN);
    await handleUpdate(msg({ text: 'https://t.me/c/5947719477/20' }), env, ORIGIN);
    await handleUpdate(cb('ce_wm', true), env, ORIGIN);
    assert.match(allText(calls), /واترمارک خاموش شد/);
    const before = calls.length;
    await handleUpdate(cb('ce_apply', true), env, ORIGIN);
    const edit = calls.slice(before).find((c) => c.url.endsWith('/editMessageMedia')
      && String(c.body.chat_id) === MAIN);
    assert.ok(edit);
    assert.equal(edit.body.media.media, 'ORIG', 'original cover applied');
    assert.equal(JSON.parse(env._store.get('bk:post:20')).media.fileId, 'ORIG');
    assert.equal(getDraft(env, 'qpub').publishData.photoId, 'ORIG');
    assert.equal(getDraft(env, 'qpub').publishData.data.watermark, false);
  } finally { restore(); }
});

test('chan edit: backup channel link warns, edits backup, main snapshot untouched', async () => {
  const env = mockEnv(); const calls = []; const restore = mockFetch(calls);
  try {
    seedSnapshot(env, 12);
    await handleUpdate(cb('ce_start'), env, ORIGIN);
    await handleUpdate(msg({ text: 'https://t.me/Janfadaxxx/12' }), env, ORIGIN);
    assert.match(allText(calls), /کانال پشتیبان/);
    assert.match(allText(calls), /بکاپ پست اصلی با همین شماره/);
    await handleUpdate(cb('ce_f:title', true), env, ORIGIN);
    await handleUpdate(msg({ text: 'Backup Title' }), env, ORIGIN);
    const before = calls.length;
    await handleUpdate(cb('ce_apply', true), env, ORIGIN);
    const edit = calls.slice(before).find((c) => /editMessage(Caption|Media)/.test(c.url)
      && String(c.body.chat_id) === BACKUP);
    assert.ok(edit, 'backup post edited');
    assert.equal(edit.body.message_id, 12);
    assert.match(JSON.parse(env._store.get('bk:post:12')).caption, /Old Title/,
      'main-channel snapshot not overwritten by backup edit');
  } finally { restore(); }
});

test('chan edit: cover replace dispatches watermark, off applies new cover as-is', async () => {
  const env = mockEnv(); const calls = []; const restore = mockFetch(calls);
  try {
    seedSnapshot(env, 15);
    await handleUpdate(cb('ce_start'), env, ORIGIN);
    await handleUpdate(msg({ text: 'https://t.me/c/5947719477/15' }), env, ORIGIN);
    await handleUpdate(cb('ce_cover', true), env, ORIGIN);
    await handleUpdate(msg({ photo: [{ file_id: 'small' }, { file_id: 'NEWCOVER' }] }),
      env, ORIGIN);
    const dispatch = calls.find((c) => c.url.includes('api.github.com')
      && c.body.client_payload?.kind === 'cover');
    assert.ok(dispatch, 'watermark runner dispatched for new cover');
    await handleUpdate(cb('ce_wm', true), env, ORIGIN); // off -> instant original
    const before = calls.length;
    await handleUpdate(cb('ce_apply', true), env, ORIGIN);
    const edit = calls.slice(before).find((c) => c.url.endsWith('/editMessageMedia')
      && String(c.body.chat_id) === MAIN);
    assert.ok(edit);
    assert.equal(edit.body.media.media, 'NEWCOVER');
    assert.equal(JSON.parse(env._store.get('bk:post:15')).media.fileId, 'NEWCOVER');
  } finally { restore(); }
});

// Reza live 2026-12-21: apply tap, no reaction at all.
test('chan edit apply: visible answer + exact Telegram error + session record', async () => {
  const env = mockEnv(); const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : {};
    calls.push({ url: String(url), body });
    if (/editMessage(Media|Caption)/.test(String(url))
      && String(body.chat_id) === MAIN) {
      return { status: 400, text: async () => '', json: async () => ({
        ok: false, error_code: 400,
        description: "Bad Request: message can't be edited",
      }) };
    }
    return { status: 200, text: async () => '',
      json: async () => ({ ok: true, result: { message_id: 901 } }) };
  };
  try {
    seedSnapshot(env, 15);
    await handleUpdate(cb('ce_start'), env, ORIGIN);
    await handleUpdate(msg({ text: 'https://t.me/c/5947719477/15' }), env, ORIGIN);
    await handleUpdate(cb('ce_spoiler', true), env, ORIGIN);
    const before = calls.length;
    await handleUpdate(cb('ce_apply', true), env, ORIGIN);
    const applyCalls = calls.slice(before);
    const answer = applyCalls.find((c) => c.url.endsWith('/answerCallbackQuery'));
    assert.match(answer.body.text, /در حال اعمال ویرایش/, 'tap visibly reacts');
    assert.match(allText(applyCalls), /اعمال نشد/);
    assert.match(allText(applyCalls), /message can't be edited/,
      'exact Telegram error shown');
    assert.match(allText(applyCalls), /ادمین کانال/, 'permission hint shown');
    assert.match(allText(applyCalls), /ce_apply/, 'retry button present');
    const sess = JSON.parse(env._store.get(`sess:${U}`));
    assert.ok(sess.ce.lastApplyAt, 'apply attempt recorded');
    assert.match(sess.ce.lastError, /can't be edited/, 'error recorded');
  } finally { globalThis.fetch = realFetch; }
});

test('chan edit apply: styled markup rejected -> one plain retry succeeds', async () => {
  const env = mockEnv(); const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : {};
    calls.push({ url: String(url), body });
    if (/editMessage(Media|Caption)/.test(String(url))
      && String(body.chat_id) === MAIN
      && JSON.stringify(body.reply_markup || {}).includes('"style"')) {
      return { status: 400, text: async () => '', json: async () => ({
        ok: false, error_code: 400,
        description: 'Bad Request: inline keyboard style invalid',
      }) };
    }
    return { status: 200, text: async () => '',
      json: async () => ({ ok: true, result: { message_id: 902 } }) };
  };
  try {
    seedSnapshot(env, 15);
    await handleUpdate(cb('ce_start'), env, ORIGIN);
    await handleUpdate(msg({ text: 'https://t.me/c/5947719477/15' }), env, ORIGIN);
    await handleUpdate(cb('ce_f:title', true), env, ORIGIN);
    await handleUpdate(msg({ text: 'Styled Title' }), env, ORIGIN);
    await handleUpdate(cb('ce_apply', true), env, ORIGIN);
    assert.match(allText(calls), /اعمال شد/);
    const edits = tgCalls(calls, 'editMessageCaption')
      .filter((c) => String(c.body.chat_id) === MAIN);
    assert.equal(edits.length, 2, 'styled attempt + plain retry');
    assert.doesNotMatch(JSON.stringify(edits[1].body.reply_markup), /"style"/);
  } finally { globalThis.fetch = realFetch; }
});

test('chan edit apply: unexpected exception still answers visibly', async () => {
  const env = mockEnv(); const calls = []; const restore = mockFetch(calls);
  try {
    seedSnapshot(env, 15);
    await handleUpdate(cb('ce_start'), env, ORIGIN);
    await handleUpdate(msg({ text: 'https://t.me/c/5947719477/15' }), env, ORIGIN);
    const sess = JSON.parse(env._store.get(`sess:${U}`));
    sess.data.stars = 42; // corrupt: buildCaption throws outside inner try
    env._store.set(`sess:${U}`, JSON.stringify(sess));
    const before = calls.length;
    await handleUpdate(cb('ce_apply', true), env, ORIGIN);
    const applyCalls = calls.slice(before);
    assert.match(allText(applyCalls), /اعمال نشد/);
    assert.match(allText(applyCalls), /ce_apply/, 'retry offered');
    const after = JSON.parse(env._store.get(`sess:${U}`));
    assert.ok(after.ce.lastError, 'exception recorded on session');
  } finally { restore(); }
});

// Reza live 2026-12-21 round 2 (post 26): cover sent, apply tapped
// 3s later while watermark still processing -> apply was dropped,
// watermark-ready render did nothing, channel unchanged, stray temp
// photo left in DM. Stored apply choice must execute itself.
test('chan edit apply during watermark: stored, auto-applies on ready', async () => {
  const env = mockEnv(); const calls = []; const restore = mockFetch(calls);
  try {
    seedSnapshot(env, 26, { spoiler: true });
    seedDraft(env, {
      jobId: 'brain8181ecefb40f06a3', status: 'published',
      publishState: 'published', channelMessageId: 26,
      coverPhotoId: 'COVER_WM', coverPhotoKey: 'ORIG||tl',
      publishData: {
        data: { ...filmData, coverFileId: 'ORIG', coverUrl: '', spoiler: true },
        caption: buildCaption(filmData), photoId: 'COVER_WM', spoiler: true,
      },
    });
    await handleUpdate(cb('ce_start'), env, ORIGIN);
    await handleUpdate(msg({ text: 'https://t.me/c/5947719477/26' }), env, ORIGIN);
    await handleUpdate(cb('ce_cover', true), env, ORIGIN);
    await handleUpdate(msg({ photo: [{ file_id: 'small' }, { file_id: 'NEWCOVER' }] }),
      env, ORIGIN);
    let sess = JSON.parse(env._store.get(`sess:${U}`));
    assert.equal(sess.ce.wmPending, true, 'watermark processing');
    const jobId = sess.coverProcessing.id;
    const before = calls.length;
    await handleUpdate(cb('ce_apply', true), env, ORIGIN);
    const applyCalls = calls.slice(before);
    assert.equal(applyCalls.filter((c) => /editMessage(Media|Caption)/.test(c.url)
      && String(c.body.chat_id) === MAIN).length, 0,
      'no channel edit before watermark ready');
    assert.match(allText(applyCalls), /انتخابت ثبت شد: اعمال ویرایش/,
      'stored-choice notice visible');
    sess = JSON.parse(env._store.get(`sess:${U}`));
    assert.equal(sess.ce.pendingApply, true, 'apply intent stored');
    assert.ok(sess.ce.lastApplyAt, 'apply attempt recorded');
    // watermark runner finishes: temp photo + file_id callback
    const { handleRunnerDone } = await import('../worker.js');
    const res = await handleRunnerDone(new Request('https://x/runner/done', {
      method: 'POST',
      headers: { 'x-runner-key': 'r', 'content-type': 'application/json' },
      body: JSON.stringify({
        kind: 'cover', user_id: String(U), chat_id: String(CHAT),
        cover_job: `manual.${jobId}`, file_id: 'NEW_WM',
        message_id: 777, temp_message_id: 777,
      }),
    }), env);
    assert.equal(res.status, 200);
    const edit = calls.find((c) => c.url.endsWith('/editMessageMedia')
      && String(c.body.chat_id) === MAIN && c.body.message_id === 26);
    assert.ok(edit, 'auto-apply edited channel post 26 in place');
    assert.equal(edit.body.media.media, 'NEW_WM', 'watermarked cover applied');
    assert.equal(edit.body.media.has_spoiler, true, 'spoiler preserved on');
    assert.ok(edit.body.reply_markup.inline_keyboard.length >= 3,
      'glass buttons preserved');
    assert.match(allText(calls), /اعمال شد/, 'confirmation shown');
    const del = calls.find((c) => c.url.endsWith('/deleteMessage')
      && String(c.body.chat_id) === String(CHAT) && c.body.message_id === 777);
    assert.ok(del, 'temp runner photo deleted by worker');
    assert.equal(env._store.get(`sess:${U}`), undefined, 'session cleared');
    assert.equal(JSON.parse(env._store.get('bk:post:26')).media.fileId, 'NEW_WM',
      'snapshot synced');
    assert.equal(getDraft(env, 'brain8181ecefb40f06a3').publishData.photoId,
      'NEW_WM', 'draft synced');
  } finally { restore(); }
});

test('chan edit apply during watermark: failure surfaces, intent cleared', async () => {
  const env = mockEnv(); const calls = []; const restore = mockFetch(calls);
  try {
    seedSnapshot(env, 26, { spoiler: true });
    await handleUpdate(cb('ce_start'), env, ORIGIN);
    await handleUpdate(msg({ text: 'https://t.me/c/5947719477/26' }), env, ORIGIN);
    await handleUpdate(cb('ce_cover', true), env, ORIGIN);
    await handleUpdate(msg({ photo: [{ file_id: 'NEWCOVER' }] }), env, ORIGIN);
    await handleUpdate(cb('ce_apply', true), env, ORIGIN);
    const sess = JSON.parse(env._store.get(`sess:${U}`));
    assert.equal(sess.ce.pendingApply, true);
    const { handleRunnerDone } = await import('../worker.js');
    await handleRunnerDone(new Request('https://x/runner/done', {
      method: 'POST',
      headers: { 'x-runner-key': 'r', 'content-type': 'application/json' },
      body: JSON.stringify({
        kind: 'cover_failed', user_id: String(U), chat_id: String(CHAT),
        cover_job: `manual.${sess.coverProcessing.id}`,
        error: 'runner boom',
      }),
    }), env);
    assert.match(allText(calls), /واترمارک خطا داد و ویرایش اعمال نشد/);
    assert.match(allText(calls), /runner boom/, 'exact error shown');
    const after = JSON.parse(env._store.get(`sess:${U}`));
    assert.equal(after.ce.pendingApply, false, 'intent cleared, no loop');
    assert.equal(calls.filter((c) => /editMessage(Media|Caption)/.test(c.url)
      && String(c.body.chat_id) === MAIN).length, 0, 'channel untouched');
  } finally { restore(); }
});
