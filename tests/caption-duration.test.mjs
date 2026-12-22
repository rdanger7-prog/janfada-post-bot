// Reza 2026-12-22: Porn Star above Title; Size•Time on two lines.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCaption, formatDuration, sanitizeDuration, parseDurationInput,
  sizeTimeLine, parseCaptionFields, transformRetroCaption, restorePayload,
  handleInternalDraft, draftKey, hydrateDataLinks,
} from '../worker.js';

const MB = 1024 * 1024;
// Reza's screenshot fixture (2026-12-22, OyeMami • Mylf / Rosy / 256MB)
const shot = {
  studio: 'OyeMami', series: 'Mylf', title: 'Sienna Santana',
  stars: ['Rosy'], date: '2026-12-22', newRelease: true, note: '',
  fileSize: 256 * MB, duration: 30 * 60 + 38, downloads: [],
};

test('caption: star above title, size•time two lines (screenshot fixture)', () => {
  const c = buildCaption(shot);
  assert.ok(c.indexOf('⭐ Porn Star') < c.indexOf('🎬 Title'));
  assert.ok(c.indexOf('🏢 Studio') < c.indexOf('⭐ Porn Star'));
  assert.match(c, /📦 Size \| حجم: • ⏱️ Time \| زمان:\n<code>256MB<\/code> • <code>30:38<\/code>/);
  assert.ok(c.indexOf('📦 Size') < c.indexOf('#OyeMami'));
  assert.ok(!c.includes('GB'));
});

test('duration format: mm:ss, h:mm:ss from 1h, invalid omitted', () => {
  assert.equal(formatDuration(1838), '30:38');
  assert.equal(formatDuration(3723), '1:02:03');
  assert.equal(formatDuration(59), '00:59');
  assert.equal(formatDuration(3600), '1:00:00');
  assert.equal(formatDuration(0), '');
  assert.equal(formatDuration(-1), '');
  assert.equal(formatDuration('x'), '');
  assert.equal(sanitizeDuration(999999), 0);
  assert.equal(parseDurationInput('30:38'), 1838);
  assert.equal(parseDurationInput('1:02:03'), 3723);
  assert.equal(parseDurationInput('32'), 1920);
  assert.equal(parseDurationInput('-'), 0);
  assert.equal(parseDurationInput('abc'), null);
});

test('size/time line: only one known, neither known', () => {
  assert.equal(sizeTimeLine(256 * MB, 0), '📦 Size | حجم:\n<code>256MB</code>');
  assert.equal(sizeTimeLine(0, 1838), '⏱️ Time | زمان:\n<code>30:38</code>');
  assert.equal(sizeTimeLine(0, 0), '');
  const timeOnly = buildCaption({ ...shot, fileSize: 0 });
  assert.match(timeOnly, /⏱️ Time \| زمان:\n<code>30:38<\/code>/);
  assert.ok(!timeOnly.includes('Size | حجم'));
  const neither = buildCaption({ ...shot, fileSize: 0, duration: 0 });
  assert.ok(!neither.includes('Size | حجم') && !neither.includes('Time | زمان'));
});

test('parser: new format round-trip + old format (title first, two-line size)', () => {
  const rt = parseCaptionFields(buildCaption(shot));
  assert.equal(rt.data.studio, 'OyeMami');
  assert.equal(rt.data.series, 'Mylf');
  assert.deepEqual(rt.data.stars, ['Rosy']);
  assert.equal(rt.data.title, 'Sienna Santana');
  assert.equal(rt.data.fileSize, 256 * MB);
  assert.equal(rt.data.duration, 1838);
  const old = [
    '📅 <code>2026/12/22</code>', '🔥 New Release | فیلم جدید',
    '🏢 Studio | شرکت:\n<code>OyeMami</code> • <code>Mylf</code>',
    '🎬 Title | عنوان:\n<code>Sienna Santana</code>',
    '⭐ Porn Star | پورن استار:\n<code>Rosy</code>',
    '📦 Size | حجم:\n<code>256MB</code>',
    '#OyeMami #Mylf #Rosy', '🆔 @Janfadaxxx',
  ].join('\n\n');
  const p = parseCaptionFields(old);
  assert.deepEqual(p.data.stars, ['Rosy']);
  assert.equal(p.data.title, 'Sienna Santana');
  assert.equal(p.data.fileSize, 256 * MB);
  assert.equal(p.data.duration, 0);
  // plain (no <code>) old caption, e.g. posts 10-25
  const plain = old.replace(/<\/?code>/g, '');
  const pp = parseCaptionFields(plain);
  assert.equal(pp.data.studio, 'OyeMami');
  assert.deepEqual(pp.data.stars, ['Rosy']);
  assert.equal(pp.data.title, 'Sienna Santana');
});

