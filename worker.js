// ربات پست‌ساز جانفدا | Janfada Post-Maker Bot
// Cloudflare Worker (webhook + KV session) + GitHub Actions (cover processing)
//
// Worker Variables (Text):
//   ADMIN_IDS    Comma-separated admin numeric Telegram IDs
//   CHANNEL_ID   Target channel: "@Janfadaxxx" (public) or numeric "-100..."
//                id for the private main channel (bot DMs admins the id
//                when added as admin to a channel / on first channel post)
//   GH_REPO      "rdanger7-prog/janfada-post-bot"
// Worker Secrets:
//   BOT_TOKEN       Telegram bot token (never in chat / code)
//   WEBHOOK_SECRET  Random string; Telegram sends it back in a header
//   GH_TOKEN        GitHub fine-grained token (Actions: R/W, Contents: R/W)
//   RUNNER_KEY      Random string shared with GitHub Actions (runner -> worker callback)
// KV binding:
//   POSTBOT_KV      Session storage (TTL 24h)

const GH_API = 'https://api.github.com';
const DISPATCH_EVENT = 'janfada_post_job';
const SESSION_TTL = 24 * 3600;
export const CAPTION_LIMIT = 1024; // photo caption cap
export const TEXT_LIMIT = 4096;    // text-only post cap

