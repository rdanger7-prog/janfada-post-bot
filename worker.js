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
//   AUTO_KEY        Shared secret for Janfada automation internal endpoints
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
// studio (+ series beside it, separately copyable) -> title -> stars ->
// [date if not new-release] -> hashtags. No separate Series line (Carter).
// Skipped (empty) fields are omitted cleanly.
export function buildCaption(data) {
  const newRelease = data.newRelease !== false; // default ON
  const blocks = [];
  if (newRelease && data.date) blocks.push(`📅 <code>${escapeHtml(slashDate(data.date))}</code>`);
  if (data.note) blocks.push(`📌 Note | نکته: ${escapeHtml(data.note)}`);
  if (newRelease) blocks.push('🔥 New Release | فیلم جدید');
  const studioLine = [data.studio, data.series]
    .map((s) => String(s ?? '').trim()).filter(Boolean)
    .map((s) => `<code>${escapeHtml(s)}</code>`).join(' • ');
  if (studioLine) blocks.push(`🏢 Studio | شرکت:\n${studioLine}`);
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
  const caption = blocks.length ? blocks.join('\n\n') : '😈 جانفدا | Janfada';
  // Carter 2026-12-18: every caption ends with the backup channel id line.
  return caption.includes('@Janfadaxxx') ? caption : `${caption}\n\n🆔 @Janfadaxxx`;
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
      [btn('🔎 پیدا کردن آلبوم عکس /cover', 'cover_maker', 'primary')],
      [btn('💾 بکاپ گرفتن', 'bk_go', 'success')],
      [btn('♻️ بازیابی کانال', 'rs_menu', 'primary'), btn('💾 وضعیت بکاپ', 'bk_menu')],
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

// ---------------------------------------------------------------- cover maker
// Carter 2026-12-19 simplified: /cover -> send NaughtyBlog link -> bot
// searches FOUR gallery sites and replies album-page links only (NO cover
// photos composed/sent; Carter downloads himself). Runner does fetching;
// Worker dispatches + handles watch.
export const COVER_SITES = ['sweet-pornstars.com', 'auntmia.com', 'babesandgirls.com', 'pornpics.com'];
const KNOWN_STUDIOS = [
  'fake-college', 'fake-taxi', 'fake-hostel', 'fake-driving-school', 'fake-agent',
  'only-tarts', 'onlytarts', 'brazzers', 'team-skeet', 'new-sensations',
  'girls-way', 'wow-girls', 'fake-hospital', 'property-sex', 'freeuse',
  'family-strokes', 'shoplyfter', 'spyfam', 'dad-crush', 'sister-swap',
  'cum4k', 'public-agent', 'public-pickups', 'girlsway', 'sweet-sinner', 'reality-kings', 'bangbros', 'naughty-america',
  'digital-playground', 'teamskeet', 'mofos', 'vixen', 'blacked', 'tushy',
  'deeper', 'slayed', 'evil-angel', 'jules-jordan', 'adult-time', 'sexart',
  'x-art', 'nubiles', 'babes', 'twistys', 'metart', 'wowgirls', 'lesbea',
  'girlfriends-films', 'sweetheart-video', 'pure-taboo', 'mommy-blows-best',
];
// Parse a NaughtyBlog URL slug: studio prefix (known list) + remaining tokens.
// e.g. fake-college-katy-rose-daruma-rai -> studio "Fake College",
// rest "katy-rose-daruma-rai". Full model/title split is refined by the
// runner from the page title; slug parse is the honest fallback.
export function parseNaughtySlug(url) {
  let slug = '';
  try {
    const u = new URL(String(url).trim());
    if (!/(^|\.)naughtyblog\./i.test(u.hostname)) return null;
    slug = u.pathname.split('/').filter(Boolean).pop() || '';
  } catch { return null; }
  slug = slug.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
  if (!slug) return null;
  const titleCase = (t) => t.split('-').filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
  for (const st of KNOWN_STUDIOS) {
    if (slug === st || slug.startsWith(st + '-')) {
      const rest = slug.slice(st.length).replace(/^-/, '');
      return { slug, studioSlug: st, studio: titleCase(st), rest, restText: titleCase(rest) };
    }
  }
  return { slug, studioSlug: '', studio: '', rest: slug, restText: titleCase(slug) };
}
// sweet-pornstars album URL pattern: /model/model-studio-title/
// studio written without spaces/hyphens (onlytarts, fakecollege).
export function sweetAlbumUrl(model, studioSlug, titleSlug) {
  const m = String(model || '').toLowerCase().replace(/\s+/g, '-');
  const st = String(studioSlug || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const t = String(titleSlug || '').toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-');
  if (!m || !st) return '';
  return `https://sweet-pornstars.com/${m}/${m}-${st}${t ? '-' + t : ''}/`;
}
export function coverWatchKeyboard(jobId) {
  return { inline_keyboard: [
    [btn('👀 زیر نظر بگیر؛ آلبوم اومد خبرم کن', `cover_watch_${jobId}`, 'primary')],
    [btn('🏠 پنل', 'panel')],
  ] };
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
  if (!j.ok) {
    const e = new Error(`Telegram ${method}: ${j.description || r.status}`);
    e.code = j.error_code || r.status;
    e.retryAfter = j.parameters?.retry_after || 0;
    throw e;
  }
  return j.result;
}

const send = (env, chatId, text, keyboard) =>
  tg(env, 'sendMessage', { chat_id: chatId, text, parse_mode: 'HTML', ...(keyboard ? { reply_markup: keyboard } : {}) });

// Multipart upload (sendDocument with a generated file, e.g. backup JSON).
async function tgUpload(env, method, form) {
  if (!env.BOT_TOKEN) throw new Error('BOT_TOKEN تنظیم نشده است');
  const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: 'POST', body: form,
  });
  const j = await r.json().catch(() => ({}));
  if (!j.ok) throw new Error(`Telegram ${method}: ${j.description || r.status}`);
  return j.result;
}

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

async function dispatchCoverMaker(env, origin, payload) {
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
    body: JSON.stringify({ event_type: DISPATCH_EVENT, client_payload: { ...payload, base: origin } }),
  });
  if (r.status === 204) return { ok: true };
  return { ok: false, error: `GitHub dispatch HTTP ${r.status}: ${(await r.text()).slice(0, 200)}` };
}

const coverJobKey = (id) => `coverjob:${id}`;
async function startCoverMaker(env, origin, userId, chatId, url) {
  const parsed = parseNaughtySlug(url);
  if (!parsed) {
    return send(env, chatId,
      '⚠️ این لینک ناتی‌بلاگ نیست. لینک پست فیلم رو از naughtyblog.st یا naughtyblog.me بفرست.\nمثلاً:\n<code>https://www.naughtyblog.st/fake-college-katy-rose-daruma-rai/</code>',
      cancelKeyboard());
  }
  const jobId = Date.now().toString(36);
  const job = { id: jobId, url, ...parsed, userId: String(userId), chatId: String(chatId), createdAt: Date.now() };
  await env.POSTBOT_KV.put(coverJobKey(jobId), JSON.stringify(job), { expirationTtl: 7 * 24 * 3600 });
  const sess = { step: 'cover_making', chatId, data: freshData(), coverJobId: jobId };
  await saveSession(env, userId, sess);
  const res = await dispatchCoverMaker(env, origin, {
    kind: 'cover_maker', job_id: jobId, user_id: String(userId), chat_id: String(chatId),
    url, slug: parsed.slug, studio_slug: parsed.studioSlug, studio: parsed.studio, rest: parsed.rest,
  });
  if (!res.ok) {
    return send(env, chatId,
      `❌ پیدا کردن آلبوم شروع نشد.\n🔍 خطا: <code>${escapeHtml(res.error)}</code>`, panelKeyboard());
  }
  return send(env, chatId,
    `🔎 <b>پیدا کردن آلبوم عکس</b> شروع شد\n🏢 استودیو (از لینک): <code>${escapeHtml(parsed.studio || 'نامشخص')}</code>\n🎬 <code>${escapeHtml(parsed.restText)}</code>\n\nدارم توی ۴ سایت گالری دنبال آلبوم فیلم می‌گردم:\n${COVER_SITES.map((x) => '• ' + x).join('\n')}\n\nچند لحظه صبر کن؛ لینک آلبوم هر سایت رو می‌فرستم 👀`,
    cancelKeyboard());
}

