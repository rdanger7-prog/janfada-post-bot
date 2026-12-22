import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCaption, parseDate, slashDate, channelButtons, escapeHtml, isHttpsUrl,
  captionVisibleLength, CAPTION_LIMIT, coverOptionsKeyboard, watermarkKeyboard,
  newReleaseKeyboard, panelKeyboard, handleUpdate, ALLOWED_UPDATES, channelIdMessage,
  snapshotFromMessage, parsePostLink, parseTargetChannel, restorePayload,
  runBackfillBatch, runRestoreBatch, runDailyBackup, driveJobs,
  buildBackupExport, backupFilename, importBackupData, COMMANDS, COMMANDS_VERSION, ensureCommands, isPublicFetchUrl,
  handleInternalDraft, draftKey,
} from '../worker.js';

const base = {
  studio: 'Brazzers', series: 'ZZSeries',
  title: 'The Brazzers Gameshow S1 Ep 4', date: '2026-12-18',
  stars: ['Anissa Kate', 'Blake Blossom', 'Ravyn Alexa'],
  screenshots: 'https://example.com/shots', teaser: 'https://example.com/teaser',
  qualityMode: 'single',
  downloads: [{ label: '', fileUrl: 'https://example.com/file', directUrl: 'https://example.com/direct' }],
  note: '', newRelease: true, spoiler: false, wmPos: 'tl',
};