// ---------------------------------------------------------------- helpers
export function escapeHtml(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function isHttpsUrl(s) {
  try {
    const u = new URL(String(s).trim());
    return u.protocol === 'https:' && !!u.hostname;
  } catch {
    return false;
  }
}

// Accepts: "26 12 18" (YY MM DD), "2026-12-18", "18/12/2026" (DD/MM/YYYY),
// also with - . / separators. Returns "YYYY-MM-DD" or null.
export function parseDate(input) {
  const parts = String(input ?? '').trim().split(/[\s\-/.]+/).filter(Boolean);
  if (parts.length !== 3 || parts.some((p) => !/^\d+$/.test(p))) return null;
  let [a, b, c] = parts.map(Number);
  let y, m, d;
  if (parts[0].length === 4) { y = a; m = b; d = c; }          // YYYY-MM-DD
  else if (parts[2].length === 4) { d = a; m = b; y = c; }     // DD/MM/YYYY
  else { y = 2000 + a; m = b; d = c; }                          // YY MM DD
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  const pad = (n) => String(n).padStart(2, '0');
  return `${y}-${pad(m)}-${pad(d)}`;
}

// Caption display format: 2026/12/18
export function slashDate(date) {
  return String(date || '').replace(/-/g, '/');
}

export function hashtag(s) {
  const t = String(s ?? '').replace(/[^\p{L}\p{N}]+/gu, '');
  return t ? `#${t}` : '';
}

// Bilingual caption (English label FIRST so lines align left), values in <code>.
// Order: [date first line if new-release] -> note -> 🔥 new release ->
// studio -> series? -> title -> stars -> [date if not new-release] -> hashtags.
// Skipped (empty) fields are omitted cleanly.
export function buildCaption(data) {
  const newRelease = data.newRelease !== false; // default ON
  const blocks = [];
  if (newRelease && data.date) blocks.push(`📅 <code>${escapeHtml(slashDate(data.date))}</code>`);
  if (data.note) blocks.push(`📌 Note | نکته: ${escapeHtml(data.note)}`);
  if (newRelease) blocks.push('🔥 New Release | فیلم جدید');
  if (data.studio) blocks.push(`🏢 Studio | شرکت:\n<code>${escapeHtml(data.studio)}</code>`);
  if (data.series) blocks.push(`📂 Series | زیرمجموعه:\n<code>${escapeHtml(data.series)}</code>`);
  if (data.title) blocks.push(`🎬 Title | عنوان:\n<code>${escapeHtml(data.title)}</code>`);
  const stars = (data.stars || []).map((s) => String(s).trim()).filter(Boolean);
  if (stars.length) {
    const label = stars.length === 1 ? '⭐ Porn Star | پورن استار:' : '⭐ Porn Stars | پورن استارها:';
    blocks.push(label + '\n' + stars.map((s) => `<code>${escapeHtml(s)}</code>`).join(' • '));
  }
  if (!newRelease && data.date) {
    blocks.push(`📅 Date | تاریخ:\n<code>${escapeHtml(slashDate(data.date))}</code>`);
  }
  const tags = [data.studio, data.series, ...stars].map(hashtag).filter(Boolean);
  if (tags.length) blocks.push(tags.join(' '));
  return blocks.length ? blocks.join('\n\n') : '😈 جانفدا | Janfada';
}

export function captionVisibleLength(caption) {
  return caption.replace(/<[^>]+>/g, '').length;
}

// Colored glass buttons under the channel post (Bot API `style` field).
// Per quality, in order: Telegram file link button, then direct link button.
export function channelButtons(data) {
  const rows = [];
  if (data.screenshots) rows.push([{ text: '🖼 اسکرین‌شات | Screenshots', url: data.screenshots, style: 'success' }]);
  if (data.teaser) rows.push([{ text: '🎞 تیزر | Teaser', url: data.teaser, style: 'success' }]);
  for (const q of data.downloads || []) {
    const label = q.label ? ` ${q.label}` : '';
    const fileUrl = q.fileUrl || q.url; // legacy single-url entries
    if (fileUrl) {
      rows.push([{ text: `⬇️ دانلود فایل${label} | File${label}`, url: fileUrl, style: 'primary' }]);
    }
    if (q.directUrl) {
      rows.push([{ text: `🔗 دانلود مستقیم${label} | Direct${label}`, url: q.directUrl, style: 'primary' }]);
    }
  }
  return { inline_keyboard: rows };
}

const btn = (text, callback_data, style) => ({ text, callback_data, ...(style ? { style } : {}) });
const cancelRow = () => [btn('❌ لغو', 'cancel', 'danger')];

export function panelKeyboard() {
  return {
    inline_keyboard: [
      [btn('➕ ساخت پست جدید', 'new', 'primary')],
      [btn('ℹ️ راهنما', 'help')],
    ],
  };
}

// Cover spoiler toggle: Telegram has_spoiler (tap to reveal), NOT pixel blur.
export function coverOptionsKeyboard(spoiler) {
  return {
    inline_keyboard: [
      [btn(spoiler ? '🙈 سانسور (اسپویلر): روشن ✅' : '🙈 سانسور (اسپویلر): خاموش ⬜',
        'spoiler_toggle', spoiler ? 'success' : undefined)],
      [btn('➡️ ادامه', 'cover_done', 'primary')],
      cancelRow(),
    ],
  };
}

export const WM_POSITIONS = ['tl', 'tr', 'bl', 'br'];
export function watermarkKeyboard(pos = 'tl') {
  const mark = (p, text) => btn(pos === p ? `${text} ✅` : text, `wm_${p}`, pos === p ? 'success' : undefined);
  return {
    inline_keyboard: [
      [mark('tl', '↖️ بالا چپ'), mark('tr', '↗️ بالا راست')],
      [mark('bl', '↙️ پایین چپ'), mark('br', '↘️ پایین راست')],
      [btn('➡️ ادامه', 'wm_done', 'primary'), btn('⏭ رد کن', 'skip_wm')],
      cancelRow(),
    ],
  };
}

export function newReleaseKeyboard(on = true) {
  return {
    inline_keyboard: [
      [btn(on ? '🔥 فیلم جدید: روشن ✅' : '🔥 فیلم جدید: خاموش ⬜',
        'new_toggle', on ? 'success' : undefined)],
      [btn('➡️ ادامه', 'new_done', 'primary')],
      cancelRow(),
    ],
  };
}

export function previewKeyboard() {
  return {
    inline_keyboard: [
      [btn('📢 انتشار در کانال', 'publish', 'success')],
      [btn('✏️ ساخت از اول', 'restart', 'primary'), btn('❌ لغو', 'cancel', 'danger')],
    ],
  };
}

const skipKeyboard = (cb) => ({ inline_keyboard: [[btn('⏭ رد کن', cb)], cancelRow()] });
const cancelKeyboard = () => ({ inline_keyboard: [cancelRow()] });

// ---------------------------------------------------------------- telegram
async function tg(env, method, payload) {
  if (!env.BOT_TOKEN) throw new Error('BOT_TOKEN تنظیم نشده است');
  const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const j = await r.json().catch(() => ({}));
  if (!j.ok) throw new Error(`Telegram ${method}: ${j.description || r.status}`);
  return j.result;
}

const send = (env, chatId, text, keyboard) =>
  tg(env, 'sendMessage', { chat_id: chatId, text, parse_mode: 'HTML', ...(keyboard ? { reply_markup: keyboard } : {}) });

// ---------------------------------------------------------------- session
const sessKey = (userId) => `sess:${userId}`;
async function loadSession(env, userId) {
  const raw = await env.POSTBOT_KV.get(sessKey(userId));
  return raw ? JSON.parse(raw) : null;
}
async function saveSession(env, userId, sess) {
  await env.POSTBOT_KV.put(sessKey(userId), JSON.stringify(sess), { expirationTtl: SESSION_TTL });
}
async function clearSession(env, userId) {
  await env.POSTBOT_KV.delete(sessKey(userId));
}

function admins(env) {
  return String(env.ADMIN_IDS || '').split(',').map((s) => s.trim()).filter(Boolean);
}

function freshData() {
  return {
    coverFileId: '', spoiler: false, wmPos: 'tl', newRelease: true,
    studio: '', series: '', title: '', date: '', stars: [],
    qualityMode: '', screenshots: '', teaser: '', downloads: [], note: '',
  };
}

// ---------------------------------------------------------------- dispatch
async function dispatchCover(env, origin, userId, sess) {
  if (!env.GH_TOKEN || !env.GH_REPO) {
    return { ok: false, error: 'GH_TOKEN یا GH_REPO روی ورکر تنظیم نشده است.' };
  }
  const r = await fetch(`${GH_API}/repos/${env.GH_REPO}/dispatches`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.GH_TOKEN}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'janfada-post-bot',
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      event_type: DISPATCH_EVENT,
      client_payload: {
        kind: 'cover',
        user_id: String(userId),
        chat_id: String(sess.chatId),
        cover_file_id: sess.data.coverFileId,
        spoiler: sess.data.spoiler ? '1' : '0',
        wm_pos: WM_POSITIONS.includes(sess.data.wmPos) ? sess.data.wmPos : 'tl',
        caption: sess.caption,
        base: origin,
      },
    }),
  });
  if (r.status === 204) return { ok: true };
  return { ok: false, error: `GitHub dispatch HTTP ${r.status}: ${(await r.text()).slice(0, 200)}` };
}