// Watch list: albums not published yet; per-minute cron re-dispatches due
// watches (every 6h), runner DMs album links + reports found -> watch removed.
const WATCH_KEY = 'cover:watch';
const WATCH_INTERVAL = 6 * 3600 * 1000;
async function loadWatches(env) {
  const raw = await env.POSTBOT_KV.get(WATCH_KEY);
  return raw ? JSON.parse(raw) : [];
}
async function saveWatches(env, list) {
  await env.POSTBOT_KV.put(WATCH_KEY, JSON.stringify(list));
}
export async function driveCoverWatches(env, origin) {
  const list = await loadWatches(env);
  const now = Date.now();
  let changed = false;
  for (const w of list) {
    if (now - (w.lastCheckAt || 0) < WATCH_INTERVAL) continue;
    w.lastCheckAt = now; changed = true;
    await dispatchCoverMaker(env, origin || env.WORKER_URL || '', {
      kind: 'cover_maker', watch: '1', job_id: w.id, user_id: w.userId,
      chat_id: w.chatId, url: w.url, slug: w.slug,
      studio_slug: w.studioSlug, studio: w.studio, rest: w.rest,
    }).catch((e) => console.error(`cover watch dispatch: ${e.message}`));
  }
  if (changed) await saveWatches(env, list);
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
  '❌ هر لحظه با دکمه لغو می‌تونی ساخت پست رو متوقف کنی.\n\n' +
  '🔎 «پیدا کردن آلبوم عکس» (/cover): لینک ناتی‌بلاگ فیلم رو بفرست؛ ربات توی ۴ سایت گالری دنبال آلبومش می‌گرده و لینک صفحه آلبوم رو می‌فرسته تا خودت دانلود کنی.\n' +
  '💾 «بکاپ گرفتن»: فایل بکاپ همه پست‌های ذخیره‌شده کانال اصلی رو همون لحظه برات می‌فرسته.\n' +
  '♻️ «بازیابی کانال»: اگه کانال اصلی مسدود شد، همه پست‌ها به همون ترتیب میرن توی کانال جدید.';


// Telegram blue menu button (next to emoji) command list. Carter 2026-12-19:
// /cover MUST be in this menu. Bump COMMANDS_VERSION whenever list changes;
// ensureCommands() refreshes automatically on any admin interaction.
export const COMMANDS = [
  { command: 'start', description: '➕ پنل ساخت پست' },
  { command: 'cover', description: '🔎 پیدا کردن آلبوم عکس /cover' },
  { command: 'backup', description: '💾 بکاپ کانال' },
  { command: 'restore', description: '♻️ بازیابی کانال' },
  { command: 'help', description: 'ℹ️ راهنما' },
  { command: 'cancel', description: '❌ لغو ساخت پست' },
];
export const COMMANDS_VERSION = 'v4-album-links';
export async function ensureCommands(env) {
  const key = `cmds:${COMMANDS_VERSION}`;
  try {
    if (await env.POSTBOT_KV.get(key)) return false;
    await tg(env, 'setMyCommands', { commands: COMMANDS });
    await tg(env, 'setChatMenuButton', { menu_button: { type: 'commands' } }).catch(() => {});
    await env.POSTBOT_KV.put(key, '1');
    return true;
  } catch (e) { console.error(`ensureCommands: ${e.message}`); return false; }
}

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
  // Automation draft: links already prefilled by downloader+main bot,
  // so quality/screenshot/teaser/download link stages are skipped.
  if (sess.draftJobId) return goNote(env, userId, sess);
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

// ================================================================ backup
// Channel backup / restore (Carter 2026-12-18): if the main channel is ever
// blocked, every post must be replayable IN ORDER into a new channel.
//   Capture : channel_post / edited_channel_post from CHANNEL_ID -> KV
//             snapshot `bk:post:<id>` + `bk:index` (sorted id list).
//   Backfill: probe old message_ids by forwarding to the admin chat,
//             snapshot, delete the probe. Batched + self-chaining Worker
//             invocations (free-tier subrequest limits), resumable.
//   Restore : replay snapshots ascending into a target channel, batched,
//             pause/resume, per-target checkpoint `rs:done:<target>` so a
//             rerun never duplicates already-restored posts.
// Honest limits: views/reactions/comments do NOT transfer (Bot API cannot
// read or set them). URL buttons (bot links, direct links) keep working;
// media file_ids stay valid. Albums restore as separate posts in order.

export const BK_BATCH = 15;        // probes per Worker invocation
export const RS_BATCH = 8;         // restored posts per invocation
export const BK_AUTO_MISS = 30;    // auto-scan stops after this many misses
export const DAILY_CRON = '0 0 * * *'; // 00:00 UTC = 03:30 Asia/Tehran
export const DAILY_MISS = 15;      // daily scan stops after this many misses
const DEFAULT_ORIGIN = 'https://janfada-post-bot.r-danger7.workers.dev';
const BK_MAX_ID = 20000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const bkSleepMs = (env) => Number(env.BK_SLEEP_MS ?? 350);
const mainChatId = (env) => String(env.CHANNEL_ID || '');

export function sanitizeButtons(markup) {
  const rows = markup?.inline_keyboard || [];
  const out = [];
  for (const row of rows) {
    const clean = (row || [])
      .filter((b) => b && b.text && typeof b.url === 'string' && /^https?:\/\//.test(b.url))
      .map((b) => ({ text: b.text, url: b.url, ...(b.style ? { style: b.style } : {}) }));
    if (clean.length) out.push(clean);
  }
  return out;
}

const MEDIA_FIELDS = [
  ['photo', (m) => m.photo?.at(-1)?.file_id],
  ['animation', (m) => m.animation?.file_id],
  ['video', (m) => m.video?.file_id],
  ['document', (m) => m.document?.file_id],
  ['audio', (m) => m.audio?.file_id],
  ['voice', (m) => m.voice?.file_id],
  ['video_note', (m) => m.video_note?.file_id],
  ['sticker', (m) => m.sticker?.file_id],
];

export function snapshotFromMessage(msg, sourceId) {
  if (!msg) return null;
  let media = null;
  for (const [type, pick] of MEDIA_FIELDS) {
    const fileId = pick(msg);
    if (fileId) { media = { type, fileId }; break; }
  }
  const text = msg.text || '';
  const caption = msg.caption || '';
  if (!media && !text && !caption) return null; // poll/service/etc: unsupported
  return {
    v: 1,
    id: Number(sourceId ?? msg.message_id),
    date: msg.forward_date || msg.date || 0,
    text,
    entities: msg.entities || [],
    caption,
    captionEntities: msg.caption_entities || [],
    media,
    spoiler: !!msg.has_media_spoiler,
    buttons: sanitizeButtons(msg.reply_markup),
    mediaGroupId: msg.media_group_id || '',
  };
}

export function parsePostLink(input) {
  const s = String(input || '').trim();
  let m = s.match(/t\.me\/c\/(\d+)\/(\d+)/i);
  if (m) return { chatId: `-100${m[1]}`, msgId: Number(m[2]) };
  m = s.match(/t\.me\/([A-Za-z0-9_]+)\/(\d+)/i);
  if (m) return { username: `@${m[1]}`, msgId: Number(m[2]) };
  if (/^\d+$/.test(s)) return { msgId: Number(s) };
  return null;
}

export function parseTargetChannel(input) {
  const s = String(input || '').trim();
  let m = s.match(/t\.me\/c\/(\d+)(?:\/\d+)?/i);
  if (m) return `-100${m[1]}`;
  m = s.match(/t\.me\/([A-Za-z0-9_]+)\/?$/i);
  if (m) return `@${m[1]}`;
  if (/^-100\d+$/.test(s)) return s;
  if (/^@[A-Za-z0-9_]+$/.test(s)) return s;
  return null; // invite links (t.me/+...) cannot be resolved by a bot
}

const cleanEntities = (ents) => (ents || [])
  .filter((e) => e && e.type !== 'custom_emoji')
  .map((e) => ({
    type: e.type, offset: e.offset, length: e.length,
    ...(e.url ? { url: e.url } : {}),
    ...(e.language ? { language: e.language } : {}),
  }));

export function restorePayload(snap, target) {
  const markup = snap.buttons?.length ? { inline_keyboard: snap.buttons } : undefined;
  const base = { chat_id: target, disable_notification: true, ...(markup ? { reply_markup: markup } : {}) };
  if (!snap.media) {
    return {
      method: 'sendMessage',
      payload: { ...base, text: snap.text || snap.caption, entities: cleanEntities(snap.entities.length ? snap.entities : snap.captionEntities) },
    };
  }
  const method = {
    photo: 'sendPhoto', video: 'sendVideo', animation: 'sendAnimation',
    document: 'sendDocument', audio: 'sendAudio', voice: 'sendVoice',
    video_note: 'sendVideoNote', sticker: 'sendSticker',
  }[snap.media.type];
  const field = snap.media.type;
  const payload = { ...base, [field]: snap.media.fileId };
  if (snap.caption && !['video_note', 'sticker'].includes(snap.media.type)) {
    payload.caption = snap.caption;
    payload.caption_entities = cleanEntities(snap.captionEntities);
  }
  if (snap.spoiler && ['photo', 'video', 'animation'].includes(snap.media.type)) {
    payload.has_spoiler = true;
  }
  return { method, payload };
}

// ---- KV index / snapshots
async function loadIndex(env) {
  try {
    const raw = await env.POSTBOT_KV.get('bk:index');
    const ids = raw ? JSON.parse(raw) : [];
    return Array.isArray(ids) ? ids.map(Number).sort((a, b) => a - b) : [];
  } catch { return []; }
}
async function saveIndex(env, ids) {
  const clean = [...new Set(ids.map(Number))].sort((a, b) => a - b);
  await env.POSTBOT_KV.put('bk:index', JSON.stringify(clean));
  return clean;
}
// KV is eventually consistent; rebuild/merge the index from stored keys so
// no captured post is ever lost from the list.
async function mergedIndex(env) {
  let ids = await loadIndex(env);
  if (typeof env.POSTBOT_KV.list === 'function') {
    let cursor;
    do {
      const page = await env.POSTBOT_KV.list({ prefix: 'bk:post:', limit: 1000, ...(cursor ? { cursor } : {}) });
      for (const k of page.keys || []) {
        const id = Number(k.name.slice('bk:post:'.length));
        if (id) ids.push(id);
      }
      cursor = page.list_complete ? null : page.cursor;
    } while (cursor);
    ids = await saveIndex(env, ids);
  }
  return ids;
}
async function storeSnapshot(env, snap, updateIndex = true) {
  if (!snap?.id) return;
  await env.POSTBOT_KV.put(`bk:post:${snap.id}`, JSON.stringify(snap));
  if (updateIndex) {
    const ids = await loadIndex(env);
    if (!ids.includes(snap.id)) await saveIndex(env, [...ids, snap.id]);
  }
}

async function captureChannelPost(env, msg) {
  if (!msg?.chat || String(msg.chat.id) !== mainChatId(env)) return false;
  const snap = snapshotFromMessage(msg, msg.message_id);
  if (!snap) return false;
  await storeSnapshot(env, snap);
  return true;
}

// Make sure the webhook receives channel_post + edited_channel_post.
async function ensureWebhook(env, origin) {
  if (!origin || !env.WEBHOOK_SECRET) return;
  const key = `bk:wh:v2:${origin}`;
  if (await env.POSTBOT_KV.get(key)) return;
  try {
    await tg(env, 'setWebhook', {
      url: `${origin}/webhook`, secret_token: env.WEBHOOK_SECRET,
      allowed_updates: ALLOWED_UPDATES,
    });
    await tg(env, 'setMyCommands', { commands: COMMANDS });
    await tg(env, 'setChatMenuButton', { menu_button: { type: 'commands' } }).catch(() => {});
    await env.POSTBOT_KV.put(key, '1');
  } catch (e) { console.error(`ensureWebhook: ${e.message}`); }
}

// ---- job plumbing (self-chaining invocations, nonce = single chain)
const loadJob = async (env, kind) => {
  const raw = await env.POSTBOT_KV.get(`${kind}:job`);
  return raw ? JSON.parse(raw) : null;
};
const saveJob = (env, kind, job) => env.POSTBOT_KV.put(`${kind}:job`, JSON.stringify(job));

// ---- daily automatic backup state (bk:daily)
const loadDaily = async (env) => {
  const raw = await env.POSTBOT_KV.get('bk:daily');
  return raw ? JSON.parse(raw) : null;
};
const saveDaily = (env, rec) => env.POSTBOT_KV.put('bk:daily', JSON.stringify(rec));
export function tehranTime(ts) {
  if (!ts) return '—';
  return new Intl.DateTimeFormat('fa-IR', {
    timeZone: 'Asia/Tehran', dateStyle: 'medium', timeStyle: 'short',
  }).format(new Date(ts));
}
async function recordDaily(env, patch) {
  const prev = (await loadDaily(env)) || {};
  const rec = { ...prev, ...patch };
  await saveDaily(env, rec);
  return rec;
}

// NOTE: a Worker fetching its own workers.dev URL does NOT re-invoke itself,
// so the old HTTP self-chain silently died (scan stuck at nextId=1). Batches
// are now driven by the per-minute cron; kickJob runs the first batch inline
// so progress is visible immediately.
function kickJob(env, origin, kind, nonce, ctx) {
  const run = (async () => {
    const job = await loadJob(env, kind);
    if (!job || job.status !== 'running' || job.nonce !== nonce) return;
    if (kind === 'bk') await runBackfillBatch(env); else await runRestoreBatch(env);
  })().catch((e) => console.error(`kickJob ${kind}: ${e.message}`));
  if (ctx?.waitUntil) ctx.waitUntil(run);
  return true;
}

// Per-minute cron driver: advance any running backup/restore job one batch.
export async function driveJobs(env) {
  await driveCoverWatches(env, env.WORKER_URL || '').catch((e) => console.error(`cover watches: ${e.message}`));
  const bk = await loadJob(env, 'bk');
  if (bk?.status === 'running') await runBackfillBatch(env);
  const rs = await loadJob(env, 'rs');
  if (rs?.status === 'running') await runRestoreBatch(env);
}

async function progressEdit(env, job, text, keyboard) {
  if (job.progressMsgId) {
    try {
      await tg(env, 'editMessageText', {
        chat_id: job.chatId, message_id: job.progressMsgId, text,
        parse_mode: 'HTML', ...(keyboard ? { reply_markup: keyboard } : {}),
      });
      return;
    } catch { /* fall through to a fresh message */ }
  }
  const m = await send(env, job.chatId, text, keyboard).catch(() => null);
  if (m) job.progressMsgId = m.message_id;
}

const bkKeyboard = () => ({
  inline_keyboard: [
    [btn('💾 بکاپ گرفتن', 'bk_go', 'success')],
    [btn('💾 وضعیت بکاپ', 'bk_menu'), btn('🏠 پنل', 'panel')],
  ],
});
const rsKeyboard = (job) => ({
  inline_keyboard: [
    job?.status === 'running'
      ? [btn('⏸ توقف بازیابی', 'rs_pause', 'danger')]
      : [btn('▶️ ادامه بازیابی', 'rs_resume', 'success')],
    [btn('♻️ منوی بازیابی', 'rs_menu'), btn('🏠 پنل', 'panel')],
  ],
});

function bkProgressText(job, stored) {
  const end = job.endId ? ` تا پست ${job.endId}` : ' (خودکار)';
  return `💾 <b>بکاپ کانال (پس‌زمینه)</b>${job.status === 'paused' ? ' ⏸ متوقف' : ''}\n\n` +
    `🔍 بررسی‌شده تا پست: <code>${job.nextId - 1}</code>${end}\n` +
    `✅ پست جدید ذخیره‌شده: <b>${job.found}</b>\n` +
    `🕳 جای خالی/حذف‌شده: ${job.missed}\n` +
    `🗄 مجموع بکاپ: <b>${stored}</b> پست`;
}

// One backfill batch. Returns the job (status running|paused|done|error).
export async function runBackfillBatch(env) {
  const job = await loadJob(env, 'bk');
  if (!job || job.status !== 'running') return job;
  const ids = await loadIndex(env);
  const known = new Set(ids);
  let probed = 0;
  while (probed < BK_BATCH) {
    if (job.endId && job.nextId > job.endId) break;
    if (!job.endId && (job.consecutiveMiss >= (job.missLimit || BK_AUTO_MISS) || job.nextId > BK_MAX_ID)) break;
    const id = job.nextId++;
    if (known.has(id)) { job.consecutiveMiss = 0; continue; }
    probed++;
    let fwd;
    try {
      fwd = await tg(env, 'forwardMessage', {
        chat_id: job.chatId, from_chat_id: mainChatId(env),
        message_id: id, disable_notification: true,
      });
    } catch (e) {
      if (e.retryAfter) {
        await sleep(Math.min(e.retryAfter, 30) * 1000);
        try {
          fwd = await tg(env, 'forwardMessage', {
            chat_id: job.chatId, from_chat_id: mainChatId(env),
            message_id: id, disable_notification: true,
          });
        } catch (e2) {
          if (e2.retryAfter) { // flood-wait again: pause safely, resumable
            job.nextId = id; job.status = 'paused';
            await saveJob(env, 'bk', job);
            if (job.daily) {
              await recordDaily(env, { status: 'paused', error: 'flood-wait', lastRunAt: Date.now() });
              await send(env, job.chatId,
                `⚠️ بکاپ روزانه روی پست ${id} به محدودیت سرعت تلگرام خورد و متوقف شد؛ فردا خودکار ادامه می‌ده 💾`).catch(() => {});
            } else if (!job.silent) {
              await progressEdit(env, job,
                `⏸ تلگرام گفت صبر کن (محدودیت سرعت)؛ بکاپ پس‌زمینه روی پست ${id} متوقف شد.\nچند دقیقه دیگه «💾 بکاپ گرفتن» رو بزن تا ادامه پیدا کنه.`,
                bkKeyboard(job));
            }
            return job;
          }
          e = e2;
        }
      }
      if (!fwd) {
        if (/can.t be forwarded|protected/i.test(e.message)) {
          // e.g. channel service message (#1) or protected content.
          job.missed++; job.consecutiveMiss++; job.blocked = (job.blocked || 0) + 1;
          if (job.blocked >= 5 && job.found === 0 && !(await loadIndex(env)).length) {
            job.status = 'error'; job.error = e.message;
            await saveJob(env, 'bk', job);
            await send(env, job.chatId,
              '❌ بکاپ متوقف شد: کانال اصلی «محدودیت ذخیره محتوا» داره و تلگرام اجازه فوروارد پست‌ها رو به ربات نمی‌ده.\n\n' +
              '🔧 راه‌حل: توی کانال اصلی ← تنظیمات کانال ← «محدودیت ذخیره محتوا» (Restrict saving content) رو خاموش کن، بعد دوباره «💾 بکاپ گرفتن» رو بزن.\n' +
              'پست‌های جدید از این به بعد در هر حال خودکار ذخیره می‌شن 💾',
              { inline_keyboard: [[btn('💾 بکاپ گرفتن', 'bk_go', 'success')]] }).catch(() => {});
            return job;
          }
          await sleep(bkSleepMs(env));
          continue;
        }
        if (/not found|invalid|MESSAGE_ID/i.test(e.message)) {
          job.missed++; job.consecutiveMiss++;
          await sleep(bkSleepMs(env));
          continue;
        }
        job.status = 'error'; job.error = e.message;
        await saveJob(env, 'bk', job);
        if (job.daily) await recordDaily(env, { status: 'error', error: e.message, lastRunAt: Date.now() });
        if (!job.silent) await send(env, job.chatId,
          `❌ بکاپ پس‌زمینه متوقف شد.\n🔍 خطا: <code>${escapeHtml(e.message)}</code>\n` +
          'مطمئن شو ربات ادمین کانال اصلیه، بعد «💾 بکاپ گرفتن» رو بزن.',
          { inline_keyboard: [[btn('💾 بکاپ گرفتن', 'bk_go', 'success')]] }).catch(() => {});
        return job;
      }
    }
    const snap = snapshotFromMessage(fwd, id);
    if (snap) {
      await env.POSTBOT_KV.put(`bk:post:${id}`, JSON.stringify(snap));
      known.add(id); job.found++; job.consecutiveMiss = 0;
    } else {
      job.missed++; job.consecutiveMiss = 0; // exists but unsupported type
    }
    await tg(env, 'deleteMessage', { chat_id: job.chatId, message_id: fwd.message_id }).catch(() => {});
    await sleep(bkSleepMs(env));
  }
  const stored = await saveIndex(env, [...known]);
  const done = (job.endId && job.nextId > job.endId) ||
    (!job.endId && (job.consecutiveMiss >= (job.missLimit || BK_AUTO_MISS) || job.nextId > BK_MAX_ID));
  if (done) {
    job.status = 'done'; job.finishedAt = Date.now();
    const all = await mergedIndex(env);
    await saveJob(env, 'bk', job);
    if (job.daily) {
      // Silent on success unless new posts were captured (no daily spam).
      await recordDaily(env, {
        status: 'ok', error: '', lastRunAt: Date.now(), lastSuccessAt: Date.now(),
        lastFound: job.found, total: all.length, lastId: all.at(-1) || 0,
      });
      if (job.found > 0) {
        await send(env, job.chatId,
          `💾 بکاپ روزانه انجام شد: <b>${job.found}</b> پست جدید ذخیره شد (مجموع ${all.length} پست) ✅`).catch(() => {});
      }
      return job;
    }
    if (job.silent) {
      await send(env, job.chatId,
        `✅ بکاپ پس‌زمینه کامل شد: <b>${all.length}</b> پست ذخیره شده 💾\n` +
        'دوباره «💾 بکاپ گرفتن» رو بزن تا فایل به‌روز رو بگیری.',
        { inline_keyboard: [[btn('💾 بکاپ گرفتن', 'bk_go', 'success')]] }).catch(() => {});
      return job;
    }
    await progressEdit(env, job,
      `✅ <b>بکاپ کانال کامل شد</b> 🎉\n\n🗄 مجموع پست‌های ذخیره‌شده: <b>${all.length}</b>` +
      (all.length ? `\n🔢 از پست ${all[0]} تا ${all.at(-1)}` : '') +
      `\n✅ پست جدید: ${job.found}\n🕳 جای خالی: ${job.missed}\n\n` +
      'از این به بعد هر پست جدید کانال اصلی خودکار ذخیره می‌شه 💾',
      { inline_keyboard: [[btn('💾 بکاپ گرفتن', 'bk_go', 'success')], [btn('♻️ بازیابی کانال', 'rs_menu', 'primary')], [btn('🏠 پنل', 'panel')]] });
  } else {
    await saveJob(env, 'bk', job);
    if (!job.daily && !job.silent) await progressEdit(env, job, bkProgressText(job, stored.length), bkKeyboard(job));
  }
  return job;
}

// Daily cron entry: incremental scan from the last backed-up post forward.
// Reuses the backfill job chain; never interferes with a manual scan/restore.
export async function runDailyBackup(env, ctx, origin) {
  const org = origin || env.WORKER_URL || DEFAULT_ORIGIN;
  const ids = await mergedIndex(env); // re-verify / repair index first
  const bk = await loadJob(env, 'bk');
  const rs = await loadJob(env, 'rs');
  const now = Date.now();
  if (bk?.daily && bk.status === 'paused') {
    bk.status = 'running'; bk.nonce = crypto.randomUUID();
    await saveJob(env, 'bk', bk);
    await recordDaily(env, { status: 'running', lastRunAt: now, total: ids.length, lastId: ids.at(-1) || 0 });
    if (!kickJob(env, org, 'bk', bk.nonce, ctx)) await runBackfillBatch(env);
    return { resumed: true };
  }
  if ((bk && ['running', 'paused'].includes(bk.status)) || rs?.status === 'running') {
    await recordDaily(env, { status: 'skipped', lastRunAt: now, total: ids.length, lastId: ids.at(-1) || 0 });
    return { skipped: true };
  }
  const admin = admins(env)[0];
  if (!admin) {
    await recordDaily(env, { status: 'error', error: 'ADMIN_IDS empty', lastRunAt: now });
    return { error: 'no admin' };
  }
  const job = {
    status: 'running', daily: true, nonce: crypto.randomUUID(), chatId: admin,
    nextId: (ids.at(-1) || 0) + 1, endId: null, missLimit: DAILY_MISS,
    found: 0, missed: 0, consecutiveMiss: 0, progressMsgId: 0, startedAt: now,
  };
  await saveJob(env, 'bk', job);
  await recordDaily(env, { status: 'running', error: '', lastRunAt: now, total: ids.length, lastId: ids.at(-1) || 0 });
  if (!kickJob(env, org, 'bk', job.nonce, ctx)) {
    const after = await runBackfillBatch(env);
    if (after?.status === 'running') { // no chain available: resume tomorrow
      after.status = 'paused';
      await saveJob(env, 'bk', after);
      await recordDaily(env, { status: 'paused', error: 'no chain (RUNNER_KEY)', lastRunAt: Date.now() });
    }
  }
  return { started: true, fromId: job.nextId };
}

function rsProgressText(job) {
  return `♻️ <b>بازیابی کانال</b>${job.status === 'paused' ? ' ⏸ متوقف' : ''}\n\n` +
    `🎯 کانال مقصد: <code>${escapeHtml(job.target)}</code>\n` +
    `📦 منتقل‌شده: <b>${job.done}</b> از ${job.ids.length} پست\n` +
    (job.failed.length ? `⚠️ ناموفق: ${job.failed.length} پست\n` : '') +
    `🔢 آخرین پست منتقل‌شده: ${job.restoredUpTo || '—'}`;
}

// One restore batch, checkpointing after every post (no duplicates on rerun).
export async function runRestoreBatch(env) {
  const job = await loadJob(env, 'rs');
  if (!job || job.status !== 'running') return job;
  let sent = 0;
  while (sent < RS_BATCH && job.nextIdx < job.ids.length) {
    const id = job.ids[job.nextIdx];
    const raw = await env.POSTBOT_KV.get(`bk:post:${id}`);
    const snap = raw ? JSON.parse(raw) : null;
    if (!snap) {
      job.failed.push(id);
    } else {
      const { method, payload } = restorePayload(snap, job.target);
      try {
        await tg(env, method, payload);
        job.done++; job.restoredUpTo = id;
      } catch (e) {
        if (e.retryAfter) {
          await sleep(Math.min(e.retryAfter, 30) * 1000);
          try {
            await tg(env, method, payload);
            job.done++; job.restoredUpTo = id;
          } catch { job.failed.push(id); }
        } else if (payload.entities || payload.caption_entities) {
          // Formatting the bot cannot reproduce: retry as plain text.
          const plain = { ...payload };
          delete plain.entities; delete plain.caption_entities;
          try {
            await tg(env, method, plain);
            job.done++; job.restoredUpTo = id;
          } catch { job.failed.push(id); }
        } else {
          job.failed.push(id);
        }
      }
    }
    job.nextIdx++; sent++;
    await saveJob(env, 'rs', job);
    await env.POSTBOT_KV.put(`rs:done:${job.target}`, JSON.stringify({
      upTo: id, restoredUpTo: job.restoredUpTo, done: job.done,
      failed: job.failed, updatedAt: Date.now(),
    }));
    await sleep(bkSleepMs(env));
  }
  if (job.nextIdx >= job.ids.length) {
    job.status = 'done';
    await saveJob(env, 'rs', job);
    await progressEdit(env, job,
      `✅ <b>بازیابی کانال کامل شد</b> 🎉\n\n📦 منتقل‌شده: <b>${job.done}</b> پست، به همون ترتیب کانال اصلی` +
      (job.failed.length ? `\n⚠️ ناموفق (${job.failed.length}): <code>${job.failed.join(', ')}</code>` : '') +
      '\n\n📌 حالا لینک کانال جدید رو توی کانال زاپاس بذار و پین کن.',
      { inline_keyboard: [[btn('🏠 پنل', 'panel', 'primary')]] });
    await send(env, job.chatId, `✅ بازیابی کامل شد: ${job.done} پست منتقل شد ♻️`).catch(() => {});
  } else {
    await saveJob(env, 'rs', job);
    await progressEdit(env, job, rsProgressText(job), rsKeyboard(job));
  }
  return job;
}


// ---- Janfada automation Phase 1: prefilled drafts from downloader ----
// Downloader archives outputs, main bot creates the 4 delivery links, then
// POSTs them here. Draft lives in its own KV key so it never clobbers a
// manual session; Carter taps the DM button to continue cover/metadata.
export const draftKey = (jobId) => `draft:${jobId}`;
const DRAFT_TTL = 7 * 24 * 3600;

async function loadDraft(env, jobId) {
  const raw = await env.POSTBOT_KV.get(draftKey(jobId));
  return raw ? JSON.parse(raw) : null;
}
async function saveDraft(env, draft) {
  await env.POSTBOT_KV.put(draftKey(draft.jobId), JSON.stringify(draft), { expirationTtl: DRAFT_TTL });
}

async function notifyDraft(env, draft) {
  const lines = [
    '🤖 <b>پیش‌نویس پست جدید آماده‌ست</b>',
    draft.title ? `🎬 <code>${escapeHtml(draft.title)}</code>` : '',
    '',
    '✅ اسکرین‌شات، تیزر، ویدیو و لینک مستقیم توی آرشیو ثبت و لینک‌هاشون ساخته شد.',
    'برای ادامه (کاور و اطلاعات فیلم) دکمه زیر رو بزن 👇',
  ].filter(Boolean).join('\n');
  let sent = 0;
  for (const admin of admins(env)) {
    try {
      await send(env, admin, lines, { inline_keyboard: [
        [btn('✏️ ادامه ساخت پست', `draft_resume:${draft.jobId}`, 'primary')],
      ] });
      sent++;
    } catch (e) { console.error(`draft notify ${admin}: ${e.message}`); }
  }
  return sent;
}

export async function handleInternalDraft(request, env) {
  if (!env.AUTO_KEY || request.headers.get('x-auto-key') !== env.AUTO_KEY) {
    return Response.json({ ok: false, error: 'forbidden' }, { status: 403 });
  }
  const body = await request.json().catch(() => ({}));
  const jobId = String(body.job_id || '');
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(jobId)) {
    return Response.json({ ok: false, error: 'bad_job_id' }, { status: 400 });
  }
  const links = body.links || {};
  for (const k of ['screenshot', 'teaser', 'video', 'direct']) {
    if (!isHttpsUrl(links[k] || '')) {
      return Response.json({ ok: false, error: `bad_link_${k}` }, { status: 400 });
    }
  }
  const existing = await loadDraft(env, jobId);
  if (existing) {
    if (!existing.notified && existing.status !== 'published') {
      const sent = await notifyDraft(env, existing);
      if (sent) { existing.notified = true; await saveDraft(env, existing); }
      else return Response.json({ ok: false, error: 'notify_failed', deduped: true }, { status: 502 });
    }
    return Response.json({ ok: true, deduped: true, status: existing.status });
  }
  const draft = {
    jobId,
    links: {
      screenshot: String(links.screenshot).trim(), teaser: String(links.teaser).trim(),
      video: String(links.video).trim(), direct: String(links.direct).trim(),
    },
    title: String(body.title || '').trim().slice(0, 120),
    label: String(body.label || '').trim().slice(0, 20),
    status: 'pending', notified: false, claimedBy: null, createdAt: Date.now(),
  };
  await saveDraft(env, draft);
  const sent = await notifyDraft(env, draft);
  if (!sent) return Response.json({ ok: false, error: 'notify_failed' }, { status: 502 });
  draft.notified = true;
  await saveDraft(env, draft);
  return Response.json({ ok: true, deduped: false, status: draft.status });
}

async function activateDraft(env, userId, chatId, draft) {
  const sess = {
    step: 'cover', chatId, draftJobId: draft.jobId,
    data: {
      ...freshData(),
      title: draft.title || '',
      screenshots: draft.links.screenshot,
      teaser: draft.links.teaser,
      qualityMode: 'single',
      downloads: [{ label: draft.label || '', fileUrl: draft.links.video, directUrl: draft.links.direct }],
    },
  };
  await saveSession(env, userId, sess);
  draft.status = 'active';
  draft.claimedBy = String(userId);
  await saveDraft(env, draft);
  return ask(env, sess,
    '🤖 <b>پیش‌نویس خودکار</b> — لینک‌های اسکرین‌شات، تیزر، دانلود فایل و دانلود مستقیم آماده‌ان و مرحله‌هاشون رد می‌شه ✅\n\n' +
    '🖼 <b>مرحله ۱:</b> عکس کاور فیلم رو بفرست.\nاگه کاور نمی‌خوای «رد کن» رو بزن تا پست متنی بشه.',
    skipKeyboard('skip_cover'));
}

async function handleInternalJob(request, env, origin, ctx) {
  if (!env.RUNNER_KEY || request.headers.get('x-runner-key') !== env.RUNNER_KEY) {
    return new Response('forbidden', { status: 403 });
  }
  const body = await request.json().catch(() => ({}));
  const kind = body.kind === 'rs' ? 'rs' : 'bk';
  const job = await loadJob(env, kind);
  if (!job || job.status !== 'running' || job.nonce !== body.nonce) {
    return Response.json({ ok: true, skipped: true });
  }
  const after = kind === 'bk' ? await runBackfillBatch(env) : await runRestoreBatch(env);
  return Response.json({ ok: true, status: after?.status });
}


// ---- backup file export / import (Carter: tap -> file in seconds)
export function backupFilename(now = Date.now()) {
  const d = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Tehran', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date(now));
  return `janfada-backup-${d}.json`;
}

export function buildBackupExport(posts, meta = {}) {
  const sorted = [...posts].filter((p) => p && p.id).sort((a, b) => a.id - b.id);
  return {
    app: 'janfada-post-bot',
    kind: 'janfada-channel-backup',
    version: 1,
    exportedAt: new Date(meta.now || Date.now()).toISOString(),
    channelId: meta.channelId || '',
    count: sorted.length,
    firstPostId: sorted[0]?.id || null,
    lastPostId: sorted.at(-1)?.id || null,
    scan: meta.scan || null,
    posts: sorted,
  };
}

// Make sure the silent background scan is running; never blocks the file.
// Returns a short status string for the file caption.
async function ensureBackgroundScan(env, origin, ctx, chatId) {
  const job = await loadJob(env, 'bk');
  if (job?.status === 'running') return 'running';
  if (job?.status === 'paused') {
    job.status = 'running'; job.silent = true; job.chatId = chatId;
    job.nonce = crypto.randomUUID();
    await saveJob(env, 'bk', job);
    kickJob(env, origin, 'bk', job.nonce, ctx);
    return 'running';
  }
  // Recently completed full scan: don't restart probing from scratch.
  if (job?.status === 'done' && job.finishedAt && Date.now() - job.finishedAt < 3600e3) {
    return 'done';
  }
  const ids = await mergedIndex(env);
  const fresh = {
    status: 'running', silent: true, nonce: crypto.randomUUID(), chatId,
    // Full sweep only when nothing stored yet; otherwise incremental.
    nextId: ids.length ? (ids.at(-1) + 1) : 1,
    endId: null, missLimit: ids.length ? DAILY_MISS : BK_AUTO_MISS,
    found: 0, missed: 0, consecutiveMiss: 0, progressMsgId: 0, startedAt: Date.now(),
  };
  await saveJob(env, 'bk', fresh);
  kickJob(env, origin, 'bk', fresh.nonce, ctx);
  return 'running';
}

// Tap «💾 بکاپ گرفتن» -> backup JSON file within seconds.
export async function sendBackupFile(env, origin, ctx, chatId) {
  const scanStatus = await ensureBackgroundScan(env, origin, ctx, chatId).catch(() => 'unknown');
  const ids = await mergedIndex(env);
  const posts = [];
  for (let i = 0; i < ids.length; i += 50) {
    const raws = await Promise.all(ids.slice(i, i + 50).map((id) => env.POSTBOT_KV.get(`bk:post:${id}`)));
    for (const raw of raws) { try { if (raw) posts.push(JSON.parse(raw)); } catch { /* skip */ } }
  }
  const job = await loadJob(env, 'bk');
  const data = buildBackupExport(posts, {
    channelId: mainChatId(env),
    scan: job ? { status: job.status, nextId: job.nextId, found: job.found || 0 } : null,
  });
  const filename = backupFilename();
  const form = new FormData();
  form.append('chat_id', String(chatId));
  form.append('document', new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }), filename);
  const incomplete = scanStatus === 'running' || job?.status === 'running';
  form.append('caption',
    `💾 <b>فایل بکاپ کانال جانفدا</b>\n\n` +
    `🗄 تعداد پست: <b>${data.count}</b>` +
    (data.count ? `\n🔢 از پست ${data.firstPostId} تا ${data.lastPostId}` : '') +
    `\n📅 تاریخ بکاپ: ${tehranTime(Date.now())}` +
    (incomplete
      ? '\n\n⏳ بکاپ‌گیری پس‌زمینه هنوز در جریانه؛ این فایل پست‌های ذخیره‌شده تا الانه. ' +
        'وقتی کامل شد بهت پیام می‌دم، دوباره «💾 بکاپ گرفتن» رو بزن تا فایل به‌روز بیاد.'
      : '\n\n✅ بکاپ کامله. این فایل رو نگه دار؛ برای بازیابی کافیه همین فایل رو برای ربات بفرستی.'));
  form.append('parse_mode', 'HTML');
  form.append('reply_markup', JSON.stringify({
    inline_keyboard: [[btn('💾 بکاپ گرفتن', 'bk_go', 'success')], [btn('♻️ بازیابی کانال', 'rs_menu', 'primary'), btn('🏠 پنل', 'panel')]],
  }));
  await tgUpload(env, 'sendDocument', form);
  return data;
}

