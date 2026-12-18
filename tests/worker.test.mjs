import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCaption, parseDate, channelButtons, escapeHtml, isHttpsUrl,
  captionVisibleLength, CAPTION_LIMIT, coverOptionsKeyboard, panelKeyboard,
  handleUpdate, ALLOWED_UPDATES, channelIdMessage,
} from '../worker.js';

const base = {
  studio: 'Brazzers', series: 'ZZSeries',
  title: 'The Brazzers Gameshow S1 Ep 4', date: '2026-12-18',
  stars: ['Anissa Kate', 'Blake Blossom', 'Ravyn Alexa'],
  screenshots: 'https://example.com/shots', teaser: 'https://example.com/teaser',
  qualityMode: 'single', downloads: [{ label: '', url: 'https://example.com/dl' }],
  note: '',
};

test('caption: bilingual labels, code values, hashtags', () => {
  const c = buildCaption(base);
  assert.match(c, /🔥 فیلم جدید \| New Release/);
  assert.match(c, /🎬 عنوان \| Title:\n<code>The Brazzers Gameshow S1 Ep 4<\/code>/);
  assert.match(c, /🏢 شرکت \| Studio:\n<code>Brazzers<\/code>/);
  assert.match(c, /📂 زیرمجموعه \| Series:\n<code>ZZSeries<\/code>/);
  assert.match(c, /<code>Anissa Kate<\/code> • <code>Blake Blossom<\/code> • <code>Ravyn Alexa<\/code>/);
  assert.match(c, /📅 تاریخ \| Date:\n<code>2026-12-18<\/code>/);
  assert.match(c, /#Brazzers #ZZSeries #AnissaKate #BlakeBlossom #RavynAlexa/);
  assert.ok(captionVisibleLength(c) <= CAPTION_LIMIT);
});

test('caption: note is first line, omitted when empty', () => {
  const withNote = buildCaption({ ...base, note: 'قسمت چهارم سریال' });
  assert.ok(withNote.startsWith('📌 نکته | Note: قسمت چهارم سریال\n\n🔥'));
  assert.ok(!buildCaption(base).includes('📌'));
});

test('caption: series line omitted when skipped', () => {
  const c = buildCaption({ ...base, series: '' });
  assert.ok(!c.includes('زیرمجموعه'));
  assert.ok(!c.includes('#ZZSeries'));
});

test('caption: HTML escaping', () => {
  const c = buildCaption({ ...base, title: 'A <B> & "C"', note: '<script>' });
  assert.match(c, /<code>A &lt;B&gt; &amp; "C"<\/code>/);
  assert.ok(!c.includes('<script>'));
  assert.equal(escapeHtml('<a&b>'), '&lt;a&amp;b&gt;');
});

test('caption length guard detects overflow', () => {
  const c = buildCaption({ ...base, note: 'x'.repeat(1200) });
  assert.ok(captionVisibleLength(c) > CAPTION_LIMIT);
});

test('parseDate variants', () => {
  assert.equal(parseDate('26 12 18'), '2026-12-18');
  assert.equal(parseDate('2026-12-18'), '2026-12-18');
  assert.equal(parseDate('18/12/2026'), '2026-12-18');
  assert.equal(parseDate('18-12-2026'), '2026-12-18');
  assert.equal(parseDate('26.12.18'), '2026-12-18');
  assert.equal(parseDate('2026-02-30'), null);
  assert.equal(parseDate('hello'), null);
  assert.equal(parseDate('26 13 01'), null);
});

test('isHttpsUrl', () => {
  assert.ok(isHttpsUrl('https://t.me/Janfadaxxx/1'));
  assert.ok(!isHttpsUrl('http://example.com'));
  assert.ok(!isHttpsUrl('example.com'));
  assert.ok(!isHttpsUrl('javascript:alert(1)'));
});

test('channel buttons: single quality with styles', () => {
  const kb = channelButtons(base).inline_keyboard;
  assert.equal(kb.length, 3);
  assert.equal(kb[0][0].style, 'primary');
  assert.match(kb[0][0].text, /اسکرین‌شات/);
  assert.equal(kb[1][0].style, 'primary');
  assert.equal(kb[2][0].style, 'success');
  assert.match(kb[2][0].text, /دانلود فیلم \| Download/);
});

test('channel buttons: multi quality one success button each', () => {
  const kb = channelButtons({
    ...base, qualityMode: 'multi',
    downloads: [
      { label: '1080p', url: 'https://e.com/1080' },
      { label: '720p', url: 'https://e.com/720' },
    ],
  }).inline_keyboard;
  assert.equal(kb.length, 4);
  assert.match(kb[2][0].text, /دانلود 1080p \| Download/);
  assert.match(kb[3][0].text, /دانلود 720p \| Download/);
  assert.ok(kb.slice(2).every((r) => r[0].style === 'success'));
});

test('panel + blur toggle keyboards have styles and cancel', () => {
  const p = panelKeyboard().inline_keyboard;
  assert.equal(p[0][0].style, 'primary');
  const off = coverOptionsKeyboard(false).inline_keyboard;
  assert.match(off[0][0].text, /بلور کاور: خاموش/);
  const on = coverOptionsKeyboard(true).inline_keyboard;
  assert.match(on[0][0].text, /بلور کاور: روشن/);
  assert.equal(on[0][0].style, 'success');
  assert.equal(on.at(-1)[0].style, 'danger');
});

// ---- full session flow with mocked KV + fetch ----
function mockEnv() {
  const store = new Map();
  return {
    BOT_TOKEN: 'TEST', ADMIN_IDS: '644227124,9286601013',
    CHANNEL_ID: '@Janfadaxxx', GH_REPO: 'rdanger7-prog/janfada-post-bot',
    GH_TOKEN: 'gh-test', RUNNER_KEY: 'rk',
    POSTBOT_KV: {
      get: async (k) => store.get(k) ?? null,
      put: async (k, v) => store.set(k, v),
      delete: async (k) => store.delete(k),
    },
    _store: store,
  };
}

test('flow: cover->blur on->fields->multi->note->dispatch->publish', async () => {
  const env = mockEnv();
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : {};
    calls.push({ url: String(url), body });
    if (String(url).includes('api.github.com')) {
      return { status: 204, text: async () => '', json: async () => ({}) };
    }
    return {
      status: 200, text: async () => '',
      json: async () => ({ ok: true, result: { message_id: 777 } }),
    };
  };
  const U = 644227124, CHAT = 555;
  const msg = (extra) => ({ message: { from: { id: U }, chat: { id: CHAT }, ...extra } });
  const cb = (data) => ({
    callback_query: { id: '1', from: { id: U }, data, message: { chat: { id: CHAT }, message_id: 9 } },
  });
  const origin = 'https://janfada-post-bot.example.workers.dev';
  try {
    await handleUpdate(msg({ text: '/start' }), env, origin);
    await handleUpdate(cb('new'), env, origin);
    await handleUpdate(msg({ photo: [{ file_id: 'small' }, { file_id: 'COVER1' }] }), env, origin);
    await handleUpdate(cb('blur_toggle'), env, origin);
    await handleUpdate(cb('cover_done'), env, origin);
    await handleUpdate(msg({ text: 'Brazzers' }), env, origin);
    await handleUpdate(msg({ text: 'ZZSeries' }), env, origin);
    await handleUpdate(msg({ text: 'The Brazzers Gameshow S1 Ep 4' }), env, origin);
    await handleUpdate(msg({ text: '26 12 18' }), env, origin);
    await handleUpdate(msg({ text: 'Anissa Kate, Blake Blossom' }), env, origin);
    await handleUpdate(cb('quality_multi'), env, origin);
    await handleUpdate(msg({ text: 'https://example.com/shots' }), env, origin);
    await handleUpdate(msg({ text: 'not-a-url' }), env, origin); // rejected, stays on teaser
    await handleUpdate(msg({ text: 'https://example.com/teaser' }), env, origin);
    await handleUpdate(msg({ text: '1080p' }), env, origin);
    await handleUpdate(msg({ text: 'https://example.com/1080' }), env, origin);
    await handleUpdate(cb('dl_more'), env, origin);
    await handleUpdate(msg({ text: '720p' }), env, origin);
    await handleUpdate(msg({ text: 'https://example.com/720' }), env, origin);
    await handleUpdate(cb('dl_done'), env, origin);
    await handleUpdate(msg({ text: 'قسمت چهارم' }), env, origin);

    const dispatch = calls.find((c) => c.url.includes('/dispatches'));
    assert.ok(dispatch, 'github dispatch called');
    assert.equal(dispatch.body.event_type, 'janfada_post_job');
    assert.equal(dispatch.body.client_payload.cover_file_id, 'COVER1');
    assert.equal(dispatch.body.client_payload.blur, '1');
    assert.ok(dispatch.body.client_payload.caption.startsWith('📌 نکته | Note: قسمت چهارم'));

    // simulate runner reporting preview file_id (same as /runner/done writes)
    const sess = JSON.parse(env._store.get(`sess:${U}`));
    assert.equal(sess.step, 'processing');
    sess.previewFileId = 'PREVIEW1'; sess.step = 'preview';
    env._store.set(`sess:${U}`, JSON.stringify(sess));

    await handleUpdate(cb('publish'), env, origin);
    const photo = calls.filter((c) => c.url.endsWith('/sendPhoto')).at(-1);
    assert.equal(photo.body.chat_id, '@Janfadaxxx');
    assert.equal(photo.body.photo, 'PREVIEW1');
    assert.equal(photo.body.reply_markup.inline_keyboard.length, 4);
    assert.equal(env._store.get(`sess:${U}`), undefined, 'session cleared after publish');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('flow: non-admin rejected, skip series + skip note, dispatch failure diagnostic', async () => {
  const env = mockEnv();
  delete env.GH_TOKEN; // force dispatch failure path
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), body: init.body ? JSON.parse(init.body) : {} });
    return { status: 200, text: async () => '', json: async () => ({ ok: true, result: { message_id: 1 } }) };
  };
  const U = 9286601013, CHAT = 556;
  const msg = (extra, id = U) => ({ message: { from: { id }, chat: { id: CHAT }, ...extra } });
  const cb = (data) => ({
    callback_query: { id: '1', from: { id: U }, data, message: { chat: { id: CHAT }, message_id: 9 } },
  });
  try {
    await handleUpdate(msg({ text: '/start' }, 999999), env, 'https://x.dev');
    assert.match(calls.at(-1).body.text, /خصوصیه/);

    await handleUpdate(cb('new'), env, 'https://x.dev');
    await handleUpdate(msg({ photo: [{ file_id: 'C1' }] }), env, 'https://x.dev');
    await handleUpdate(cb('cover_done'), env, 'https://x.dev'); // blur stays OFF
    await handleUpdate(msg({ text: 'StudioX' }), env, 'https://x.dev');
    await handleUpdate(cb('skip_series'), env, 'https://x.dev');
    await handleUpdate(msg({ text: 'Title Y' }), env, 'https://x.dev');
    await handleUpdate(msg({ text: '18/12/2026' }), env, 'https://x.dev');
    await handleUpdate(msg({ text: 'Solo Star' }), env, 'https://x.dev');
    await handleUpdate(cb('quality_single'), env, 'https://x.dev');
    await handleUpdate(msg({ text: 'https://e.com/s' }), env, 'https://x.dev');
    await handleUpdate(msg({ text: 'https://e.com/t' }), env, 'https://x.dev');
    await handleUpdate(msg({ text: 'https://e.com/d' }), env, 'https://x.dev');
    await handleUpdate(cb('skip_note'), env, 'https://x.dev');
    const sess = JSON.parse(env._store.get(`sess:${U}`));
    assert.equal(sess.step, 'ready'); // dispatch failed -> retry state, not fake success
    assert.equal(sess.data.blur, false);
    assert.ok(!sess.caption.includes('📌'));
    assert.ok(!sess.caption.includes('زیرمجموعه'));
    assert.match(calls.at(-1).body.text, /پردازش کاور شروع نشد/);
  } finally {
    globalThis.fetch = realFetch;
  }
});