async function startProcessing(env, origin, userId, sess) {
  sess.caption = buildCaption(sess.data);
  const hasCover = !!sess.data.coverFileId;
  const limit = hasCover ? CAPTION_LIMIT : TEXT_LIMIT;
  const len = captionVisibleLength(sess.caption);
  if (len > limit) {
    sess.step = 'note';
    await saveSession(env, userId, sess);
    await send(env, sess.chatId,
      `⚠️ کپشن ${len} کاراکتر شده و سقف ${hasCover ? 'کپشن عکس' : 'پیام'} تلگرام ${limit} کاراکتره.\nپی‌نوشت کوتاه‌تری بفرست یا بدون پی‌نوشت ادامه بده.`,
      { inline_keyboard: [[btn('⏭ بدون پی‌نوشت', 'skip_note', 'primary')], cancelRow()] });
    return;
  }
  if (!hasCover) {
    // Text-only post: preview right here, no runner dispatch.
    sess.step = 'preview';
    sess.previewFileId = '';
    await saveSession(env, userId, sess);
    await send(env, sess.chatId, `👀 <b>پیش‌نمایش پست</b>\n\n${sess.caption}`, previewKeyboard());
    return;
  }
  sess.step = 'processing';
  await saveSession(env, userId, sess);
  const res = await dispatchCover(env, origin, userId, sess);
  if (!res.ok) {
    sess.step = 'ready';
    await saveSession(env, userId, sess);
    await send(env, sess.chatId,
      `❌ پردازش کاور شروع نشد.\n🔍 خطا: <code>${escapeHtml(res.error)}</code>`,
      { inline_keyboard: [[btn('🔁 تلاش دوباره', 'retry_preview', 'primary')], cancelRow()] });
    return;
  }
  await send(env, sess.chatId, '⏳ کاور در حال پردازشه (واترمارک کوچیک جانفدا' +
    (sess.data.spoiler ? ' + سانسور اسپویلری 🙈' : '') + ')…\nپیش‌نمایش پست تا چند لحظه دیگه میاد 👀');
}

// ---------------------------------------------------------------- flow
const HELP =
  'ℹ️ <b>راهنمای ربات پست‌ساز جانفدا</b>\n\n' +
  '➕ «ساخت پست جدید» رو بزن و مرحله‌به‌مرحله جلو برو:\n' +
  '🖼 کاور ← 🙈 سانسور اسپویلری (اختیاری) ← 😈 جای واترمارک ← 🔥 فیلم جدید؟ ← 🏢 شرکت ← 📂 زیرمجموعه ← 🎬 عنوان ← 📅 تاریخ ← ⭐ بازیگرها ← 🎞 تک‌کیفیت/چندکیفیت ← 🔗 لینک‌ها (فایل تلگرام + مستقیم) ← 📌 پی‌نوشت\n\n' +
  '⏭ هر مرحله دکمه «رد کن» داره؛ کاور رو رد کنی پست متنی می‌شه.\n' +
  '👀 آخرش پیش‌نمایش پست رو می‌بینی و با دکمه 📢 انتشار، مستقیم توی کانال منتشر می‌شه.\n' +
  '❌ هر لحظه با دکمه لغو می‌تونی ساخت پست رو متوقف کنی.';

async function showPanel(env, chatId) {
  await send(env, chatId, '😈 <b>ربات پست‌ساز جانفدا</b>\n\nبرای ساخت پست جدید دکمه زیر رو بزن 👇', panelKeyboard());
}

async function ask(env, sess, text, keyboard) {
  await send(env, sess.chatId, text, keyboard || cancelKeyboard());
}