// Admin sends a backup JSON back -> merge snapshots into KV (restore source).
export async function importBackupData(env, data) {
  const posts = Array.isArray(data?.posts) ? data.posts : null;
  if (!posts) throw new Error('فایل بکاپ معتبر نیست (posts پیدا نشد)');
  let imported = 0;
  const ids = await loadIndex(env);
  const known = new Set(ids);
  for (const p of posts) {
    const id = Number(p?.id);
    if (!id || id > BK_MAX_ID) continue;
    const snap = {
      v: 1, id, date: Number(p.date) || 0,
      text: String(p.text || ''), entities: Array.isArray(p.entities) ? p.entities : [],
      caption: String(p.caption || ''),
      captionEntities: Array.isArray(p.captionEntities) ? p.captionEntities : [],
      media: p.media?.fileId ? { type: String(p.media.type || 'photo'), fileId: String(p.media.fileId) } : null,
      spoiler: !!p.spoiler,
      buttons: sanitizeButtons({ inline_keyboard: p.buttons || [] }),
      mediaGroupId: String(p.mediaGroupId || ''),
    };
    if (!snap.media && !snap.text && !snap.caption) continue;
    await env.POSTBOT_KV.put(`bk:post:${id}`, JSON.stringify(snap));
    known.add(id); imported++;
  }
  const all = await saveIndex(env, [...known]);
  return { imported, total: all.length };
}

