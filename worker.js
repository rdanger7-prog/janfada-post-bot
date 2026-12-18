// ربات پست‌ساز جانفدا | Janfada Post-Maker Bot
// Cloudflare Worker (webhook + KV session) + GitHub Actions (cover processing)
//
// Worker Variables (Text):
//   ADMIN_IDS    Comma-separated admin numeric Telegram IDs, e.g. "644227124,9286601013"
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
export const CAPTION_LIMIT = 1024;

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

export function hashtag(s) {
  const t = String(s ?? '').replace(/[^\p{L}\p{N}]+/gu, '');
  return t ? `#${t}` : '';
}

// Bilingual caption, values in <code> (tap-to-copy), HTML parse mode.
export function buildCaption(data) {
  const lines = [];
  if (data.note) lines.push(`📌 نکته | Note: ${escapeHtml(data.note)}`, '');
  lines.push('🔥 فیلم جدید | New Release', '');
  lines.push('🎬 عنوان | Title:', `<code>${escapeHtml(data.title)}</code>`, '');
  lines.push('🏢 شرکت | Studio:', `<code>${escapeHtml(data.studio)}</code>`);
  if (data.series) lines.push('', '📂 زیرمجموعه | Series:', `<code>${escapeHtml(data.series)}</code>`);
  lines.push('', '⭐ بازیگران | Stars:');
  lines.push(data.stars.map((s) => `<code>${escapeHtml(s)}</code>`).join(' • '));
  lines.push('', '📅 تاریخ | Date:', `<code>${escapeHtml(data.date)}</code>`);
  const tags = [data.studio, data.series, ...data.stars].map(hashtag).filter(Boolean);
  if (tags.length) lines.push('', tags.join(' '));
  return lines.join('\n');
}

export function captionVisibleLength(caption) {
  return caption.replace(/<[^>]+>/g, '').length;
}