// Stage prompts (each with its skip button).
async function goNewRelease(env, userId, sess) {
  sess.step = 'new_release';
  await saveSession(env, userId, sess);
  return ask(env, sess,
    '🔥 این فیلم «فیلم جدیده»؟\nاگه روشن باشه خط 🔥 فیلم جدید و تاریخ اول کپشن میاد؛ برای فیلم‌های قدیمی خاموشش کن.',
    newReleaseKeyboard(sess.data.newRelease));
}
async function goStudio(env, userId, sess) {
  sess.step = 'studio';
  await saveSession(env, userId, sess);
  return ask(env, sess, '🏢 اسم شرکت سازنده رو بفرست.\nمثلاً: <code>Brazzers</code>', skipKeyboard('skip_studio'));
}
async function goSeries(env, userId, sess) {
  sess.step = 'series';
  await saveSession(env, userId, sess);
  return ask(env, sess, '📂 اگه فیلم زیرمجموعه‌ای داره اسمش رو بفرست.\nمثلاً: <code>ZZSeries</code>\nاگه نداره «رد کن» رو بزن.',
    skipKeyboard('skip_series'));
}
async function goTitle(env, userId, sess) {
  sess.step = 'title';
  await saveSession(env, userId, sess);
  return ask(env, sess, '🎬 عنوان فیلم رو بفرست.', skipKeyboard('skip_title'));
}
async function goDate(env, userId, sess) {
  sess.step = 'date';
  await saveSession(env, userId, sess);
  return ask(env, sess, '📅 تاریخ فیلم رو بفرست.\nهر کدوم از این قالب‌ها قبوله:\n<code>26 12 18</code> یا <code>2026-12-18</code> یا <code>18/12/2026</code>',
    skipKeyboard('skip_date'));
}
async function goStars(env, userId, sess) {
  sess.step = 'stars';
  await saveSession(env, userId, sess);
  return ask(env, sess, '⭐ اسم بازیگر یا بازیگرها رو بفرست؛ اگه چندتان با کاما جدا کن.\nمثلاً: <code>Anissa Kate, Blake Blossom</code>',
    skipKeyboard('skip_stars'));
}
async function goQuality(env, userId, sess) {
  sess.step = 'quality';
  await saveSession(env, userId, sess);
  return ask(env, sess, '🎞 فیلم تک‌کیفیته یا چندکیفیت؟', {
    inline_keyboard: [
      [btn('🎞 تک‌کیفیت', 'quality_single', 'primary'), btn('🎞🎞 چندکیفیت', 'quality_multi', 'success')],
      [btn('⏭ رد کن (بدون دانلود)', 'skip_quality')],
      cancelRow(),
    ],
  });
}
async function goShot(env, userId, sess) {
  sess.step = 'shot_link';
  await saveSession(env, userId, sess);
  return ask(env, sess, '🖼 لینک اسکرین‌شات رو بفرست.', skipKeyboard('skip_shot'));
}
async function goTeaser(env, userId, sess) {
  sess.step = 'teaser_link';
  await saveSession(env, userId, sess);
  return ask(env, sess, '🎞 لینک تیزر رو بفرست.', skipKeyboard('skip_teaser'));
}
async function goDlLabel(env, userId, sess, first) {
  sess.step = 'dl_label';
  await saveSession(env, userId, sess);
  return ask(env, sess, `⬇️ برچسب کیفیت ${first ? 'اول' : 'بعدی'} رو بفرست.\nمثلاً: <code>${first ? '1080p' : '720p'}</code>`,
    skipKeyboard('skip_dl_label'));
}
async function goDlFile(env, userId, sess) {
  sess.step = 'dl_file';
  await saveSession(env, userId, sess);
  const label = sess.data.pendingLabel ? ` کیفیت <code>${escapeHtml(sess.data.pendingLabel)}</code>` : '';
  return ask(env, sess, `⬇️ لینک فایل تلگرام${label} رو بفرست.`, skipKeyboard('skip_dl_file'));
}
async function goDlDirect(env, userId, sess) {
  sess.step = 'dl_direct';
  await saveSession(env, userId, sess);
  const label = sess.data.pendingLabel ? ` کیفیت <code>${escapeHtml(sess.data.pendingLabel)}</code>` : '';
  return ask(env, sess, `🔗 لینک دانلود مستقیم${label} رو بفرست.`, skipKeyboard('skip_dl_direct'));
}
async function goNote(env, userId, sess) {
  sess.step = 'note';
  await saveSession(env, userId, sess);
  return ask(env, sess, '📌 <b>مرحله آخر:</b> اگه فیلم نکته‌ای داره پی‌نوشتش رو بفرست؛ وگرنه «رد کن» رو بزن.',
    skipKeyboard('skip_note'));
}

// After both links of one quality are in (or skipped).
async function finishQuality(env, userId, sess) {
  const d = sess.data;
  d.downloads.push({
    label: d.pendingLabel || '',
    fileUrl: d.pendingFile || '',
    directUrl: d.pendingDirect || '',
  });
  delete d.pendingLabel; delete d.pendingFile; delete d.pendingDirect;
  if (d.qualityMode !== 'multi') return goNote(env, userId, sess);
  sess.step = 'dl_more';
  await saveSession(env, userId, sess);
  const list = d.downloads.map((q) =>
    `• <code>${escapeHtml(q.label)}</code>${q.fileUrl ? ' ⬇️' : ''}${q.directUrl ? ' 🔗' : ''}`).join('\n');
  return ask(env, sess, `✅ کیفیت ثبت شد.\nکیفیت‌های ثبت‌شده:\n${list}\n\nکیفیت دیگه‌ای هم هست؟`, {
    inline_keyboard: [
      [btn('➕ کیفیت بعدی', 'dl_more', 'primary'), btn('✅ تمام شد', 'dl_done', 'success')],
      cancelRow(),
    ],
  });
}