test('caption: date first line slash format, series beside studio, no Series line', () => {
  const c = buildCaption(base);
  const lines = c.split('\n');
  assert.equal(lines[0], '📅 <code>2026/12/18</code>');
  assert.match(c, /🔥 New Release \| فیلم جدید/);
  const idx = (s) => c.indexOf(s);
  assert.ok(idx('🔥') < idx('🏢 Studio'));
  assert.ok(!c.includes('📂 Series'), 'no separate Series line');
  assert.ok(!c.includes('زیرمجموعه'));
  assert.match(c, /🏢 Studio \| شرکت:\n<code>Brazzers<\/code> • <code>ZZSeries<\/code>/);
  assert.ok(idx('🏢 Studio') < idx('🎬 Title'), 'title after studio');
  assert.ok(idx('⭐ Porn Stars') < idx('🎬 Title')); // Reza 2026-12-22: star above title
  assert.match(c, /🎬 Title \| عنوان:\n<code>The Brazzers Gameshow S1 Ep 4<\/code>/);
  assert.match(c, /<code>Anissa Kate<\/code> • <code>Blake Blossom<\/code> • <code>Ravyn Alexa<\/code>/);
  assert.ok(!c.includes('2026-12-18'), 'no dash date in caption');
  assert.equal(c.match(/2026\/12\/18/g).length, 1, 'date only once (first line)');
  assert.match(c, /#Brazzers #ZZSeries #AnissaKate #BlakeBlossom #RavynAlexa/);
  assert.ok(captionVisibleLength(c) <= CAPTION_LIMIT);
});

test('caption: title after studio when no series; series omitted cleanly', () => {
  const c = buildCaption({ ...base, series: '' });
  assert.ok(!c.includes('زیرمجموعه'));
  assert.match(c, /🏢 Studio \| شرکت:\n<code>Brazzers<\/code>\n/);
  assert.ok(!c.includes('#ZZSeries'));
  assert.ok(c.indexOf('🏢 Studio') < c.indexOf('🎬 Title'));
});

test('caption: new-release OFF -> no 🔥 line, date near end slash format', () => {
  const c = buildCaption({ ...base, newRelease: false });
  assert.ok(!c.includes('🔥'));
  assert.ok(!c.startsWith('📅'));
  assert.match(c, /📅 Date \| تاریخ:\n<code>2026\/12\/18<\/code>/);
  assert.ok(c.indexOf('⭐ Porn Stars') < c.indexOf('📅 Date'));
  assert.ok(c.indexOf('📅 Date') < c.indexOf('#Brazzers'));
});

test('caption: note after date line, before 🔥; omitted when empty', () => {
  const withNote = buildCaption({ ...base, note: 'قسمت چهارم سریال' });
  assert.ok(withNote.startsWith('📅 <code>2026/12/18</code>\n\n📌 Note | نکته: قسمت چهارم سریال\n\n🔥'));
  assert.ok(!buildCaption(base).includes('📌'));
  const old = buildCaption({ ...base, newRelease: false, note: 'قدیمی' });
  assert.ok(old.startsWith('📌 Note | نکته: قدیمی'));
});

test('caption: stars label singular/plural English-first', () => {
  const one = buildCaption({ ...base, stars: ['Anissa Kate'] });
  assert.match(one, /⭐ Porn Star \| پورن استار:\n<code>Anissa Kate<\/code>/);
  assert.ok(!one.includes('Porn Stars'));
  const two = buildCaption({ ...base, stars: ['A One', ' B Two ', ''] });
  assert.match(two, /⭐ Porn Stars \| پورن استارها:/);
  assert.ok(!buildCaption({ ...base, stars: [] }).includes('Porn Star'));
});

test('caption: all fields skipped -> clean minimal caption', () => {
  const c = buildCaption({
    studio: '', series: '', title: '', date: '', stars: [], note: '', newRelease: false,
  });
  assert.equal(c, '😈 جانفدا | Janfada\n\n🆔 @Janfadaxxx');
  const c2 = buildCaption({ studio: '', series: '', title: 'T', date: '', stars: [], note: '', newRelease: true });
  assert.match(c2, /🔥 New Release \| فیلم جدید/);
  assert.match(c2, /🎬 Title \| عنوان/);
  assert.ok(!c2.includes('📅'));
});

test('caption: HTML escaping + length guard', () => {
  const c = buildCaption({ ...base, title: 'A <B> & "C"', note: '<script>' });
  assert.match(c, /<code>A &lt;B&gt; &amp; "C"<\/code>/);
  assert.ok(!c.includes('<script>'));
  assert.equal(escapeHtml('<a&b>'), '&lt;a&amp;b&gt;');
  assert.ok(captionVisibleLength(buildCaption({ ...base, note: 'x'.repeat(1200) })) > CAPTION_LIMIT);
});

test('parseDate + slashDate', () => {
  assert.equal(parseDate('26 12 18'), '2026-12-18');
  assert.equal(parseDate('2026-12-18'), '2026-12-18');
  assert.equal(parseDate('18/12/2026'), '2026-12-18');
  assert.equal(parseDate('2026-02-30'), null);
  assert.equal(parseDate('hello'), null);
  assert.equal(slashDate('2026-12-18'), '2026/12/18');
});

test('isHttpsUrl', () => {
  assert.ok(isHttpsUrl('https://t.me/Janfadaxxx/1'));
  assert.ok(!isHttpsUrl('http://example.com'));
  assert.ok(!isHttpsUrl('javascript:alert(1)'));
});

test('channel buttons: single quality file then direct, styles kept', () => {
  const kb = channelButtons(base).inline_keyboard;
  assert.equal(kb.length, 4);
  assert.match(kb[0][0].text, /اسکرین‌شات/);
  assert.equal(kb[0][0].style, 'success'); // screenshot green
  assert.match(kb[1][0].text, /تیزر/);
  assert.match(kb[2][0].text, /⬇️ دانلود فایل \| File/);
  assert.equal(kb[2][0].url, 'https://example.com/file');
  assert.equal(kb[2][0].style, 'primary'); // file download blue
  assert.match(kb[3][0].text, /🔗 دانلود مستقیم \| Direct/);
  assert.equal(kb[3][0].url, 'https://example.com/direct');
});

test('channel buttons: multi quality per-quality file+direct in order', () => {
  const kb = channelButtons({
    ...base, qualityMode: 'multi',
    downloads: [
      { label: '1080p', fileUrl: 'https://e.com/f1080', directUrl: 'https://e.com/d1080' },
      { label: '720p', fileUrl: '', directUrl: 'https://e.com/d720' },
      { label: '480p', fileUrl: 'https://e.com/f480', directUrl: '' },
    ],
  }).inline_keyboard;
  const texts = kb.map((r) => r[0].text);
  assert.deepEqual(texts.slice(2), [
    '⬇️ دانلود فایل 1080p | File 1080p',
    '🔗 دانلود مستقیم 1080p | Direct 1080p',
    '🔗 دانلود مستقیم 720p | Direct 720p',
    '⬇️ دانلود فایل 480p | File 480p',
  ]);
});

test('channel buttons: skipped screenshot/teaser/downloads omitted', () => {
  const kb = channelButtons({ screenshots: '', teaser: '', downloads: [] }).inline_keyboard;
  assert.equal(kb.length, 0);
});

test('keyboards: spoiler toggle, watermark corners, new-release toggle', () => {
  const off = coverOptionsKeyboard(false).inline_keyboard;
  assert.match(off[0][0].text, /سانسور \(اسپویلر\): خاموش/);
  assert.match(off[1][0].text, /واترمارک: روشن/);
  const on = coverOptionsKeyboard(true).inline_keyboard;
  assert.match(on[0][0].text, /سانسور \(اسپویلر\): روشن/);
  assert.equal(on[0][0].style, 'success');
  assert.match(coverOptionsKeyboard(false, false).inline_keyboard[1][0].text,
    /واترمارک: خاموش/);
  assert.equal(on.at(-1)[0].style, 'danger');

  const wm = watermarkKeyboard('tl').inline_keyboard;
  const flat = wm.flat().map((b) => b.callback_data);
  for (const cb of ['wm_tl', 'wm_tr', 'wm_bl', 'wm_br', 'wm_done', 'skip_wm', 'cancel']) {
    assert.ok(flat.includes(cb), cb);
  }
  assert.match(wm[0][0].text, /↖️ بالا چپ ✅/);
  assert.match(watermarkKeyboard('br').inline_keyboard[1][1].text, /↘️ پایین راست ✅/);

  assert.match(newReleaseKeyboard(true).inline_keyboard[0][0].text, /فیلم جدید: روشن/);
  assert.match(newReleaseKeyboard(false).inline_keyboard[0][0].text, /فیلم جدید: خاموش/);
  assert.equal(panelKeyboard().inline_keyboard[0][0].style, 'primary');
});

// ---- full session flow with mocked KV + fetch ----
function mockEnv() {
  const store = new Map();
  return {
    BOT_TOKEN: 'TEST', ADMIN_IDS: '1972699756',
    CHANNEL_ID: '-1005947719477', GH_REPO: 'rdanger7-prog/janfada-post-bot',
    GH_TOKEN: 'gh-test', RUNNER_KEY: 'rk',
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

function mockFetch(calls, { dispatchStatus = 204 } = {}) {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : {};
    calls.push({ url: String(url), body });
    if (String(url).includes('api.github.com')) {
      return { status: dispatchStatus, text: async () => 'err', json: async () => ({}) };
    }
    return { status: 200, text: async () => '', json: async () => ({ ok: true, result: { message_id: 777 } }) };
  };
  return () => { globalThis.fetch = realFetch; };
}

const U = 1972699756, CHAT = 555;
const msg = (extra) => ({ message: { from: { id: U }, chat: { id: CHAT }, ...extra } });
const cb = (data) => ({
  callback_query: { id: '1', from: { id: U }, data, message: { chat: { id: CHAT }, message_id: 9 } },
});
const ORIGIN = 'https://janfada-post-bot.r-danger7.workers.dev';
const coverDispatches = (calls) => calls.filter(
  (c) => c.body.client_payload?.kind === 'cover');
const completeCover = (env, calls, fileId = 'WM1') => {
  const p = coverDispatches(calls).at(-1).body.client_payload;
  return handleRunnerDone(new Request('https://x/runner/done', {
    method: 'POST',
    headers: { 'x-runner-key': env.RUNNER_KEY, 'content-type': 'application/json' },
    body: JSON.stringify({
      kind: 'cover', review: 'checked', user_id: String(U), chat_id: String(CHAT),
      cover_job: p.cover_job, file_id: fileId, message_id: 4242,
      source_size: '800x450',
    }),
  }), env);
};

test('flow: cover watermark default on early->fields->preview->publish watermarked spoiler', async () => {
  const env = mockEnv();
  const calls = [];
  const restore = mockFetch(calls);
  try {
    await handleUpdate(msg({ text: '/start' }), env, ORIGIN);
    await handleUpdate(cb('new'), env, ORIGIN);
    await handleUpdate(msg({ photo: [{ file_id: 'small' }, { file_id: 'COVER1' }] }), env, ORIGIN);
    await handleUpdate(cb('spoiler_toggle'), env, ORIGIN);
    await handleUpdate(cb('cover_done'), env, ORIGIN);
    await handleUpdate(cb('new_done'), env, ORIGIN); // new-release stays ON (default)
    await handleUpdate(msg({ text: 'Brazzers' }), env, ORIGIN);
    await handleUpdate(msg({ text: 'ZZSeries' }), env, ORIGIN);
    await handleUpdate(msg({ text: 'The Brazzers Gameshow S1 Ep 4' }), env, ORIGIN);
    await handleUpdate(msg({ text: '26 12 18' }), env, ORIGIN);
    await handleUpdate(msg({ text: 'Anissa Kate, Blake Blossom' }), env, ORIGIN);
    await handleUpdate(cb('quality_multi'), env, ORIGIN);
    await handleUpdate(msg({ text: 'https://example.com/shots' }), env, ORIGIN);
    await handleUpdate(cb('skip_teaser'), env, ORIGIN);
    await handleUpdate(msg({ text: '1080p' }), env, ORIGIN);
    await handleUpdate(msg({ text: 'https://t.me/c/1/10' }), env, ORIGIN);       // file link
    await handleUpdate(msg({ text: 'https://example.com/d1080' }), env, ORIGIN); // direct link
    await handleUpdate(cb('dl_more'), env, ORIGIN);
    await handleUpdate(msg({ text: '720p' }), env, ORIGIN);
    await handleUpdate(cb('skip_dl_file'), env, ORIGIN);
    await handleUpdate(msg({ text: 'https://example.com/d720' }), env, ORIGIN);
    await handleUpdate(cb('dl_done'), env, ORIGIN);
    await handleUpdate(msg({ text: 'قسمت چهارم' }), env, ORIGIN);

    assert.equal(coverDispatches(calls).length, 1,
      'watermark dispatched early at cover receipt');
    assert.equal(coverDispatches(calls)[0].body.client_payload.mode, 'store_only');
    const preview = calls.filter((c) => c.url.endsWith('/sendPhoto')).at(-1);
    assert.equal(preview.body.photo, 'COVER1', 'preview instant with original while watermark processes');
    assert.match(JSON.stringify(preview.body.reply_markup), /واترمارک: روشن/);
    assert.ok(preview.body.caption.includes('📌 Note | نکته: قسمت چهارم'));
    const sess = JSON.parse(env._store.get(`sess:${U}`));
    assert.equal(sess.step, 'preview');
    assert.equal(sess.data.spoiler, true);
    assert.equal(sess.data.watermark, true);

    await completeCover(env, calls, 'WM_COVER1');
    await handleUpdate(cb('publish'), env, ORIGIN);
    const photo = calls.filter((c) => c.url.endsWith('/sendPhoto')).at(-1);
    assert.equal(photo.body.chat_id, '-1005947719477');
    assert.equal(photo.body.photo, 'WM_COVER1', 'publishes watermarked cover');
    assert.equal(photo.body.has_spoiler, true);
    const texts = photo.body.reply_markup.inline_keyboard.map((r) => r[0].text);
    assert.deepEqual(texts, [
      '🖼 اسکرین‌شات | Screenshots',
      '⬇️ دانلود فایل 1080p | File 1080p',
      '🔗 دانلود مستقیم 1080p | Direct 1080p',
      '🔗 دانلود مستقیم 720p | Direct 720p',
    ]);
    assert.equal(env._store.get(`sess:${U}`), undefined, 'session cleared after publish');
  } finally { restore(); }
});

test('flow: skip cover -> text-only post, skips everywhere, new-release off, publish as message', async () => {
  const env = mockEnv();
  const calls = [];
  const restore = mockFetch(calls);
  try {
    await handleUpdate(cb('new'), env, ORIGIN);
    await handleUpdate(cb('skip_cover'), env, ORIGIN);
    await handleUpdate(cb('new_toggle'), env, ORIGIN); // OFF (old film)
    await handleUpdate(cb('new_done'), env, ORIGIN);
    await handleUpdate(cb('skip_studio'), env, ORIGIN);
    await handleUpdate(cb('skip_series'), env, ORIGIN);
    await handleUpdate(msg({ text: 'Old Title' }), env, ORIGIN);
    await handleUpdate(msg({ text: '18/12/2026' }), env, ORIGIN);
    await handleUpdate(cb('skip_stars'), env, ORIGIN);
    await handleUpdate(cb('quality_single'), env, ORIGIN);
    await handleUpdate(cb('skip_shot'), env, ORIGIN);
    await handleUpdate(cb('skip_teaser'), env, ORIGIN);
    await handleUpdate(msg({ text: 'https://t.me/c/1/11' }), env, ORIGIN); // file
    await handleUpdate(cb('skip_dl_direct'), env, ORIGIN);
    await handleUpdate(cb('skip_note'), env, ORIGIN);

    assert.ok(!calls.some((c) => c.url.includes('/dispatches')), 'no runner dispatch without cover');
    const sess = JSON.parse(env._store.get(`sess:${U}`));
    assert.equal(sess.step, 'preview');
    assert.ok(!sess.caption.includes('🔥'));
    assert.match(sess.caption, /🎬 Title \| عنوان:\n<code>Old Title<\/code>/);
    assert.match(sess.caption, /📅 Date \| تاریخ:\n<code>2026\/12\/18<\/code>/);
    // preview edits the tapped message in place, with publish buttons
    const preview = calls.filter((c) => /\/(sendMessage|editMessageText)$/.test(c.url)
      && String(c.body.chat_id) !== '-1005947719477').at(-1);
    assert.ok(preview.url.endsWith('/editMessageText'), 'preview in place, no new message');
    assert.match(preview.body.text, /پیش‌نمایش پست/);
    assert.ok(preview.body.reply_markup.inline_keyboard.flat().some((b) => b.callback_data === 'publish'));

    await handleUpdate(cb('publish'), env, ORIGIN);
    const post = calls.filter((c) => c.url.endsWith('/sendMessage') && String(c.body.chat_id) === '-1005947719477').at(-1);
    assert.equal(post.body.chat_id, '-1005947719477');
    assert.match(post.body.text, /Old Title/);
    assert.deepEqual(post.body.reply_markup.inline_keyboard.map((r) => r[0].text),
      ['⬇️ دانلود فایل | File']);
    assert.ok(!calls.some((c) => c.url.endsWith('/sendPhoto')), 'no photo for text post');
  } finally { restore(); }
});

test('flow: skip quality -> no downloads; watermark early, instant original preview', async () => {
  const env = mockEnv();
  const calls = [];
  const restore = mockFetch(calls);
  try {
    await handleUpdate(cb('new'), env, ORIGIN);
    await handleUpdate(msg({ photo: [{ file_id: 'C1' }] }), env, ORIGIN);
    await handleUpdate(cb('cover_done'), env, ORIGIN);   // spoiler stays OFF
    await handleUpdate(cb('new_done'), env, ORIGIN);
    await handleUpdate(msg({ text: 'StudioX' }), env, ORIGIN);
    await handleUpdate(cb('skip_series'), env, ORIGIN);
    await handleUpdate(cb('skip_title'), env, ORIGIN);
    await handleUpdate(cb('skip_date'), env, ORIGIN);
    await handleUpdate(msg({ text: 'Solo Star' }), env, ORIGIN);
    await handleUpdate(cb('skip_quality'), env, ORIGIN);
    await handleUpdate(msg({ text: 'https://e.com/s' }), env, ORIGIN);
    await handleUpdate(msg({ text: 'https://e.com/t' }), env, ORIGIN);
    await handleUpdate(cb('skip_note'), env, ORIGIN);
    assert.equal(coverDispatches(calls).length, 1, 'watermark dispatched early');
    const preview = calls.filter((c) => c.url.endsWith('/sendPhoto')).at(-1);
    assert.equal(preview.body.photo, 'C1');
    assert.ok(!preview.body.caption.includes('📅'), 'date skipped');
    assert.ok(!preview.body.caption.includes('🎬'), 'title skipped');
    const sess = JSON.parse(env._store.get(`sess:${U}`));
    assert.equal(sess.step, 'preview');
    assert.deepEqual(sess.data.downloads, []);
  } finally { restore(); }
});

test('flow: non-admin rejected; preview still instant if watermark dispatch unavailable', async () => {
  const env = mockEnv();
  delete env.GH_TOKEN;
  const calls = [];
  const restore = mockFetch(calls);
  try {
    await handleUpdate({ message: { from: { id: 999999 }, chat: { id: CHAT }, text: '/start' } }, env, ORIGIN);
    assert.match(calls.at(-1).body.text, /خصوصیه/);

    await handleUpdate(cb('new'), env, ORIGIN);
    await handleUpdate(msg({ photo: [{ file_id: 'C1' }] }), env, ORIGIN);
    await handleUpdate(cb('cover_done'), env, ORIGIN);
    await handleUpdate(cb('new_done'), env, ORIGIN);
    await handleUpdate(msg({ text: 'StudioX' }), env, ORIGIN);
    await handleUpdate(cb('skip_series'), env, ORIGIN);
    await handleUpdate(msg({ text: 'Title Y' }), env, ORIGIN);
    await handleUpdate(cb('skip_date'), env, ORIGIN);
    await handleUpdate(cb('skip_stars'), env, ORIGIN);
    await handleUpdate(cb('skip_quality'), env, ORIGIN);
    await handleUpdate(cb('skip_shot'), env, ORIGIN);
    await handleUpdate(cb('skip_teaser'), env, ORIGIN);
    await handleUpdate(cb('skip_note'), env, ORIGIN);
    const sess = JSON.parse(env._store.get(`sess:${U}`));
    assert.equal(sess.step, 'preview');
    assert.equal(sess.coverProcessing.status, 'failed',
      'dispatch failure recorded, preview not blocked');
  } finally { restore(); }
});

test('allowed_updates includes channel id capture updates', () => {
  assert.deepEqual(ALLOWED_UPDATES, ['message', 'callback_query', 'my_chat_member', 'channel_post', 'edited_channel_post', 'message_reaction_count']); // live ops addition
});

test('channel id capture: admin promotion DMs admin once, deduped', async () => {
  const env = mockEnv();
  const calls = [];
  const restore = mockFetch(calls);
  const chat = { id: -1005947719477, type: 'channel', title: 'جانفدا' };
  try {
    await handleUpdate({ my_chat_member: { chat, new_chat_member: { status: 'member' } } }, env, ORIGIN);
    assert.equal(calls.length, 0);
    await handleUpdate({ my_chat_member: { chat, new_chat_member: { status: 'administrator' } } }, env, ORIGIN);
    assert.equal(calls.length, 1);
    assert.equal(String(calls[0].body.chat_id), '1972699756');
    assert.match(calls[0].body.text, /<code>-1005947719477<\/code>/);
    await handleUpdate({ channel_post: { chat, text: 'post' } }, env, ORIGIN);
    assert.equal(calls.length, 1, 'deduped');
  } finally { restore(); }
  assert.match(channelIdMessage(chat), /آیدی عددی کانال/);
});

// ---- publish race regression (Carter 2026-12-18 «پیش‌نمایش آماده نیست») ----
const cbPhoto = (data, photoId, caption, entities) => ({
  callback_query: {
    id: '2', from: { id: U }, data,
    message: {
      chat: { id: CHAT }, message_id: 42,
      photo: [{ file_id: 'small' }, { file_id: photoId }],
      caption, caption_entities: entities || [], has_media_spoiler: true,
    },
  },
});

test('publish watermark OFF before runner callback: instant original cover', async () => {
  const env = mockEnv();
  const calls = [];
  const restore = mockFetch(calls);
  try {
    // Session as seen by a stale KV read: still processing, no previewFileId.
    env._store.set(`sess:${U}`, JSON.stringify({
      step: 'processing', chatId: CHAT, caption: buildCaption(base),
      data: { ...base, coverFileId: 'COVER1', spoiler: true, watermark: false },
    }));
    await handleUpdate(cbPhoto('publish', 'PREVIEW_MSG_PHOTO', 'x'), env, ORIGIN);
    const photo = calls.filter((c) => c.url.endsWith('/sendPhoto')).at(-1);
    assert.ok(photo, 'published despite missing KV previewFileId');
    assert.equal(photo.body.photo, 'COVER1', 'watermark off uses original cover instantly');
    assert.equal(photo.body.chat_id, '-1005947719477');
    assert.equal(photo.body.has_spoiler, true);
    assert.ok(!calls.some((c) => /پیش‌نمایش آماده نیست/.test(c.body.text || '')));
    // download buttons blue, screenshot/teaser green
    const styles = photo.body.reply_markup.inline_keyboard.map((r) => r[0].style);
    assert.deepEqual(styles, ['success', 'success', 'primary', 'primary']);
  } finally { restore(); }
});

test('publish with stale session caption: rebuilds caption from preview message entities', async () => {
  const env = mockEnv();
  const calls = [];
  const restore = mockFetch(calls);
  try {
    env._store.set(`sess:${U}`, JSON.stringify({
      step: 'processing', chatId: CHAT, data: { ...base, coverFileId: 'COVER1', spoiler: false, watermark: false },
    }));
    const cap = '👀 پیش‌نمایش پست\n\n🏢 Studio | شرکت:\nBrazzers';
    const entities = [
      { type: 'bold', offset: 3, length: 13 },
      { type: 'code', offset: cap.indexOf('Brazzers'), length: 8 },
    ];
    await handleUpdate(cbPhoto('publish', 'P2', cap, entities), env, ORIGIN);
    const photo = calls.filter((c) => c.url.endsWith('/sendPhoto')).at(-1);
    assert.equal(photo.body.photo, 'COVER1');
    assert.equal(photo.body.caption, '🏢 Studio | شرکت:\n<code>Brazzers</code>');
  } finally { restore(); }
});

test('publish watermark not ready: wait message with off-and-continue, then instant original', async () => {
  const env = mockEnv();
  const calls = [];
  const restore = mockFetch(calls);
  try {
    env._store.set(`sess:${U}`, JSON.stringify({
      step: 'ready', chatId: CHAT, caption: buildCaption(base),
      data: { ...base, coverFileId: 'COVER1' },
    }));
    await handleUpdate(cb('publish'), env, ORIGIN);
    assert.equal(coverDispatches(calls).length, 1, 'watermark dispatched');
    assert.ok(!calls.some((c) => c.url.endsWith('/sendPhoto')
      && String(c.body.chat_id) === '-1005947719477'), 'not published before watermark ready');
    assert.match(JSON.stringify(calls), /خاموش کردن واترمارک و ادامه/);
    await handleUpdate(cb('wm_off_continue'), env, ORIGIN);
    const photo = calls.filter((c) => c.url.endsWith('/sendPhoto')).at(-1);
    assert.equal(photo.body.photo, 'COVER1', 'off-and-continue publishes original instantly');
    assert.equal(String(photo.body.chat_id), '-1005947719477');
  } finally { restore(); }
});

// ---- channel backup / restore (Carter 2026-12-18) ----
test('backup: snapshot keeps caption/entities/spoiler/url buttons only', () => {
  const snap = snapshotFromMessage({
    message_id: 55, date: 123, caption: '🎬 Title', has_media_spoiler: true,
    caption_entities: [{ type: 'bold', offset: 3, length: 5 }],
    photo: [{ file_id: 'small' }, { file_id: 'BIG' }],
    reply_markup: { inline_keyboard: [
      [{ text: '⬇️ فایل', url: 'https://t.me/Janfadaxxxbot?start=f1', style: 'primary' }],
      [{ text: 'callback', callback_data: 'x' }],
    ] },
  }, 10);
  assert.equal(snap.id, 10);
  assert.deepEqual(snap.media, { type: 'photo', fileId: 'BIG' });
  assert.equal(snap.spoiler, true);
  assert.equal(snap.buttons.length, 1);
  assert.equal(snap.buttons[0][0].style, 'primary');
  assert.equal(snapshotFromMessage({ message_id: 1, poll: {} }, 1), null);
});

test('backup: parse post links and target channels', () => {
  assert.deepEqual(parsePostLink('https://t.me/c/5947719477/10'), { chatId: '-1005947719477', msgId: 10 });
  assert.deepEqual(parsePostLink('120'), { msgId: 120 });
  assert.equal(parseTargetChannel('-1006000755352'), '-1006000755352');
  assert.equal(parseTargetChannel('https://t.me/JanfadaNew'), '@JanfadaNew');
  assert.equal(parseTargetChannel('https://t.me/c/6000755352/4'), '-1006000755352');
  assert.equal(parseTargetChannel('https://t.me/+BkDGiZwrHXZkZDE8'), null);
});

test('backup: restore payload order fields, spoiler, custom_emoji stripped', () => {
  const { method, payload } = restorePayload({
    id: 3, caption: 'hi', spoiler: true, media: { type: 'photo', fileId: 'F' },
    captionEntities: [
      { type: 'custom_emoji', offset: 0, length: 2, custom_emoji_id: '9' },
      { type: 'bold', offset: 0, length: 2 },
    ],
    buttons: [[{ text: '⬇️', url: 'https://e.com', style: 'primary' }]],
  }, '-100999');
  assert.equal(method, 'sendPhoto');
  assert.equal(payload.photo, 'F');
  assert.equal(payload.has_spoiler, true);
  assert.equal(payload.disable_notification, true);
  assert.deepEqual(payload.caption_entities, [{ type: 'bold', offset: 0, length: 2 }]);
  assert.equal(payload.reply_markup.inline_keyboard[0][0].url, 'https://e.com');
});

test('backup: channel_post from main captured, other channels ignored', async () => {
  const env = mockEnv(); env.BK_SLEEP_MS = 0;
  const calls = []; const restore = mockFetch(calls);
  try {
    await handleUpdate({ channel_post: {
      chat: { id: -1005947719477, type: 'channel' }, message_id: 7,
      caption: 'film', photo: [{ file_id: 'P7' }],
    } }, env, ORIGIN);
    assert.ok(env._store.get('bk:post:7'));
    assert.deepEqual(JSON.parse(env._store.get('bk:index')), [7]);
    await handleUpdate({ channel_post: {
      chat: { id: -1006000755352, type: 'channel' }, message_id: 8, text: 'zapas',
    } }, env, ORIGIN);
    assert.equal(env._store.get('bk:post:8'), undefined);
  } finally { restore(); }
});

test('backup: backfill batch probes, skips misses/known, deletes probes, completes', async () => {
  const env = mockEnv(); env.BK_SLEEP_MS = 0;
  env._store.set('bk:index', JSON.stringify([2]));
  env._store.set('bk:post:2', JSON.stringify({ id: 2, text: 'old' }));
  env._store.set('bk:job', JSON.stringify({
    status: 'running', nonce: 'n', chatId: CHAT, nextId: 1, endId: 4,
    found: 0, missed: 0, consecutiveMiss: 0, progressMsgId: 0,
  }));
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const body = JSON.parse(init.body || '{}');
    calls.push({ url: String(url), body });
    if (String(url).endsWith('/forwardMessage')) {
      if (body.message_id === 3) {
        return { status: 400, json: async () => ({ ok: false, error_code: 400, description: 'Bad Request: message to forward not found' }) };
      }
      return { status: 200, json: async () => ({ ok: true, result: {
        message_id: 900 + body.message_id, forward_date: 100,
        caption: `post ${body.message_id}`, photo: [{ file_id: `P${body.message_id}` }],
      } }) };
    }
    return { status: 200, json: async () => ({ ok: true, result: { message_id: 1 } }) };
  };
  try {
    const job = await runBackfillBatch(env);
    assert.equal(job.status, 'done');
    assert.equal(job.found, 2); // ids 1 and 4 (2 known, 3 missing)
    assert.equal(job.missed, 1);
    assert.deepEqual(JSON.parse(env._store.get('bk:index')), [1, 2, 4]);
    assert.equal(calls.filter((c) => c.url.endsWith('/deleteMessage')).length, 2);
    assert.ok(!calls.some((c) => c.url.endsWith('/forwardMessage') && c.body.message_id === 2));
  } finally { globalThis.fetch = realFetch; }
});

test('backup: restore replays in order, checkpoints, rerun dedupes via rs:done', async () => {
  const env = mockEnv(); env.BK_SLEEP_MS = 0;
  for (const id of [1, 2, 4]) {
    env._store.set(`bk:post:${id}`, JSON.stringify({
      id, caption: `p${id}`, captionEntities: [], buttons: [],
      media: { type: 'photo', fileId: `P${id}` }, spoiler: false,
    }));
  }
  env._store.set('bk:index', JSON.stringify([1, 2, 4]));
  env._store.set('rs:job', JSON.stringify({
    status: 'running', nonce: 'n', chatId: CHAT, target: '-100999',
    ids: [1, 2, 4], nextIdx: 0, done: 0, failed: [], restoredUpTo: 0, progressMsgId: 0,
  }));
  const calls = []; const restore = mockFetch(calls);
  try {
    const job = await runRestoreBatch(env);
    assert.equal(job.status, 'done');
    assert.equal(job.done, 3);
    const photos = calls.filter((c) => c.url.endsWith('/sendPhoto')).map((c) => c.body.photo);
    assert.deepEqual(photos, ['P1', 'P2', 'P4']); // original order
    const rec = JSON.parse(env._store.get('rs:done:-100999'));
    assert.equal(rec.upTo, 4);
    assert.equal(rec.done, 3);
  } finally { restore(); }
});

test('caption: ends with channel id line, never duplicated', () => {
  assert.ok(buildCaption(base).endsWith('🆔 @Janfadaxxx'));
  const withId = buildCaption({ ...base, note: 'کانال زاپاس @Janfadaxxx' });
  assert.equal(withId.split('@Janfadaxxx').length - 1, 1);
  assert.ok(buildCaption({ studio: '', series: '', title: '', date: '', stars: [], note: '', newRelease: false })
    .endsWith('🆔 @Janfadaxxx'));
});

test('daily backup: starts incremental scan after last stored id, records state', async () => {
  const env = mockEnv(); env.BK_SLEEP_MS = 0; env.BK_CHAIN_MS = 0;
  env._store.set('bk:index', JSON.stringify([3, 5]));
  env._store.set('bk:post:3', JSON.stringify({ id: 3, text: 'a' }));
  env._store.set('bk:post:5', JSON.stringify({ id: 5, text: 'b' }));
  const calls = []; const restore = mockFetch(calls);
  try {
    const r = await runDailyBackup(env, null, ORIGIN);
    assert.equal(r.started, true);
    assert.equal(r.fromId, 6);
    const job = JSON.parse(env._store.get('bk:job'));
    assert.equal(job.daily, true);
    assert.equal(job.nextId, 6);
    const daily = JSON.parse(env._store.get('bk:daily'));
    assert.equal(daily.status, 'running');
    assert.equal(daily.total, 2);
    assert.equal(daily.lastId, 5);
    assert.ok(daily.lastRunAt > 0);
  } finally { restore(); }
});

test('daily backup: skips while manual scan or restore is running', async () => {
  const env = mockEnv(); env.BK_SLEEP_MS = 0; env.BK_CHAIN_MS = 0;
  env._store.set('bk:job', JSON.stringify({ status: 'running', nonce: 'm', chatId: CHAT, nextId: 9 }));
  const calls = []; const restore = mockFetch(calls);
  try {
    const r = await runDailyBackup(env, null, ORIGIN);
    assert.equal(r.skipped, true);
    assert.equal(JSON.parse(env._store.get('bk:job')).nonce, 'm'); // manual job untouched
    assert.equal(JSON.parse(env._store.get('bk:daily')).status, 'skipped');
  } finally { restore(); }
});

test('daily backup: file delivered to admin + notify channel even when nothing new; deduped same day', async () => {
  const mk = (foundIds) => {
    const env = mockEnv(); env.BK_SLEEP_MS = 0;
    env._store.set('bk:index', JSON.stringify([5]));
    env._store.set('bk:post:5', JSON.stringify({ id: 5, text: 'b' }));
    env._store.set('bk:job', JSON.stringify({
      status: 'running', daily: true, nonce: 'd', chatId: CHAT,
      nextId: 6, endId: 7, found: 0, missed: 0, consecutiveMiss: 0, progressMsgId: 0,
    }));
    const calls = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url, init = {}) => {
      if (String(url).endsWith('/sendDocument')) {
        calls.push({ url: String(url), chatId: init.body.get('chat_id'), caption: init.body.get('caption') });
        return { status: 200, json: async () => ({ ok: true, result: { message_id: 7 } }) };
      }
      const body = JSON.parse(init.body || '{}');
      calls.push({ url: String(url), body });
      if (String(url).endsWith('/forwardMessage')) {
        if (!foundIds.includes(body.message_id)) {
          return { status: 400, json: async () => ({ ok: false, error_code: 400, description: 'Bad Request: message to forward not found' }) };
        }
        return { status: 200, json: async () => ({ ok: true, result: {
          message_id: 900 + body.message_id, caption: `p${body.message_id}`, photo: [{ file_id: 'P' }],
        } }) };
      }
      return { status: 200, json: async () => ({ ok: true, result: { message_id: 1 } }) };
    };
    return { env, calls, restore: () => { globalThis.fetch = realFetch; } };
  };
  let t = mk([]);
  try {
    const job = await runBackfillBatch(t.env);
    assert.equal(job.status, 'done');
    const docs = t.calls.filter((c) => c.url.endsWith('/sendDocument'));
    assert.equal(docs.length, 2); // admin DM + notification channel copy
    assert.match(docs[0].caption, /بکاپ روزانه/);
    assert.equal(docs[1].chatId, '-1005796204134');
    const daily = JSON.parse(t.env._store.get('bk:daily'));
    assert.equal(daily.status, 'ok');
    assert.equal(daily.lastFound, 0);
    assert.ok(daily.lastSuccessAt > 0);
    assert.ok(daily.lastFileDay);
    // gap scan for ids below first stored (5) queued once
    const gap = JSON.parse(t.env._store.get('bk:job'));
    assert.equal(gap.gap, true); assert.equal(gap.nextId, 1); assert.equal(gap.endId, 4);
  } finally { t.restore(); }
  t = mk([6, 7]);
  try {
    const job = await runBackfillBatch(t.env);
    assert.equal(job.found, 2);
    const docs = t.calls.filter((c) => c.url.endsWith('/sendDocument'));
    assert.equal(docs.length, 2);
    assert.match(docs[0].caption, /پست جدید امروز: <b>2<\/b>/);
    assert.equal(JSON.parse(t.env._store.get('bk:daily')).lastId, 7);
  } finally { t.restore(); }
});