test('allowed_updates includes channel id capture updates', () => {
  assert.deepEqual(ALLOWED_UPDATES, ['message', 'callback_query', 'my_chat_member', 'channel_post']);
});

test('channel id capture: my_chat_member admin + channel_post DM both admins once', async () => {
  const env = mockEnv();
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), body: init.body ? JSON.parse(init.body) : {} });
    return { status: 200, text: async () => '', json: async () => ({ ok: true, result: { message_id: 1 } }) };
  };
  const chat = { id: -1001234567890, type: 'channel', title: 'جانفدا <اصلی>' };
  try {
    // added as plain member -> no DM
    await handleUpdate({ my_chat_member: { chat, new_chat_member: { status: 'member' } } }, env, 'https://x.dev');
    assert.equal(calls.length, 0);
    // promoted to admin -> DM both admins with title + copyable numeric id
    await handleUpdate({ my_chat_member: { chat, new_chat_member: { status: 'administrator' } } }, env, 'https://x.dev');
    assert.equal(calls.length, 2);
    assert.deepEqual(calls.map((c) => String(c.body.chat_id)).sort(), ['644227124', '9286601013']);
    assert.match(calls[0].body.text, /کانال شناسایی شد/);
    assert.match(calls[0].body.text, /جانفدا &lt;اصلی&gt;/);
    assert.match(calls[0].body.text, /<code>-1001234567890<\/code>/);
    // channel posts afterwards -> deduped, no spam
    await handleUpdate({ channel_post: { chat, text: 'post' } }, env, 'https://x.dev');
    assert.equal(calls.length, 2);
    // a different channel via channel_post -> DMs again
    await handleUpdate({ channel_post: { chat: { id: -100999, type: 'channel', title: 'بکاپ', username: 'Janfadaxxx' } } }, env, 'https://x.dev');
    assert.equal(calls.length, 4);
    assert.match(calls[2].body.text, /<code>@Janfadaxxx<\/code>/);
    assert.match(calls[2].body.text, /<code>-100999<\/code>/);
    // group chats ignored
    await handleUpdate({ channel_post: { chat: { id: -5, type: 'group', title: 'g' } } }, env, 'https://x.dev');
    assert.equal(calls.length, 4);
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.match(channelIdMessage(chat), /آیدی عددی کانال/);
});