async function handleBackupImport(env, msg) {
  const doc = msg.document;
  const chatId = msg.chat.id;
  try {
    const file = await tg(env, 'getFile', { file_id: doc.file_id });
    const r = await fetch(`https://api.telegram.org/file/bot${env.BOT_TOKEN}/${file.file_path}`);
    if (!r.ok) throw new Error(`دانلود فایل از تلگرام نشد (HTTP ${r.status})`);
    const data = await r.json();
    const { imported, total } = await importBackupData(env, data);
    await send(env, chatId,
      `✅ فایل بکاپ وارد شد 💾\n\n📥 پست واردشده: <b>${imported}</b>\n🗄 مجموع بکاپ ربات: <b>${total}</b> پست\n\n` +
      'حالا با «♻️ بازیابی کانال» می‌تونی همه رو به کانال جدید منتقل کنی.',
      { inline_keyboard: [[btn('♻️ بازیابی کانال', 'rs_menu', 'primary')], [btn('🏠 پنل', 'panel')]] });
  } catch (e) {
    await send(env, chatId, `❌ وارد کردن فایل بکاپ نشد.\n🔍 خطا: <code>${escapeHtml(e.message)}</code>`,
      { inline_keyboard: [[btn('💾 بکاپ گرفتن', 'bk_go', 'success')], [btn('🏠 پنل', 'panel')]] });
  }
}