test('retro transform: reorder + two lines, idempotent, non-film untouched', () => {
  const old = [
    '📅 <code>2026/12/22</code>', '🔥 New Release | فیلم جدید',
    '🏢 Studio | شرکت:\n<code>OyeMami</code> • <code>Mylf</code>',
    '🎬 Title | عنوان:\n<code>Sienna Santana</code>',
    '⭐ Porn Star | پورن استار:\n<code>Rosy</code>',
    '📦 Size | حجم:\n<code>256MB</code>',
    '#OyeMami #Mylf #Rosy', '🆔 @Janfadaxxx',
  ].join('\n\n');
  const out = transformRetroCaption(old, { duration: 1838, sizeBytes: 268907758 });
  assert.equal(out.changed, true);
  assert.ok(out.caption.indexOf('⭐ Porn Star') < out.caption.indexOf('🎬 Title'));
  assert.match(out.caption, /📦 Size \| حجم: • ⏱️ Time \| زمان:\n<code>256MB<\/code> • <code>30:38<\/code>/);
  const again = transformRetroCaption(out.caption, { duration: 1838, sizeBytes: 268907758 });
  assert.equal(again.changed, false);
  // no duration known: reorder + two-line size only, no invented time
  const noDur = transformRetroCaption(old, {});
  assert.match(noDur.caption, /📦 Size \| حجم:\n<code>256MB<\/code>/);
  assert.ok(!noDur.caption.includes('Time | زمان'));
  // welcome/pinned post untouched
  const welcome = '📌 به جانفدا خوش اومدی! 🔥\n\n✅ همه‌چیز رایگانه';
  const w = transformRetroCaption(welcome, { duration: 1838, sizeBytes: 256 * MB });
  assert.equal(w.changed, false);
  assert.equal(w.caption, welcome);
  // no size block yet: insert size•time before hashtags
  const noSize = old.replace('\n\n📦 Size | حجم:\n<code>256MB</code>', '');
  const ins = transformRetroCaption(noSize, { duration: 3723, sizeBytes: 450 * MB });
  assert.match(ins.caption, /📦 Size \| حجم: • ⏱️ Time \| زمان:\n<code>450MB<\/code> • <code>1:02:03<\/code>\n\n#OyeMami/);
});

test('intake: file_duration lands on draft + hydrate', async () => {
  const store = new Map();
  const env = {
    BOT_TOKEN: 'test', ADMIN_IDS: '1', CHANNEL_ID: '-1005947719477',
    AUTO_KEY: 'k', GH_REPO: 'rdanger7-prog/janfada-post-bot',
    WORKER_URL: 'https://example.workers.dev',
    POSTBOT_KV: {
      get: async (k) => store.get(k) ?? null,
      put: async (k, v) => store.set(k, v),
      delete: async (k) => store.delete(k),
      list: async ({ prefix }) => ({
        keys: [...store.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })),
        list_complete: true,
      }),
    },
  };
  const links = {
    screenshot: 'https://t.me/x?start=a', teaser: 'https://t.me/x?start=b',
    video: 'https://t.me/x?start=c', direct: 'https://t.me/x?start=d',
  };
  const req = (body) => new Request('https://example.workers.dev/internal/draft', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-auto-key': 'k' },
    body: JSON.stringify(body),
  });
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    status: 200, text: async () => '',
    json: async () => ({ ok: true, result: { message_id: 777 } }),
  });
  try {
    let r = await handleInternalDraft(req({
      job_id: 'jobdur1', links, title: 'Sienna Santana',
      file_size: 256 * MB, file_duration: 1838,
    }), env, 'https://example.workers.dev');
    assert.equal(r.status, 200);
  } finally { globalThis.fetch = realFetch; }
  const draft = JSON.parse(store.get(draftKey('jobdur1')));
  assert.equal(draft.fileSize, 256 * MB);
  assert.equal(draft.duration, 1838);
  const data = hydrateDataLinks({}, draft);
  assert.equal(data.duration, 1838);
  assert.match(buildCaption({ ...shot, fileSize: data.fileSize, duration: data.duration }),
    /⏱️ Time \| زمان:\n<code>256MB<\/code> • <code>30:38<\/code>/);
});