// Rebuild the caption HTML from the preview message itself (fallback when
// the KV session read is stale). Strips the 👀 preview header if present.
export function captionFromMessage(message) {
  let text = message?.caption || message?.text || '';
  let entities = [...(message?.caption_entities || message?.entities || [])];
  const header = '👀 پیش‌نمایش پست\n\n';
  if (text.startsWith(header)) {
    text = text.slice(header.length);
    entities = entities
      .filter((e) => e.offset >= header.length)
      .map((e) => ({ ...e, offset: e.offset - header.length }));
  }
  if (!text) return '';
  const tags = {
    bold: ['<b>', '</b>'], italic: ['<i>', '</i>'], underline: ['<u>', '</u>'],
    strikethrough: ['<s>', '</s>'], code: ['<code>', '</code>'],
    spoiler: ['<tg-spoiler>', '</tg-spoiler>'],
  };
  let out = '';
  let pos = 0;
  for (const e of entities.sort((a, b) => a.offset - b.offset)) {
    if (e.offset < pos) continue;
    out += escapeHtml(text.slice(pos, e.offset));
    const inner = escapeHtml(text.slice(e.offset, e.offset + e.length));
    if (e.type === 'text_link' && e.url) out += `<a href="${escapeHtml(e.url)}">${inner}</a>`;
    else if (tags[e.type]) out += tags[e.type][0] + inner + tags[e.type][1];
    else out += inner;
    pos = e.offset + e.length;
  }
  return out + escapeHtml(text.slice(pos));
}