// ---- admin UI: backup / restore menus
async function showBackupMenu(env, chatId, origin) {
  await ensureWebhook(env, origin);
  const ids = await loadIndex(env);
  const job = await loadJob(env, 'bk');
  const daily = await loadDaily(env);
  const running = job?.status === 'running';
  await send(env, chatId,
    `💾 <b>بکاپ کانال اصلی جانفدا</b>\n\n` +
    `🗄 پست ذخیره‌شده: <b>${ids.length}</b>` +
    (ids.length ? ` (از ${ids[0]} تا ${ids.at(-1)})` : '') +
    `\n📌 وضعیت: ${running ? 'بکاپ پس‌زمینه در حال انجامه ⏳' : 'آماده ✅'}` +
    `\n🌙 بکاپ روزانه خودکار: هر روز ساعت ۰۳:۳۰ تهران` +
    (daily?.lastSuccessAt ? `\n✅ آخرین بکاپ روزانه موفق: ${escapeHtml(tehranTime(daily.lastSuccessAt))} — مجموع ${daily.total ?? ids.length} پست` : '') +
    `\n\nفقط «💾 بکاپ گرفتن» رو بزن؛ فایل بکاپ همون لحظه برات ارسال می‌شه 📄\n` +
    'پست‌های جدید کانال اصلی هم خودکار ذخیره می‌شن. اگه یه روز کانال اصلی مسدود شد، ' +
    'با «بازیابی کانال» همه پست‌ها به همون ترتیب میرن توی کانال جدید ♻️',
    { inline_keyboard: [
      [btn('💾 بکاپ گرفتن', 'bk_go', 'success')],
      [btn('♻️ بازیابی کانال', 'rs_menu', 'primary'), btn('🏠 پنل', 'panel')],
    ] });
}