// Colored glass buttons under the channel post (Bot API `style` field).
export function channelButtons(data) {
  const rows = [
    [{ text: '🖼 اسکرین‌شات | Screenshots', url: data.screenshots, style: 'primary' }],
    [{ text: '🎞 تیزر | Teaser', url: data.teaser, style: 'primary' }],
  ];
  if (data.qualityMode === 'multi') {
    for (const q of data.downloads) {
      rows.push([{ text: `⬇️ دانلود ${q.label} | Download`, url: q.url, style: 'success' }]);
    }
  } else {
    rows.push([{ text: '⬇️ دانلود فیلم | Download', url: data.downloads[0].url, style: 'success' }]);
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

export function coverOptionsKeyboard(blur) {
  return {
    inline_keyboard: [
      [btn(blur ? '💧 بلور کاور: روشن ✅' : '💧 بلور کاور: خاموش ⬜', 'blur_toggle', blur ? 'success' : undefined)],
      [btn('➡️ ادامه', 'cover_done', 'primary')],
      cancelRow(),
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
        blur: sess.data.blur ? '1' : '0',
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
  const len = captionVisibleLength(sess.caption);
  if (len > CAPTION_LIMIT) {
    sess.step = 'note';
    await saveSession(env, userId, sess);
    await send(env, sess.chatId,
      `⚠️ کپشن ${len} کاراکتر شده و سقف کپشن عکس تلگرام ${CAPTION_LIMIT} کاراکتره.\nپی‌نوشت کوتاه‌تری بفرست یا بدون پی‌نوشت ادامه بده.`,
      { inline_keyboard: [[btn('⏭ بدون پی‌نوشت', 'skip_note', 'primary')], cancelRow()] });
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
  await send(env, sess.chatId, '⏳ کاور در حال پردازشه (واترمارک جانفدا' +
    (sess.data.blur ? ' + بلور' : '') + ')…\nپیش‌نمایش پست تا چند لحظه دیگه میاد 👀');
}

// ---------------------------------------------------------------- flow
const HELP =
  'ℹ️ <b>راهنمای ربات پست‌ساز جانفدا</b>\n\n' +
  '➕ «ساخت پست جدید» رو بزن و مرحله‌به‌مرحله جلو برو:\n' +
  '🖼 کاور ← 💧 بلور اختیاری ← 🏢 شرکت ← 📂 زیرمجموعه (اختیاری) ← 🎬 عنوان ← 📅 تاریخ ← ⭐ بازیگرها ← 🎞 تک‌کیفیت/چندکیفیت ← 🔗 لینک‌ها ← 📌 پی‌نوشت (اختیاری)\n\n' +
  '👀 آخرش پیش‌نمایش پست رو می‌بینی و با دکمه 📢 انتشار، مستقیم توی کانال منتشر می‌شه.\n' +
  '❌ هر لحظه با دکمه لغو می‌تونی ساخت پست رو متوقف کنی.';

async function showPanel(env, chatId) {
  await send(env, chatId, '😈 <b>ربات پست‌ساز جانفدا</b>\n\nبرای ساخت پست جدید دکمه زیر رو بزن 👇', panelKeyboard());
}

async function ask(env, sess, text, keyboard) {
  await send(env, sess.chatId, text, keyboard || cancelKeyboard());
}

async function handleCallback(env, origin, cq) {
  const userId = cq.from.id;
  const chatId = cq.message?.chat?.id;
  const data = cq.data || '';
  await tg(env, 'answerCallbackQuery', { callback_query_id: cq.id }).catch(() => {});

  if (data === 'help') return send(env, chatId, HELP, panelKeyboard());

  if (data === 'new' || data === 'restart') {
    const sess = { step: 'cover', chatId, data: { blur: false, downloads: [] } };
    await saveSession(env, userId, sess);
    return ask(env, sess, '🖼 <b>مرحله ۱:</b> عکس کاور فیلم رو بفرست.');
  }

  const sess = await loadSession(env, userId);
  if (!sess) return showPanel(env, chatId);
  sess.chatId = chatId;

  switch (data) {
    case 'cancel':
      await clearSession(env, userId);
      await send(env, chatId, '❌ ساخت پست لغو شد.');
      return showPanel(env, chatId);

    case 'blur_toggle': {
      sess.data.blur = !sess.data.blur;
      await saveSession(env, userId, sess);
      await tg(env, 'editMessageReplyMarkup', {
        chat_id: chatId, message_id: cq.message.message_id,
        reply_markup: coverOptionsKeyboard(sess.data.blur),
      }).catch(() => {});
      return;
    }

    case 'cover_done':
      sess.step = 'studio';
      await saveSession(env, userId, sess);
      return ask(env, sess, '🏢 <b>مرحله ۲:</b> اسم شرکت سازنده رو بفرست.\nمثلاً: <code>Brazzers</code>');

    case 'skip_series':
      sess.data.series = '';
      sess.step = 'title';
      await saveSession(env, userId, sess);
      return ask(env, sess, '🎬 <b>مرحله ۴:</b> عنوان فیلم رو بفرست.');

    case 'quality_single':
    case 'quality_multi': {
      sess.data.qualityMode = data === 'quality_multi' ? 'multi' : 'single';
      sess.step = 'shot_link';
      await saveSession(env, userId, sess);
      const label = sess.data.qualityMode === 'multi' ? 'چندکیفیت 🎞🎞' : 'تک‌کیفیت 🎞';
      return ask(env, sess, `✅ ${label} انتخاب شد.\n\n🖼 لینک اسکرین‌شات رو بفرست.`);
    }

    case 'dl_more':
      sess.step = 'dl_label';
      await saveSession(env, userId, sess);
      return ask(env, sess, '🎞 برچسب کیفیت بعدی رو بفرست.\nمثلاً: <code>720p</code>');

    case 'dl_done':
      if (!sess.data.downloads.length) {
        return ask(env, sess, '⚠️ هنوز هیچ لینک دانلودی ثبت نشده؛ اول برچسب کیفیت رو بفرست.');
      }
      sess.step = 'note';
      await saveSession(env, userId, sess);
      return ask(env, sess, '📌 <b>مرحله آخر:</b> اگه فیلم نکته‌ای داره پی‌نوشتش رو بفرست تا خط اول کپشن بیاد؛ وگرنه «رد کن» رو بزن.',
        skipKeyboard('skip_note'));

    case 'skip_note':
      sess.data.note = '';
      return startProcessing(env, origin, userId, sess);

    case 'retry_preview':
      return startProcessing(env, origin, userId, sess);

    case 'publish': {
      if (!sess.previewFileId || !sess.caption) {
        return send(env, chatId, '⚠️ پیش‌نمایش آماده نیست؛ اول ساخت پست رو کامل کن.',
          { inline_keyboard: [[btn('🔁 تلاش دوباره', 'retry_preview', 'primary')], cancelRow()] });
      }
      try {
        const msg = await tg(env, 'sendPhoto', {
          chat_id: env.CHANNEL_ID,
          photo: sess.previewFileId,
          caption: sess.caption,
          parse_mode: 'HTML',
          reply_markup: channelButtons(sess.data),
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

  const needText = async (hint) => ask(env, sess, hint);
  const badUrl = async () => ask(env, sess, '⚠️ لینک معتبر نیست؛ یه لینک کامل با <code>https://</code> بفرست.');

  switch (sess.step) {
    case 'cover': {
      const photo = msg.photo?.[msg.photo.length - 1];
      const doc = msg.document?.mime_type?.startsWith('image/') ? msg.document : null;
      const fileId = photo?.file_id || doc?.file_id;
      if (!fileId) return ask(env, sess, '🖼 لطفاً عکس کاور رو به‌صورت عکس بفرست.');
      d.coverFileId = fileId;
      sess.step = 'cover_opts';
      await saveSession(env, userId, sess);
      return ask(env, sess,
        '✅ کاور رسید.\n\n💧 اگه می‌خوای کاور بلور بشه، بلور رو روشن کن (پیش‌فرض خاموشه)؛ واترمارک جانفدا در هر حالت خودکار روی کاور می‌چسبه 😈',
        coverOptionsKeyboard(d.blur));
    }

    case 'cover_opts':
      return ask(env, sess, '👆 از دکمه‌های بالا ادامه بده.', coverOptionsKeyboard(d.blur));

    case 'studio':
      if (!text) return needText('🏢 اسم شرکت سازنده رو بفرست.');
      d.studio = text;
      sess.step = 'series';
      await saveSession(env, userId, sess);
      return ask(env, sess, '📂 <b>مرحله ۳:</b> اگه فیلم زیرمجموعه‌ای داره اسمش رو بفرست.\nمثلاً: <code>ZZSeries</code>\nاگه نداره «رد کن» رو بزن.',
        skipKeyboard('skip_series'));

    case 'series':
      if (!text) return needText('📂 اسم زیرمجموعه رو بفرست یا «رد کن» رو بزن.');
      d.series = text;
      sess.step = 'title';
      await saveSession(env, userId, sess);
      return ask(env, sess, '🎬 <b>مرحله ۴:</b> عنوان فیلم رو بفرست.');

    case 'title':
      if (!text) return needText('🎬 عنوان فیلم رو بفرست.');
      d.title = text;
      sess.step = 'date';
      await saveSession(env, userId, sess);
      return ask(env, sess, '📅 <b>مرحله ۵:</b> تاریخ فیلم رو بفرست.\nهر کدوم از این قالب‌ها قبوله:\n<code>26 12 18</code> یا <code>2026-12-18</code> یا <code>18/12/2026</code>');

    case 'date': {
      const parsed = parseDate(text);
      if (!parsed) return ask(env, sess, '⚠️ تاریخ رو نفهمیدم؛ مثلاً این‌طوری بفرست: <code>26 12 18</code>');
      d.date = parsed;
      sess.step = 'stars';
      await saveSession(env, userId, sess);
      return ask(env, sess, `✅ تاریخ ثبت شد: <code>${parsed}</code>\n\n⭐ <b>مرحله ۶:</b> اسم بازیگر یا بازیگرها رو بفرست؛ اگه چندتان با کاما جدا کن.\nمثلاً: <code>Anissa Kate, Blake Blossom</code>`);
    }

    case 'stars': {
      const stars = text.split(/[,،]/).map((s) => s.trim()).filter(Boolean);
      if (!stars.length) return needText('⭐ اسم بازیگرها رو بفرست.');
      d.stars = stars;
      sess.step = 'quality';
      await saveSession(env, userId, sess);
      return ask(env, sess, '🎞 <b>مرحله ۷:</b> فیلم تک‌کیفیته یا چندکیفیت؟', {
        inline_keyboard: [
          [btn('🎞 تک‌کیفیت', 'quality_single', 'primary'), btn('🎞🎞 چندکیفیت', 'quality_multi', 'success')],
          cancelRow(),
        ],
      });
    }

    case 'quality':
      return ask(env, sess, '👆 تک‌کیفیت یا چندکیفیت رو با دکمه انتخاب کن.');

    case 'shot_link':
      if (!isHttpsUrl(text)) return badUrl();
      d.screenshots = text;
      sess.step = 'teaser_link';
      await saveSession(env, userId, sess);
      return ask(env, sess, '✅ اسکرین‌شات ثبت شد.\n\n🎞 لینک تیزر رو بفرست.');

    case 'teaser_link':
      if (!isHttpsUrl(text)) return badUrl();
      d.teaser = text;
      if (d.qualityMode === 'multi') {
        sess.step = 'dl_label';
        await saveSession(env, userId, sess);
        return ask(env, sess, '✅ تیزر ثبت شد.\n\n⬇️ برچسب کیفیت اول رو بفرست.\nمثلاً: <code>1080p</code>');
      }
      sess.step = 'dl_link';
      await saveSession(env, userId, sess);
      return ask(env, sess, '✅ تیزر ثبت شد.\n\n⬇️ لینک دانلود فیلم رو بفرست.');

    case 'dl_link':
      if (!isHttpsUrl(text)) return badUrl();
      d.downloads = [{ label: '', url: text }];
      sess.step = 'note';
      await saveSession(env, userId, sess);
      return ask(env, sess, '📌 <b>مرحله آخر:</b> اگه فیلم نکته‌ای داره پی‌نوشتش رو بفرست تا خط اول کپشن بیاد؛ وگرنه «رد کن» رو بزن.',
        skipKeyboard('skip_note'));

    case 'dl_label':
      if (!text) return needText('🎞 برچسب کیفیت رو بفرست؛ مثلاً <code>1080p</code>');
      d.pendingLabel = text;
      sess.step = 'dl_link_multi';
      await saveSession(env, userId, sess);
      return ask(env, sess, `⬇️ لینک دانلود کیفیت <code>${escapeHtml(text)}</code> رو بفرست.`);

    case 'dl_link_multi': {
      if (!isHttpsUrl(text)) return badUrl();
      d.downloads.push({ label: d.pendingLabel, url: text });
      delete d.pendingLabel;
      sess.step = 'dl_more';
      await saveSession(env, userId, sess);
      const list = d.downloads.map((q) => `• <code>${escapeHtml(q.label)}</code>`).join('\n');
      return ask(env, sess, `✅ کیفیت ثبت شد.\nکیفیت‌های ثبت‌شده:\n${list}\n\nکیفیت دیگه‌ای هم هست؟`, {
        inline_keyboard: [
          [btn('➕ کیفیت بعدی', 'dl_more', 'primary'), btn('✅ تمام شد', 'dl_done', 'success')],
          cancelRow(),
        ],
      });
    }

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
// channel post), DM both admins the channel title + numeric id (copyable)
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