test('backup UX: bk_go sends backup FILE in seconds, no scan UI', async () => {
  const env = mockEnv(); env.BK_SLEEP_MS = 0;
  env._store.set('bk:index', JSON.stringify([10]));
  env._store.set('bk:post:10', JSON.stringify({
    id: 10, date: 1, caption: '🎬 فیلم', captionEntities: [],
    media: { type: 'photo', fileId: 'P10' }, spoiler: true,
    buttons: [[{ text: '⬇️ دانلود', url: 'https://example.com/f', style: 'primary' }]],
  }));
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith('/sendDocument')) {
      const form = init.body;
      calls.push({ url: u, filename: form.get('document')?.name, caption: form.get('caption'),
        text: await form.get('document').text() });
      return { status: 200, json: async () => ({ ok: true, result: { message_id: 42 } }) };
    }
    const body = JSON.parse(init.body || '{}');
    calls.push({ url: u, body });
    if (u.endsWith('/forwardMessage')) {
      return { status: 400, json: async () => ({ ok: false, error_code: 400, description: 'Bad Request: message to forward not found' }) };
    }
    return { status: 200, json: async () => ({ ok: true, result: { message_id: 1 } }) };
  };
  try {
    await handleUpdate({ callback_query: {
      id: 'c1', from: { id: 1972699756 }, data: 'bk_go',
      message: { message_id: 5, chat: { id: CHAT } },
    } }, env, ORIGIN, null);
    const doc = calls.find((c) => c.url.endsWith('/sendDocument'));
    assert.ok(doc, 'backup document sent immediately');
    assert.match(doc.filename, /^janfada-backup-\d{4}-\d{2}-\d{2}\.json$/);
    assert.match(doc.caption, /تعداد پست: <b>1<\/b>/);
    assert.match(doc.caption, /از پست 10 تا 10/);
    const data = JSON.parse(doc.text);
    assert.equal(data.kind, 'janfada-channel-backup');
    assert.equal(data.count, 1);
    assert.equal(data.posts[0].media.fileId, 'P10');
    assert.equal(data.posts[0].buttons[0][0].url, 'https://example.com/f');
    // background scan ensured silently (incremental from 11), no scan messages
    const job = JSON.parse(env._store.get('bk:job'));
    assert.equal(job.silent, true);
    assert.ok(!calls.some((c) => /اسکن/.test(c.body?.text || '')));
    // panel has no scan button
    assert.ok(!JSON.stringify(panelKeyboard()).includes('اسکن'));
  } finally { globalThis.fetch = realFetch; }
});

test('backup export/import roundtrip merges snapshots', async () => {
  assert.match(backupFilename(Date.UTC(2026, 11, 18, 20, 0)), /^janfada-backup-2026-12-18\.json$/);
  const data = buildBackupExport(
    [{ id: 7, caption: 'b' }, { id: 3, caption: 'a' }],
    { channelId: '-1005947719477', now: Date.UTC(2026, 11, 18) });
  assert.equal(data.count, 2);
  assert.equal(data.firstPostId, 3);
  assert.equal(data.lastPostId, 7);
  assert.deepEqual(data.posts.map((p) => p.id), [3, 7]);
  const env = mockEnv();
  env._store.set('bk:index', JSON.stringify([3]));
  const r = await importBackupData(env, data);
  assert.equal(r.imported, 2);
  assert.equal(r.total, 2);
  assert.deepEqual(JSON.parse(env._store.get('bk:index')), [3, 7]);
  await assert.rejects(() => importBackupData(env, { nope: 1 }));
});

// ---- cover maker (Carter 2026-12-19) ----
import { parseNaughtySlug, sweetAlbumUrl, COVER_SITES } from '../worker.js';

test('cover: parseNaughtySlug fake-college example', () => {
  const p = parseNaughtySlug('https://www.naughtyblog.st/fake-college-katy-rose-daruma-rai/');
  assert.equal(p.studio, 'Fake College');
  assert.equal(p.studioSlug, 'fake-college');
  assert.equal(p.rest, 'katy-rose-daruma-rai');
  const p2 = parseNaughtySlug('https://naughtyblog.me/onlytarts-lika-lovelle-santas-little-slut/');
  assert.equal(p2.studio, 'Onlytarts');
  assert.equal(parseNaughtySlug('https://www.naughtyblog.st/only-tarts-lika-lovelle/').studio, 'Only Tarts');
  assert.equal(parseNaughtySlug('https://example.com/fake-college-x/'), null);
  assert.equal(parseNaughtySlug('not a url'), null);
});

test('cover: sweetAlbumUrl pattern /model/model-studio-title/', () => {
  assert.equal(
    sweetAlbumUrl('Lika Lovelle', 'onlytarts', 'santas-little-slut'),
    'https://sweet-pornstars.com/lika-lovelle/lika-lovelle-onlytarts-santas-little-slut/');
  assert.equal(
    sweetAlbumUrl('Katy Rose', 'fake-college', 'stuck-in-a-desk-chair'),
    'https://sweet-pornstars.com/katy-rose/katy-rose-fakecollege-stuck-in-a-desk-chair/');
});

test('cover: panel has blue /cover button, six sites listed (live)', () => {
  const flat = panelKeyboard().inline_keyboard.flat();
  const coverBtn = flat.find((b) => b.callback_data === 'cover_maker');
  assert.ok(coverBtn && coverBtn.style === 'primary' && coverBtn.text.includes('/cover'));
  assert.ok(coverBtn.text.includes('پیدا کردن آلبوم عکس'));
  assert.equal(COVER_SITES.length, 6); // live since 2026-12-21 assert.ok(!COVER_SITES.some((x) => /Lens|Yandex|Bing|TinEye/.test(x)));
});

test('menu: COMMANDS has cover exactly once (blue menu button list)', () => {
  const names = COMMANDS.map((c) => c.command);
  assert.deepEqual(names, ['start', 'cover', 'queue', 'magnet', 'brain', 'backup', 'notifytest', 'restore', 'help', 'cancel']);
  assert.equal(names.filter((n) => n === 'cover').length, 1);
  assert.ok(COMMANDS.find((c) => c.command === 'cover').description.includes('پیدا کردن آلبوم عکس'));
  assert.ok(COMMANDS_VERSION.length > 0);
});

test('menu: ensureCommands sets commands+menu button once per version (KV flag)', async () => {
  const store = new Map(); const calls = [];
  const env = { BOT_TOKEN: 'x', POSTBOT_KV: {
    get: async (k) => store.get(k) || null,
    put: async (k, v) => store.set(k, v),
  } };
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    calls.push({ url: String(url), body: JSON.parse(opts.body) });
    return { json: async () => ({ ok: true, result: true }) };
  };
  try {
    assert.equal(await ensureCommands(env), true);
    assert.equal(await ensureCommands(env), false); // KV flag: no repeat
  } finally { globalThis.fetch = origFetch; }
  assert.equal(calls.length, 2);
  assert.ok(calls[0].url.endsWith('/setMyCommands'));
  assert.deepEqual(calls[0].body.commands.map((c) => c.command),
    ['start', 'cover', 'queue', 'magnet', 'brain', 'backup', 'notifytest', 'restore', 'help', 'cancel']);
  assert.ok(calls[1].url.endsWith('/setChatMenuButton'));
  assert.deepEqual(calls[1].body.menu_button, { type: 'commands' });
});

test('runner fetch url validation: public http/https only', () => {
  assert.equal(isPublicFetchUrl('https://sweet-pornstars.com/a/b/'), true);
  assert.equal(isPublicFetchUrl('http://auntmia.com/search/?q=x'), true);
  assert.equal(isPublicFetchUrl('https://127.0.0.1/admin'), false);
  assert.equal(isPublicFetchUrl('https://10.0.0.1/'), false);
  assert.equal(isPublicFetchUrl('https://localhost:8787/'), false);
  assert.equal(isPublicFetchUrl('https://user:pass@example.com/'), false);
  assert.equal(isPublicFetchUrl('file:///etc/passwd'), false);
  assert.equal(isPublicFetchUrl('https://example.com:8080/'), false);
  assert.equal(isPublicFetchUrl('not a url'), false);
});