async function showRestoreMenu(env, chatId, origin) {
  await ensureWebhook(env, origin);
  const ids = await loadIndex(env);
  const job = await loadJob(env, 'rs');
  const rows = [];
  if (job?.status === 'running') rows.push([btn('⏸ توقف بازیابی', 'rs_pause', 'danger')]);
  if (job?.status === 'paused') rows.push([btn('▶️ ادامه بازیابی', 'rs_resume', 'success')]);
  rows.push([btn('♻️ شروع بازیابی به کانال جدید', 'rs_ask', 'primary')]);
  rows.push([btn('💾 وضعیت بکاپ', 'bk_menu'), btn('🏠 پنل', 'panel')]);
  await send(env, chatId,
    `♻️ <b>بازیابی کانال جانفدا</b>\n\n` +
    `🗄 پست آماده انتقال: <b>${ids.length}</b>\n` +
    (job ? `📌 آخرین بازیابی: ${job.done}/${job.ids.length} پست به <code>${escapeHtml(job.target)}</code> (${job.status})\n` : '') +
    '\n⚠️ قبل از شروع: ربات @' + escapeHtml(env.BOT_USERNAME || 'Janfadapostxxxbot') +
    ' رو توی کانال جدید ادمین کن (با اجازه ارسال پیام).\n' +
    'پست‌ها به همون ترتیب اصلی منتقل می‌شن؛ سین، ری‌اکشن و کامنت منتقل نمی‌شن، ' +
    'ولی دکمه‌های دانلود و لینک‌ها کار می‌کنن ✅',
    { inline_keyboard: rows });
}

async function startBackfill(env, origin, ctx, chatId) {
  await ensureBackgroundScan(env, origin, ctx, chatId);
  return sendBackupFile(env, origin, ctx, chatId);
}

async function startRestore(env, origin, ctx, chatId, target, resume) {
  const ids = await mergedIndex(env);
  if (!ids.length) {
    return send(env, chatId, '⚠️ هنوز هیچ پستی بکاپ نشده؛ اول «💾 بکاپ گرفتن» رو بزن.',
      { inline_keyboard: [[btn('💾 بکاپ گرفتن', 'bk_go', 'success')]] });
  }
  let todo = ids;
  let prevDone = 0;
  if (resume) {
    const raw = await env.POSTBOT_KV.get(`rs:done:${target}`);
    const rec = raw ? JSON.parse(raw) : null;
    if (rec?.upTo) { todo = ids.filter((id) => id > rec.upTo); prevDone = rec.done || 0; }
  } else {
    await env.POSTBOT_KV.delete(`rs:done:${target}`);
  }
  if (!todo.length) {
    return send(env, chatId, '✅ همه پست‌های بکاپ قبلاً به این کانال منتقل شدن؛ چیزی برای انتقال نمونده.',
      { inline_keyboard: [[btn('🏠 پنل', 'panel', 'primary')]] });
  }
  const job = {
    status: 'running', nonce: crypto.randomUUID(), chatId, target,
    ids: todo, nextIdx: 0, done: prevDone, failed: [], restoredUpTo: 0,
    progressMsgId: 0, startedAt: Date.now(),
  };
  await saveJob(env, 'rs', job);
  await progressEdit(env, job,
    `♻️ <b>بازیابی شروع شد</b>\n\n🎯 مقصد: <code>${escapeHtml(target)}</code>\n` +
    `📦 ${todo.length} پست به ترتیب منتقل می‌شه (بدون نوتیفیکیشن برای اعضا).`,
    rsKeyboard(job));
  await saveJob(env, 'rs', job);
  kickJob(env, origin, 'rs', job.nonce, ctx);
}

async function validateTarget(env, target) {
  const chat = await tg(env, 'getChat', { chat_id: target });
  const me = await tg(env, 'getMe', {});
  const member = await tg(env, 'getChatMember', { chat_id: chat.id, user_id: me.id });
  if (!['administrator', 'creator'].includes(member.status) || member.can_post_messages === false) {
    throw new Error('ربات توی کانال مقصد ادمین نیست یا اجازه ارسال پیام نداره');
  }
  return String(chat.id);
}