test('legacy inline and stacked stats preserve duration and size with or without entities', () => {
  const block = sizeTimeLine(256 * MB, 1838);
  const inline = '📦 Size | حجم: <code>256MB</code> • ⏱️ Time | زمان: <code>30:38</code>';
  for (const html of [block, inline]) for (const x of [html, html.replace(/<\/?code>/g, '')]) {
    const { data } = parseCaptionFields(buildCaption(shot).replace(block, x));
    assert.deepEqual([data.fileSize, data.duration], [256 * MB, 1838]);
  }
});
test('all layouts retain independent code values and omit unknowns', () => {
  for (const layout of [0,1,2]) for (const [fileSize,duration] of [[256*MB,1838],[0,59],[256*MB,0],[0,0]]) {
    const c = buildCaption({...shot,layout,fileSize,duration});
    assert.equal(c.includes('📦 Size'),!!fileSize);
    assert.equal(c.includes('⏱️ Time'),!!duration);
    assert.ok(c.includes(sizeTimeLine(fileSize,duration)));
    if (duration) assert.equal(parseCaptionFields(c).data.duration,duration);
  }
});

test('restore legacy Telegram entities and HTML with the same stats and keyboard', () => {
  const block = sizeTimeLine(256 * MB, 1838);
  const inline = '📦 Size | حجم: <code>256MB</code> • ⏱️ Time | زمان: <code>30:38</code>';
  const expected = buildCaption(shot);
  const old = expected.replace(block, inline);
  const plain = old.replace(/<\/?code>/g, '');
  const captionEntities = [...old.matchAll(/<code>(.*?)<\/code>/g)].map(m => ({
    type:'code', offset:old.slice(0,m.index).replace(/<\/?code>/g,'').length, length:m[1].length
  }));
  assert.equal(parseCaptionFields(plain).data.date, shot.date);
  for (const [caption,entities] of [[plain,captionEntities],[old,[]],[expected,[]]]) {
    const buttons = [[{text:'A',url:'https://example.com',style:'primary'}]];
    const {payload} = restorePayload({caption,captionEntities:entities,buttons,spoiler:true,media:{type:'photo',fileId:'photo'}},'mock');
    assert.equal(payload.caption,expected);
    assert.equal(payload.parse_mode,'HTML');
    assert.deepEqual(payload.reply_markup.inline_keyboard,buttons);
    assert.equal(payload.has_spoiler,true);
  }
});
test('multi-quality round trip keeps the first file size and time only once', () => {
  const downloads = [{label:'480p',fileSize:256*MB},{label:'720p',fileSize:1200*MB}];
  const d = hydrateDataLinks({...shot,downloads,layout:2},{links:{video:'https://example.com'}});
  const html = buildCaption(d);
  assert.equal(html.split('⏱️').length,2);
  const fields = parseCaptionFields(html).data;
  assert.equal(fields.layout,2);
  assert.deepEqual(fields.downloads.map(q=>q.fileSize),downloads.map(q=>q.fileSize));
  assert.equal(buildCaption(fields),html);
});