async function handleCallback(env, origin, cq) {
  const userId = cq.from.id;
  const chatId = cq.message?.chat?.id;
  const data = cq.data || '';
  await tg(env, 'answerCallbackQuery', { callback_query_id: cq.id }).catch(() => {});

  if (data === 'help') return send(env, chatId, HELP, panelKeyboard());

  if (data === 'new' || data === 'restart') {
    const sess = { step: 'cover', chatId, data: freshData() };
    await saveSession(env, userId, sess);
    return ask(env, sess, '🖼 <b>مرحله ۱:</b> عکس کاور فیلم رو بفرست.\nاگه کاور نمی‌خوای «رد کن» رو بزن تا پست متنی بشه.',
      skipKeyboard('skip_cover'));
  }

  const sess = await loadSession(env, userId);
  if (!sess) return showPanel(env, chatId);
  sess.chatId = chatId;
  const d = sess.data;
  const editKb = (kb) => tg(env, 'editMessageReplyMarkup', {
    chat_id: chatId, message_id: cq.message.message_id, reply_markup: kb,
  }).catch(() => {});

  switch (data) {
    case 'cancel':
      await clearSession(env, userId);
      await send(env, chatId, '❌ ساخت پست لغو شد.');
      return showPanel(env, chatId);

    case 'skip_cover':
      d.coverFileId = '';
      return goNewRelease(env, userId, sess);

    case 'spoiler_toggle':
      d.spoiler = !d.spoiler;
      await saveSession(env, userId, sess);
      return editKb(coverOptionsKeyboard(d.spoiler));

    case 'cover_done':
      sess.step = 'wm_pos';
      await saveSession(env, userId, sess);
      return ask(env, sess,
        '😈 جای واترمارک کوچیک جانفدا روی کاور کجا باشه؟\nپیش‌فرض بالا چپه ↖️؛ اگه همون خوبه «ادامه» یا «رد کن» رو بزن.',
        watermarkKeyboard(d.wmPos));

    case 'wm_tl': case 'wm_tr': case 'wm_bl': case 'wm_br':
      d.wmPos = data.slice(3);
      await saveSession(env, userId, sess);
      return editKb(watermarkKeyboard(d.wmPos));

    case 'wm_done':
    case 'skip_wm':
      return goNewRelease(env, userId, sess);

    case 'new_toggle':
      d.newRelease = !d.newRelease;
      await saveSession(env, userId, sess);
      return editKb(newReleaseKeyboard(d.newRelease));

    case 'new_done':
      return goStudio(env, userId, sess);

    case 'skip_studio':
      d.studio = '';
      return goSeries(env, userId, sess);

    case 'skip_series':
      d.series = '';
      return goTitle(env, userId, sess);

    case 'skip_title':
      d.title = '';
      return goDate(env, userId, sess);

    case 'skip_date':
      d.date = '';
      return goStars(env, userId, sess);

    case 'skip_stars':
      d.stars = [];
      return goQuality(env, userId, sess);

    case 'skip_quality':
      d.qualityMode = '';
      d.downloads = [];
      return goShot(env, userId, sess);

    case 'quality_single':
    case 'quality_multi': {
      d.qualityMode = data === 'quality_multi' ? 'multi' : 'single';
      await saveSession(env, userId, sess);
      const label = d.qualityMode === 'multi' ? 'چندکیفیت 🎞🎞' : 'تک‌کیفیت 🎞';
      await send(env, chatId, `✅ ${label} انتخاب شد.`);
      return goShot(env, userId, sess);
    }

    case 'skip_shot':
      d.screenshots = '';
      return goTeaser(env, userId, sess);

    case 'skip_teaser':
      d.teaser = '';
      return afterTeaser(env, userId, sess);

    case 'skip_dl_label':
      // No (more) qualities.
      return goNote(env, userId, sess);

    case 'skip_dl_file':
      d.pendingFile = '';
      return goDlDirect(env, userId, sess);

    case 'skip_dl_direct':
      d.pendingDirect = '';
      return finishQuality(env, userId, sess);

    case 'dl_more':
      return goDlLabel(env, userId, sess, false);

    case 'dl_done':
      if (!d.downloads.length) {
        return ask(env, sess, '⚠️ هنوز هیچ کیفیتی ثبت نشده؛ اول برچسب کیفیت رو بفرست.', skipKeyboard('skip_dl_label'));
      }
      return goNote(env, userId, sess);

    case 'skip_note':
      d.note = '';
      return startProcessing(env, origin, userId, sess);

    case 'retry_preview':
      return startProcessing(env, origin, userId, sess);

    case 'publish': {
      // Instant publish, no KV race: the preview message Carter clicked
      // already carries the processed photo, so take its file_id straight
      // from the callback. KV is only a fallback (it is eventually
      // consistent: the runner callback write may not be visible yet when
      // «انتشار» is pressed — that was the «پیش‌نمایش آماده نیست» bug).
      const msgPhotoId = cq.message?.photo?.at(-1)?.file_id || '';
      const photoId = sess.previewFileId || msgPhotoId;
      const caption = sess.caption || captionFromMessage(cq.message);
      const spoiler = d.spoiler || !!cq.message?.has_media_spoiler;
      if (d.coverFileId && !photoId) {
        // Session exists but no processed photo anywhere: auto-recover by
        // re-dispatching cover processing once instead of a dead-end error.
        const now = Date.now();
        if (sess.recoverAt && now - sess.recoverAt < 120000) {
          return send(env, chatId, '⏳ پیش‌نمایش در حال ساخته شدنه؛ چند لحظه صبر کن و دوباره «انتشار» رو بزن.',
            { inline_keyboard: [[btn('📢 انتشار در کانال', 'publish', 'success')], cancelRow()] });
        }
        sess.recoverAt = now;
        await saveSession(env, userId, sess);
        await send(env, chatId, '⏳ عکس پیش‌نمایش پیدا نشد؛ خودکار دوباره پردازشش می‌کنم، پیش‌نمایش جدید که اومد «انتشار» رو بزن.');
        return startProcessing(env, origin, userId, sess);
      }
      if (!caption) {
        return send(env, chatId, '⚠️ متن پست پیدا نشد؛ ساخت پست رو از اول انجام بده.',
          { inline_keyboard: [[btn('✏️ ساخت از اول', 'restart', 'primary')], cancelRow()] });
      }
      try {
        const buttons = channelButtons(d);
        const msg = photoId
          ? await tg(env, 'sendPhoto', {
              chat_id: env.CHANNEL_ID,
              photo: photoId,
              caption,
              parse_mode: 'HTML',
              ...(spoiler ? { has_spoiler: true } : {}),
              reply_markup: buttons,
            })
          : await tg(env, 'sendMessage', {
              chat_id: env.CHANNEL_ID,
              text: caption,
              parse_mode: 'HTML',
              reply_markup: buttons,
            });
        await clearSession(env, userId);
        const link = String(env.CHANNEL_ID).startsWith('@')
          ? `\n🔗 https://t.me/${String(env.CHANNEL_ID).slice(1)}/${msg.message_id}` : '';
        await send(env, chatId, `✅ پست توی کانال منتشر شد 🎉${link}`, panelKeyboard());
      } catch (e) {
        await send(env, chatId,
          `❌ انتشار انجام نشد.\n🔍 خطا: <code>${escapeHtml(e.message)}</code>\n` +
          'مطمئن شو ربات ادمین کاناله و اجازه ارسال پست داره.',
          { inline_keyboard: [[btn('📢 تلاش دوباره برای انتشار', 'publish', 'success')], cancelRow()] });
      }
      return;
    }

    default:
      return showPanel(env, chatId);
  }
}

async function afterTeaser(env, userId, sess) {
  const d = sess.data;
  if (!d.qualityMode) return goNote(env, userId, sess); // downloads skipped
  if (d.qualityMode === 'multi') return goDlLabel(env, userId, sess, true);
  d.pendingLabel = '';
  return goDlFile(env, userId, sess);
}