async function handleBackupCallback(env, origin, ctx, cq) {
  const userId = cq.from.id;
  const chatId = cq.message?.chat?.id;
  const data = cq.data || '';
  if (data === 'panel') return showPanel(env, chatId);
  if (data === 'bk_menu') return showBackupMenu(env, chatId, origin);
  if (data === 'rs_menu') return showRestoreMenu(env, chatId, origin);

  if (data === 'bk_reindex') {
    const ids = await mergedIndex(env);
    await send(env, chatId, `🧹 فهرست بکاپ بازسازی شد: <b>${ids.length}</b> پست.`);
    return showBackupMenu(env, chatId, origin);
  }
  if (data === 'bk_go' || data === 'bk_scan_auto' || data === 'bk_scan_ask' || data === 'bk_pause' || data === 'bk_resume') {
    // No scan UI anymore (Carter): one tap -> backup file in seconds.
    // Legacy scan buttons in old messages land here too.
    await clearSession(env, userId);
    return sendBackupFile(env, origin, ctx, chatId);
  }
  if (data === 'rs_pause') {
    const kind = data.slice(0, 2);
    const job = await loadJob(env, kind);
    if (job?.status === 'running') {
      job.status = 'paused';
      await saveJob(env, kind, job);
      await progressEdit(env, job,
        kind === 'bk' ? bkProgressText(job, (await loadIndex(env)).length) : rsProgressText(job),
        kind === 'bk' ? bkKeyboard(job) : rsKeyboard(job));
      await saveJob(env, kind, job);
    }
    return send(env, chatId, '⏸ متوقف شد؛ هر وقت خواستی «ادامه» رو بزن، از همون‌جا ادامه می‌ده.');
  }
  if (data === 'rs_resume') {
    const kind = data.slice(0, 2);
    const job = await loadJob(env, kind);
    if (!job || job.status === 'done') {
      return showRestoreMenu(env, chatId, origin);
    }
    job.status = 'running';
    job.nonce = crypto.randomUUID();
    job.chatId = chatId;
    await saveJob(env, kind, job);
    await send(env, chatId, '▶️ ادامه پیدا کرد…');
    kickJob(env, origin, kind, job.nonce, ctx);
    return;
  }
  if (data === 'rs_ask') {
    const sess = { step: 'rs_target', chatId, data: freshData() };
    await saveSession(env, userId, sess);
    return send(env, chatId,
      '♻️ <b>بازیابی به کانال جدید</b>\n\n' +
      'اول ربات رو توی کانال جدید ادمین کن (اجازه ارسال پیام روشن).\n' +
      'بعد یکی از این‌ها رو بفرست:\n' +
      '• آیدی عددی کانال جدید، مثلاً <code>-1001234567890</code>\n' +
      '• آیدی عمومی کانال، مثلاً <code>@JanfadaNew</code>\n' +
      '• یا یه پست از کانال جدید رو فوروارد کن\n\n' +
      '⚠️ لینک دعوت (t.me/+...) قابل استفاده نیست.',
      { inline_keyboard: [[btn('🔙 منوی بازیابی', 'rs_menu')]] });
  }
  if (data === 'rs_resume_target' || data === 'rs_restart_target') {
    const sess = await loadSession(env, userId);
    const target = sess?.data?.rsTarget;
    if (!target) return showRestoreMenu(env, chatId, origin);
    await clearSession(env, userId);
    return startRestore(env, origin, ctx, chatId, target, data === 'rs_resume_target');
  }
  return showPanel(env, chatId);
}

async function handleBackupMessage(env, origin, ctx, msg, sess) {
  const userId = msg.from.id;
  const chatId = msg.chat.id;
  const text = (msg.text || '').trim();
  if (sess.step === 'bk_end') {
    await clearSession(env, userId);
    return sendBackupFile(env, origin, ctx, chatId);
  }
  if (sess.step === 'rs_target') {
    let target = null;
    if (msg.forward_from_chat?.type === 'channel') target = String(msg.forward_from_chat.id);
    else target = parseTargetChannel(text);
    if (!target) {
      return send(env, chatId,
        '⚠️ کانال مقصد رو نفهمیدم؛ آیدی عددی (<code>-100...</code>) یا <code>@username</code> بفرست، یا یه پست از کانال جدید فوروارد کن.\nلینک دعوت قبول نیست.',
        { inline_keyboard: [[btn('🔙 منوی بازیابی', 'rs_menu')]] });
    }
    let targetId;
    try {
      targetId = await validateTarget(env, target);
    } catch (e) {
      return send(env, chatId,
        `❌ به کانال مقصد دسترسی ندارم.\n🔍 خطا: <code>${escapeHtml(e.message)}</code>\n` +
        'ربات رو توی کانال جدید ادمین کن (ارسال پیام روشن) و دوباره آیدی رو بفرست.',
        { inline_keyboard: [[btn('🔙 منوی بازیابی', 'rs_menu')]] });
    }
    const raw = await env.POSTBOT_KV.get(`rs:done:${targetId}`);
    const rec = raw ? JSON.parse(raw) : null;
    if (rec?.upTo) {
      sess.data.rsTarget = targetId;
      await saveSession(env, userId, sess);
      return send(env, chatId,
        `📌 قبلاً <b>${rec.done}</b> پست به این کانال منتقل شده (تا پست ${rec.upTo}).\n` +
        'ادامه بدم از همون‌جا (بدون تکراری) یا از اول شروع کنم؟',
        { inline_keyboard: [
          [btn('▶️ ادامه از همون‌جا', 'rs_resume_target', 'success')],
          [btn('🔄 از اول (تکراری میاد)', 'rs_restart_target', 'danger')],
          [btn('🔙 منوی بازیابی', 'rs_menu')],
        ] });
    }
    await clearSession(env, userId);
    return startRestore(env, origin, ctx, chatId, targetId, false);
  }
}