// ---- automation Phase 1: prefilled draft ----
test('draft: internal endpoint auth/validation/dedupe + resume skips link stages', async () => {
  const env = mockEnv();
  env.AUTO_KEY = 'autokey';
  const calls = [];
  const restore = mockFetch(calls);
  const links = {
    screenshot: 'https://t.me/Janfadaxxxbot?start=f1_x',
    teaser: 'https://t.me/Janfadaxxxbot?start=f2_x',
    video: 'https://t.me/Janfadaxxxbot?start=f3_x',
    direct: 'https://t.me/Janfadaxxxbot?start=d1_x',
  };
  const post = (body, key = 'autokey') => handleInternalDraft(new Request('https://x/internal/draft', {
    method: 'POST', headers: { 'x-auto-key': key, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }), env);
  try {
    assert.equal((await post({ job_id: 'job1', links }, 'wrong')).status, 403);
    assert.equal((await post({ job_id: 'bad id!', links })).status, 400);
    assert.equal((await post({ job_id: 'job1', links: { ...links, direct: 'http://x' } })).status, 400);
    const r1 = await post({ job_id: 'job1', links, title: 'Film Title' });
    assert.equal(r1.status, 200);
    assert.equal((await r1.json()).deduped, false);
    const dmCount = calls.filter((c) => c.url.includes('sendMessage')).length;
    const r2 = await post({ job_id: 'job1', links, title: 'Film Title' });
    assert.equal((await r2.json()).deduped, true);
    assert.equal(calls.filter((c) => c.url.includes('sendMessage')).length, dmCount, 'no second DM');
    // Resume: cover prompt, links prefilled in session
    await handleUpdate(cb('draft_resume:job1'), env, ORIGIN);
    let sess = JSON.parse(env._store.get(`sess:${U}`));
    assert.equal(sess.step, 'cover');
    assert.equal(sess.draftJobId, 'job1');
    assert.equal(sess.data.screenshots, links.screenshot);
    assert.equal(sess.data.downloads[0].fileUrl, links.video);
    assert.equal(sess.data.downloads[0].directUrl, links.direct);
    // Walk metadata stages; after stars it must jump to note (no quality/link stages)
    await handleUpdate(cb('skip_cover'), env, ORIGIN);
    await handleUpdate(cb('new_done'), env, ORIGIN);
    await handleUpdate(msg({ text: 'Brazzers' }), env, ORIGIN);
    await handleUpdate(cb('skip_series'), env, ORIGIN);
    await handleUpdate(msg({ text: 'Film Title' }), env, ORIGIN);
    await handleUpdate(cb('skip_date'), env, ORIGIN);
    await handleUpdate(cb('skip_stars'), env, ORIGIN);
    sess = JSON.parse(env._store.get(`sess:${U}`));
    assert.equal(sess.step, 'note', 'link stages skipped');
    await handleUpdate(cb('skip_note'), env, ORIGIN);
    sess = JSON.parse(env._store.get(`sess:${U}`));
    assert.equal(sess.step, 'preview');
    // Publish (text-only) marks draft published; resume then refused
    await handleUpdate(cb('publish'), env, ORIGIN);
    const draft = JSON.parse(env._store.get(draftKey('job1')));
    assert.equal(draft.status, 'published');
    await handleUpdate(cb('draft_resume:job1'), env, ORIGIN);
    assert.equal(env._store.get(`sess:${U}`), undefined, 'published draft not reactivated');
  } finally { restore(); }
});

test('draft: resume does not clobber an active manual session without force', async () => {
  const env = mockEnv();
  env.AUTO_KEY = 'autokey';
  const calls = [];
  const restore = mockFetch(calls);
  try {
    await handleInternalDraft(new Request('https://x/internal/draft', {
      method: 'POST', headers: { 'x-auto-key': 'autokey', 'content-type': 'application/json' },
      body: JSON.stringify({ job_id: 'job2', links: {
        screenshot: 'https://t.me/b?start=f1', teaser: 'https://t.me/b?start=f2',
        video: 'https://t.me/b?start=f3', direct: 'https://t.me/b?start=d1',
      } }),
    }), env);
    await handleUpdate(cb('new'), env, ORIGIN); // manual session
    await handleUpdate(cb('draft_resume:job2'), env, ORIGIN);
    let sess = JSON.parse(env._store.get(`sess:${U}`));
    assert.equal(sess.draftJobId, undefined, 'manual session kept');
    await handleUpdate(cb('draft_force:job2'), env, ORIGIN);
    sess = JSON.parse(env._store.get(`sess:${U}`));
    assert.equal(sess.draftJobId, 'job2');
  } finally { restore(); }
});

// ---- Phase 2: NaughtyBlog extraction + editable preview + merge ----
import {
  parseNaughtyBlogPage, joinSiteName, parseReleasedDate, filmKeyFromNbUrl,
  slugFromNbUrl, isNaughtyBlogUrl, handleInternalExtract, editPreviewKeyboard,
  linksComplete, metaKey, sanitizeMetadata, handleRunnerDone,
} from '../worker.js';

const EVIL_HTML = `<html><head>
<meta property="og:title" content="Evil Angel - Breiny Zoe - Hardcore Reverse Orgy 4on6">
<meta property="og:image" content="https://www.naughtyblog.st/wp-content/uploads/og.jpg">
</head><body>
<header><img src="https://www.naughtyblog.st/logo.png" alt="site logo"></header>
<article>
<img src="https://www.naughtyblog.st/wp-content/uploads/2026/12/cover-800x450.jpg"
     srcset="https://www.naughtyblog.st/wp-content/uploads/2026/12/cover-400x225.jpg 400w, https://www.naughtyblog.st/wp-content/uploads/2026/12/cover-1600x900.jpg 1600w">
<p>Breiny Zoe, Jasminy Villar, Molly Smith, Rebeca Villar, Sofia Smith &amp; Yessica Bunny - Hardcore Reverse Orgy 4on6</p>
<p>Site: <a href="https://www.naughtyblog.st/site/evil-angel/">Evil Angel</a></p>
<p>Cast: Molly Smith, Breiny Zoe, Jasminy Villar, Rebeca Villar, Sofia Smith, Yessica Bunny</p>
<p>Released: December 16, 2026</p>
<p>Posted: December 18, 2026</p>
<p>Categories: Anal, Group</p>
</article></body></html>`;

const CUM_HTML = `<html><head>
<meta property="og:title" content="PornPros - Juniper Ren - Wild Ride">
</head><body><article>
<img src="https://www.naughtyblog.st/wp-content/uploads/juniper.jpg">
<p>Juniper Ren - Wild Ride</p>
<p>Site: Cum 4K, PornPros</p>
<p>Cast: Juniper Ren</p>
<p>Released: December 17, 2026</p>
<p>Categories: POV</p>
</article></body></html>`;

test('phase2 parser: EvilAngel 6 stars, under-cover order, exact filename', () => {
  const m = parseNaughtyBlogPage(EVIL_HTML, 'https://www.naughtyblog.st/evil-angel-hardcore/');
  assert.equal(m.studio, 'EvilAngel');
  assert.equal(m.series, '');
  assert.equal(m.title, 'Hardcore Reverse Orgy 4on6');
  assert.deepEqual(m.stars, ['Breiny Zoe', 'Jasminy Villar', 'Molly Smith',
    'Rebeca Villar', 'Sofia Smith', 'Yessica Bunny'], 'under-cover order, not Cast order');
  assert.equal(m.date, '2026-12-16', 'Released, not Posted');
  assert.equal(m.coverUrl,
    'https://www.naughtyblog.st/wp-content/uploads/2026/12/cover-1600x900.jpg',
    'largest srcset variant, logo skipped');
  assert.equal(m.filename,
    '@Janfadaxxx Breiny Zoe, Jasminy Villar, Molly Smith, Rebeca Villar, Sofia Smith & Yessica Bunny - Hardcore Reverse Orgy 4on6.mp4');
  assert.deepEqual(m.missing, []);
  const cap = buildCaption({ ...m, newRelease: true, note: '' });
  assert.match(cap, /<code>EvilAngel<\/code>/);
  assert.match(cap, /#EvilAngel #BreinyZoe/);
  assert.ok(!cap.includes('Anal'), 'Categories ignored');
});

test('phase2 parser: Cum 4K sub-series + PornPros main, Juniper Ren', () => {
  const m = parseNaughtyBlogPage(CUM_HTML, 'https://www.naughtyblog.st/cum4k-juniper-ren-wild-ride/');
  assert.equal(m.studio, 'PornPros');
  assert.equal(m.series, 'Cum4k');
  assert.equal(m.title, 'Wild Ride');
  assert.deepEqual(m.stars, ['Juniper Ren']);
  assert.equal(m.date, '2026-12-17');
  assert.equal(m.filename, '@Janfadaxxx Juniper Ren - Wild Ride.mp4');
  const cap = buildCaption({ ...m, newRelease: true, note: '' });
  assert.match(cap, /<code>PornPros<\/code> • <code>Cum4k<\/code>/, 'main first, joined');
  assert.match(cap, /#PornPros #Cum4k #JuniperRen/);
});

test('phase2 parser: missing fields reported, filename reconstructed', () => {
  const html = `<html><head><meta property="og:title" content="Brazzers - Just A Title"></head>
<body><article><p>Site: Brazzers</p></article></body></html>`;
  const m = parseNaughtyBlogPage(html, 'https://naughtyblog.me/brazzers-just-a-title/');
  assert.equal(m.studio, 'Brazzers');
  assert.equal(m.title, 'Just A Title');
  assert.deepEqual(m.stars, []);
  assert.equal(m.date, '');
  assert.equal(m.coverUrl, '');
  assert.ok(m.missing.includes('stars'));
  assert.ok(m.missing.includes('date'));
  assert.ok(m.missing.includes('coverUrl'));
  assert.ok(m.missing.includes('underCoverLine'));
  assert.equal(m.filename, '@Janfadaxxx Just A Title.mp4');
});

test('phase2 parser: r.jina.ai markdown', () => {
  const md = [
    'Title: PornPros - Juniper Ren - Wild Ride',
    'URL Source: https://www.naughtyblog.st/cum4k-juniper-ren-wild-ride/',
    'Markdown Content:',
    '![Image 1](https://www.naughtyblog.st/wp-content/uploads/logo.png)',
    '![Image 2](https://cdn.example.com/wp-content/uploads/cover.jpg)',
    'Juniper Ren - Wild Ride',
    '**Site:** [Cum 4K](https://www.naughtyblog.st/site/cum-4k/), [PornPros](https://www.naughtyblog.st/site/pornpros/)',
    '**Cast:** Juniper Ren',
    '**Released:** December 17, 2026',
    '**Categories:** POV',
  ].join('\n');
  const m = parseNaughtyBlogPage(md, 'https://www.naughtyblog.st/cum4k-juniper-ren-wild-ride/');
  assert.equal(m.studio, 'PornPros');
  assert.equal(m.series, 'Cum4k');
  assert.equal(m.title, 'Wild Ride');
  assert.deepEqual(m.stars, ['Juniper Ren']);
  assert.equal(m.date, '2026-12-17');
  assert.equal(m.coverUrl, 'https://cdn.example.com/wp-content/uploads/cover.jpg');
  assert.equal(m.filename, '@Janfadaxxx Juniper Ren - Wild Ride.mp4');
  assert.deepEqual(m.missing, []);
});

test('phase2: joinSiteName + parseReleasedDate + filmKey normalization', async () => {
  assert.equal(joinSiteName('Evil Angel'), 'EvilAngel');
  assert.equal(joinSiteName('Cum 4K'), 'Cum4k');
  assert.equal(joinSiteName('PornPros'), 'PornPros');
  assert.equal(joinSiteName('cum 4k'), 'Cum4k');
  assert.equal(joinSiteName('ZZSeries'), 'ZZSeries');
  assert.equal(parseReleasedDate('December 16, 2026'), '2026-12-16');
  assert.equal(parseReleasedDate('16 December 2026'), '2026-12-16');
  assert.equal(parseReleasedDate('Dec 2, 2026'), '2026-12-02');
  assert.equal(parseReleasedDate('2026-12-16'), '2026-12-16');
  assert.equal(parseReleasedDate('garbage'), '');
  const k1 = await filmKeyFromNbUrl('https://www.naughtyblog.st/evil-angel-hardcore/');
  const k2 = await filmKeyFromNbUrl('https://naughtyblog.me/evil-angel-hardcore');
  const k3 = await filmKeyFromNbUrl('https://www.naughtyblog.st/other-film/');
  assert.match(k1, /^[0-9a-f]{16}$/);
  assert.equal(k1, k2, 'same slug across domains/www');
  assert.notEqual(k1, k3);
  assert.equal(slugFromNbUrl('https://evil.com/evil-angel-hardcore/'), '');
  assert.equal(isNaughtyBlogUrl('https://naughtyblog.st.evil.com/x-y/'), false);
  assert.equal(isNaughtyBlogUrl('http://www.naughtyblog.st/x-y/'), false);
  assert.equal(isNaughtyBlogUrl('https://www.naughtyblog.st/category/evil-angel/'), false);
});

// Extraction is runner-only: the Worker must never fetch NaughtyBlog or
// r.jina.ai itself. Any such call is recorded (and answered 403) so
// directNbCalls() assertions catch a regression.
function mockFetchNb(calls, html, { nbStatus = 403 } = {}) {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const body = init.body ? JSON.parse(init.body) : {};
    calls.push({ url: u, body });
    if (u.includes('api.github.com')) {
      return { status: 204, text: async () => '', json: async () => ({}) };
    }
    if (u.includes('api.telegram.org')) {
      return { status: 200, text: async () => '',
        json: async () => ({ ok: true, result: { message_id: 777 } }) };
    }
    return { status: nbStatus, url: u, text: async () => html,
      json: async () => ({}) };
  };
  return () => { globalThis.fetch = realFetch; };
}

const directNbCalls = (calls) => calls.filter((c) => {
  try {
    const h = new URL(c.url).hostname;
    return h.endsWith('naughtyblog.st') || h.endsWith('naughtyblog.me')
      || h === 'r.jina.ai';
  } catch { return false; }
});

// Simulate the GitHub runner finishing nb_extract with page text.
async function completeNbExtract(env, calls, text) {
  const dispatch = calls.filter((c) => c.body.client_payload?.kind === 'nb_extract').at(-1);
  assert.ok(dispatch, 'nb_extract dispatched to runner');
  const p = dispatch.body.client_payload;
  return handleRunnerDone(new Request('https://x/runner/done', {
    method: 'POST',
    headers: { 'x-runner-key': env.RUNNER_KEY, 'content-type': 'application/json' },
    body: JSON.stringify({
      kind: 'nb_extract', job_id: p.job_id, film_key: p.film_key,
      ok: true, text, final_url: p.nb_url,
      diag: ['رانر r.jina.ai → 200، نشانگرها هست'],
    }),
  }), env);
}

test('phase2 extract endpoint: auth, allowlist, dedupe, edited preserved', async () => {
  const env = mockEnv(); env.AUTO_KEY = 'autokey';
  const calls = [];
  const restore = mockFetchNb(calls, EVIL_HTML);
  const post = (body, key = 'autokey') => handleInternalExtract(
    new Request('https://x/internal/extract', {
      method: 'POST', headers: { 'x-auto-key': key, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }), env);
  const nb = 'https://www.naughtyblog.st/evil-angel-hardcore-reverse-orgy/';
  try {
    assert.equal((await post({ nb_url: nb }, 'wrong')).status, 403);
    assert.equal((await post({ nb_url: 'https://example.com/x-y/' })).status, 400);
    assert.equal((await post({ nb_url: 'https://naughtyblog.st.evil.com/x-y/' })).status, 400);
    const r1 = await post({ nb_url: nb });
    assert.equal(r1.status, 200);
    const j1 = await r1.json();
    assert.equal(j1.ok, true);
    assert.equal(j1.pending, true, 'straight to runner, no direct route');
    assert.match(j1.film_key, /^[0-9a-f]{16}$/);
    assert.equal(directNbCalls(calls).length, 0, 'zero Worker NB/jina fetch');
    await completeNbExtract(env, calls, EVIL_HTML);
    const j1b = await (await post({ nb_url: nb })).json();
    assert.equal(j1b.meta.studio, 'EvilAngel');
    assert.equal(j1b.deduped, true, 'cached after runner callback');
    const rec = JSON.parse(env._store.get(metaKey(j1.film_key)));
    assert.equal(rec.status, 'ready');
    assert.equal(rec.slug, 'evil-angel-hardcore-reverse-orgy');
    const r2 = await post({ nb_url: 'https://naughtyblog.me/evil-angel-hardcore-reverse-orgy/' });
    const j2 = await r2.json();
    assert.equal(j2.film_key, j1.film_key);
    assert.equal(j2.deduped, true);
    // Carter edited the title: re-extract must not overwrite it.
    rec.edited = true; rec.meta.title = 'Edited Title';
    env._store.set(metaKey(j1.film_key), JSON.stringify(rec));
    const j3 = await (await post({ nb_url: nb })).json();
    assert.equal(j3.meta.title, 'Edited Title');
    assert.equal(j3.deduped, true);
  } finally { restore(); }
});

test('phase2 extract: straight to runner pending (zero direct fetch), callback completes', async () => {
  const env = mockEnv(); env.AUTO_KEY = 'autokey'; env.RUNNER_KEY = 'runnerkey';
  env.WORKER_URL = 'https://janfada-post-bot.example.workers.dev';
  const calls = [];
  const restore = mockFetchNb(calls, '<html>Just a moment... captcha</html>', { nbStatus: 403 });
  const nb = 'https://www.naughtyblog.st/evil-angel-hardcore-reverse-orgy/';
  const post = () => handleInternalExtract(new Request('https://x/internal/extract', {
    method: 'POST', headers: { 'x-auto-key': 'autokey', 'content-type': 'application/json' },
    body: JSON.stringify({ nb_url: nb }),
  }), env);
  try {
    const r1 = await post();
    assert.equal(r1.status, 200);
    const j1 = await r1.json();
    assert.equal(j1.pending, true, 'runner extraction pending immediately');
    assert.equal(j1.meta, null);
    assert.deepEqual(j1.diag, [], 'no direct-route diagnostics');
    assert.equal(directNbCalls(calls).length, 0, 'zero Worker NB/jina fetch');
    const dispatch = calls.find((c) => c.url.includes('api.github.com'));
    assert.equal(dispatch.body.client_payload.kind, 'nb_extract');
    assert.equal(dispatch.body.client_payload.nb_url, nb);
    assert.equal(dispatch.body.client_payload.base, env.WORKER_URL);
    // Poll while pending: no second dispatch, no refetch hammering.
    const callsBefore = calls.length;
    const j2 = await (await post()).json();
    assert.equal(j2.pending, true);
    assert.equal(calls.length, callsBefore, 'poll served from job store');
    // Runner callback with jina-style markdown completes extraction.
    const md = [
      'Title: Evil Angel - Hardcore Reverse Orgy 4on6',
      '![Image 1](https://www.naughtyblog.st/wp-content/uploads/cover.jpg)',
      'Breiny Zoe, Jasminy Villar & Yessica Bunny - Hardcore Reverse Orgy 4on6',
      '**Site:** Evil Angel',
      '**Cast:** Breiny Zoe, Jasminy Villar, Yessica Bunny',
      '**Released:** December 16, 2026',
    ].join('\n');
    const cb = await handleRunnerDone(new Request('https://x/runner/done', {
      method: 'POST', headers: { 'x-runner-key': 'runnerkey', 'content-type': 'application/json' },
      body: JSON.stringify({
        kind: 'nb_extract', job_id: dispatch.body.client_payload.job_id,
        film_key: j1.film_key, ok: true, text: md, final_url: nb,
        diag: ['رانر www.naughtyblog.st → 403، نشانگر کافی نیست (0)', 'رانر r.jina.ai → 200، نشانگرها هست'],
      }),
    }), env);
    assert.equal((await cb.json()).extracted, true);
    // Next poll returns cached meta, no fetch at all.
    const callsBefore2 = calls.length;
    const j3 = await (await post()).json();
    assert.equal(j3.ok, true);
    assert.equal(j3.meta.studio, 'EvilAngel');
    assert.equal(j3.meta.date, '2026-12-16');
    assert.match(j3.meta.filename, /^@Janfadaxxx Breiny Zoe/);
    assert.equal(calls.length, callsBefore2, 'cached meta, zero fetch');
    // Stale callback for old job id is ignored.
    const stale = await handleRunnerDone(new Request('https://x/runner/done', {
      method: 'POST', headers: { 'x-runner-key': 'runnerkey', 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'nb_extract', job_id: 'stale', film_key: j1.film_key, ok: false, diag: [] }),
    }), env);
    assert.equal((await stale.json()).skipped, true);
  } finally { restore(); }
});

test('downloader-only: links arrive while extracting -> preview auto, meta lands fills it', async () => {
  const env = mockEnv(); env.AUTO_KEY = 'autokey'; env.RUNNER_KEY = 'runnerkey';
  env.WORKER_URL = 'https://janfada-post-bot.example.workers.dev';
  const calls = [];
  const restore = mockFetchNb(calls, '<html>Just a moment...</html>', { nbStatus: 403 });
  try {
    const nb = 'https://www.naughtyblog.st/cum4k-juniper-ren-wild-ride/';
    const ex = await (await handleInternalExtract(new Request('https://x/internal/extract', {
      method: 'POST', headers: { 'x-auto-key': 'autokey', 'content-type': 'application/json' },
      body: JSON.stringify({ nb_url: nb }),
    }), env)).json();
    assert.equal(ex.pending, true);
    assert.equal(directNbCalls(calls).length, 0, 'zero Worker NB/jina fetch');
    // Download finishes first: draft with links + extracting status.
    await handleInternalDraft(new Request('https://x/internal/draft', {
      method: 'POST', headers: { 'x-auto-key': 'autokey', 'content-type': 'application/json' },
      body: JSON.stringify({ job_id: 'jobpend', links: {
      screenshot: 'https://t.me/Janfadaxxxbot?start=f1_x',
      teaser: 'https://t.me/Janfadaxxxbot?start=f2_x',
      video: 'https://t.me/Janfadaxxxbot?start=f3_x',
      direct: 'https://t.me/Janfadaxxxbot?start=d1_x',
    },
        film_key: ex.film_key, nb_url: nb, meta_status: 'extracting' }),
    }), env);
    let sess = JSON.parse(env._store.get(`sess:${U}`));
    assert.equal(sess.step, 'edit_preview', 'preview arrived without resume tap');
    assert.equal(sess.auto.extractPending, true);
    assert.ok(linksComplete(sess.data), '4 links present while waiting');
    // Meta lands: same preview fills + instant cover photo (no runner).
    const md = [
      'Title: PornPros - Juniper Ren - Wild Ride',
      '![Image 1](https://cdn.example.com/wp-content/uploads/cover.jpg)',
      'Juniper Ren - Wild Ride',
      '**Site:** Cum 4K, PornPros',
      '**Cast:** Juniper Ren',
      '**Released:** December 17, 2026',
    ].join('\n');
    await completeNbExtract(env, calls, md);
    sess = JSON.parse(env._store.get(`sess:${U}`));
    assert.equal(sess.step, 'edit_preview');
    assert.equal(sess.data.studio, 'PornPros');
    assert.equal(sess.data.series, 'Cum4k');
    assert.equal(sess.auto.extractPending, false);
    assert.equal(coverDispatches(calls).length, 1,
      'watermark dispatched early when meta/cover lands');
    const preview = calls.filter((c) => c.url.endsWith('/sendPhoto')).at(-1);
    assert.equal(preview.body.photo,
      'https://cdn.example.com/wp-content/uploads/cover.jpg',
      'preview instant with original cover while watermark processes');
    const kb = JSON.stringify(preview.body.reply_markup);
    assert.match(kb, /سانسور/);
    assert.match(kb, /واترمارک: روشن/);
    assert.match(kb, /ثبت/);
  } finally { restore(); }
});

test('downloader-only captcha: links+empty preview+retry, retry success fills same draft', async () => {
  const env = mockEnv(); env.AUTO_KEY = 'autokey'; env.RUNNER_KEY = 'runnerkey';
  env.WORKER_URL = 'https://janfada-post-bot.example.workers.dev';
  const calls = [];
  const restore = mockFetchNb(calls, '<html>Just a moment...</html>', { nbStatus: 403 });
  try {
    const nb = 'https://www.naughtyblog.st/evil-angel-x-y/';
    const ex = await (await handleInternalExtract(new Request('https://x/internal/extract', {
      method: 'POST', headers: { 'x-auto-key': 'autokey', 'content-type': 'application/json' },
      body: JSON.stringify({ nb_url: nb }),
    }), env)).json();
    await handleInternalDraft(new Request('https://x/internal/draft', {
      method: 'POST', headers: { 'x-auto-key': 'autokey', 'content-type': 'application/json' },
      body: JSON.stringify({ job_id: 'jobcap', links: {
      screenshot: 'https://t.me/Janfadaxxxbot?start=f1_x',
      teaser: 'https://t.me/Janfadaxxxbot?start=f2_x',
      video: 'https://t.me/Janfadaxxxbot?start=f3_x',
      direct: 'https://t.me/Janfadaxxxbot?start=d1_x',
    },
        film_key: ex.film_key, nb_url: nb, meta_status: 'extracting' }),
    }), env);
    const failCb = (jobId, filmKey) => handleRunnerDone(new Request('https://x/runner/done', {
      method: 'POST', headers: { 'x-runner-key': 'runnerkey', 'content-type': 'application/json' },
      body: JSON.stringify({
        kind: 'nb_extract', job_id: jobId, film_key: filmKey, ok: false, text: '',
        diag: ['رانر www.naughtyblog.st → 403، نشانگر 0 (Site 0، Cast 0، Released 0)، حجم 5KB، عنوان «Just a moment...»',
          'رانر r.jina.ai → 200، نشانگر 0 (Site 0، Cast 0، Released 0)، حجم 0KB، عنوان «Just a moment...»'],
      }),
    }), env);
    let dispatch = calls.filter((c) => c.body.client_payload?.kind === 'nb_extract').at(-1);
    const r1 = await failCb(dispatch.body.client_payload.job_id,
      dispatch.body.client_payload.film_key);
    assert.equal((await r1.json()).retrying, true, 'auto retry fresh runner');
    dispatch = calls.filter((c) => c.body.client_payload?.kind === 'nb_extract').at(-1);
    await failCb(dispatch.body.client_payload.job_id,
      dispatch.body.client_payload.film_key);
    let sess = JSON.parse(env._store.get(`sess:${U}`));
    assert.equal(sess.step, 'edit_preview', 'empty editable preview, no manual stages');
    assert.equal(sess.draftJobId, 'jobcap');
    assert.ok(linksComplete(sess.data), 'links kept');
    assert.equal(sess.auto.extractFailed, true);
    assert.deepEqual(sess.auto.missing, ['studio', 'title', 'stars', 'date', 'coverUrl']);
    const sent = calls.filter((c) => c.url.includes('api.telegram.org'))
      .map((c) => c.body.text || '').join('\n');
    assert.match(sent, /کپچای/);
    assert.match(JSON.stringify(calls), /nb_retry/);
    assert.ok(!sent.includes('مسیر مستقیم'), 'no direct-route wording');
    assert.equal(directNbCalls(calls).length, 0, 'zero Worker NB/jina fetch');
    // Carter edits title manually, then retry succeeds: edit preserved.
    sess.data.title = 'Manual Title';
    env._store.set(`sess:${U}`, JSON.stringify(sess));
    await handleUpdate(cb('nb_retry'), env, ORIGIN);
    await completeNbExtract(env, calls, EVIL_HTML);
    sess = JSON.parse(env._store.get(`sess:${U}`));
    assert.equal(sess.step, 'edit_preview');
    assert.equal(sess.draftJobId, 'jobcap', 'same draft/preview');
    assert.equal(sess.data.title, 'Manual Title', 'manual edit preserved');
    assert.ok(sess.data.studio, 'studio filled by retry');
    assert.equal(sess.auto.extractFailed, false);
  } finally { restore(); }
});

test('stage-1 gone: no panel button, no /auto, plain NB link -> downloader hint, no extraction', async () => {
  const env = mockEnv(); env.AUTO_KEY = 'autokey';
  const calls = [];
  const restore = mockFetchNb(calls, CUM_HTML);
  try {
    assert.ok(!panelKeyboard().inline_keyboard.flat()
      .some((b) => b.callback_data === 'nb_new'), 'no stage-1 panel button');
    assert.ok(!COMMANDS.some((c) => c.command === 'auto'), 'no /auto command');
    await handleUpdate(msg({ text: 'https://www.naughtyblog.st/cum4k-juniper-ren-wild-ride/' }), env, ORIGIN);
    assert.equal(env._store.get(`sess:${U}`), undefined, 'no intake session');
    assert.ok(!calls.some((c) => c.body.client_payload?.kind === 'nb_extract'),
      'no extraction dispatched');
    let sent = calls.filter((c) => c.url.endsWith('/sendMessage'))
      .map((c) => c.body.text || '').join('\n');
    assert.match(sent, /دانلودر/);
    assert.match(sent, /مگنت/);
    await handleUpdate(msg({ text: '/auto' }), env, ORIGIN);
    sent = calls.filter((c) => c.url.endsWith('/sendMessage'))
      .map((c) => c.body.text || '').join('\n');
    assert.match(sent, /یه پیام/);
    assert.equal(env._store.get(`sess:${U}`), undefined);
  } finally { restore(); }
});

test('downloader-only edit flow: field edits, spoiler authoritative, ثبت publishes', async () => {
  const env = mockEnv(); env.AUTO_KEY = 'autokey';
  const calls = [];
  const restore = mockFetchNb(calls, CUM_HTML);
  try {
    const nb = 'https://www.naughtyblog.st/cum4k-juniper-ren-wild-ride/';
    const ex = await (await handleInternalExtract(new Request('https://x/internal/extract', {
      method: 'POST', headers: { 'x-auto-key': 'autokey', 'content-type': 'application/json' },
      body: JSON.stringify({ nb_url: nb }),
    }), env)).json();
    await completeNbExtract(env, calls, CUM_HTML);
    await handleInternalDraft(new Request('https://x/internal/draft', {
      method: 'POST', headers: { 'x-auto-key': 'autokey', 'content-type': 'application/json' },
      body: JSON.stringify({ job_id: 'jobedit', links: {
        screenshot: 'https://t.me/Janfadaxxxbot?start=f1_x',
        teaser: 'https://t.me/Janfadaxxxbot?start=f2_x',
        video: 'https://t.me/Janfadaxxxbot?start=f3_x',
        direct: 'https://t.me/Janfadaxxxbot?start=d1_x',
      }, film_key: ex.film_key, nb_url: nb, meta_status: 'ok' }),
    }), env);
    // Preview auto-arrived; simulate runner done: preview photo stored.
    const sess0 = JSON.parse(env._store.get(`sess:${U}`));
    sess0.previewFileId = 'PREVIEW1'; sess0.previewMsgId = 42;
    sess0.previewIsPhoto = true; sess0.previewPending = false;
    sess0.watermarkPhotoId = 'PREVIEW1';
    sess0.watermarkCoverKey = sess0.previewCoverKey;
    sess0.previewWatermark = true;
    env._store.set(`sess:${U}`, JSON.stringify(sess0));
    // Edit title
    await handleUpdate(cb('edit_title'), env, ORIGIN);
    await handleUpdate(msg({ text: 'Wild Ride 2' }), env, ORIGIN);
    let sess = JSON.parse(env._store.get(`sess:${U}`));
    assert.equal(sess.step, 'edit_preview');
    assert.equal(sess.data.title, 'Wild Ride 2');
    assert.ok(calls.some((c) => c.url.endsWith('/editMessageCaption')
      && c.body.caption.includes('Wild Ride 2')), 'caption edited in place');
    // Edit studio (main • sub, joined)
    await handleUpdate(cb('edit_studio'), env, ORIGIN);
    await handleUpdate(msg({ text: 'Evil Angel • Cum 4K' }), env, ORIGIN);
    sess = JSON.parse(env._store.get(`sess:${U}`));
    assert.equal(sess.data.studio, 'EvilAngel');
    assert.equal(sess.data.series, 'Cum4k');
    // Spoiler ON via editMessageMedia, then OFF again
    await handleUpdate(cb('edit_spoiler'), env, ORIGIN);
    let media = calls.filter((c) => c.url.endsWith('/editMessageMedia')).at(-1);
    assert.equal(media.body.media.has_spoiler, true);
    assert.equal(media.body.media.media, 'PREVIEW1');
    await handleUpdate(cb('edit_spoiler'), env, ORIGIN);
    media = calls.filter((c) => c.url.endsWith('/editMessageMedia')).at(-1);
    assert.equal(media.body.media.has_spoiler, false);
    sess = JSON.parse(env._store.get(`sess:${U}`));
    assert.equal(sess.data.spoiler, false);
    // New-release toggle + note edit/clear
    await handleUpdate(cb('edit_new'), env, ORIGIN);
    sess = JSON.parse(env._store.get(`sess:${U}`));
    assert.equal(sess.data.newRelease, false);
    await handleUpdate(cb('edit_note'), env, ORIGIN);
    await handleUpdate(msg({ text: 'نکته تست' }), env, ORIGIN);
    await handleUpdate(cb('edit_note'), env, ORIGIN);
    await handleUpdate(msg({ text: '-' }), env, ORIGIN);
    sess = JSON.parse(env._store.get(`sess:${U}`));
    assert.equal(sess.data.note, '');
    await completeCover(env, calls, 'WM_EDIT');
    // ثبت with links -> Phase 3 choice; publish-now publishes.
    await handleUpdate(cb('edit_submit'), env, ORIGIN);
    await handleUpdate(cb('queue_choice_now'), env, ORIGIN);
    const photo = calls.filter((c) => c.url.endsWith('/sendPhoto')
      && c.body.chat_id === '-1005947719477').at(-1);
    assert.ok(photo, 'published to channel');
    assert.equal(photo.body.photo, 'WM_EDIT');
    assert.ok(photo.body.caption.includes('Wild Ride 2'), 'edited title published');
    assert.equal(photo.body.has_spoiler, undefined, 'spoiler OFF authoritative');
    assert.equal(env._store.get(`sess:${U}`), undefined, 'session cleared');
    const draft = JSON.parse(env._store.get(draftKey('jobedit')));
    assert.equal(draft.status, 'published');
  } finally { restore(); }
});

const DRAFT_LINKS = {
  screenshot: 'https://t.me/Janfadaxxxbot?start=f1_x',
  teaser: 'https://t.me/Janfadaxxxbot?start=f2_x',
  video: 'https://t.me/Janfadaxxxbot?start=f3_x',
  direct: 'https://t.me/Janfadaxxxbot?start=d1_x',
};
const postDraft = (env, body) => handleInternalDraft(new Request('https://x/internal/draft', {
  method: 'POST', headers: { 'x-auto-key': 'autokey', 'content-type': 'application/json' },
  body: JSON.stringify(body),
}), env);

test('phase2 merge exact: extract then draft with film_key -> edit preview -> ثبت publishes unspoilered', async () => {
  const env = mockEnv(); env.AUTO_KEY = 'autokey';
  const calls = [];
  const restore = mockFetchNb(calls, CUM_HTML);
  try {
    const nb = 'https://www.naughtyblog.st/cum4k-juniper-ren-wild-ride/';
    const ex = await (await handleInternalExtract(new Request('https://x/internal/extract', {
      method: 'POST', headers: { 'x-auto-key': 'autokey', 'content-type': 'application/json' },
      body: JSON.stringify({ nb_url: nb }),
    }), env)).json();
    assert.equal(ex.pending, true, 'pending + film_key immediately');
    await completeNbExtract(env, calls, CUM_HTML);
    const r = await postDraft(env, {
      job_id: 'jobx1', links: DRAFT_LINKS, film_key: ex.film_key, nb_url: nb,
    });
    const j = await r.json();
    assert.equal(j.merged, true);
    const sent = calls
      .filter((c) => /\/(sendMessage|editMessageText|editMessageCaption|sendPhoto|editMessageMedia)$/.test(c.url))
      .map((c) => c.body.text || c.body.caption || c.body.media?.caption || '').join('\n');
    assert.ok(sent.includes('هر چهار لینک ساخته شد'), 'complete preview announced');
    // No resume tap: preview already open with links + coverUrl.
    const sess = JSON.parse(env._store.get(`sess:${U}`));
    assert.equal(sess.step, 'edit_preview');
    assert.equal(sess.data.title, 'Wild Ride');
    assert.equal(sess.data.coverUrl, 'https://www.naughtyblog.st/wp-content/uploads/juniper.jpg');
    assert.ok(linksComplete(sess.data));
    // Runner preview arrives; spoiler toggled ON then OFF; ثبت publishes
    // with data.spoiler=false even though preview msg has_media_spoiler.
    sess.previewFileId = 'PREVIEW9'; sess.previewMsgId = 42;
    sess.previewIsPhoto = true; sess.previewPending = false;
    env._store.set(`sess:${U}`, JSON.stringify(sess));
    await completeCover(env, calls, 'WM_MERGE');
    await handleUpdate(cb('edit_spoiler'), env, ORIGIN);
    await handleUpdate(cb('edit_spoiler'), env, ORIGIN);
    await handleUpdate(cbPhoto('edit_submit', 'PREVIEW9', 'x'), env, ORIGIN);
    await handleUpdate(cbPhoto('queue_choice_now', 'PREVIEW9', 'x'), env, ORIGIN);
    const photo = calls.filter((c) => c.url.endsWith('/sendPhoto')
      && c.body.chat_id === '-1005947719477').at(-1);
    assert.ok(photo, 'published to channel');
    assert.equal(photo.body.photo, 'WM_MERGE');
    assert.equal(photo.body.has_spoiler, undefined, 'authoritative spoiler OFF');
    assert.ok(photo.body.caption.includes('Wild Ride'));
    const styles = photo.body.reply_markup.inline_keyboard.map((b) => b[0].style);
    assert.deepEqual(styles, ['success', 'success', 'primary', 'primary']);
    const draft = JSON.parse(env._store.get(draftKey('jobx1')));
    assert.equal(draft.status, 'published');
    const rec = JSON.parse(env._store.get(metaKey(ex.film_key)));
    assert.equal(rec.status, 'published');
    assert.equal(env._store.get(`sess:${U}`), undefined, 'session cleared');
  } finally { restore(); }
});

test('phase2 merge ambiguous: links-only draft + attach buttons; attach merges', async () => {
  const env = mockEnv(); env.AUTO_KEY = 'autokey';
  const calls = [];
  const restore = mockFetchNb(calls, CUM_HTML);
  try {
    const nb = 'https://www.naughtyblog.st/cum4k-juniper-ren-wild-ride/';
    const ex = await (await handleInternalExtract(new Request('https://x/internal/extract', {
      method: 'POST', headers: { 'x-auto-key': 'autokey', 'content-type': 'application/json' },
      body: JSON.stringify({ nb_url: nb }),
    }), env)).json();
    assert.equal(ex.pending, true, 'pending + film_key immediately');
    await completeNbExtract(env, calls, CUM_HTML);
    // Draft arrives WITHOUT film_key: ambiguous, must not guess.
    const j = await (await postDraft(env, { job_id: 'jobamb', links: DRAFT_LINKS })).json();
    assert.equal(j.merged, false);
    assert.equal(j.attach_candidates, 1);
    const dm = calls.filter((c) => c.url.endsWith('/sendMessage')).at(-1);
    assert.ok(dm.body.text.includes('مشخص نیست'), 'diagnostic DM');
    const attachBtn = dm.body.reply_markup.inline_keyboard.flat()
      .find((b) => b.callback_data.startsWith('draft_attach:'));
    assert.ok(attachBtn, 'attach button present');
    assert.equal(attachBtn.callback_data, `draft_attach:jobamb:${ex.film_key}`);
    // Carter taps attach, then resume -> edit preview with meta+links.
    await handleUpdate(cb(attachBtn.callback_data), env, ORIGIN);
    const draft = JSON.parse(env._store.get(draftKey('jobamb')));
    assert.equal(draft.meta.title, 'Wild Ride');
    assert.equal(draft.filmKey, ex.film_key);
    await handleUpdate(cb('draft_resume:jobamb'), env, ORIGIN);
    const sess = JSON.parse(env._store.get(`sess:${U}`));
    assert.equal(sess.step, 'edit_preview');
    assert.ok(linksComplete(sess.data));
  } finally { restore(); }
});

test('phase2 merge: metadata snapshot creates meta; dedupe re-POST fills empty only', async () => {
  const env = mockEnv(); env.AUTO_KEY = 'autokey';
  const calls = [];
  const restore = mockFetchNb(calls, CUM_HTML);
  try {
    const nb = 'https://www.naughtyblog.st/cum4k-juniper-ren-wild-ride/';
    const filmKey = await filmKeyFromNbUrl(nb);
    const snapshot = sanitizeMetadata({
      studio: 'PornPros', series: 'Cum4k', title: 'Wild Ride',
      stars: ['Juniper Ren'], date: '2026-12-17',
      coverUrl: 'https://www.naughtyblog.st/wp-content/uploads/juniper.jpg',
      filename: '@Janfadaxxx Juniper Ren - Wild Ride.mp4',
    });
    // No KV meta yet (invisible): snapshot alone must merge.
    const j = await (await postDraft(env, {
      job_id: 'jobsnap', links: DRAFT_LINKS, film_key: filmKey, nb_url: nb,
      metadata: snapshot,
    })).json();
    assert.equal(j.merged, true);
    assert.ok(env._store.get(metaKey(filmKey)), 'meta created from snapshot');
    // Dedupe re-POST with different title must not overwrite merged meta.
    const j2 = await (await postDraft(env, {
      job_id: 'jobsnap', links: DRAFT_LINKS, film_key: filmKey,
      metadata: { ...snapshot, title: 'Other Title' },
    })).json();
    assert.equal(j2.deduped, true);
    const draft = JSON.parse(env._store.get(draftKey('jobsnap')));
    assert.equal(draft.meta.title, 'Wild Ride', 'edits/existing meta kept');
    // Links-only draft first, then re-POST with film_key fills meta.
    await postDraft(env, { job_id: 'jobfill', links: DRAFT_LINKS });
    let d2 = JSON.parse(env._store.get(draftKey('jobfill')));
    assert.equal(d2.meta, null);
    const j3 = await (await postDraft(env, {
      job_id: 'jobfill', links: DRAFT_LINKS, film_key: filmKey, nb_url: nb,
    })).json();
    assert.equal(j3.deduped, true);
    assert.equal(j3.merged, true);
    d2 = JSON.parse(env._store.get(draftKey('jobfill')));
    assert.equal(d2.meta.title, 'Wild Ride');
  } finally { restore(); }
});

test('stage-1 gone: plain NB link mid-manual-session -> hint, session kept, no extraction', async () => {
  const env = mockEnv(); env.AUTO_KEY = 'autokey';
  const calls = [];
  const restore = mockFetchNb(calls, CUM_HTML);
  try {
    await handleUpdate(cb('new'), env, ORIGIN); // manual session step cover
    await handleUpdate(msg({ text: 'https://www.naughtyblog.st/cum4k-juniper-ren-wild-ride/' }), env, ORIGIN);
    const sess = JSON.parse(env._store.get(`sess:${U}`));
    assert.equal(sess.step, 'cover', 'manual session kept');
    assert.ok(!calls.some((c) => c.body.client_payload?.kind === 'nb_extract'),
      'no extraction dispatched');
    const sent = calls.filter((c) => c.url.endsWith('/sendMessage'))
      .map((c) => c.body.text || '').join('\n');
    assert.match(sent, /دانلودر/);
  } finally { restore(); }
});

test('phase2 edit keyboard labels reflect toggles', () => {
  const kb = editPreviewKeyboard({ newRelease: true, spoiler: true }, true)
    .inline_keyboard.flat();
  assert.match(kb.find((b) => b.callback_data === 'edit_new').text, /فیلم جدید: روشن/);
  assert.match(kb.find((b) => b.callback_data === 'edit_spoiler').text, /سانسور: روشن/);
  assert.match(kb.find((b) => b.callback_data === 'edit_watermark').text, /واترمارک: روشن/);
  assert.equal(kb.find((b) => b.callback_data === 'edit_submit').style, 'success');
  const kb2 = editPreviewKeyboard({ newRelease: false, spoiler: false }, false)
    .inline_keyboard.flat();
  assert.match(kb2.find((b) => b.callback_data === 'edit_new').text, /خاموش/);
  assert.match(kb2.find((b) => b.callback_data === 'edit_spoiler').text, /خاموش/);
  assert.match(editPreviewKeyboard({ watermark: false }, true).inline_keyboard.flat()
    .find((b) => b.callback_data === 'edit_watermark').text, /واترمارک: خاموش/);
});

test('phase2 preserve: /cover flow still dispatches cover_maker (not intake)', async () => {
  const env = mockEnv(); env.AUTO_KEY = 'autokey';
  const calls = [];
  const restore = mockFetchNb(calls, CUM_HTML);
  try {
    await handleUpdate(msg({ text: '/cover' }), env, ORIGIN);
    await handleUpdate(msg({ text: 'https://www.naughtyblog.st/cum4k-juniper-ren-wild-ride/' }), env, ORIGIN);
    const sess = JSON.parse(env._store.get(`sess:${U}`));
    assert.equal(sess.step, 'cover_making');
    const dispatch = calls.find((c) => c.url.includes('/dispatches'));
    assert.equal(dispatch.body.client_payload.kind, 'cover_maker');
  } finally { restore(); }
});

test('phase2 edit_cover replace: watermark default on early, original preview instant, coverUrl cleared', async () => {
  const env = mockEnv(); env.AUTO_KEY = 'autokey';
  const calls = [];
  const restore = mockFetchNb(calls, CUM_HTML);
  try {
    const nb = 'https://www.naughtyblog.st/cum4k-juniper-ren-wild-ride/';
    const ex = await (await handleInternalExtract(new Request('https://x/internal/extract', {
      method: 'POST', headers: { 'x-auto-key': 'autokey', 'content-type': 'application/json' },
      body: JSON.stringify({ nb_url: nb }),
    }), env)).json();
    await completeNbExtract(env, calls, CUM_HTML);
    await handleInternalDraft(new Request('https://x/internal/draft', {
      method: 'POST', headers: { 'x-auto-key': 'autokey', 'content-type': 'application/json' },
      body: JSON.stringify({ job_id: 'jobcover', links: {
        screenshot: 'https://t.me/Janfadaxxxbot?start=f1_x',
        teaser: 'https://t.me/Janfadaxxxbot?start=f2_x',
        video: 'https://t.me/Janfadaxxxbot?start=f3_x',
        direct: 'https://t.me/Janfadaxxxbot?start=d1_x',
      }, film_key: ex.film_key, nb_url: nb, meta_status: 'ok' }),
    }), env);
    await handleUpdate(cb('edit_cover'), env, ORIGIN);
    const before = calls.filter((c) => c.url.includes('/dispatches')).length;
    await handleUpdate(msg({ photo: [{ file_id: 'small' }, { file_id: 'MYCOVER' }] }), env, ORIGIN);
    const sess = JSON.parse(env._store.get(`sess:${U}`));
    assert.equal(sess.step, 'edit_preview');
    assert.equal(sess.data.coverFileId, 'MYCOVER');
    assert.equal(sess.data.coverUrl, '');
    const dispatches = calls.filter((c) => c.url.includes('/dispatches'));
    assert.equal(dispatches.length, before + 1, 'watermark dispatched early for replaced cover');
    assert.equal(sess.data.watermark, true);
    const preview = calls.filter((c) => c.url.endsWith('/sendPhoto')).at(-1);
    assert.equal(preview.body.photo, 'MYCOVER', 'replaced cover previews instantly');
    assert.match(JSON.stringify(preview.body.reply_markup), /واترمارک: روشن/);
    const rec = JSON.parse(env._store.get(metaKey(sess.auto.filmKey)));
    assert.equal(rec.edited, true);
    assert.equal(rec.meta.coverFileId, 'MYCOVER');
  } finally { restore(); }
});

import workerDefault from '../worker.js';
test('phase2 runner/done: stores watermarked cover, swaps preview, edit_preview', async () => {
  const env = mockEnv(); env.AUTO_KEY = 'autokey';
  env._store.set(`sess:${U}`, JSON.stringify({
    step: 'edit_preview', chatId: CHAT, editFlow: true, previewPending: true,
    previewMsgId: 41, previewFileId: 'ORIG1', previewIsPhoto: true,
    previewCoverKey: 'ORIG1||tl',
    coverProcessing: { id: 'job1', status: 'processing', coverKey: 'ORIG1||tl' },
    auto: { filmKey: 'abc', nbUrl: '', filename: '', missing: [] },
    data: { studio: 'PornPros', stars: [], downloads: [],
      coverFileId: 'ORIG1', watermark: true },
  }));
  const ctx = { waitUntil() {} };
  const res = await workerDefault.fetch(new Request('https://x/runner/done', {
    method: 'POST', headers: { 'x-runner-key': 'rk', 'content-type': 'application/json' },
    body: JSON.stringify({
      kind: 'cover', review: 'checked', user_id: String(U), chat_id: String(CHAT),
      cover_job: 'manual.job1', file_id: 'PV1',
      message_id: 4242, source_size: '800x450',
    }),
  }), env, ctx);
  assert.equal(res.status, 200);
  const sess = JSON.parse(env._store.get(`sess:${U}`));
  assert.equal(sess.step, 'edit_preview');
  assert.equal(sess.watermarkPhotoId, 'PV1');
  assert.equal(sess.coverProcessing.status, 'ready');
  assert.equal(sess.previewPending, false);
});

// Live bug 2026-12-19: suggestion thumbnail (Fake Taxi - Luna Doll)
// was picked as cover for FakeCollege/Katy Rose. Real page shape:
// suggested posts around the article, main image between the article
// title and the under-cover/Released lines.
const FAKECOLLEGE_HTML = `<html><head>
<meta property="og:title" content="Fake College with Katy Rose &amp; Daruma Rai in STUCK in a Desk Chair | NABLOG">
<meta property="og:image" content="https://t3.pixhost.cc/thumbs/7960/828147835_poster_01.webp">
</head><body>
<aside class="sidebar widget related-posts">
<a href="https://www.naughtyblog.st/anilos-katy-rose/"><img src="https://t3.pixhost.cc/thumbs/1/anilos.webp" alt="Anilos - Katy Rose"></a>
<a href="https://www.naughtyblog.st/fake-taxi-ava-white/"><img src="https://t3.pixhost.cc/thumbs/2/ava.webp" alt="Fake Taxi - Ava White"></a>
<a href="https://www.naughtyblog.st/fake-taxi-luna-doll/"><img src="https://t3.pixhost.cc/thumbs/7960/828147835_poster_01.webp" alt="Fake Taxi - Luna Doll"></a>
</aside>
<article>
<h1>Fake College - Katy Rose &amp; Daruma Rai</h1>
<img src="https://img2.pixhost.to/images/7960/main-chair.jpg" alt="Katy Rose Daruma Rai">
<p><strong>Katy Rose &amp; Daruma Rai - STUCK in a Desk Chair</strong></p>
<p><em>Released: December 18, 2026</em></p>
<p>When pretty Russian babe Daruma Rai gets stuck...</p>
<p>Preview:</p>
<img src="https://img2.pixhost.to/images/7960/preview1.jpg">
<p>Site: <a href="https://www.naughtyblog.st/site/fake-college/">Fake College</a>, <a href="https://www.naughtyblog.st/site/fakehub/">FakeHub</a></p>
<p>Cast: Katy Rose, Daruma Rai</p>
<p>Categories: College</p>
<div class="related"><a href="https://www.naughtyblog.st/fake-taxi-luna-doll/"><img src="https://t3.pixhost.cc/thumbs/7960/828147835_poster_01.webp"></a></div>
</article></body></html>`;

test('cover bug: main article image wins over suggestion thumbnails', () => {
  const m = parseNaughtyBlogPage(FAKECOLLEGE_HTML,
    'https://www.naughtyblog.st/fake-college-katy-rose-daruma-rai/');
  assert.equal(m.coverUrl, 'https://img2.pixhost.to/images/7960/main-chair.jpg');
  assert.match(m.coverDiag, /عکس اصلی مقاله/);
  assert.equal(m.studio, 'FakeHub');
  assert.equal(m.series, 'FakeCollege');
  assert.equal(m.date, '2026-12-18');
});

test('cover bug: suggestions only -> no cover, Persian diag, never wrong film', () => {
  const html = FAKECOLLEGE_HTML.replace(
    '<img src="https://img2.pixhost.to/images/7960/main-chair.jpg" alt="Katy Rose Daruma Rai">', '')
    .replace(/<meta property="og:image"[^>]*>/, '');
  const m = parseNaughtyBlogPage(html,
    'https://www.naughtyblog.st/fake-college-katy-rose-daruma-rai/');
  assert.equal(m.coverUrl, '');
  assert.match(m.coverDiag, /با اطمینان پیدا نشد/);
  assert.ok(m.missing.includes('coverUrl'));
});

test('cover bug: markdown linked suggestions excluded, main image kept', () => {
  const md = [
    'Title: Fake College with Katy Rose & Daruma Rai in STUCK in a Desk Chair | NABLOG',
    'URL Source: https://www.naughtyblog.st/fake-college-katy-rose-daruma-rai/',
    'Markdown Content:',
    '[![Fake Taxi - Luna Doll](https://t3.pixhost.cc/thumbs/7960/828147835_poster_01.webp)](https://www.naughtyblog.st/fake-taxi-luna-doll/)',
    '# Fake College - Katy Rose & Daruma Rai',
    '![Katy Rose Daruma Rai](https://img2.pixhost.to/images/7960/main-chair.jpg)',
    'Katy Rose & Daruma Rai - STUCK in a Desk Chair',
    'Released: December 18, 2026',
    'Site: Fake College, FakeHub',
    'Cast: Katy Rose, Daruma Rai',
    '[![Fake Taxi - Ava White](https://t3.pixhost.cc/thumbs/2/ava.webp)](https://www.naughtyblog.st/fake-taxi-ava-white/)',
  ].join('\n');
  const m = parseNaughtyBlogPage(md,
    'https://www.naughtyblog.st/fake-college-katy-rose-daruma-rai/');
  assert.equal(m.coverUrl, 'https://img2.pixhost.to/images/7960/main-chair.jpg');
});


// ---- Phase 3: publish queue ----
import {
  listQueueDrafts, queueStateOf, queueCounts, nextSlotAt, tehranHHMM,
  driveQueue, driveCaptchaRetries, driveCoverPending, handleInternalFilmStatus,
  nextTehranRoundHours, CAPTCHA_MAX_ATTEMPTS,
} from '../worker.js';

const QLINKS = {
  screenshot: 'https://t.me/Janfadaxxxbot?start=s1',
  teaser: 'https://t.me/Janfadaxxxbot?start=t1',
  video: 'https://t.me/Janfadaxxxbot?start=v1',
  direct: 'https://t.me/Janfadaxxxbot?start=d1',
};
function seedDraft(env, over = {}) {
  const draft = {
    jobId: over.jobId || 'q1', links: { ...QLINKS }, title: '',
    label: '', filmKey: over.filmKey || null, nbUrl: over.nbUrl || '',
    meta: {
      studio: 'Brazzers', series: '', title: 'Queue Film',
      stars: ['A One'], date: '2026-12-18', coverUrl: '', coverFileId: '',
      newRelease: true, spoiler: false, wmPos: 'tl', note: '', missing: [],
    },
    metaStatus: 'ok', metaError: '', attachCandidates: [],
    waitingMagnet: false, publishState: '', scheduledAt: null,
    publishError: '', publishData: null,
    captchaAttempts: 0, captchaNextAt: null, captchaExhausted: false,
    status: 'pending', notified: true, claimedBy: null,
    createdAt: Date.now() - 60000,
    ...over,
  };
  env._store.set(draftKey(draft.jobId), JSON.stringify(draft));
  // Mirror saveDraft's single-key queue index maintenance.
  const idx = JSON.parse(env._store.get('queue:index') || '{"entries":[]}');
  idx.entries = [...idx.entries.filter((e) => e.id !== draft.jobId),
    { id: draft.jobId, status: draft.status, createdAt: draft.createdAt, filmKey: draft.filmKey || null }];
  idx.updatedAt = Date.now();
  env._store.set('queue:index', JSON.stringify(idx));
  return draft;
}
const getDraft = (env, id) => JSON.parse(env._store.get(draftKey(id)));
const channelSends = (calls) => calls.filter((c) =>
  (c.url.endsWith('/sendMessage') || c.url.endsWith('/sendPhoto'))
  && String(c.body.chat_id) === '-1005947719477');
const lastKb = (calls) => calls.filter((c) => c.body.reply_markup)
  .at(-1).body.reply_markup.inline_keyboard.flat();
// In-place UI: callback screens arrive as edits, not new messages.
const sentTexts = (calls) => calls
  .filter((c) => /\/(sendMessage|editMessageText|editMessageCaption|sendPhoto|editMessageMedia)$/.test(c.url))
  .map((c) => c.body.text || c.body.caption || c.body.media?.caption || '').join('\n');

test('phase3 queue: empty queue + panel counter (0)', async () => {
  const env = mockEnv(); const calls = []; const restore = mockFetch(calls);
  try {
    await handleUpdate(msg({ text: '/start' }), env, ORIGIN);
    assert.ok(lastKb(calls).some((b) => b.text === '🗓 صف انتشار (0)'));
    await handleUpdate(cb('queue_list'), env, ORIGIN);
    assert.match(sentTexts(calls), /صف انتشار \(0\)/);
    assert.match(sentTexts(calls), /صف خالیه/);
    assert.ok(lastKb(calls).some((b) => b.callback_data === 'queue_settings'));
    assert.ok(lastKb(calls).some((b) => b.callback_data.startsWith('queue_pause:')));
  } finally { restore(); }
});

test('phase3 queue: counts, sorting oldest-first, Persian states, summary', async () => {
  const env = mockEnv(); const calls = []; const restore = mockFetch(calls);
  const now = Date.now();
  try {
    seedDraft(env, { jobId: 'qold', createdAt: now - 500000 });
    seedDraft(env, {
      jobId: 'qsched', createdAt: now - 400000,
      publishState: 'scheduled', scheduledAt: now + 3600000,
      meta: { studio: 'PornPros', title: 'Sched Film', stars: ['B'], date: '2026-12-18', coverUrl: '' },
    });
    seedDraft(env, {
      jobId: 'qcaptcha', createdAt: now - 300000, meta: null,
      metaStatus: 'failed', filmKey: 'fkcap', nbUrl: 'https://www.naughtyblog.st/x-y/',
    });
    seedDraft(env, {
      jobId: 'qreading', createdAt: now - 200000, meta: null,
      metaStatus: 'extracting', filmKey: 'fkread',
    });
    seedDraft(env, {
      jobId: 'qmagnet', createdAt: now - 100000, waitingMagnet: true,
      status: 'waiting_magnet', links: { screenshot: '', teaser: '', video: '', direct: '' },
      meta: { studio: 'EvilAngel', title: 'Magnet Film', stars: [], date: '', coverUrl: '' },
    });
    seedDraft(env, { jobId: 'qpub', createdAt: now - 600000, status: 'published' });
    const drafts = await listQueueDrafts(env);
    assert.deepEqual(drafts.map((d) => d.jobId),
      ['qold', 'qsched', 'qcaptcha', 'qreading', 'qmagnet']);
    const c = queueCounts(drafts);
    assert.deepEqual([c.total, c.approval, c.scheduled, c.waitingInfo, c.magnet],
      [5, 1, 1, 2, 1]);
    assert.match(queueStateOf(getDraft(env, 'qsched')).label,
      new RegExp(`زمان‌بندی‌شده ساعت ${tehranHHMM(now + 3600000)} تهران`));
    await handleUpdate(msg({ text: '/start' }), env, ORIGIN);
    assert.ok(lastKb(calls).some((b) => b.text === '🗓 صف انتشار (4)'),
      'publish counter excludes waiting-magnet');
    assert.ok(lastKb(calls).some((b) => b.text === '🧲 صف انتظار مگنت (1)'),
      'separate magnet queue button on panel');
    await handleUpdate(cb('queue_list'), env, ORIGIN);
    const text = sentTexts(calls);
    assert.match(text, /آماده انتشار \(منتظر تأیید تو\): <b>1<\/b>/);
    assert.match(text, /زمان‌بندی‌شده: <b>1<\/b>/);
    assert.match(text, /منتظر اطلاعات: <b>2<\/b>/);
    const itemBtns = lastKb(calls).filter((b) => b.callback_data.startsWith('queue_open:'));
    assert.deepEqual(itemBtns.map((b) => b.callback_data),
      ['queue_open:qold', 'queue_open:qsched', 'queue_open:qcaptcha',
        'queue_open:qreading'], 'waiting-magnet not mixed into publish queue');
    assert.match(itemBtns[0].text, /Brazzers • A One/); // live album label: sub-series • stars
    assert.match(itemBtns[2].text, /بدون اطلاعات/);
    assert.match(itemBtns[2].text, /منتظر اطلاعات \(کپچا\)/);
    assert.match(itemBtns[3].text, /در حال خواندن اطلاعات/);
    await handleUpdate(cb('magnet_list'), env, ORIGIN);
    const magnetBtns = lastKb(calls).filter((b) => b.callback_data.startsWith('queue_open:'));
    assert.deepEqual(magnetBtns.map((b) => b.callback_data), ['queue_open:qmagnet']);
    assert.match(magnetBtns[0].text, /EvilAngel/, 'no sub-series -> studio fallback label');
  } finally { restore(); }
});

test('phase3 queue: open item keeps manual session until force; back button', async () => {
  const env = mockEnv(); const calls = []; const restore = mockFetch(calls);
  try {
    seedDraft(env, { jobId: 'qopen' });
    await handleUpdate(cb('new'), env, ORIGIN); // manual session
    await handleUpdate(cb('queue_open:qopen'), env, ORIGIN);
    let sess = JSON.parse(env._store.get(`sess:${U}`));
    assert.equal(sess.draftJobId, undefined, 'manual session not clobbered');
    assert.ok(lastKb(calls).some((b) => b.callback_data === 'queue_force:qopen'));
    await handleUpdate(cb('queue_force:qopen'), env, ORIGIN);
    sess = JSON.parse(env._store.get(`sess:${U}`));
    assert.equal(sess.draftJobId, 'qopen');
    assert.equal(sess.step, 'edit_preview');
    assert.ok(lastKb(calls).some((b) => b.callback_data === 'queue_list'
      && /برگشت به صف/.test(b.text)), 'back-to-queue in preview');
    assert.ok(lastKb(calls).some((b) => b.callback_data === 'edit_submit'));
    assert.ok(lastKb(calls).some((b) => b.callback_data === 'edit_spoiler'));
  } finally { restore(); }
});

test('phase3 ثبت: choice now/schedule; schedule = next slot, Tehran shown', async () => {
  const env = mockEnv(); const calls = []; const restore = mockFetch(calls);
  try {
    seedDraft(env, { jobId: 'qchoice' });
    await handleUpdate(cb('queue_open:qchoice'), env, ORIGIN);
    const before = Date.now();
    await handleUpdate(cb('edit_submit'), env, ORIGIN);
    assert.equal(channelSends(calls).length, 0, 'ثبت alone does not publish');
    const kb = lastKb(calls);
    assert.ok(kb.some((b) => b.text === '🚀 همین حالا منتشر کن'));
    assert.ok(kb.some((b) => b.text === '🗓 بذار تو صف زمان‌بندی'));
    await handleUpdate(cb('queue_choice_schedule'), env, ORIGIN);
    const draft = getDraft(env, 'qchoice');
    assert.equal(draft.publishState, 'scheduled');
    assert.ok(draft.scheduledAt >= before + 3600000
      && draft.scheduledAt <= Date.now() + 3600000 + 5000,
    'empty queue: one interval (1h default) from now');
    assert.equal(env._store.get(`sess:${U}`), undefined, 'session cleared');
    assert.match(sentTexts(calls),
      new RegExp(`ساعت ${tehranHHMM(draft.scheduledAt)} تهران`));
    assert.ok(draft.publishData.caption.includes('Queue Film'));
  } finally { restore(); }
});

test('phase3 slots: three items sequential by interval; nextSlotAt pure', async () => {
  const now = 1800000000000;
  assert.equal(nextSlotAt({ now, intervalMin: 60, startAt: null, scheduledAts: [] }),
    now + 3600000);
  assert.equal(nextSlotAt({
    now, intervalMin: 30, startAt: now + 7200000, scheduledAts: [],
  }), now + 7200000);
  assert.equal(nextSlotAt({
    now, intervalMin: 60, startAt: null, scheduledAts: [now + 3600000],
  }), now + 7200000);
  const env = mockEnv(); const calls = []; const restore = mockFetch(calls);
  try {
    for (const id of ['qa', 'qb', 'qc']) seedDraft(env, { jobId: id });
    for (const id of ['qa', 'qb', 'qc']) {
      await handleUpdate(cb(`queue_open:${id}`), env, ORIGIN);
      await handleUpdate(cb('edit_submit'), env, ORIGIN);
      await handleUpdate(cb('queue_choice_schedule'), env, ORIGIN);
    }
    const [a, b, c] = ['qa', 'qb', 'qc'].map((id) => getDraft(env, id).scheduledAt);
    assert.equal(b - a, 3600000);
    assert.equal(c - b, 3600000);
  } finally { restore(); }
});

test('phase3 settings: interval reschedules, start hour, pause/resume', async () => {
  const env = mockEnv(); const calls = []; const restore = mockFetch(calls);
  const now = Date.now();
  try {
    seedDraft(env, {
      jobId: 'qs1', publishState: 'scheduled', scheduledAt: now + 3600000,
      publishData: { data: { ...base, coverFileId: '', coverUrl: '' }, caption: 'x', photoId: '', spoiler: false },
    });
    seedDraft(env, {
      jobId: 'qs2', publishState: 'scheduled', scheduledAt: now + 7200000,
      publishData: { data: { ...base, coverFileId: '', coverUrl: '' }, caption: 'y', photoId: '', spoiler: false },
    });
    await handleUpdate(cb('queue_settings'), env, ORIGIN);
    assert.match(sentTexts(calls), /فاصله انتشار: <b>۱ ساعت<\/b>/);
    assert.ok(lastKb(calls).some((b) => b.callback_data === 'queue_int:30'));
    assert.ok(lastKb(calls).some((b) => b.callback_data === 'queue_start:next'));
    const hourBtns = lastKb(calls)
      .filter((b) => /^queue_start:\d+$/.test(b.callback_data));
    assert.equal(hourBtns.length, 6);
    assert.equal(Number(hourBtns[0].callback_data.split(':')[1]),
      nextTehranRoundHours(Date.now(), 1)[0]);
    // Interval 30m: future slots re-laid sequentially.
    const t0 = Date.now();
    await handleUpdate(cb('queue_int:30'), env, ORIGIN);
    const s1 = getDraft(env, 'qs1').scheduledAt;
    const s2 = getDraft(env, 'qs2').scheduledAt;
    assert.ok(s1 >= t0 + 1800000 && s1 <= Date.now() + 1800000 + 5000);
    assert.equal(s2 - s1, 1800000);
    assert.match(sentTexts(calls), /بازچینی شدن/);
    // Start hour: first slot exactly there.
    const start = nextTehranRoundHours(Date.now() + 3 * 3600000, 1)[0];
    await handleUpdate(cb(`queue_start:${start}`), env, ORIGIN);
    assert.equal(getDraft(env, 'qs1').scheduledAt, start);
    assert.equal(getDraft(env, 'qs2').scheduledAt, start + 1800000);
    // Pause: due item does not publish; resume: it does.
    const due = seedDraft(env, {
      jobId: 'qdue', publishState: 'scheduled', scheduledAt: Date.now() - 1000,
      publishData: { data: { ...base, coverFileId: '', coverUrl: '' }, caption: 'due', photoId: '', spoiler: false },
    });
    await handleUpdate(cb('queue_pause:list'), env, ORIGIN);
    assert.match(sentTexts(calls), /متوقف/);
    assert.deepEqual(await driveQueue(env), { skipped: 'paused' });
    assert.equal(channelSends(calls).length, 0);
    await handleUpdate(cb('queue_pause:list'), env, ORIGIN);
    const out = await driveQueue(env);
    assert.equal(out.published, true);
    assert.equal(getDraft(env, 'qdue').status, 'published');
    assert.equal(channelSends(calls).length, 1);
    assert.ok(due);
  } finally { restore(); }
});

test('phase3 cron publish: due only, idempotent under overlap, one per minute', async () => {
  const env = mockEnv(); const calls = []; const restore = mockFetch(calls);
  const now = Date.now();
  // live ops dedupe: each queued film needs its own title/file ids
  const payload = (caption) => ({
    data: { ...base, coverFileId: '', coverUrl: '', title: 'Film ' + caption,
      downloads: [{ label: '', fileUrl: 'https://example.com/' + caption, directUrl: '' }] },
    caption, photoId: '', spoiler: false,
  });
  try {
    seedDraft(env, {
      jobId: 'qdue1', links: { video: 'https://example.com/first', direct: '', screenshot: '', teaser: '' }, publishState: 'scheduled', scheduledAt: now - 2000,
      publishData: payload('first'),
    });
    seedDraft(env, {
      jobId: 'qdue2', links: { video: 'https://example.com/second', direct: '', screenshot: '', teaser: '' }, publishState: 'scheduled', scheduledAt: now - 1000,
      publishData: payload('second'),
    });
    seedDraft(env, {
      jobId: 'qfuture', links: { video: 'https://example.com/future', direct: '', screenshot: '', teaser: '' }, publishState: 'scheduled', scheduledAt: now + 3600000,
      publishData: payload('future'),
    });
    assert.deepEqual(await driveQueue(env, now - 10000), { skipped: 'none_due' });
    const [r1, r2] = await Promise.all([driveQueue(env, now), driveQueue(env, now)]);
    assert.equal([r1, r2].filter((r) => r.published).length, 1,
      'overlapping cron publishes once');
    assert.equal(channelSends(calls).length, 1);
    assert.equal(channelSends(calls)[0].body.text, 'first');
    assert.equal(getDraft(env, 'qdue1').status, 'published');
    assert.equal(getDraft(env, 'qdue2').publishState, 'scheduled',
      'second due waits for next minute');
    await driveQueue(env, now);
    assert.equal(channelSends(calls).length, 2);
    assert.equal(getDraft(env, 'qdue2').status, 'published');
    assert.deepEqual(await driveQueue(env, now), { skipped: 'none_due' });
    assert.equal(getDraft(env, 'qfuture').publishState, 'scheduled');
    assert.match(sentTexts(calls), /پست زمان‌بندی‌شده منتشر شد/);
  } finally { restore(); }
});

test('phase3 publish error: stays in queue with diag + retry publishes', async () => {
  const env = mockEnv(); const calls = [];
  const realFetch = globalThis.fetch;
  let failChannel = true;
  globalThis.fetch = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : {};
    calls.push({ url: String(url), body });
    if (String(url).includes('api.github.com')) {
      return { status: 204, text: async () => '', json: async () => ({}) };
    }
    if (failChannel && String(body.chat_id) === '-1005947719477') {
      return {
        status: 403, text: async () => '',
        json: async () => ({ ok: false, error_code: 403, description: 'bot is not admin' }),
      };
    }
    return { status: 200, text: async () => '', json: async () => ({ ok: true, result: { message_id: 888 } }) };
  };
  try {
    seedDraft(env, {
      jobId: 'qerr', publishState: 'scheduled', scheduledAt: Date.now() - 1000,
      publishData: {
        data: { ...base, coverFileId: '', coverUrl: '' },
        caption: 'err film', photoId: '', spoiler: false,
      },
    });
    const out = await driveQueue(env);
    assert.match(out.error, /bot is not admin/);
    const draft = getDraft(env, 'qerr');
    assert.equal(draft.publishState, 'error');
    assert.equal(draft.status, 'pending', 'not lost, still in queue');
    assert.match(sentTexts(calls), /انتشار زمان‌بندی‌شده انجام نشد/);
    assert.ok(lastKb(calls).some((b) => b.callback_data === 'queue_pubdraft:qerr'));
    assert.equal(queueStateOf(draft).label, 'خطای انتشار ❌');
    failChannel = false;
    await handleUpdate(cb('queue_pubdraft:qerr'), env, ORIGIN);
    assert.equal(getDraft(env, 'qerr').status, 'published');
    assert.equal(channelSends(calls).filter((c) => c.body.text === 'err film').length, 2,
      'one failed attempt + one retry');
  } finally { globalThis.fetch = realFetch; }
});

test('phase3 scheduled item: unschedule back to approval, publish-now', async () => {
  const env = mockEnv(); const calls = []; const restore = mockFetch(calls);
  try {
    seedDraft(env, {
      jobId: 'quns', publishState: 'scheduled',
      scheduledAt: Date.now() + 3600000,
      publishData: {
        data: {
          ...base, coverFileId: '', coverUrl: '',
          screenshots: QLINKS.screenshot, teaser: QLINKS.teaser,
          downloads: [{ label: '', fileUrl: QLINKS.video, directUrl: QLINKS.direct }],
        },
        caption: 'x', photoId: '', spoiler: false,
      },
    });
    await handleUpdate(cb('queue_open:quns'), env, ORIGIN);
    assert.ok(lastKb(calls).some((b) => b.callback_data === 'queue_unschedule'));
    assert.ok(lastKb(calls).some((b) => b.callback_data === 'queue_pubnow'));
    await handleUpdate(cb('queue_unschedule'), env, ORIGIN);
    assert.equal(getDraft(env, 'quns').publishState, '');
    assert.equal(getDraft(env, 'quns').scheduledAt, null);
    assert.equal(queueStateOf(getDraft(env, 'quns')).key, 'waiting_approval');
    // ثبت -> publish now
    await handleUpdate(cb('edit_submit'), env, ORIGIN);
    await handleUpdate(cb('queue_choice_now'), env, ORIGIN);
    assert.equal(getDraft(env, 'quns').status, 'published');
    assert.equal(channelSends(calls).length, 1);
    // Published item never reopens / republishes
    await handleUpdate(cb('queue_open:quns'), env, ORIGIN);
    assert.match(sentTexts(calls), /قبلاً منتشر شده/);
    assert.equal(channelSends(calls).length, 1);
  } finally { restore(); }
});

test('phase3 captcha: periodic retry after 3h, success fills, edits preserved', async () => {
  const env = mockEnv(); env.AUTO_KEY = 'autokey'; env.RUNNER_KEY = 'runnerkey';
  env.WORKER_URL = ORIGIN;
  const calls = []; const restore = mockFetchNb(calls, '<html>captcha</html>');
  const now = Date.now();
  try {
    seedDraft(env, {
      jobId: 'qcap', filmKey: 'fkcap2',
      nbUrl: 'https://www.naughtyblog.st/cum4k-juniper-ren-wild-ride/',
      metaStatus: 'failed', metaError: 'captcha',
      metaFailedAt: now - 4 * 3600000, captchaNextAt: now - 3600000,
      meta: {
        studio: '', series: '', title: 'Edited Title', stars: [],
        date: '', coverUrl: '', coverFileId: '', missing: ['studio'],
      },
    });
    // Open preview: Carter's edited title is in the session.
    await handleUpdate(cb('queue_open:qcap'), env, ORIGIN);
    let sess = JSON.parse(env._store.get(`sess:${U}`));
    assert.equal(sess.data.title, 'Edited Title');
    // Not due yet -> no dispatch; due -> dispatch once.
    const d0 = getDraft(env, 'qcap');
    d0.captchaNextAt = now + 3600000;
    env._store.set(draftKey('qcap'), JSON.stringify(d0));
    assert.deepEqual(await driveCaptchaRetries(env, now), { dispatched: 0 });
    d0.captchaNextAt = now - 1000;
    env._store.set(draftKey('qcap'), JSON.stringify(d0));
    assert.deepEqual(await driveCaptchaRetries(env, now), { dispatched: 1 });
    assert.equal(getDraft(env, 'qcap').captchaAttempts, 1);
    assert.equal(getDraft(env, 'qcap').captchaNextAt, now + 3 * 3600000);
    // Runner success: same item filled, edited title kept, cover main-body.
    const md = [
      'Title: PornPros - Juniper Ren - Wild Ride',
      '![Image 1](https://cdn.example.com/wp-content/uploads/cover.jpg)',
      'Juniper Ren - Wild Ride',
      '**Site:** Cum 4K, PornPros',
      '**Cast:** Juniper Ren',
      '**Released:** December 17, 2026',
    ].join('\n');
    await completeNbExtract(env, calls, md);
    const draft = getDraft(env, 'qcap');
    assert.equal(draft.metaStatus, 'ok');
    assert.equal(draft.meta.studio, 'PornPros');
    assert.equal(draft.meta.title, 'Edited Title', 'edit preserved in draft meta');
    assert.equal(draft.meta.coverUrl, 'https://cdn.example.com/wp-content/uploads/cover.jpg');
    assert.equal(draft.captchaAttempts, 0);
    sess = JSON.parse(env._store.get(`sess:${U}`));
    assert.equal(sess.data.title, 'Edited Title', 'edit preserved in session');
    assert.equal(sess.data.studio, 'PornPros');
    assert.match(sentTexts(calls), /اطلاعات و کاور فیلم از ناتی‌بلاگ رسید/);
  } finally { restore(); }
});

test('phase3 captcha: attempt cap stops auto retry, manual button stays', async () => {
  const env = mockEnv(); env.RUNNER_KEY = 'runnerkey'; env.WORKER_URL = ORIGIN;
  const calls = []; const restore = mockFetch(calls);
  const now = Date.now();
  try {
    seedDraft(env, {
      jobId: 'qcapmax', filmKey: 'fkmax',
      nbUrl: 'https://www.naughtyblog.st/cum4k-juniper-ren-wild-ride/',
      metaStatus: 'failed', meta: null,
      captchaAttempts: CAPTCHA_MAX_ATTEMPTS, captchaNextAt: now - 1000,
    });
    assert.deepEqual(await driveCaptchaRetries(env, now), { dispatched: 0 });
    assert.equal(calls.filter((c) => c.body.client_payload?.kind === 'nb_extract').length, 0);
    await handleUpdate(cb('queue_open:qcapmax'), env, ORIGIN);
    assert.ok(lastKb(calls).some((b) => b.callback_data === 'nb_retry'),
      'manual retry still available');
  } finally { restore(); }
});

test('phase3 film-status: published / queued / none + auth', async () => {
  const env = mockEnv(); env.AUTO_KEY = 'autokey';
  const calls = []; const restore = mockFetch(calls);
  const post = (body, key = 'autokey') => handleInternalFilmStatus(
    new Request('https://x/internal/film-status', {
      method: 'POST',
      headers: { 'x-auto-key': key, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }), env);
  try {
    assert.equal((await post({ film_key: 'fk1' }, 'wrong')).status, 403);
    assert.equal((await post({ film_key: 'bad key!' })).status, 400);
    let j = await (await post({ film_key: 'fknone' })).json();
    assert.equal(j.status, 'none');
    seedDraft(env, {
      jobId: 'qfs', filmKey: 'fkq', publishState: 'scheduled',
      scheduledAt: Date.now() + 3600000,
    });
    j = await (await post({ film_key: 'fkq' })).json();
    assert.equal(j.status, 'queued');
    assert.equal(j.detail.state, 'scheduled');
    assert.equal(j.detail.job_id, 'qfs');
    seedDraft(env, { jobId: 'qfspub', filmKey: 'fkp', status: 'published' });
    j = await (await post({ film_key: 'fkp' })).json();
    assert.equal(j.status, 'published');
    env._store.set(metaKey('fkmeta'), JSON.stringify({
      filmKey: 'fkmeta', status: 'published',
      meta: { studio: 'Brazzers', title: 'Meta Film' },
    }));
    j = await (await post({ film_key: 'fkmeta' })).json();
    assert.equal(j.status, 'published');
    assert.equal(j.detail.title, 'Meta Film');
  } finally { restore(); }
});

test('phase3 waiting_magnet: internal model, queue display, links fill later', async () => {
  const env = mockEnv(); env.AUTO_KEY = 'autokey';
  const calls = []; const restore = mockFetch(calls);
  try {
    const r = await postDraft(env, {
      job_id: 'qmag', waiting_magnet: true, film_key: 'fkmag',
      nb_url: 'https://www.naughtyblog.st/evil-angel-x-y/',
      metadata: {
        studio: 'Evil Angel', title: 'Magnet Film', stars: ['A One'],
        date: '2026-12-18', coverUrl: '',
      },
    });
    assert.equal(r.status, 200);
    assert.equal((await r.json()).waiting_magnet, true);
    let draft = getDraft(env, 'qmag');
    assert.equal(draft.waitingMagnet, true);
    assert.equal(queueStateOf(draft).key, 'waiting_magnet');
    assert.match(sentTexts(calls), /صف انتظار مگنت/);
    assert.equal(env._store.get(`sess:${U}`), undefined,
      'no preview auto-open while waiting for magnet');
    // Magnet downloaded: real links for same job fill the item.
    const r2 = await postDraft(env, {
      job_id: 'qmag', links: QLINKS, film_key: 'fkmag',
      nb_url: 'https://www.naughtyblog.st/evil-angel-x-y/',
    });
    assert.equal(r2.status, 200);
    draft = getDraft(env, 'qmag');
    assert.equal(draft.waitingMagnet, false);
    assert.equal(draft.links.video, QLINKS.video);
    const sess = JSON.parse(env._store.get(`sess:${U}`));
    assert.equal(sess.draftJobId, 'qmag', 'complete preview presented');
    assert.ok(linksComplete(sess.data));
  } finally { restore(); }
});

test('phase3 captcha: edited-but-incomplete meta still retries extraction', async () => {
  const env = mockEnv(); env.RUNNER_KEY = 'runnerkey'; env.WORKER_URL = ORIGIN;
  const calls = []; const restore = mockFetch(calls);
  const now = Date.now();
  try {
    env._store.set(metaKey('fkedit'), JSON.stringify({
      filmKey: 'fkedit', status: 'ready', edited: true,
      nbUrl: 'https://www.naughtyblog.st/cum4k-juniper-ren-wild-ride/',
      meta: { studio: '', title: 'Edited Title', stars: [], date: '', coverUrl: '' },
    }));
    seedDraft(env, {
      jobId: 'qcapedit', filmKey: 'fkedit',
      nbUrl: 'https://www.naughtyblog.st/cum4k-juniper-ren-wild-ride/',
      metaStatus: 'failed', captchaNextAt: now - 1000,
      meta: { studio: '', title: 'Edited Title', stars: [], date: '', coverUrl: '' },
    });
    assert.deepEqual(await driveCaptchaRetries(env, now), { dispatched: 1 });
    assert.ok(calls.some((c) => c.body.client_payload?.kind === 'nb_extract'),
      'runner dispatched despite edited cache');
    assert.equal(getDraft(env, 'qcapedit').metaStatus, 'failed',
      'not falsely marked ok from incomplete edited cache');
  } finally { restore(); }
});

const coverMeta = (title) => ({
  studio: 'Brazzers', series: '', title, stars: ['A One'],
  date: '2026-12-18', coverUrl: 'https://img.example.com/cover.jpg',
  coverFileId: '', newRelease: true, spoiler: false, wmPos: 'tl',
  note: '', missing: [],
});
const coverData = (title) => ({
  ...base, title, coverFileId: '', coverUrl: 'https://img.example.com/cover.jpg',
  screenshots: QLINKS.screenshot, teaser: QLINKS.teaser,
  downloads: [{ label: '', fileUrl: QLINKS.video, directUrl: QLINKS.direct }],
});
const runnerDone = (env, body) => handleRunnerDone(new Request('https://x/runner/done', {
  method: 'POST',
  headers: { 'x-runner-key': env.RUNNER_KEY, 'content-type': 'application/json' },
  body: JSON.stringify(body),
}), env);

test('cover loop fix: stored draft photo publishes/schedules with preview photo missing', async () => {
  const env = mockEnv(); const calls = []; const restore = mockFetch(calls);
  try {
    for (const [id, title] of [['qstorednow', 'Stored Now'], ['qstoredsched', 'Stored Sched']]) {
      const data = coverData(title);
      seedDraft(env, {
        jobId: id, meta: coverMeta(title),
        coverPhotoId: `PHOTO_${id}`, coverPhotoKey: '|https://img.example.com/cover.jpg|tl',
        publishData: { data, caption: 'x', photoId: `PHOTO_${id}`, spoiler: false },
      });
    }
    await handleUpdate(cb('queue_open:qstorednow'), env, ORIGIN);
    assert.ok(!calls.some((c) => c.url.includes('/dispatches')),
      'stored cover renders without runner');
    assert.ok(calls.some((c) => c.url.endsWith('/sendPhoto')
      && String(c.body.chat_id) === String(CHAT)
      && c.body.photo === 'PHOTO_qstorednow'), 'preview sent from draft photo');
    await handleUpdate(cb('edit_submit'), env, ORIGIN);
    await handleUpdate(cb('queue_choice_now'), env, ORIGIN); // text choice, no photo
    assert.equal(getDraft(env, 'qstorednow').status, 'published');
    assert.equal(channelSends(calls).at(-1).body.photo, 'PHOTO_qstorednow');

    await handleUpdate(cb('queue_open:qstoredsched'), env, ORIGIN);
    await handleUpdate(cb('edit_submit'), env, ORIGIN);
    await handleUpdate(cb('queue_choice_schedule'), env, ORIGIN);
    const sched = getDraft(env, 'qstoredsched');
    assert.equal(sched.publishState, 'scheduled');
    assert.equal(sched.publishData.photoId, 'PHOTO_qstoredsched');
    assert.ok(sched.scheduledAt > Date.now());
  } finally { restore(); }
});

test('watermark: queue entry dispatches early, publish waits then publishes watermarked', async () => {
  const env = mockEnv(); const calls = []; const restore = mockFetch(calls);
  try {
    seedDraft(env, { jobId: 'qwmnow', meta: coverMeta('WM Now') });
    await handleUpdate(cb('queue_open:qwmnow'), env, ORIGIN);
    assert.equal(coverDispatches(calls).length, 1, 'dispatched on queue/preview entry');
    assert.equal(coverDispatches(calls)[0].body.client_payload.mode, 'store_only');
    const preview = calls.filter((c) => c.url.endsWith('/sendPhoto')).at(-1);
    assert.equal(preview.body.photo, 'https://img.example.com/cover.jpg',
      'original cover previews instantly');
    assert.match(JSON.stringify(preview.body.reply_markup), /واترمارک: روشن/);
    await handleUpdate(cb('edit_submit'), env, ORIGIN);
    await handleUpdate(cb('queue_choice_now'), env, ORIGIN);
    let draft = getDraft(env, 'qwmnow');
    assert.notEqual(draft.status, 'published', 'waits for watermark');
    assert.equal(draft.pendingPublish.watermarkGate, true);
    assert.match(JSON.stringify(calls), /خاموش کردن واترمارک و ادامه/);
    await completeCover(env, calls, 'WM_QNOW');
    draft = getDraft(env, 'qwmnow');
    assert.equal(draft.status, 'published', 'stored choice executes when ready');
    assert.equal(draft.coverPhotoId, 'WM_QNOW', 'stored on draft');
    assert.equal(channelSends(calls).at(-1).body.photo, 'WM_QNOW');
  } finally { restore(); }
});

test('watermark: toggle off in preview publishes instantly with original', async () => {
  const env = mockEnv(); const calls = []; const restore = mockFetch(calls);
  try {
    seedDraft(env, { jobId: 'qwmoff', meta: coverMeta('WM Off') });
    await handleUpdate(cb('queue_open:qwmoff'), env, ORIGIN);
    await handleUpdate(cb('edit_watermark'), env, ORIGIN);
    const sess = JSON.parse(env._store.get(`sess:${U}`));
    assert.equal(sess.data.watermark, false);
    await handleUpdate(cb('edit_submit'), env, ORIGIN);
    await handleUpdate(cb('queue_choice_now'), env, ORIGIN);
    assert.equal(getDraft(env, 'qwmoff').status, 'published');
    assert.equal(channelSends(calls).at(-1).body.photo,
      'https://img.example.com/cover.jpg', 'original cover, no runner wait');
  } finally { restore(); }
});

test('watermark: schedule waits for ready cover, then schedules watermarked', async () => {
  const env = mockEnv(); const calls = []; const restore = mockFetch(calls);
  try {
    seedDraft(env, { jobId: 'qwmsched', meta: coverMeta('WM Sched') });
    await handleUpdate(cb('queue_open:qwmsched'), env, ORIGIN);
    await handleUpdate(cb('edit_submit'), env, ORIGIN);
    await handleUpdate(cb('queue_choice_schedule'), env, ORIGIN);
    let draft = getDraft(env, 'qwmsched');
    assert.notEqual(draft.publishState, 'scheduled');
    assert.equal(draft.pendingPublish.action, 'schedule');
    assert.match(JSON.stringify(calls), /خاموش کردن واترمارک و ادامه/);
    await completeCover(env, calls, 'WM_SCHED');
    draft = getDraft(env, 'qwmsched');
    assert.equal(draft.publishState, 'scheduled');
    assert.equal(draft.publishData.photoId, 'WM_SCHED');
    assert.ok(draft.scheduledAt > Date.now());
    assert.equal(channelSends(calls).length, 0);
  } finally { restore(); }
});

test('watermark: schedule after toggle off is instant with original', async () => {
  const env = mockEnv(); const calls = []; const restore = mockFetch(calls);
  try {
    seedDraft(env, { jobId: 'qwmschedoff', meta: coverMeta('WM Sched Off') });
    await handleUpdate(cb('queue_open:qwmschedoff'), env, ORIGIN);
    await handleUpdate(cb('edit_watermark'), env, ORIGIN);
    await handleUpdate(cb('edit_submit'), env, ORIGIN);
    await handleUpdate(cb('queue_choice_schedule'), env, ORIGIN);
    const draft = getDraft(env, 'qwmschedoff');
    assert.equal(draft.publishState, 'scheduled');
    assert.equal(draft.publishData.photoId, 'https://img.example.com/cover.jpg');
    assert.equal(draft.pendingPublish, null);
  } finally { restore(); }
});

test('watermark: processing error shows off-and-continue; tap executes saved choice', async () => {
  const env = mockEnv(); env.RUNNER_KEY = 'runnerkey'; env.WORKER_URL = ORIGIN;
  const calls = []; const restore = mockFetch(calls);
  try {
    seedDraft(env, { jobId: 'qwmerr', meta: coverMeta('WM Error') });
    await handleUpdate(cb('queue_open:qwmerr'), env, ORIGIN);
    await handleUpdate(cb('edit_submit'), env, ORIGIN);
    await handleUpdate(cb('queue_choice_now'), env, ORIGIN);
    const payload = coverDispatches(calls).at(-1).body.client_payload;
    await runnerDone(env, {
      kind: 'cover_failed', user_id: String(U), chat_id: String(CHAT),
      cover_job: payload.cover_job, error: 'runner timeout',
    });
    let draft = getDraft(env, 'qwmerr');
    assert.notEqual(draft.status, 'published', 'error does not auto-publish original');
    assert.equal(draft.coverProcessing.status, 'failed');
    assert.match(JSON.stringify(calls), /خاموش کردن واترمارک و ادامه/);
    assert.match(JSON.stringify(calls), /wm_off_draft:qwmerr/);
    await handleUpdate(cb('wm_off_draft:qwmerr'), env, ORIGIN);
    draft = getDraft(env, 'qwmerr');
    assert.equal(draft.status, 'published', 'off-and-continue executes saved choice');
    assert.equal(channelSends(calls).at(-1).body.photo,
      'https://img.example.com/cover.jpg');
  } finally { restore(); }
});

test('watermark: stale runner result ignored', async () => {
  const env = mockEnv(); env.RUNNER_KEY = 'runnerkey'; env.WORKER_URL = ORIGIN;
  const calls = []; const restore = mockFetch(calls);
  try {
    seedDraft(env, {
      jobId: 'qwmstale', meta: coverMeta('WM Stale'),
      coverProcessing: {
        id: 'newjob', status: 'processing',
        coverKey: '|https://img.example.com/cover.jpg|tl',
        lastDispatchAt: Date.now(), attempts: 1,
      },
    });
    const res = await runnerDone(env, {
      kind: 'cover', review: 'checked', user_id: String(U), chat_id: String(CHAT),
      cover_job: 'qwmstale.oldjob', file_id: 'STALE_PHOTO',
    });
    assert.equal((await res.json()).stale, true);
    assert.notEqual(getDraft(env, 'qwmstale').coverPhotoId, 'STALE_PHOTO');
  } finally { restore(); }
});

test('instant cover: cron executes legacy pending choices, no dispatch', async () => {
  const env = mockEnv(); env.RUNNER_KEY = 'runnerkey'; env.WORKER_URL = ORIGIN;
  const calls = []; const restore = mockFetch(calls);
  try {
    const data = coverData('Cron Pending');
    seedDraft(env, {
      jobId: 'qcronpending', status: 'active', meta: coverMeta('Cron Pending'),
      coverProcessing: { id: 'old', status: 'processing', lastDispatchAt: 0 },
      pendingPublish: {
        action: 'now', data, caption: buildCaption(data), spoiler: false,
        userId: String(U), chatId: CHAT, requestedAt: Date.now() - 60000,
      },
      publishData: { data, caption: buildCaption(data), photoId: '', spoiler: false },
    });
    const out = await driveCoverPending(env);
    assert.deepEqual(out, { executed: 1, dispatched: 0 });
    assert.equal(getDraft(env, 'qcronpending').status, 'published');
    assert.equal(channelSends(calls).at(-1).body.photo,
      'https://img.example.com/cover.jpg');
    assert.ok(!calls.some((c) => c.url.includes('/dispatches')));
  } finally { restore(); }
});

test('kv budget: idle minute cron does zero KV list calls', async () => {
  const env = mockEnv(); const calls = []; const restore = mockFetch(calls);
  let lists = 0; let gets = 0; let puts = 0;
  const kv = env.POSTBOT_KV;
  env.POSTBOT_KV = {
    get: async (k) => { gets++; return kv.get(k); },
    put: async (k, v) => { puts++; return kv.put(k, v); },
    delete: kv.delete,
    list: async (o) => { lists++; return kv.list(o); },
  };
  try {
    // Brain already seeded + recently dispatched: steady-state idle.
    env._store.set('brain:state', JSON.stringify({
      enabled: true, cap: 0, seeded: true, seen: [],
      lastDispatchAt: Date.UTC(2026, 11, 19, 10, 0), checkingSince: 0,
    }));
    seedDraft(env, { jobId: 'qkv1' });
    seedDraft(env, { jobId: 'qkv2', status: 'published' });
    // 10:01 UTC: not a 10m nbjob scan minute, not a 30m captcha/watch minute.
    await driveJobs(env, Date.UTC(2026, 11, 19, 10, 1));
    assert.equal(lists, 0, 'no KV list in idle cron');
    assert.ok(gets <= 9, `idle cron gets bounded (+1 brain state read), got ${gets}`);
    assert.equal(puts, 0, 'no KV writes when idle');
  } finally { restore(); }
});