async function handleMessage(env, origin, msg) {
  const userId = msg.from.id;
  const chatId = msg.chat.id;
  const text = (msg.text || '').trim();

  if (text === '/start' || text === '/panel') {
    await clearSession(env, userId);
    return showPanel(env, chatId);
  }
  if (text === '/help') return send(env, chatId, HELP, panelKeyboard());
  if (text === '/cancel') {
    await clearSession(env, userId);
    await send(env, chatId, '❌ ساخت پست لغو شد.');
    return showPanel(env, chatId);
  }

  const sess = await loadSession(env, userId);
  if (!sess) return showPanel(env, chatId);
  sess.chatId = chatId;
  const d = sess.data;

  const badUrl = (skipCb) => ask(env, sess,
    '⚠️ لینک معتبر نیست؛ یه لینک کامل با <code>https://</code> بفرست یا «رد کن» رو بزن.', skipKeyboard(skipCb));

  switch (sess.step) {
    case 'cover': {
      const photo = msg.photo?.[msg.photo.length - 1];
      const doc = msg.document?.mime_type?.startsWith('image/') ? msg.document : null;
      const fileId = photo?.file_id || doc?.file_id;
      if (!fileId) return ask(env, sess, '🖼 لطفاً عکس کاور رو به‌صورت عکس بفرست یا «رد کن» رو بزن.', skipKeyboard('skip_cover'));
      d.coverFileId = fileId;
      sess.step = 'cover_opts';
      await saveSession(env, userId, sess);
      return ask(env, sess,
        '✅ کاور رسید.\n\n🙈 اگه می‌خوای کاور سانسور بشه (اسپویلر تلگرام؛ با یه کلیک باز می‌شه) روشنش کن، پیش‌فرض خاموشه.\nواترمارک کوچیک جانفدا در هر حالت خودکار روی کاور می‌چسبه 😈',
        coverOptionsKeyboard(d.spoiler));
    }

    case 'cover_opts':
      return ask(env, sess, '👆 از دکمه‌های بالا ادامه بده.', coverOptionsKeyboard(d.spoiler));

    case 'wm_pos':
      return ask(env, sess, '👆 جای واترمارک رو با دکمه انتخاب کن و «ادامه» رو بزن.', watermarkKeyboard(d.wmPos));

    case 'new_release':
      return ask(env, sess, '👆 «فیلم جدید» رو با دکمه روشن/خاموش کن و «ادامه» رو بزن.', newReleaseKeyboard(d.newRelease));

    case 'studio':
      if (!text) return ask(env, sess, '🏢 اسم شرکت سازنده رو بفرست یا «رد کن» رو بزن.', skipKeyboard('skip_studio'));
      d.studio = text;
      return goSeries(env, userId, sess);

    case 'series':
      if (!text) return ask(env, sess, '📂 اسم زیرمجموعه رو بفرست یا «رد کن» رو بزن.', skipKeyboard('skip_series'));
      d.series = text;
      return goTitle(env, userId, sess);

    case 'title':
      if (!text) return ask(env, sess, '🎬 عنوان فیلم رو بفرست یا «رد کن» رو بزن.', skipKeyboard('skip_title'));
      d.title = text;
      return goDate(env, userId, sess);

    case 'date': {
      const parsed = parseDate(text);
      if (!parsed) return ask(env, sess, '⚠️ تاریخ رو نفهمیدم؛ مثلاً این‌طوری بفرست: <code>26 12 18</code> یا «رد کن» رو بزن.', skipKeyboard('skip_date'));
      d.date = parsed;
      await send(env, chatId, `✅ تاریخ ثبت شد: <code>${slashDate(parsed)}</code>`);
      return goStars(env, userId, sess);
    }

    case 'stars': {
      const stars = text.split(/[,،]/).map((s) => s.trim()).filter(Boolean);
      if (!stars.length) return ask(env, sess, '⭐ اسم بازیگرها رو بفرست یا «رد کن» رو بزن.', skipKeyboard('skip_stars'));
      d.stars = stars;
      return goQuality(env, userId, sess);
    }

    case 'quality':
      return goQuality(env, userId, sess);

    case 'shot_link':
      if (!isHttpsUrl(text)) return badUrl('skip_shot');
      d.screenshots = text;
      await send(env, chatId, '✅ اسکرین‌شات ثبت شد.');
      return goTeaser(env, userId, sess);

    case 'teaser_link':
      if (!isHttpsUrl(text)) return badUrl('skip_teaser');
      d.teaser = text;
      await send(env, chatId, '✅ تیزر ثبت شد.');
      return afterTeaser(env, userId, sess);

    case 'dl_label':
      if (!text) return ask(env, sess, '🎞 برچسب کیفیت رو بفرست؛ مثلاً <code>1080p</code> یا «رد کن» رو بزن.', skipKeyboard('skip_dl_label'));
      d.pendingLabel = text;
      return goDlFile(env, userId, sess);

    case 'dl_file':
      if (!isHttpsUrl(text)) return badUrl('skip_dl_file');
      d.pendingFile = text;
      return goDlDirect(env, userId, sess);

    case 'dl_direct':
      if (!isHttpsUrl(text)) return badUrl('skip_dl_direct');
      d.pendingDirect = text;
      return finishQuality(env, userId, sess);

    case 'dl_more':
      return ask(env, sess, '👆 «کیفیت بعدی» یا «تمام شد» رو بزن.');

    case 'note':
      d.note = text;
      return startProcessing(env, origin, userId, sess);

    case 'processing':
      return ask(env, sess, '⏳ کاور هنوز در حال پردازشه؛ چند لحظه صبر کن 👀');

    case 'preview':
    case 'ready':
      return ask(env, sess, '👆 از دکمه‌های پیش‌نمایش ادامه بده.');

    default:
      return showPanel(env, chatId);
  }
}