async function handleCallback(env, origin, cq, ctx) {
  const userId = cq.from.id;
  const chatId = cq.message?.chat?.id;
  const data = cq.data || '';
  await tg(env, 'answerCallbackQuery', { callback_query_id: cq.id }).catch(() => {});

  if (data === 'help') return send(env, chatId, HELP, panelKeyboard());
  if (data === 'panel' || data.startsWith('bk_') || data.startsWith('rs_')) {
    return handleBackupCallback(env, origin, ctx, cq);
  }

  if (data === 'cover_maker') {
    const sess = { step: 'cover_link', chatId, data: freshData() };
    await saveSession(env, userId, sess);
    return ask(env, sess,
      '🔎 <b>پیدا کردن آلبوم عکس</b>\nلینک پست فیلم رو از ناتی‌بلاگ بفرست:\n<code>https://www.naughtyblog.st/fake-college-katy-rose-daruma-rai/</code>\n\nربات توی ۴ سایت گالری (sweet-pornstars، auntmia، babesandgirls، pornpics) دنبال آلبوم فیلم می‌گرده و لینک صفحه آلبوم رو می‌فرسته؛ عکس نمی‌فرسته، خودت دانلود می‌کنی.',
      cancelKeyboard());
  }

  const watchMatch = data.match(/^cover_watch_(\w+)$/);
  if (watchMatch) {
    const raw = await env.POSTBOT_KV.get(coverJobKey(watchMatch[1]));
    if (!raw) return send(env, chatId, '⚠️ این درخواست قدیمی شده؛ دوباره /cover رو بزن.', panelKeyboard());
    const job = JSON.parse(raw);
    const list = await loadWatches(env);
    if (!list.some((w) => w.id === job.id)) {
      list.push({ ...job, lastCheckAt: Date.now() });
      await saveWatches(env, list);
    }
    return send(env, chatId,
      '👀 چشم؛ این فیلم رو زیر نظر گرفتم. هر ۶ ساعت هر ۴ سایت رو چک می‌کنم و به محض اومدن آلبوم، لینکش رو همین‌جا برات می‌فرستم.',
      panelKeyboard());
  }

  const draftMatch = data.match(/^draft_(resume|force):([A-Za-z0-9_-]{1,40})$/);
  if (draftMatch) {
    const draft = await loadDraft(env, draftMatch[2]);
    if (!draft) {
      return send(env, chatId,
        '⚠️ این پیش‌نویس پیدا نشد؛ شاید منقضی شده یا چند ثانیه دیگه می‌رسه. یه بار دیگه دکمه رو بزن.',
        panelKeyboard());
    }
    if (draft.status === 'published') {
      return send(env, chatId, '✅ این فیلم قبلاً منتشر شده؛ پیش‌نویسش دوباره باز نمی‌شه.', panelKeyboard());
    }
    const cur = await loadSession(env, userId);
    if (cur && cur.draftJobId === draft.jobId) {
      return send(env, chatId, '✏️ همین پیش‌نویس الان در حال ساخته؛ از همون مرحله‌ای که بودی ادامه بده.');
    }
    if (cur && draftMatch[1] !== 'force') {
      return send(env, chatId,
        '⚠️ الان یه ساخت پست دیگه در جریانه. اگه پیش‌نویس خودکار رو باز کنی، اون ساخت نیمه‌کاره پاک می‌شه. مطمئنی؟',
        { inline_keyboard: [
          [btn('✅ آره، پیش‌نویس رو باز کن', `draft_force:${draft.jobId}`, 'danger')],
          [btn('🏠 پنل', 'panel')],
        ] });
    }
    return activateDraft(env, userId, chatId, draft);
  }

  if (data === 'restart') {
    const cur = await loadSession(env, userId);
    if (cur && cur.draftJobId) {
      const draft = await loadDraft(env, cur.draftJobId);
      if (draft && draft.status !== 'published') return activateDraft(env, userId, chatId, draft);
    }
  }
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
        await storeSnapshot(env, snapshotFromMessage(
          { ...msg, reply_markup: buttons, has_media_spoiler: spoiler }, msg.message_id,
        )).catch((e) => console.error(`backup snapshot: ${e.message}`));
        await clearSession(env, userId);
        if (sess.draftJobId) {
          const draft = await loadDraft(env, sess.draftJobId).catch(() => null);
          if (draft) { draft.status = 'published'; await saveDraft(env, draft).catch(() => {}); }
        }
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

async function handleMessage(env, origin, msg, ctx) {
  const userId = msg.from.id;
  const chatId = msg.chat.id;
  const text = (msg.text || '').trim();

  if (text === '/start' || text === '/panel' || text === '/admin') {
    await clearSession(env, userId);
    return showPanel(env, chatId);
  }
  if (text === '/help') return send(env, chatId, HELP, panelKeyboard());
  if (text === '/cover') {
    const sess = { step: 'cover_link', chatId, data: freshData() };
    await saveSession(env, userId, sess);
    return ask(env, sess,
      '🔎 <b>پیدا کردن آلبوم عکس</b>\nلینک پست فیلم رو از ناتی‌بلاگ بفرست:\n<code>https://www.naughtyblog.st/fake-college-katy-rose-daruma-rai/</code>',
      cancelKeyboard());
  }
  if (text === '/backup') return sendBackupFile(env, origin, ctx, chatId);
  if (text === '/restore') return showRestoreMenu(env, chatId, origin);
  if (text === '/cancel') {
    await clearSession(env, userId);
    await send(env, chatId, '❌ ساخت پست لغو شد.');
    return showPanel(env, chatId);
  }

  if (msg.document && (/janfada-backup.*\.json$/i.test(msg.document.file_name || '') ||
      msg.document.mime_type === 'application/json')) {
    return handleBackupImport(env, msg);
  }

  const sess = await loadSession(env, userId);
  if (!sess) return showPanel(env, chatId);
  sess.chatId = chatId;
  const d = sess.data;
  if (sess.step === 'bk_end' || sess.step === 'rs_target') {
    return handleBackupMessage(env, origin, ctx, msg, sess);
  }

  const badUrl = (skipCb) => ask(env, sess,
    '⚠️ لینک معتبر نیست؛ یه لینک کامل با <code>https://</code> بفرست یا «رد کن» رو بزن.', skipKeyboard(skipCb));

  switch (sess.step) {
    case 'cover_link': {
      if (!isHttpsUrl(text) || !parseNaughtySlug(text)) {
        return ask(env, sess,
          '⚠️ لینک ناتی‌بلاگ معتبر بفرست؛ مثلاً:\n<code>https://www.naughtyblog.st/fake-college-katy-rose-daruma-rai/</code>',
          cancelKeyboard());
      }
      return startCoverMaker(env, origin, userId, chatId, text);
    }
    case 'cover_making':
      return ask(env, sess, '⏳ در حال جستجوی آلبوم توی ۴ سایت؛ چند لحظه صبر کن 👀', cancelKeyboard());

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

export const ALLOWED_UPDATES = ['message', 'callback_query', 'my_chat_member', 'channel_post', 'edited_channel_post'];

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

export async function handleUpdate(update, env, origin, ctx) {
  if (update.my_chat_member) {
    const mcm = update.my_chat_member;
    if (mcm.new_chat_member?.status === 'administrator') {
      await notifyChannelId(env, mcm.chat);
    }
    return;
  }
  if (update.channel_post || update.edited_channel_post) {
    const post = update.channel_post || update.edited_channel_post;
    await captureChannelPost(env, post).catch((e) => console.error(`capture: ${e.message}`));
    await notifyChannelId(env, post.chat);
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
  await ensureCommands(env);
  if (update.callback_query) return handleCallback(env, origin, update.callback_query, ctx);
  if (update.message) return handleMessage(env, origin, update.message, ctx);
}

// Runner (GitHub Actions) reports the processed preview photo file_id here.
async function handleRunnerDone(request, env) {
  if (!env.RUNNER_KEY || request.headers.get('x-runner-key') !== env.RUNNER_KEY) {
    return new Response('forbidden', { status: 403 });
  }
  const body = await request.json().catch(() => ({}));
  if (body.kind === 'cover_meta' && body.job_id) {
    const raw = await env.POSTBOT_KV.get(coverJobKey(body.job_id));
    const job = raw ? JSON.parse(raw) : { id: body.job_id };
    if (body.studio) job.studio = body.studio;
    if (body.title) job.title = body.title;
    if (Array.isArray(body.stars)) job.stars = body.stars;
    await env.POSTBOT_KV.put(coverJobKey(body.job_id), JSON.stringify(job), { expirationTtl: 7 * 24 * 3600 });
    return Response.json({ ok: true });
  }
  if (body.kind === 'cover_found' && body.job_id) {
    const list = await loadWatches(env);
    await saveWatches(env, list.filter((w) => w.id !== body.job_id));
    return Response.json({ ok: true });
  }
  const sess = await loadSession(env, body.user_id);
  if (!sess) return new Response('no session', { status: 404 });
  sess.previewFileId = body.file_id;
  sess.step = 'preview';
  await saveSession(env, body.user_id, sess);
  return Response.json({ ok: true });
}


// ---- runner fetch proxy (cover-maker): GitHub runner IP is bot-challenged
// by gallery sites (sweet 1KB challenge, auntmia 403, pornpics reset);
// Cloudflare edge fetch usually is not. RUNNER_KEY auth, public http/https
// only, no credentials/private hosts, size-capped HTML.
export function isPublicFetchUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { return false; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  if (u.username || u.password) return false;
  if (u.port && u.port !== '80' && u.port !== '443') return false;
  const h = u.hostname.toLowerCase();
  if (!h.includes('.') || h === 'localhost' || h.endsWith('.local') ||
      h.endsWith('.internal')) return false;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h) || h.includes(':')) return false; // no IP literals
  return true;
}

async function handleRunnerFetch(request, env) {
  if (!env.RUNNER_KEY || request.headers.get('x-runner-key') !== env.RUNNER_KEY) {
    return new Response('forbidden', { status: 403 });
  }
  const body = await request.json().catch(() => ({}));
  let target = String(body.url || '');
  if (!isPublicFetchUrl(target)) {
    return Response.json({ status: 0, error: 'bad url', html: '', final: target });
  }
  const CAP = 2 * 1024 * 1024;
  try {
    for (let hop = 0; hop < 5; hop++) {
      const res = await fetch(target, {
        redirect: 'manual',
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
          'Accept-Language': 'en-US,en;q=0.9',
          'Referer': new URL(target).origin + '/',
        },
      });
      if ([301, 302, 303, 307, 308].includes(res.status)) {
        const loc = res.headers.get('location');
        if (!loc) break;
        const next = new URL(loc, target).href;
        if (!isPublicFetchUrl(next)) {
          return Response.json({ status: 0, error: 'redirect to non-public', html: '', final: target });
        }
        target = next;
        continue;
      }
      if (body.binary) {
        // Image download for cover-maker: CDN may block the runner IP.
        // Base64, capped 8MB, same auth + public-URL validation above.
        const buf = new Uint8Array(await res.arrayBuffer());
        if (buf.byteLength > 8 * 1024 * 1024) {
          return Response.json({ status: 0, error: 'too large', base64: '', final: target });
        }
        let bin = '';
        for (let i = 0; i < buf.length; i += 0x8000) {
          bin += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
        }
        return Response.json({ status: res.status, base64: btoa(bin),
          contentType: res.headers.get('content-type') || '', final: target });
      }
      let html = '';
      if (res.body) {
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        let size = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          html += dec.decode(value, { stream: true });
          if (size >= CAP) { await reader.cancel().catch(() => {}); break; }
        }
        html += dec.decode();
      }
      return Response.json({ status: res.status, html: html.slice(0, CAP), final: target });
    }
    return Response.json({ status: 0, error: 'too many redirects', html: '', final: target });
  } catch (e) {
    return Response.json({ status: 0, error: String(e.message || e).slice(0, 200), html: '', final: target });
  }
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
  await tg(env, 'setMyCommands', { commands: COMMANDS });
    await tg(env, 'setChatMenuButton', { menu_button: { type: 'commands' } }).catch(() => {});
  return new Response('✅ webhook + commands set', { status: 200 });
}

export default {
  // Daily automatic channel backup: 00:00 UTC = 03:30 Asia/Tehran.
  async scheduled(event, env, ctx) {
    if (event.cron !== DAILY_CRON) {
      ctx.waitUntil(driveJobs(env).catch((e) => console.error(`driveJobs: ${e.message}`)));
      return;
    }
    ctx.waitUntil(runDailyBackup(env, ctx).catch(async (e) => {
      console.error(`daily backup: ${e.message}`);
      await recordDaily(env, { status: 'error', error: e.message, lastRunAt: Date.now() }).catch(() => {});
      const admin = admins(env)[0];
      if (admin) await send(env, admin, `❌ بکاپ روزانه خطا داد: <code>${escapeHtml(e.message)}</code>`).catch(() => {});
    }));
  },
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const origin = url.origin;
    try {
      if (url.pathname === '/health') return new Response('ok');
      if (url.pathname === '/setup') return await handleSetup(request, env, origin);
      if (url.pathname === '/internal/draft' && request.method === 'POST') {
        return await handleInternalDraft(request, env);
      }
      if (url.pathname === '/internal/health') {
        if (!env.AUTO_KEY || request.headers.get('x-auto-key') !== env.AUTO_KEY) {
          return Response.json({ ok: false, error: 'forbidden' }, { status: 403 });
        }
        return Response.json({ ok: true, admins: admins(env).length });
      }
      if (url.pathname === '/internal/job' && request.method === 'POST') {
        return await handleInternalJob(request, env, origin, ctx);
      }
      if (url.pathname === '/runner/fetch' && request.method === 'POST') {
        return await handleRunnerFetch(request, env);
      }
      if (url.pathname === '/runner/done' && request.method === 'POST') {
        return await handleRunnerDone(request, env);
      }
      if (url.pathname === '/webhook' && request.method === 'POST') {
        if (env.WEBHOOK_SECRET &&
            request.headers.get('x-telegram-bot-api-secret-token') !== env.WEBHOOK_SECRET) {
          return new Response('forbidden', { status: 403 });
        }
        const update = await request.json().catch(() => null);
        if (update) ctx.waitUntil(handleUpdate(update, env, origin, ctx).catch((e) => console.error(e)));
        return Response.json({ ok: true });
      }
      return new Response('janfada-post-bot', { status: 200 });
    } catch (e) {
      console.error(e);
      return new Response(`error: ${e.message}`, { status: 500 });
    }
  },
};