export const ALLOWED_UPDATES = ['message', 'callback_query', 'my_chat_member', 'channel_post'];

// Private channels have no @username, so CHANNEL_ID must be the numeric
// -100... chat id. When the bot is added as admin to a channel (or sees a
// channel post), DM the admins the channel title + numeric id (copyable)
// so it can be put into CHANNEL_ID. Deduped per channel via KV so normal
// channel posts don't spam the admins.
export function channelIdMessage(chat) {
  const title = escapeHtml(chat.title || 'بدون عنوان');
  const username = chat.username ? `\n👤 آیدی عمومی: <code>@${escapeHtml(chat.username)}</code>` : '';
  return `📢 <b>کانال شناسایی شد</b>\n\n🏷 عنوان کانال: ${title}${username}\n🆔 آیدی عددی کانال:\n<code>${chat.id}</code>\n\nاین آیدی عددی رو برای تنظیم کانال اصلی بفرست 👆`;
}

async function notifyChannelId(env, chat) {
  if (!chat || chat.type !== 'channel' || chat.id == null) return;
  const key = `chanid:${chat.id}`;
  if (await env.POSTBOT_KV.get(key)) return;
  let sent = false;
  for (const adminId of admins(env)) {
    try {
      await send(env, adminId, channelIdMessage(chat));
      sent = true;
    } catch (e) {
      console.error(`channel id DM to ${adminId} failed: ${e.message}`);
    }
  }
  if (sent) await env.POSTBOT_KV.put(key, '1', { expirationTtl: 365 * 24 * 3600 });
}

export async function handleUpdate(update, env, origin) {
  if (update.my_chat_member) {
    const mcm = update.my_chat_member;
    if (mcm.new_chat_member?.status === 'administrator') {
      await notifyChannelId(env, mcm.chat);
    }
    return;
  }
  if (update.channel_post) {
    await notifyChannelId(env, update.channel_post.chat);
    return;
  }
  const from = update.callback_query?.from || update.message?.from;
  if (!from) return;
  if (!admins(env).includes(String(from.id))) {
    const chatId = update.callback_query?.message?.chat?.id || update.message?.chat?.id;
    if (update.callback_query) {
      await tg(env, 'answerCallbackQuery', { callback_query_id: update.callback_query.id, text: '⛔ این ربات خصوصیه.', show_alert: true }).catch(() => {});
    } else if (chatId) {
      await send(env, chatId, '⛔ این ربات خصوصیه.').catch(() => {});
    }
    return;
  }
  if (update.callback_query) return handleCallback(env, origin, update.callback_query);
  if (update.message) return handleMessage(env, origin, update.message);
}

// Runner (GitHub Actions) reports the processed preview photo file_id here.
async function handleRunnerDone(request, env) {
  if (!env.RUNNER_KEY || request.headers.get('x-runner-key') !== env.RUNNER_KEY) {
    return new Response('forbidden', { status: 403 });
  }
  const body = await request.json().catch(() => ({}));
  const sess = await loadSession(env, body.user_id);
  if (!sess) return new Response('no session', { status: 404 });
  sess.previewFileId = body.file_id;
  sess.step = 'preview';
  await saveSession(env, body.user_id, sess);
  return Response.json({ ok: true });
}

// One-time setup: open /setup?key=<WEBHOOK_SECRET> after secrets are set.
// Registers the webhook (with secret token) and the command menu.
async function handleSetup(request, env, origin) {
  const url = new URL(request.url);
  if (!env.WEBHOOK_SECRET || url.searchParams.get('key') !== env.WEBHOOK_SECRET) {
    return new Response('forbidden', { status: 403 });
  }
  await tg(env, 'setWebhook', {
    url: `${origin}/webhook`,
    secret_token: env.WEBHOOK_SECRET,
    allowed_updates: ALLOWED_UPDATES,
  });
  await tg(env, 'setMyCommands', {
    commands: [
      { command: 'start', description: '➕ پنل ساخت پست' },
      { command: 'help', description: 'ℹ️ راهنما' },
      { command: 'cancel', description: '❌ لغو ساخت پست' },
    ],
  });
  return new Response('✅ webhook + commands set', { status: 200 });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const origin = url.origin;
    try {
      if (url.pathname === '/health') return new Response('ok');
      if (url.pathname === '/setup') return await handleSetup(request, env, origin);
      if (url.pathname === '/runner/done' && request.method === 'POST') {
        return await handleRunnerDone(request, env);
      }
      if (url.pathname === '/webhook' && request.method === 'POST') {
        if (env.WEBHOOK_SECRET &&
            request.headers.get('x-telegram-bot-api-secret-token') !== env.WEBHOOK_SECRET) {
          return new Response('forbidden', { status: 403 });
        }
        const update = await request.json().catch(() => null);
        if (update) ctx.waitUntil(handleUpdate(update, env, origin).catch((e) => console.error(e)));
        return Response.json({ ok: true });
      }
      return new Response('janfada-post-bot', { status: 200 });
    } catch (e) {
      console.error(e);
      return new Response(`error: ${e.message}`, { status: 500 });
    }
  },
};
