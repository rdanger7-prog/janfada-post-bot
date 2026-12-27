// ربات پست‌ساز جانفدا | Janfada Post-Maker Bot
// Cloudflare Worker (webhook + D1 storage) + GitHub Actions (metadata/album lookup)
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
// Storage bindings:
//   POSTBOT_DB      D1 primary store (kv_store table; see storage section)
//   POSTBOT_KV      Legacy KV, read-only lazy-migration fallback only
//   KV_FALLBACK_AT  Optional epoch-ms override for the KV reset instant

const GH_API = 'https://api.github.com';
const DISPATCH_EVENT = 'janfada_post_job';
const SESSION_TTL = 24 * 3600;
// ---------------------------------------------------------------- storage
// D1 is the primary store (binding POSTBOT_DB, table kv_store — see
// migrations/0001_d1_kv_store.sql). It keeps the exact KV key/value
// contract, so queue/watermark/backup/captcha behavior is unchanged.
// Legacy KV (POSTBOT_KV) is a READ-ONLY fallback: after the KV daily
// limit reset it lazily migrates old records into D1 on first read
// (one KV get per key, one KV list per prefix, all marker-guarded in
// kv_migration). Nothing is ever written to KV again. Before the reset
// instant KV is not touched at all — the bot runs on (possibly empty)
// D1, shows an empty queue and never surfaces a KV-limit error.
// Without POSTBOT_DB (rollback / unit tests) storage is plain KV,
// exactly as before the migration.
export const KV_FALLBACK_AT = Date.UTC(2026, 11, 20, 0, 0, 0); // 03:30 Tehran
const LEGACY_TTL_SEC = [
  ['sess:', 24 * 3600], ['nbjob:', 24 * 3600],
  ['draft:', 7 * 24 * 3600], ['meta:', 7 * 24 * 3600],
  ['coverjob:', 7 * 24 * 3600], ['chanid:', 365 * 24 * 3600],
];
const LEGACY_LIST_PREFIXES = ['draft:', 'meta:', 'nbjob:', 'bk:post:'];
const D1_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS kv_store (
     key TEXT PRIMARY KEY, value TEXT NOT NULL,
     expires_at INTEGER, updated_at INTEGER NOT NULL,
     status TEXT GENERATED ALWAYS AS (json_extract(value, '$.status')) VIRTUAL,
     publish_state TEXT GENERATED ALWAYS AS (json_extract(value, '$.publishState')) VIRTUAL,
     scheduled_at INTEGER GENERATED ALWAYS AS (json_extract(value, '$.scheduledAt')) VIRTUAL,
     created_at INTEGER GENERATED ALWAYS AS (json_extract(value, '$.createdAt')) VIRTUAL)`,
  `CREATE INDEX IF NOT EXISTS idx_kv_expires ON kv_store (expires_at)
     WHERE expires_at IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS idx_kv_due ON kv_store (publish_state, scheduled_at)
     WHERE publish_state = 'scheduled'`,
  `CREATE INDEX IF NOT EXISTS idx_kv_status_created ON kv_store (status, created_at)`,
  `CREATE TABLE IF NOT EXISTS kv_migration (
     key TEXT PRIMARY KEY, state TEXT NOT NULL, done_at INTEGER NOT NULL)`,
];
const prefixUpper = (p) => (p ? p.slice(0, -1) + String.fromCharCode(p.charCodeAt(p.length - 1) + 1) : '\uffff');
const legacyTtlMs = (key) => {
  for (const [p, sec] of LEGACY_TTL_SEC) if (key.startsWith(p)) return sec * 1000;
  return null;
};
// Union-merge for index singletons that may exist in BOTH stores (new
// entries written to D1 before the KV reset + old entries still in KV).
function mergeIndexValue(key, d1Raw, kvRaw) {
  try {
    if (key === 'queue:index') {
      const d1 = d1Raw ? JSON.parse(d1Raw) : null;
      const kv = kvRaw ? JSON.parse(kvRaw) : null;
      const byId = new Map();
      for (const e of kv?.entries || []) byId.set(e.id, e);
      for (const e of d1?.entries || []) byId.set(e.id, e); // D1 wins
      return JSON.stringify({ updatedAt: Date.now(), entries: [...byId.values()] });
    }
    if (key === 'bk:index') {
      const ids = new Set([
        ...(d1Raw ? JSON.parse(d1Raw) : []),
        ...(kvRaw ? JSON.parse(kvRaw) : []),
      ].map(Number));
      return JSON.stringify([...ids].sort((a, b) => a - b));
    }
  } catch { /* fall through to D1 value */ }
  return d1Raw;
}
const MERGE_KEYS = new Set(['queue:index', 'bk:index']);

function makeD1Store(env) {
  const db = env.POSTBOT_DB;
  const kv = env.POSTBOT_KV || null;
  const fallbackAt = Number(env.KV_FALLBACK_AT) || KV_FALLBACK_AT;
  const kvAllowed = () => !!kv && Date.now() >= fallbackAt;
  let schemaReady = null;
  const ensure = () => (schemaReady ??= db.batch(D1_SCHEMA.map((s) => db.prepare(s)))
    .catch((e) => { schemaReady = null; throw e; }));
  const first = async (sql, ...binds) => {
    await ensure();
    return db.prepare(sql).bind(...binds).first();
  };
  const all = async (sql, ...binds) => {
    await ensure();
    const r = await db.prepare(sql).bind(...binds).all();
    return r.results || [];
  };
  const run = async (sql, ...binds) => {
    await ensure();
    return db.prepare(sql).bind(...binds).run();
  };
  const mark = (key, state) => run(
    `INSERT INTO kv_migration(key, state, done_at) VALUES(?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET state = excluded.state, done_at = excluded.done_at`,
    key, state, Date.now());
  const marker = async (key) => (await first(
    'SELECT state FROM kv_migration WHERE key = ?', key))?.state || null;
  const putRow = (key, value, expiresAt) => run(
    `INSERT INTO kv_store(key, value, expires_at, updated_at) VALUES(?, ?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value,
       expires_at = excluded.expires_at, updated_at = excluded.updated_at`,
    key, String(value), expiresAt ?? null, Date.now());

  // One legacy KV read for a key D1 does not have yet. Marker-guarded:
  // each key costs at most one KV get, ever. KV errors (still limited)
  // leave no marker, so a later read retries; caller sees "absent".
  async function migrateKey(key, d1Raw = null) {
    if (!kvAllowed()) return d1Raw;
    const merge = MERGE_KEYS.has(key);
    const markKey = merge ? `merge:${key}` : key;
    try {
      if (await marker(markKey)) return d1Raw;
      const kvRaw = await kv.get(key);
      if (kvRaw == null) { await mark(markKey, merge ? 'merge_done' : 'absent'); return d1Raw; }
      const value = merge ? mergeIndexValue(key, d1Raw, kvRaw) : kvRaw;
      const ttl = legacyTtlMs(key);
      await putRow(key, value, ttl ? Date.now() + ttl : null);
      await mark(markKey, merge ? 'merge_done' : 'migrated');
      return value;
    } catch (e) {
      console.error(`kv migrate ${key}: ${e.message}`);
      return d1Raw;
    }
  }

  // One legacy KV list per prefix (marker-guarded), values included, so
  // no legacy record is left behind. Budget: 4 list calls total
  // (+1 page per extra 1000 keys) and one get per legacy record.
  const listAttemptAt = new Map();
  async function migratePrefix(prefix) {
    if (!kvAllowed() || !LEGACY_LIST_PREFIXES.includes(prefix)) return;
    const markKey = `list:${prefix}`;
    try {
      if (await marker(markKey)) return;
      if (Date.now() - (listAttemptAt.get(prefix) || 0) < 10 * 60 * 1000) return;
      listAttemptAt.set(prefix, Date.now());
      const names = [];
      let cursor;
      do {
        const page = await kv.list({ prefix, limit: 1000, ...(cursor ? { cursor } : {}) });
        for (const k of page.keys || []) names.push(k.name);
        cursor = page.list_complete ? null : page.cursor;
      } while (cursor && names.length < 10000);
      const existing = new Set((await all(
        'SELECT key FROM kv_store WHERE key >= ? AND key < ?',
        prefix, prefixUpper(prefix))).map((r) => r.key));
      const todo = names.filter((n) => !existing.has(n));
      for (let i = 0; i < todo.length; i += 50) {
        const chunk = todo.slice(i, i + 50);
        const values = await Promise.all(chunk.map((n) => kv.get(n).catch(() => null)));
        const stmts = [];
        chunk.forEach((n, j) => {
          if (values[j] == null) return;
          const ttl = legacyTtlMs(n);
          stmts.push(db.prepare(
            `INSERT INTO kv_store(key, value, expires_at, updated_at) VALUES(?, ?, ?, ?)
             ON CONFLICT(key) DO NOTHING`)
            .bind(n, String(values[j]), ttl ? Date.now() + ttl : null, Date.now()));
          stmts.push(db.prepare(
            `INSERT INTO kv_migration(key, state, done_at) VALUES(?, 'migrated', ?)
             ON CONFLICT(key) DO NOTHING`).bind(n, Date.now()));
        });
        if (stmts.length) { await ensure(); await db.batch(stmts); }
      }
      await mark(markKey, 'list_done');
    } catch (e) {
      console.error(`kv migrate list ${prefix}: ${e.message}`);
    }
  }

  const store = {
    isD1: true,
    async get(key) {
      const row = await first(
        'SELECT value, expires_at FROM kv_store WHERE key = ?', key);
      if (row && (row.expires_at == null || row.expires_at > Date.now())) {
        // Index singletons may still need their one-time KV union-merge.
        if (MERGE_KEYS.has(key) && kvAllowed()) return migrateKey(key, row.value);
        return row.value;
      }
      if (row) { // expired: drop it, never resurrect the KV copy
        await run('DELETE FROM kv_store WHERE key = ?', key).catch(() => {});
        await mark(key, 'deleted').catch(() => {});
        return null;
      }
      return migrateKey(key, null);
    },
    // Batch read (one SQL query) + lazy legacy fallback for misses.
    async getMany(keys) {
      const out = new Map();
      const uniq = [...new Set(keys)];
      for (let i = 0; i < uniq.length; i += 90) {
        const chunk = uniq.slice(i, i + 90);
        const rows = await all(
          `SELECT key, value, expires_at FROM kv_store
           WHERE key IN (${chunk.map(() => '?').join(',')})`, ...chunk);
        for (const r of rows) {
          if (r.expires_at == null || r.expires_at > Date.now()) out.set(r.key, r.value);
        }
      }
      for (const k of uniq) {
        if (!out.has(k)) {
          const v = await store.get(k).catch(() => null);
          if (v != null) out.set(k, v);
        }
      }
      return out;
    },
    async put(key, value, opts = {}) {
      const expiresAt = opts.expirationTtl
        ? Date.now() + opts.expirationTtl * 1000
        : opts.expiration ? opts.expiration * 1000 : null;
      await putRow(key, value, expiresAt);
    },
    async delete(key) {
      await run('DELETE FROM kv_store WHERE key = ?', key);
      // Tombstone: a legacy KV copy must never come back.
      await mark(key, 'deleted').catch(() => {});
    },
    async list({ prefix = '', limit = 1000, cursor = null } = {}) {
      await migratePrefix(prefix);
      const lim = Math.min(Math.max(1, limit || 1000), 1000);
      const rows = await all(
        `SELECT key FROM kv_store
         WHERE key >= ? AND key < ? AND (? IS NULL OR key > ?)
           AND (expires_at IS NULL OR expires_at > ?)
         ORDER BY key LIMIT ?`,
        prefix, prefixUpper(prefix), cursor, cursor, Date.now(), lim + 1);
      const page = rows.slice(0, lim);
      return {
        keys: page.map((r) => ({ name: r.key })),
        list_complete: rows.length <= lim,
        ...(rows.length > lim ? { cursor: page.at(-1).key } : {}),
      };
    },
    // One-time legacy sweep (first cron minute after the KV reset):
    // migrates every list prefix + index singletons in one go.
    async migrateLegacy() {
      if (!kvAllowed()) return { skipped: 'kv_not_yet' };
      try {
        if (await marker('sweep:all')) return { skipped: 'done' };
        for (const p of LEGACY_LIST_PREFIXES) await migratePrefix(p);
        await migrateKey('queue:index', (await first(
          "SELECT value FROM kv_store WHERE key = 'queue:index'"))?.value ?? null);
        await migrateKey('bk:index', (await first(
          "SELECT value FROM kv_store WHERE key = 'bk:index'"))?.value ?? null);
        // Only seal the sweep when every prefix list actually finished.
        const states = await all(
          "SELECT key FROM kv_migration WHERE key LIKE 'list:%'");
        if (states.length >= LEGACY_LIST_PREFIXES.length) {
          await mark('sweep:all', 'sweep_done');
          return { done: true };
        }
        return { done: false };
      } catch (e) {
        console.error(`kv migrate sweep: ${e.message}`);
        return { done: false, error: e.message };
      }
    },
    async cleanupExpired() {
      await run('DELETE FROM kv_store WHERE expires_at IS NOT NULL AND expires_at <= ?',
        Date.now());
    },
  };
  return store;
}
const d1StoreCache = new WeakMap();
export function storageFor(env) {
  if (!env?.POSTBOT_DB) return env?.POSTBOT_KV;
  let s = d1StoreCache.get(env.POSTBOT_DB);
  if (!s) { s = makeD1Store(env); d1StoreCache.set(env.POSTBOT_DB, s); }
  return s;
}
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
// studio (+ series beside it, separately copyable) -> stars -> title ->
// [date if not new-release] -> size•time one line -> hashtags.
// (Reza 2026-12-22: Porn Star ABOVE Title.) No separate Series line.
// Skipped (empty) fields are omitted cleanly.
// Carter 2026-12-20: film size in the caption, ALWAYS integer MB
// (450MB, 1285MB — never GB), Latin digits. Bytes -> nearest MB
// (MiB, same convention as the runner's human_size), minimum 1MB.
// Unknown/invalid size -> '' and the caption line is omitted.
export function formatFileSizeMB(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '';
  return `${Math.max(1, Math.round(n / (1024 * 1024)))}MB`;
}
export function sanitizeFileSize(v) {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) && n > 0 && n <= 20000000000 ? n : 0;
}
// Seconds to mm:ss or h:mm:ss. Unknown durations are omitted.
export function sanitizeDuration(v) {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) && n > 0 && n <= 86400 ? n : 0;
}
export function formatDuration(v) {
  const n = sanitizeDuration(v);
  if (!n) return '';
  const h = Math.floor(n / 3600), m = Math.floor((n % 3600) / 60), sec = n % 60;
  const mm = String(m).padStart(2, '0');
  return `${h ? h + ':' : ''}${mm}:${String(sec).padStart(2, '0')}`;
}
// Manual duration entry: «32:15», «1:02:03», «32» (minutes), «-» clears.
export function parseDurationInput(text) {
  const t = String(text || '').trim();
  if (t === '-') return 0;
  let m = t.match(/^(\d+):([0-5]\d):([0-5]\d)$/);
  if (m) return sanitizeDuration(+m[1] * 3600 + +m[2] * 60 + +m[3]);
  m = t.match(/^(\d+):([0-5]\d)$/);
  if (m) return sanitizeDuration(+m[1] * 60 + +m[2]);
  m = t.match(/^(\d+)$/);
  if (m) return sanitizeDuration(+m[1] * 60);
  return null;
}
// Keep Persian labels and independently copyable numbers on separate lines.
export function sizeTimeLine(sizeBytes, durationSec, label = '') {
  const size = formatFileSizeMB(sizeBytes);
  const time = formatDuration(durationSec);
  const labels = [size && `📦 Size | حجم${label}:`, time && '⏱️ Time | زمان:'].filter(Boolean);
  const values = [size, time].filter(Boolean).map(x => `<code>${x}</code>`);
  return labels.length ? labels.join(' • ') + '\n' + values.join(' • ') : '';
}

// Normalize cached HTML without rebuilding unrelated fields or custom captions.
export function refreshStats(html) {
  return String(html || '').replace(/^(?:📦 Size \| حجم(?: \([^)\n]+\))?:|⏱️ Time \| زمان:)[^\n]*(?:\n(?=(?:<code>)?\d+(?:MB|:))[^\n]*)?/gm, block => {
    const m = block.replace(/<\/?code>/g, '').match(/^(?:📦 Size \| حجم( \([^)\n]+\))?:[ \n](?:(\d+)MB(?: • )?)?)?(?:⏱️ Time \| زمان:[ \n](?:(\d+)MB • )?(\d+:[0-5]\d(?::[0-5]\d)?))?$/);
    if (!m || (!!m[2] && !!m[3]) || (block.startsWith('📦') && !(m[2] || m[3]))) return block;
    const duration = m[4] && parseDurationInput(m[4]);
    if (m[4] && !duration) return block;
    return sizeTimeLine(Number(m[2] || m[3] || 0) * 1048576, duration, m[1] || '') || block;
  });
}

// Reza 2026-12-23: Tushy-network display rule (ONLY this network):
// beside its sub-series (Blacked, BlackedRaw, Vixen, Deeper, Tushy,
// TushyRaw, Milfy, Wifey, Slayed) the company name Tushy is NOT
// written — only the sub-series itself shows, in the Studio line and
// hashtags. Future posts only; old channel posts are not retro-edited.
// Internal studio/series fields stay intact (brain parent mapping,
// channel-post edit); this only shapes display. Milfy (Vixen brand)
// is distinct from MYLF (studio Mylf + its own sub-series, unchanged).
export const TUSHY_SUBS = ['blacked', 'blackedraw', 'vixen', 'deeper',
  'tushy', 'tushyraw', 'milfy', 'wifey', 'slayed'];
const joinedNorm = (v) => String(v ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
export function displayStudioSeries(data) {
  const studio = String(data?.studio ?? '').trim();
  const series = String(data?.series ?? '').trim();
  if (series && TUSHY_SUBS.includes(joinedNorm(series))
      && ['tushy', 'vixenmedia'].includes(joinedNorm(studio))) {
    return { studio: '', series };
  }
  return { studio, series };
}

export function buildCaption(data) {
  const newRelease = data.newRelease !== false; // default ON
  const blocks = [];
  if (newRelease && data.date) blocks.push(`📅 <code>${escapeHtml(slashDate(data.date))}</code>`);
  if (data.note) blocks.push(`📌 Note | نکته: ${escapeHtml(data.note)}`);
  if (newRelease) blocks.push('🔥 New Release | فیلم جدید');
  const disp = displayStudioSeries(data);
  const studioLine = [disp.studio, disp.series]
    .filter(Boolean)
    .map((s) => `<code>${escapeHtml(s)}</code>`).join(' • ');
  if (studioLine) blocks.push(`🏢 Studio | شرکت:\n${studioLine}`);
  const stars = (data.stars || []).map((s) => String(s).trim()).filter(Boolean);
  if (stars.length) {
    const label = stars.length === 1 ? '⭐ Porn Star | پورن استار:' : '⭐ Porn Stars | پورن استارها:';
    blocks.push(label + '\n' + stars.map((s) => `<code>${escapeHtml(s)}</code>`).join(' • '));
  }
  if (data.title) blocks.push(`🎬 Title | عنوان:\n<code>${escapeHtml(data.title)}</code>`);
  if (!newRelease && data.date) {
    blocks.push(`📅 Date | تاریخ:\n<code>${escapeHtml(slashDate(data.date))}</code>`);
  }
  // Per-quality size blocks
  // only when several downloads carry their own size (time rides on
  // the first); otherwise the single film size. Unknown = omitted.
  const sized = (data.downloads || []).filter((q) => formatFileSizeMB(q?.fileSize));
  if (sized.length > 1 || (sized.length === 1 && (data.downloads || []).length > 1)) {
    sized.forEach((q, i) => {
      const label = q.label ? ` (${escapeHtml(q.label)})` : '';
      const line = sizeTimeLine(q.fileSize, i === 0 ? data.duration : 0, label);
      if (line) blocks.push(line);
    });
  } else {
    const line = sizeTimeLine(data.fileSize || sized[0]?.fileSize, data.duration);
    if (line) blocks.push(line);
  }
  const tags = [disp.studio, disp.series, ...stars].map(hashtag).filter(Boolean);
  if (tags.length) blocks.push(tags.join(' '));
  if (data.layout === 1) {
    const short = [data.date, disp.series || disp.studio, stars.join(' & '), data.title]
      .filter(Boolean).map(x => escapeHtml(String(x)));
    short.push(...blocks.filter(x => /^(📦 Size|⏱️ Time)/.test(x)));
    if (data.note) short.push(escapeHtml(String(data.note)));
    return short.join('\n') + '\n\n🆔 @Janfadaxxx';
  }
  if(data.layout===2){const n=blocks.findIndex(x=>x.startsWith('⭐'));if(n>=0)blocks.unshift(blocks.splice(n,1)[0]);}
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

export function panelKeyboard(queueCount = 0, brainOn = true, magnetCount = 0) {
  return {
    inline_keyboard: [
      [btn('🎛 اتاق فرمان','ops:home','primary'),btn('🔍 جست‌وجو','ops:find')],
      [btn('➕ ساخت پست جدید', 'new', 'primary'),
       btn('➕ ساخت پست از ناتی‌بلاگ', 'nb_add', 'primary')],
      [btn(`🧲 صف انتظار مگنت (${magnetCount})`, 'magnet_list', 'primary')],
      [btn(`🗓 صف انتشار (${queueCount})`, 'queue_list', 'primary')],
      [btn('✏️ ویرایش پست کانال', 'ce_start', 'primary')],
      [btn(`🧠 مغز خودکار: ${brainOn ? 'روشن ✅' : 'خاموش ⬜'}`, 'brain_menu', brainOn ? 'success' : undefined)],
      [btn('🔎 پیدا کردن آلبوم عکس /cover', 'cover_maker', 'primary')],
      [btn('💾 بکاپ گرفتن', 'bk_go', 'success')],
      [btn('♻️ بازیابی کانال', 'rs_menu', 'primary'), btn('💾 وضعیت بکاپ', 'bk_menu')],
      [btn('ℹ️ راهنما', 'help')],
    ],
  };
}

// Cover spoiler toggle: Telegram has_spoiler (tap to reveal), NOT pixel blur.
// Watermark defaults ON (Carter 2026-12-19); the toggle is the instant
// escape hatch if watermark processing errors or gets stuck.
export function watermarkToggleButton(data = {}) {
  const on = data.watermark !== false;
  return btn(`💧 واترمارک: ${on ? 'روشن ✅' : 'خاموش ⬜'}`,
    'edit_watermark', on ? 'success' : undefined);
}

export function coverOptionsKeyboard(spoiler, watermark = true) {
  return {
    inline_keyboard: [
      [btn(spoiler ? '🙈 سانسور (اسپویلر): روشن ✅' : '🙈 سانسور (اسپویلر): خاموش ⬜',
        'spoiler_toggle', spoiler ? 'success' : undefined)],
      [watermarkToggleButton({ watermark })],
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

export function previewKeyboard(opts = {}) {
  return {
    inline_keyboard: [
      [btn('🧪 ارسال آزمایشی','ops:test')],
      [watermarkToggleButton(opts.data || {})],
      [btn('📢 انتشار در کانال', 'publish', 'success')],
      ...(opts.manualQueue ? [manualMagnetRow()] : []),
      ...(opts.backToQueue ? [[btn('🗓 برگشت به صف انتشار', 'queue_list')]] : []),
      [btn('✏️ ساخت از اول', 'restart', 'primary'), btn('❌ لغو', 'cancel', 'danger')],
    ],
  };
}

// Phase 2 editable preview (Carter rule 8): one glass button per film
// field + final «ثبت». Spoiler toggle included (cover censor).
export function editPreviewKeyboard(data = {}, hasLinks = false, opts = {}) {
  const newOn = data.newRelease !== false;
  const spoilerOn = !!data.spoiler;
  return {
    inline_keyboard: [
      ...(opts.retry ? [[btn('🔁 تلاش دوباره خواندن ناتی‌بلاگ', 'nb_retry', 'primary')]] : []),
      [btn('🎨 قالب '+(['کلاسیک','خلاصه','ستاره‌ها'][data.layout||0]),'layout_next')],
      [btn('🧪 ارسال آزمایشی','ops:test')],
      [btn('🖼 تعویض کاور', 'edit_cover', 'primary')],
      ...(opts.draftJobId&&!opts.waitingMagnet?[[btn('🔎 آلبوم و جست‌وجوی کاور','album8:'+opts.draftJobId,'primary')]]:[]),
      [btn('🏢 شرکت', 'edit_studio')],
      [btn('🎬 عنوان', 'edit_title')],
      [btn('⭐ بازیگرها', 'edit_stars')],
      [btn('📅 تاریخ', 'edit_date')],
      [btn(`🔥 فیلم جدید: ${newOn ? 'روشن ✅' : 'خاموش ⬜'}`, 'edit_new', newOn ? 'success' : undefined)],
      [btn(`🙈 سانسور: ${spoilerOn ? 'روشن ✅' : 'خاموش ⬜'}`, 'edit_spoiler', spoilerOn ? 'success' : undefined)],
      [watermarkToggleButton(data)],
      [btn('📌 پی‌نوشت', 'edit_note'), btn('⏱️ زمان فیلم', 'edit_duration')],
      ...(opts.waitingMagnet
        ? [...(opts.manual ? [] : [[btn('⚡ دریافت مگنت فوری', `rss_now:${opts.draftJobId}`, 'primary')]]),
           [btn('🧲 دادن مگنت', `brain_magnet:${opts.draftJobId}`, 'success')],
           [btn('🔗 ارسال دستی لینک‌ها', `manual_links:${opts.draftJobId}`, 'primary')],
           [btn('🗑 حذف از صف انتظار مگنت', `magnet_del_one:${opts.draftJobId}`, 'danger')]]
        : [[btn('✅ ثبت', 'edit_submit', 'success')]]),
      ...(opts.scheduledAt ? [[
        btn('🚀 همین حالا منتشر کن', 'queue_pubnow', 'success'),
        btn('↩️ لغو زمان‌بندی', 'queue_unschedule', 'danger'),
      ]] : []),
      ...(opts.publishError ? [[btn('🔁 تلاش دوباره انتشار', 'queue_pubnow', 'success')]] : []),
      ...(opts.draftJobId && !opts.waitingMagnet
        ? [[btn('🗑 حذف از صف انتشار', `queue_del_one:${opts.draftJobId}`, 'danger')]]
        : []),
      ...(opts.waitingMagnet
        ? [[btn('🧲 برگشت به صف انتظار مگنت', 'magnet_list')]]
        : opts.backToQueue ? [[btn('🗓 برگشت به صف انتشار', 'queue_list')]] : []),
      cancelRow(),
    ],
  };
}

// ---------------------------------------------------------------- cover maker
// Carter 2026-12-19 simplified: /cover -> send NaughtyBlog link -> bot
// searches FOUR gallery sites and replies album-page links only (NO cover
// photos composed/sent; Carter downloads himself). Runner does fetching;
// Worker dispatches + handles watch.
export const COVER_SITES = ['sweet-pornstars.com', 'auntmia.com', 'babesandgirls.com', 'pornpics.com', 'porn-w.org', 'pornpic.com'];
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
// Carter 2026-12-23: manual post creation, at the four-files stage he
// can park the fully-specified post in «🧲 صف انتظار مگنت» and give
// the magnet / direct link / .torrent file from there.
export const manualMagnetRow = () =>
  [btn('🧲 بفرست به صف انتظار مگنت', 'manual_to_magnet', 'success')];
const linkSkipKeyboard = (cb) => ({ inline_keyboard: [
  [btn('⏭ رد کن', cb)], manualMagnetRow(), cancelRow(),
] });
const cancelKeyboard = () => ({ inline_keyboard: [cancelRow()] });

// ================================================================ Phase 2
// NaughtyBlog extraction runs in the GitHub runner (nb_extract); the
// Worker only parses the returned page text. Cover processing was
// removed from preview/publish at Carter's request (2026-12-19): the
// existing cover photo/URL is used instantly, with no runner wait.
// Carter rules 1-9: Site 1 name = main studio, 2 names = first sub-series
// + second main, site names written joined everywhere; stars keep spaces
// and under-cover-line order; date from Released; cover = main article
// image between title and under-cover/Released (never suggestions);
// title after stars + ' - ' under the cover; Categories ignored;
// filename '@Janfadaxxx ' + under-cover line verbatim + '.mp4'.

// Evil Angel -> EvilAngel, Cum 4K -> Cum4k, PornPros -> PornPros.
export function joinSiteName(name) {
  const tokens = String(name ?? '').replace(/['’`]/g, '')
    .split(/[^A-Za-z0-9]+/).filter(Boolean);
  return tokens.map((t) => {
    if (/^\d+[A-Za-z]+$/.test(t)) return t.toLowerCase(); // 4K -> 4k
    if (/^[a-z]/.test(t)) return t.charAt(0).toUpperCase() + t.slice(1);
    return t;
  }).join('');
}

const NB_HOSTS = new Set([
  'naughtyblog.st', 'www.naughtyblog.st',
  'naughtyblog.me', 'www.naughtyblog.me',
]);
const NB_RESERVED = new Set(['category', 'tag', 'page', 'search', 'author', 'site', 'cast', 'wp-admin', 'wp-content', 'feed']);

// Normalized film slug from a NaughtyBlog URL, '' for anything else
// (SSRF allowlist: only the two NB domains, optional www).
export function slugFromNbUrl(url) {
  try {
    const u = new URL(String(url ?? '').trim());
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return '';
    if (!NB_HOSTS.has(u.hostname.toLowerCase())) return '';
    const seg = u.pathname.split('/').filter(Boolean);
    if (!seg.length || seg.some((s) => NB_RESERVED.has(s.toLowerCase()))) return '';
    const slug = decodeURIComponent(seg.at(-1)).toLowerCase().replace(/\.html?$/, '');
    return /^[a-z0-9][a-z0-9-]*$/.test(slug) ? slug : '';
  } catch { return ''; }
}

export function isNaughtyBlogUrl(url) {
  return isHttpsUrl(url) && !!slugFromNbUrl(url);
}

// film_key: sha256 hex, first 16 chars, of the normalized slug. The
// downloader never computes this; it receives it from /internal/extract.
export async function filmKeyFromNbUrl(url) {
  const slug = slugFromNbUrl(url);
  if (!slug) return '';
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(slug));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 16);
}

function decodeEntities(s) {
  return String(s ?? '')
    .replace(/&amp;/gi, '&')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>');
}

const cleanLine = (s) => decodeEntities(s).replace(/\s+/g, ' ').trim();

// NaughtyBlog re-posts carry an UPDATED marker in front of the
// under-cover line / headline (live 2026-12-23: «UPDATED Estela Osorio
// - Hiring A Milf For Christmas» polluted stars, label and filename,
// and the magnet search then missed). Strip a LEADING marker only —
// UPDATED in any case, UPDATE when shouted or separator-delimited —
// with brackets/separators; a legitimate mid-string 'Updated' stays.
export function stripUpdatedMarker(s) {
  let t = String(s ?? '').trim();
  for (let i = 0; i < 3; i++) {
    const m = t.match(/^[\[\(\{<"'*•·]*\s*(UPDATED|UPDATE)\b([\s\]\)\}>]*\s*(?:[-–—:|•·]\s*)?)(?=\S)/i);
    if (!m) break;
    const token = m[1];
    const sep = m[2] || '';
    // 'Update Your ...' (title-case, no separator) is a real title.
    if (/^update$/i.test(token) && token !== 'UPDATE' && !/[-–—:|•·\]\)\}]/.test(sep)) break;
    const rest = t.slice(m[0].length).trim();
    if (!rest) break;
    t = rest;
  }
  return t;
}

function htmlToLines(html) {
  let h = String(html ?? '')
    .replace(/<script[\s\S]*?<\/script>/gi, '\n')
    .replace(/<style[\s\S]*?<\/style>/gi, '\n')
    .replace(/<!--[\s\S]*?-->/g, ' ');
  h = h.replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6]|tr|article|section|header|footer)>/gi, '\n')
    .replace(/<img\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  return decodeEntities(h).split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
}

function markdownToLines(md) {
  let t = String(md ?? '');
  t = t.replace(/!\[[^\]]*\]\([^)]*\)/g, '\n');            // images out
  t = t.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');           // links -> text
  t = t.replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/^\s*>\s?/gm, '');
  return decodeEntities(t).split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
}

function metaTag(html, attr, val) {
  const esc = val.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  for (const re of [
    new RegExp(`<meta[^>]+${attr}=["']${esc}["'][^>]+content=["']([^"']+)`, 'i'),
    new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]+${attr}=["']${esc}["']`, 'i'),
  ]) {
    const m = String(html).match(re);
    if (m) return cleanLine(m[1]);
  }
  return '';
}

const JUNK_IMG = /(logo|avatar|icon|favicon|banner|sprite|placeholder|emoji|gravatar|spinner|loading)/i;

function resolveImg(src, baseUrl) {
  if (!String(src ?? '').trim()) return '';
  try {
    const u = new URL(decodeEntities(src).trim(), baseUrl || undefined);
    return (u.protocol === 'https:' || u.protocol === 'http:') ? u.href : '';
  } catch { return ''; }
}

// Cover selection (live bug 2026-12-19, FakeCollege/Katy Rose): the old
// "first image in <article>" rule grabbed a suggestion thumbnail
// (Fake Taxi - Luna Doll) because related/suggested posts sit in the
// page before/around the article body. The main cover is anchored:
// the image inside the article body between the article title (h1)
// and the under-cover line / Released line. Images linked to OTHER
// NaughtyBlog posts (suggestions), related/sidebar sections and junk
// are excluded. No confident main image -> no cover + Persian diag;
// a wrong film's cover is worse than an empty, replaceable one.
// Pixhost high-quality cover (Reza 2026-12-23): the article cover is
// usually a Pixhost thumbnail (t3.pixhost.cc/thumbs/...) wrapped in a
// link to the Pixhost show page, where the full-size image lives
// (img3.pixhost.cc/images/...). Capture/derive the show URL so the
// runner can fetch the full image and convert WebP->JPG; any failure
// there falls back to this thumbnail cover exactly as before.
export function pixhostShowUrl(url) {
  try {
    const u = new URL(String(url || ''));
    if (!/(^|\.)pixhost\.(cc|to)$/i.test(u.hostname)) return '';
    const show = u.pathname.match(/^\/show\/(\d+)\/(.+)$/);
    if (show) return `https://pixhost.cc/show/${show[1]}/${show[2]}`;
    const thumb = u.pathname.match(/^\/thumbs\/(\d+)\/(.+)$/);
    if (thumb) return `https://pixhost.cc/show/${thumb[1]}/${thumb[2]}`;
    return '';
  } catch { return ''; }
}

const RELATED_RE = /(related|suggest|recommend|sidebar|widget|popular|recent-post|also[-_ ]?like|you[-_ ]?may|more[-_ ]?from|advert|ad[-_ ]?slot)/i;
const COVER_DIAG_MAIN = 'کاور: عکس اصلی مقاله (بین عنوان و خط زیرعکس/Released) انتخاب شد';
const COVER_DIAG_OG = 'کاور: عکس اصلی در بدنه پیدا نشد؛ og:image صفحه استفاده شد';
const COVER_DIAG_NONE = 'کاور: عکس اصلی مقاله با اطمینان پیدا نشد؛ کاور خالی ماند تا عکس فیلم دیگری گذاشته نشود';

function isOtherPostLink(href, baseUrl, currentSlug) {
  if (!href) return false;
  const slug = slugFromNbUrl(resolveImg(href, baseUrl) || href);
  return !!slug && slug !== currentSlug;
}

function coverFromHtml(html, baseUrl, ctx = {}) {
  const raw = String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ');
  // Article region: first <article> that carries the film markers.
  let region = raw;
  for (const m of raw.matchAll(/<article\b[\s\S]*?<\/article>/gi)) {
    if (/Released\s*:|Site\s*:/i.test(m[0])) { region = m[0]; break; }
    if (region === raw) region = m[0];
  }
  // Anchors inside the region.
  const releasedAt = region.search(/Released\s*:/i);
  let underAt = -1;
  if (ctx.underCoverLine) {
    const esc = ctx.underCoverLine.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      .replace(/&/g, '(?:&|&amp;)').replace(/\s+/g, '\\s+');
    underAt = region.search(new RegExp(esc, 'i'));
  }
  const anchorEnd = [underAt, releasedAt].filter((x) => x >= 0)
    .sort((a, b) => a - b)[0] ?? -1;
  const h1 = region.match(/<h1\b[^>]*>[\s\S]*?<\/h1>/i);
  const anchorStart = h1 && (anchorEnd < 0 || h1.index < anchorEnd)
    ? h1.index + h1[0].length : 0;

  const candidates = [];
  let openLink = null; // href of enclosing <a>, if any
  const tokenRe = /<a\b[^>]*>|<\/a\s*>|<img\b[^>]*>/gi;
  for (const m of region.matchAll(tokenRe)) {
    const tag = m[0];
    if (/^<a\b/i.test(tag)) {
      openLink = tag.match(/href=["']([^"']+)["']/i)?.[1] || '';
      if (RELATED_RE.test(tag)) openLink = '__related__';
      continue;
    }
    if (/^<\/a/i.test(tag)) { openLink = null; continue; }
    const attr = (name) => tag.match(new RegExp(`${name}=["']([^"']+)["']`, 'i'))?.[1] || '';
    let src = attr('data-src') || attr('data-lazy-src') || attr('data-original') || attr('src');
    const srcset = attr('srcset') || attr('data-srcset');
    if (srcset) {
      // Largest srcset variant wins (Full HD cover source).
      let bestW = -1;
      for (const part of srcset.split(',')) {
        const [u, w] = part.trim().split(/\s+/);
        const width = parseInt(w) || 0;
        if (u && width > bestW) { bestW = width; src = u; }
      }
    }
    if (!src || src.startsWith('data:')) continue;
    if (JUNK_IMG.test(`${src} ${attr('alt')} ${attr('class')}`)) continue;
    if (RELATED_RE.test(`${attr('class')} ${attr('id')}`)) continue;
    if (openLink === '__related__') continue;
    if (isOtherPostLink(openLink, baseUrl, ctx.slug)) continue;
    const resolved = resolveImg(src, baseUrl);
    if (resolved) candidates.push({ url: resolved, pos: m.index, href: openLink || '' });
  }
  const anchored = candidates.filter((c) =>
    c.pos >= anchorStart && (anchorEnd < 0 || c.pos < anchorEnd));
  if (anchored.length) return { coverUrl: anchored[0].url, coverDiag: COVER_DIAG_MAIN,
    coverPixhostUrl: pixhostShowUrl(resolveImg(anchored[0].href, baseUrl))
      || pixhostShowUrl(anchored[0].url) };
  const og = resolveImg(metaTag(raw, 'property', 'og:image'), baseUrl)
    || resolveImg(metaTag(raw, 'name', 'twitter:image'), baseUrl);
  if (og && !JUNK_IMG.test(og)) return { coverUrl: og, coverDiag: COVER_DIAG_OG,
    coverPixhostUrl: pixhostShowUrl(og) };
  return { coverUrl: '', coverDiag: COVER_DIAG_NONE, coverPixhostUrl: '' };
}

function coverFromMarkdown(md, baseUrl, ctx = {}) {
  const raw = String(md);
  const releasedAt = raw.search(/Released\s*:/i);
  // Line-anchored: the under-cover text also occurs inside the jina
  // 'Title:' header, which must not become the anchor.
  let underAt = -1;
  if (ctx.underCoverLine) {
    const esc = ctx.underCoverLine.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const m = raw.match(new RegExp(`^${esc}$`, 'm'));
    if (m) underAt = m.index;
  }
  const anchorEnd = [underAt, releasedAt].filter((x) => x >= 0)
    .sort((a, b) => a - b)[0] ?? -1;
  const heading = raw.match(/^#{1,2}\s+.+$/m);
  const anchorStart = heading && (anchorEnd < 0 || heading.index < anchorEnd)
    ? heading.index + heading[0].length : 0;
  const candidates = [];
  // Linked image [![alt](img)](href) first, then plain ![alt](img).
  const imgRe = /\[!\[([^\]]*)\]\(([^)\s]+)[^)]*\)\]\(([^)\s]+)[^)]*\)|!\[([^\]]*)\]\(([^)\s]+)[^)]*\)/g;
  for (const m of raw.matchAll(imgRe)) {
    const src = m[2] || m[5] || '';
    const href = m[3] || '';
    if (!src || JUNK_IMG.test(src)) continue;
    if (isOtherPostLink(href, baseUrl, ctx.slug)) continue;
    const resolved = resolveImg(src, baseUrl);
    if (resolved) candidates.push({ url: resolved, pos: m.index, href });
  }
  const anchored = candidates.filter((c) =>
    c.pos >= anchorStart && (anchorEnd < 0 || c.pos < anchorEnd));
  if (anchored.length) return { coverUrl: anchored[0].url, coverDiag: COVER_DIAG_MAIN,
    coverPixhostUrl: pixhostShowUrl(resolveImg(anchored[0].href, baseUrl))
      || pixhostShowUrl(anchored[0].url) };
  return { coverUrl: '', coverDiag: COVER_DIAG_NONE, coverPixhostUrl: '' };
}

const MONTHS = {
  january: 1, jan: 1, february: 2, feb: 2, march: 3, mar: 3, april: 4, apr: 4,
  may: 5, june: 6, jun: 6, july: 7, jul: 7, august: 8, aug: 8,
  september: 9, sep: 9, sept: 9, october: 10, oct: 10, november: 11, nov: 11,
  december: 12, dec: 12,
};

// 'December 16, 2026' / '16 December 2026' / ISO -> 'YYYY-MM-DD' or ''.
export function parseReleasedDate(s) {
  const t = cleanLine(s);
  let m = t.match(/([A-Za-z]+)\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})/);
  if (m && MONTHS[m[1].toLowerCase()]) {
    return parseDate(`${m[3]}-${MONTHS[m[1].toLowerCase()]}-${m[2]}`) || '';
  }
  m = t.match(/(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]+)\.?,?\s+(\d{4})/);
  if (m && MONTHS[m[2].toLowerCase()]) {
    return parseDate(`${m[3]}-${MONTHS[m[2].toLowerCase()]}-${m[1]}`) || '';
  }
  return parseDate(t) || '';
}

const NB_LABELS = 'Site|Studio|Cast|Released|Categories|Posted|Director|Duration';
function trimAtNextLabel(v) {
  return String(v ?? '').split(new RegExp(`\\b(?:${NB_LABELS})\\s*:`, 'i'))[0].trim();
}

function labelValue(lines, labels) {
  const re = new RegExp(`^(?:${labels})\\s*:\\s*(.*)$`, 'i');
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(re);
    if (!m) continue;
    if (m[1].trim()) return trimAtNextLabel(m[1]);
    const next = lines[i + 1] || '';
    if (next && !new RegExp(`^(?:${NB_LABELS})\\s*:`, 'i').test(next)) return trimAtNextLabel(next);
    return '';
  }
  // Inline fallback: '... Site: Evil Angel Cast: ...' on one line.
  const m = lines.join('\n').match(new RegExp(`(?:^|\\s)(?:${labels})\\s*:\\s*([^\\n]+)`, 'i'));
  return m ? trimAtNextLabel(m[1]) : '';
}

const splitStars = (s) => String(s ?? '')
  .split(/\s*,\s*|\s+&\s+/)
  .map((x) => stripUpdatedMarker(x.trim().replace(/\.$/, ''))).filter(Boolean);

// Under-cover line: 'Star A, Star B & Star C - Title'. When the Cast line
// is known, the left side must contain at least one cast name (rejects
// nav/related-post lines); star order = this line's order (rule 9).
function findUnderCoverLine(lines, castStars) {
  let best = null;
  for (const rawLine of lines) {
    if (new RegExp(`^(?:${NB_LABELS}|Title|URL Source|Markdown Content)\\s*:`, 'i').test(rawLine)) continue;
    const line = stripUpdatedMarker(rawLine);
    const m = line.match(/^(.+?)\s+[-–—]\s+(.+)$/);
    if (!m) continue;
    const left = stripUpdatedMarker(m[1].trim());
    const right = stripUpdatedMarker(m[2].trim());
    if (left.length > 220 || right.length < 2 || right.length > 160) continue;
    const matched = castStars.filter((s) => left.toLowerCase().includes(s.toLowerCase())).length;
    const leftStars = splitStars(left);
    const nameShape = leftStars.length >= 1 && leftStars.every((s) =>
      /^[A-Z][A-Za-z'’.-]*( [A-Z0-9][A-Za-z'’.-]*)*$/.test(s) && s.split(' ').length <= 4);
    if (castStars.length ? matched === 0 : !nameShape) continue;
    const score = matched * 10 + (nameShape ? 1 : 0);
    if (!best || score > best.score) {
      best = { score, line: `${left} - ${right}`, stars: leftStars, title: right };
    }
  }
  return best;
}

// Fallback title/studio from og:title / h1 / jina 'Title:' line:
// 'Studio - Stars - Title' or 'Stars - Title' or 'Studio - Title'.
function parseTitleFallback(raw, castStars) {
  const t = stripUpdatedMarker(cleanLine(raw)
    .replace(/\s*[-|]\s*(naughty\s*blog.*|nablog.*)$/i, '').trim());
  if (!t) return { studio: '', title: '' };
  const parts = t.split(/\s+[-–—|]\s+/)
    .map((p) => stripUpdatedMarker(p.trim())).filter(Boolean);
  const hasStar = (p) => castStars.some((s) => p.toLowerCase().includes(s.toLowerCase()));
  if (parts.length >= 3) {
    return { studio: parts[0], title: parts.slice(2).join(' - ') };
  }
  if (parts.length === 2) {
    return hasStar(parts[0])
      ? { studio: '', title: parts[1] }
      : { studio: parts[0], title: parts[1] };
  }
  return { studio: '', title: hasStar(t) ? '' : t };
}

export function computeMissing(meta, { underCover = true } = {}) {
  const missing = [];
  if (!meta?.studio) missing.push('studio');
  if (!meta?.title) missing.push('title');
  if (!meta?.stars?.length) missing.push('stars');
  if (!meta?.date) missing.push('date');
  if (!meta?.coverUrl && !meta?.coverFileId) missing.push('coverUrl');
  if (underCover && !meta?.underCoverLine) missing.push('underCoverLine');
  return missing;
}

export function filmFilename(stars, title, underCoverLine) {
  let line = stripUpdatedMarker(String(underCoverLine ?? '').trim());
  // A marker can also sit between stars and title in a stored line.
  line = line.replace(/\s+[-–—]\s+(?:\[\s*)?UPDATED\b[\s\]\)]*\s*(?:[-–—:|]\s*)?/i, ' - ');
  if (!line) {
    const names = (stars || [])
      .map((s) => stripUpdatedMarker(String(s).trim())).filter(Boolean);
    const starPart = names.length > 1
      ? `${names.slice(0, -1).join(', ')} & ${names.at(-1)}`
      : (names[0] || '');
    line = [starPart, stripUpdatedMarker(String(title ?? '').trim())]
      .filter(Boolean).join(' - ');
  }
  if (!line) return '';
  const safe = line.replace(/[\\/:*?"<>|]/g, '').replace(/\s+/g, ' ').trim();
  return safe ? `@Janfadaxxx ${safe}.mp4` : '';
}

// Pure parser: NaughtyBlog page HTML or r.jina.ai markdown -> film meta.
export function parseNaughtyBlogPage(input, url = '') {
  const raw = String(input ?? '');
  const isHtml = /<\s*(html|body|article|div|p|img|meta|h1|title)\b/i.test(raw);
  const lines = isHtml ? htmlToLines(raw) : markdownToLines(raw);

  const siteRaw = labelValue(lines, 'Site|Studio');
  const siteNames = siteRaw.split(',')
    .map((s) => stripUpdatedMarker(s.trim())).filter(Boolean);
  let studio = '';
  let series = '';
  if (siteNames.length === 1) studio = joinSiteName(siteNames[0]);
  else if (siteNames.length >= 2) {
    series = joinSiteName(siteNames[0]);   // first = sub-series
    studio = joinSiteName(siteNames[1]);   // second = main studio
  }

  const castStars = splitStars(labelValue(lines, 'Cast'));
  const date = parseReleasedDate(labelValue(lines, 'Released'));
  // Categories: deliberately ignored (rule 6).

  const under = findUnderCoverLine(lines, castStars);
  const titleRaw = isHtml
    ? (metaTag(raw, 'property', 'og:title')
      || cleanLine(raw.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)?.[1]?.replace(/<[^>]+>/g, ' ') || '')
      || cleanLine(raw.match(/<title[^>]*>([^<]+)<\/title>/i)?.[1] || ''))
    : (lines.find((l) => /^Title\s*:/i.test(l))?.replace(/^Title\s*:\s*/i, '') || '');
  const fallback = parseTitleFallback(titleRaw, castStars);

  const title = stripUpdatedMarker(under?.title || fallback.title || '');
  if (!studio && fallback.studio) {
    studio = joinSiteName(stripUpdatedMarker(fallback.studio));
  }
  const stars = under?.stars?.length ? under.stars : castStars;
  const underCoverLine = under?.line || '';
  const coverCtx = { underCoverLine, slug: slugFromNbUrl(url) };
  const { coverUrl, coverDiag, coverPixhostUrl } = isHtml
    ? coverFromHtml(raw, url, coverCtx) : coverFromMarkdown(raw, url, coverCtx);
  const meta = {
    studio, series, title, stars, date, coverUrl, coverDiag, coverPixhostUrl: coverPixhostUrl || '', underCoverLine,
    filename: filmFilename(stars, title, underCoverLine),
    missing: [],
  };
  meta.missing = computeMissing(meta);
  return meta;
}

const metaScore = (meta) => ['studio', 'title', 'date', 'coverUrl']
  .filter((k) => meta?.[k]).length + (meta?.stars?.length ? 1 : 0);

// ---- Runner extraction (only route; Carter removed the direct one) ----
// Evidence: NaughtyBlog sits behind a Cloudflare challenge (403
// 'Just a moment...' for datacenter IPs incl. the Worker edge on all
// domain variants; .me redirects to www.st) and r.jina.ai rate-limits
// the shared Workers egress IP (429). The GitHub runner route got the
// metadata right live (Carter, 2026-12-19: «مسیر دوم اطلاعات رو درست
// گرفت») and he asked to remove the direct Worker route entirely
// («مسیر مستقیم رو کلا بگیر حذف کن»). So extraction always dispatches
// nb_extract: the runner fetches the page (curl_cffi direct, then
// r.jina.ai direct from the runner IP) and posts the raw text back to
// /runner/done; parsing stays here, single source.
const nbJobKey = (filmKey) => `nbjob:${filmKey}`;
const NB_JOB_FRESH_MS = 10 * 60 * 1000;

async function loadNbJob(env, filmKey) {
  if (!filmKey) return null;
  try {
    const raw = await storageFor(env).get(nbJobKey(filmKey));
    return raw ? JSON.parse(raw) : null;
  } catch { return null; }
}

async function saveNbJob(env, job) {
  job.updatedAt = Date.now();
  await storageFor(env).put(nbJobKey(job.filmKey), JSON.stringify(job),
    { expirationTtl: 24 * 3600 });
}

function nbRunnerBase(env, origin) {
  if (env.WORKER_URL) return env.WORKER_URL;
  return origin && !origin.includes('://internal') ? origin : '';
}

async function ensureNbExtractJob(env, origin, { filmKey, nbUrl, userId, chatId, purpose, draftJobId, existingJob = undefined }) {
  const existing = existingJob !== undefined ? existingJob : await loadNbJob(env, filmKey);
  if (existing?.status === 'pending'
    && Date.now() - (existing.createdAt || 0) < NB_JOB_FRESH_MS) {
    if (userId) { existing.userId = String(userId); existing.chatId = String(chatId || existing.chatId || ''); existing.purpose = purpose || existing.purpose; }
    if (draftJobId) existing.draftJobId = draftJobId;
    await saveNbJob(env, existing);
    return { job: existing, dispatched: true, deduped: true };
  }
  const job = {
    filmKey, jobId: Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
    nbUrl, userId: userId ? String(userId) : '', chatId: chatId ? String(chatId) : '',
    purpose: purpose || '', status: 'pending', diag: [], attempt: 1,
    draftJobId: draftJobId || null,
    createdAt: Date.now(), updatedAt: Date.now(), dispatchedAt: Date.now(),
  };
  // One KV save, then dispatch immediately (was two saves first).
  await saveNbJob(env, job);
  const res = await dispatchCoverMaker(env, nbRunnerBase(env, origin), {
    kind: 'nb_extract', job_id: job.jobId, film_key: filmKey,
    nb_url: nbUrl, user_id: job.userId, chat_id: job.chatId,
    dispatched_at: job.dispatchedAt,
  });
  if (!res.ok) {
    job.status = 'failed';
    job.diag = [...job.diag, `رانر شروع نشد: ${res.error}`];
    await saveNbJob(env, job);
    return { job, dispatched: false, error: res.error };
  }
  return { job, dispatched: true };
}

// Shared extraction: cached meta -> pending runner job -> recent
// failure (no hammering) -> dispatch runner nb_extract immediately.
// No Worker direct fetch, no Worker r.jina.ai attempt.
// Returns { status: 'ok'|'pending'|'failed', filmKey, rec?, job?, diag }.
// Diag lines are runner routes only (legacy direct-route lines from
// pre-removal jobs are filtered out).
const runnerDiagOnly = (diag) => (Array.isArray(diag) ? diag : [])
  .filter((x) => String(x).startsWith('رانر'));
async function extractMeta(env, origin, nbUrl, opts = {}) {
  const filmKey = await filmKeyFromNbUrl(nbUrl);
  const [rec, job] = await Promise.all([
    loadMetaRec(env, filmKey), loadNbJob(env, filmKey),
  ]);
  // Explicit retry re-reads the page (e.g. wrong cover rescue); the
  // cache only serves non-retry calls. Carter's edits still win.
  // Edited cache serves polls, but an explicit retry (manual/captcha)
  // with fields still missing must re-read the page; edits are merged
  // back empty-only on landing, never overwritten.
  if (rec?.meta && ((rec.edited && !opts.retry)
    || metaScore(rec.meta) >= 4 && !opts.retry
    || (rec.edited && metaScore(rec.meta) >= 4))) {
    return { status: 'ok', filmKey, rec, deduped: true, diag: ['اطلاعات از حافظه‌ی استخراج قبلی'] };
  }
  if (job?.status === 'pending' && Date.now() - (job.createdAt || 0) < NB_JOB_FRESH_MS) {
    if (opts.userId || opts.draftJobId) {
      if (opts.userId) {
        job.userId = String(opts.userId);
        job.chatId = String(opts.chatId || job.chatId || '');
        job.purpose = opts.purpose || job.purpose;
      }
      if (opts.draftJobId) job.draftJobId = opts.draftJobId;
      await saveNbJob(env, job);
    }
    return { status: 'pending', filmKey, job, diag: runnerDiagOnly(job.diag) };
  }
  if (job?.status === 'failed' && !opts.retry
    && Date.now() - (job.updatedAt || 0) < NB_JOB_FRESH_MS) {
    return { status: 'failed', filmKey, job, diag: runnerDiagOnly(job.diag) };
  }
  const ensured = await ensureNbExtractJob(env, origin, {
    filmKey, nbUrl, userId: opts.userId, chatId: opts.chatId,
    purpose: opts.purpose, draftJobId: opts.draftJobId, existingJob: job,
  });
  if (ensured.dispatched) {
    return { status: 'pending', filmKey, job: ensured.job, diag: [] };
  }
  return { status: 'failed', filmKey, job: ensured.job, diag: runnerDiagOnly(ensured.job.diag) };
}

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

// ---- in-place UI (Carter 2026-12-20: «حالت انیمیشنی») ----
// Every callback-driven screen edits the tapped message instead of
// sending a new one, so ticks/toggles/navigation animate in place.
// ui = { chatId, messageId, isPhoto } from the callback message.
// Telegram cannot turn a photo message into a text message: a short
// screen becomes the photo caption; a long one deletes the photo
// message and sends text (net one message, never spam). Identical
// edits («message is not modified») are swallowed. Any other edit
// failure falls back to exactly one fresh message.
export const uiOf = (cq) => (cq?.message?.message_id ? {
  chatId: cq.message.chat?.id,
  messageId: cq.message.message_id,
  isPhoto: !!cq.message.photo,
} : null);
const notModified = (e) => /not modified/i.test(e?.message || '');
async function showText(env, chatId, text, keyboard, ui = null) {
  if (ui?.messageId && String(ui.chatId ?? chatId) === String(chatId)) {
    try {
      if (ui.isPhoto) {
        if (captionVisibleLength(text) <= CAPTION_LIMIT) {
          await tg(env, 'editMessageCaption', {
            chat_id: chatId, message_id: ui.messageId, caption: text,
            parse_mode: 'HTML',
            ...(keyboard ? { reply_markup: keyboard } : {}),
          });
          return { message_id: ui.messageId, edited: true };
        }
        await tg(env, 'deleteMessage',
          { chat_id: chatId, message_id: ui.messageId }).catch(() => {});
      } else {
        await tg(env, 'editMessageText', {
          chat_id: chatId, message_id: ui.messageId, text,
          parse_mode: 'HTML',
          ...(keyboard ? { reply_markup: keyboard } : {}),
        });
        return { message_id: ui.messageId, edited: true };
      }
    } catch (e) {
      if (notModified(e)) return { message_id: ui.messageId, edited: true };
      if (ui.isPhoto) {
        await tg(env, 'deleteMessage',
          { chat_id: chatId, message_id: ui.messageId }).catch(() => {});
      }
    }
  }
  return send(env, chatId, text, keyboard);
}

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
  const raw = await storageFor(env).get(sessKey(userId));
  return raw ? JSON.parse(raw) : null;
}
const sessionWriteCache = new Map();
async function saveSession(env, userId, sess) {
  const raw = JSON.stringify(sess);
  if (sessionWriteCache.get(String(userId))?.kv === storageFor(env) && sessionWriteCache.get(String(userId))?.raw === raw) return;
  await storageFor(env).put(sessKey(userId), raw, { expirationTtl: SESSION_TTL });
  sessionWriteCache.set(String(userId), { kv: storageFor(env), raw });
}
async function clearSession(env, userId) {
  sessionWriteCache.delete(String(userId));
  await storageFor(env).delete(sessKey(userId));
}

function admins(env) {
  return String(env.ADMIN_IDS || '').split(',').map((s) => s.trim()).filter(Boolean);
}

function freshData() {
  return {
    coverFileId: '', coverUrl: '', coverPixhostUrl: '', spoiler: false, watermark: true,
    wmPos: 'tl', newRelease: true,
    studio: '', series: '', title: '', date: '', stars: [],
    qualityMode: '', screenshots: '', teaser: '', downloads: [], note: '', fileSize: 0, duration: 0,
  };
}

export const watermarkOn = (data = {}) => data.watermark !== false;
export const originalCoverPhoto = (data = {}) =>
  data.coverFileId || data.coverUrl || '';

// Processed-cover identity: one exact cover source + watermark corner.
// Watermark processing starts as soon as a cover enters the queue /
// preview (never at publish time) and the result lives on the draft.
// No Full HD upscale: source dimensions/quality are preserved.
export function coverSourceKey(data = {}) {
  if (!data.coverFileId && !data.coverUrl) return '';
  return [
    data.coverFileId || '', data.coverUrl || '',
    data.coverFileId ? '' : (data.coverPixhostUrl || ''),
    WM_POSITIONS.includes(data.wmPos) ? data.wmPos : 'tl',
  ].join('|');
}

export function storedCoverPhotoId(draft, data = {}) {
  if (!draft || !watermarkOn(data)) return '';
  const key = coverSourceKey(data);
  if (!key) return '';
  if (draft.coverPhotoId && draft.coverPhotoKey === key) return draft.coverPhotoId;
  const pd = draft.publishData;
  if (pd?.photoId && watermarkOn(pd.data || {})
    && coverSourceKey(pd.data || {}) === key) return pd.photoId;
  return '';
}

// Selected cover right now: watermark OFF -> original instantly;
// watermark ON -> processed photo when ready, otherwise the original
// for preview display only (publish/schedule gate on readiness and
// always offer the instant watermark-off escape).
export function instantCoverPhoto(data = {}, draft = null) {
  if (!watermarkOn(data)) return originalCoverPhoto(data);
  return storedCoverPhotoId(draft, data) || originalCoverPhoto(data);
}

export function watermarkReady(data = {}, draft = null, sess = null) {
  if (!originalCoverPhoto(data) || !watermarkOn(data)) return true;
  if (storedCoverPhotoId(draft, data)) return true;
  return !!(sess?.watermarkPhotoId
    && sess.watermarkCoverKey === coverSourceKey(data));
}

export function selectedCoverPhoto(data = {}, draft = null, sess = null) {
  if (!watermarkOn(data)) return originalCoverPhoto(data);
  if (sess?.watermarkPhotoId
    && sess.watermarkCoverKey === coverSourceKey(data)) {
    return sess.watermarkPhotoId;
  }
  return storedCoverPhotoId(draft, data);
}

// Carter live bug 2026-12-20 (Abby Love): watermark runner stored
// publishData with EMPTY links while the film waited for its magnet;
// when the 4 links merged into draft.links, the stale publishData
// snapshot hid them and «ثبت» fell into the old two-stage text. The
// draft record's links are authoritative: always overlay them.
export function hydrateDataLinks(data, draft) {
  const links = draft?.links || {};
  const out = { ...freshData(), ...(data || {}) };
  if (sanitizeFileSize(draft?.fileSize)) out.fileSize = sanitizeFileSize(draft.fileSize);
  if (sanitizeDuration(draft?.duration)) out.duration = sanitizeDuration(draft.duration);
  if (links.screenshot) out.screenshots = links.screenshot;
  if (links.teaser) out.teaser = links.teaser;
  if (links.video || links.direct) {
    const d0 = (out.downloads || [])[0] || {};
    out.qualityMode = out.qualityMode || 'single';
    out.downloads = [{
      label: d0.label || draft?.label || '',
      ...(sanitizeFileSize(d0.fileSize) ? { fileSize: sanitizeFileSize(d0.fileSize) } : {}),
      fileUrl: links.video || d0.fileUrl || d0.url || '',
      directUrl: links.direct || d0.directUrl || '',
    }, ...(out.downloads || []).slice(1)];
  }
  return out;
}
function draftDataSnapshot(draft) {
  const cleanData = (data) => {
    const out = hydrateDataLinks(data, draft);
    out.studio = stripUpdatedMarker(out.studio || '');
    out.series = stripUpdatedMarker(out.series || '');
    out.title = stripUpdatedMarker(out.title || '');
    out.stars = (out.stars || [])
      .map((s) => stripUpdatedMarker(String(s).trim())).filter(Boolean);
    return out;
  };
  if (draft?.pendingPublish?.data) return cleanData(draft.pendingPublish.data);
  if (draft?.publishData?.data) return cleanData(draft.publishData.data);
  const meta = cleanMetaFields(draft?.meta || {});
  return {
    ...freshData(),
    studio: meta.studio || '', series: meta.series || '',
    title: meta.title || draft?.title || '', stars: meta.stars || [],
    date: meta.date || '', coverUrl: meta.coverUrl || '',
    coverPixhostUrl: meta.coverPixhostUrl || '',
    coverFileId: meta.coverFileId || '', newRelease: meta.newRelease !== false,
    layout:meta.layout,
    note: meta.note || '', spoiler: !!meta.spoiler,
    watermark: meta.watermark !== false, wmPos: meta.wmPos || 'tl',
    screenshots: draft?.links?.screenshot || '', teaser: draft?.links?.teaser || '',
    fileSize: sanitizeFileSize(draft?.fileSize),
    duration: sanitizeDuration(draft?.duration),
    qualityMode: 'single',
    downloads: [{
      label: draft?.label || '', fileUrl: draft?.links?.video || '',
      directUrl: draft?.links?.direct || '',
    }],
  };
}

const coverRetryKeyboard = (draftJobId) => ({ inline_keyboard: [
  [btn('🖼 تعویض کاور', `cover_replace:${draftJobId}`, 'primary'),
   btn('🗓 صف انتشار', 'queue_list')],
]});

// ---------------------------------------------------------------- dispatch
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

// ------------------------------------------------------- cover watermark
// Default ON, native source dimensions (no upscale). Processing starts
// when the cover enters the queue/preview, never at publish time, and
// the result is stored on the draft (or manual session). Every wait /
// error state carries the instant «خاموش کردن واترمارک و ادامه» exit.
const WM_STALE_MS = 10 * 60 * 1000;
const WM_MAX_ATTEMPTS = 3;

export function watermarkWaitKeyboard(draftJobId = '') {
  return { inline_keyboard: [
    [btn('💧 خاموش کردن واترمارک و ادامه',
      draftJobId ? `wm_off_draft:${draftJobId}` : 'wm_off_continue', 'success')],
    [btn('🔁 تلاش دوباره واترمارک',
      draftJobId ? `wm_retry_draft:${draftJobId}` : 'wm_retry', 'primary')],
    ...(draftJobId
      ? [[btn('🖼 تعویض کاور', `cover_replace:${draftJobId}`),
          btn('🗓 صف انتشار', 'queue_list')]]
      : [[btn('↩️ برگشت به پیش‌نمایش', 'edit_back')]]),
  ] };
}

async function sendWatermarkWait(env, chatId, draftJobId = '', opts = {}) {
  const actionText = opts.action === 'schedule'
    ? 'زمان‌بندی' : opts.action === 'now' ? 'انتشار فوری' : 'ادامه';
  const head = opts.error
    ? '❌ <b>واترمارک کاور ارور داد</b>'
    : '⏳ <b>واترمارک کاور در حال پردازشه</b>';
  return showText(env, chatId,
    `${head}\n` +
    (opts.error ? `🔍 خطا: <code>${escapeHtml(String(opts.error).slice(0, 300))}</code>\n` : '') +
    (opts.pending
      ? `✅ انتخابت ثبت شد: ${actionText}؛ به محض آماده شدن واترمارک خودش انجام می‌شه.\n`
      : '') +
    'اگه نمی‌خوای صبر کنی، واترمارک رو خاموش کن تا با کاور اصلی آنی ادامه بدیم 👇',
    watermarkWaitKeyboard(draftJobId), opts.ui || null);
}

async function dispatchWatermark(env, origin, { draftJobId, userId, chatId, data, jobId }) {
  return dispatchCoverMaker(env, origin || env.WORKER_URL || '', {
    kind: 'cover', mode: 'store_only',
    user_id: String(userId || admins(env)[0] || ''),
    chat_id: String(chatId || userId || admins(env)[0] || ''),
    cover_job: `${draftJobId || 'manual'}.${jobId}`,
    cover_file_id: data.coverFileId || '',
    cover_url: data.coverUrl || '',
    cover_pixhost_url: data.coverFileId ? ''
      : (data.coverPixhostUrl || pixhostShowUrl(data.coverUrl || '')),
    wm_pos: WM_POSITIONS.includes(data.wmPos) ? data.wmPos : 'tl',
  });
}

async function ensureDraftWatermark(env, origin, draft, opts = {}) {
  if (!draft || draft.status === 'published') return { status: 'none' };
  const data = opts.data || draftDataSnapshot(draft);
  if (!originalCoverPhoto(data)) return { status: 'none' };
  if (!watermarkOn(data)) return { status: 'off' };
  if (storedCoverPhotoId(draft, data)) return { status: 'ready' };
  const key = coverSourceKey(data);
  const proc = draft.coverProcessing || {};
  const same = proc.coverKey === key;
  const now = Date.now();
  if (same && proc.status === 'processing' && !opts.force
    && now - (proc.lastDispatchAt || proc.startedAt || 0) < WM_STALE_MS) {
    return { status: 'processing', processing: proc };
  }
  if (same && proc.status === 'failed' && !opts.force) {
    return { status: 'failed', error: proc.error || 'پردازش واترمارک ناموفق بود' };
  }
  const attempts = same ? (proc.attempts || 0) : 0;
  if (attempts >= WM_MAX_ATTEMPTS && !opts.force) {
    return { status: 'failed', error: proc.error || 'پردازش واترمارک چند بار ناموفق بود' };
  }
  const jobId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  draft.coverProcessing = {
    id: jobId, status: 'processing', coverKey: key,
    startedAt: now, lastDispatchAt: now, attempts: attempts + 1,
    error: '', notifiedAt: null,
  };
  await saveDraft(env, draft);
  const res = await dispatchWatermark(env, origin, {
    draftJobId: draft.jobId,
    userId: opts.userId || draft.claimedBy || admins(env)[0],
    chatId: opts.chatId || opts.userId || draft.claimedBy || admins(env)[0],
    data, jobId,
  });
  if (!res.ok) {
    draft.coverProcessing = {
      ...draft.coverProcessing, status: 'failed', error: res.error,
    };
    await saveDraft(env, draft).catch(() => {});
    if (opts.notify) {
      await sendWatermarkWait(env,
        opts.chatId || opts.userId || admins(env)[0], draft.jobId,
        { error: res.error, pending: !!draft.pendingPublish,
          action: draft.pendingPublish?.action }).catch(() => {});
    }
    return { status: 'failed', error: res.error };
  }
  return { status: 'processing', processing: draft.coverProcessing };
}

async function ensureSessionWatermark(env, origin, userId, sess, opts = {}) {
  const data = sess?.data || {};
  if (!originalCoverPhoto(data)) return { status: 'none' };
  if (!watermarkOn(data)) return { status: 'off' };
  if (sess.draftJobId) {
    const draft = await loadDraft(env, sess.draftJobId).catch(() => null);
    if (draft) {
      const out = await ensureDraftWatermark(env, origin, draft,
        { ...opts, data, userId, chatId: sess.chatId });
      const stored = storedCoverPhotoId(draft, data);
      if (stored) {
        sess.watermarkPhotoId = stored;
        sess.watermarkCoverKey = coverSourceKey(data);
      }
      return out;
    }
  }
  if (watermarkReady(data, null, sess)) return { status: 'ready' };
  const key = coverSourceKey(data);
  const proc = sess.coverProcessing || {};
  const same = proc.coverKey === key;
  const now = Date.now();
  if (same && proc.status === 'processing' && !opts.force
    && now - (proc.lastDispatchAt || proc.startedAt || 0) < WM_STALE_MS) {
    return { status: 'processing', processing: proc };
  }
  if (same && proc.status === 'failed' && !opts.force) {
    return { status: 'failed', error: proc.error || 'پردازش واترمارک ناموفق بود' };
  }
  const attempts = same ? (proc.attempts || 0) : 0;
  if (attempts >= WM_MAX_ATTEMPTS && !opts.force) {
    return { status: 'failed', error: proc.error || 'پردازش واترمارک چند بار ناموفق بود' };
  }
  const jobId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  sess.coverProcessing = {
    id: jobId, status: 'processing', coverKey: key,
    startedAt: now, lastDispatchAt: now, attempts: attempts + 1,
    error: '', notifiedAt: null,
  };
  sess.coverJobId = jobId;
  await saveSession(env, userId, sess);
  const res = await dispatchWatermark(env, origin, {
    draftJobId: '', userId, chatId: sess.chatId, data, jobId,
  });
  if (!res.ok) {
    sess.coverProcessing = { ...sess.coverProcessing, status: 'failed', error: res.error };
    await saveSession(env, userId, sess).catch(() => {});
    if (opts.notify) {
      await sendWatermarkWait(env, sess.chatId, '',
        { error: res.error, pending: !!sess.pendingPublish,
          action: sess.pendingPublish }).catch(() => {});
    }
    return { status: 'failed', error: res.error };
  }
  return { status: 'processing', processing: sess.coverProcessing };
}

const coverJobKey = (id) => `coverjob:${id}`;
async function startCoverMaker(env, origin, userId, chatId, url, ui = null) {
  const parsed = parseNaughtySlug(url);
  if (!parsed) {
    return showText(env, chatId,
      '⚠️ این لینک ناتی‌بلاگ نیست. لینک پست فیلم رو از naughtyblog.st یا naughtyblog.me بفرست.\nمثلاً:\n<code>https://www.naughtyblog.st/fake-college-katy-rose-daruma-rai/</code>',
      cancelKeyboard(), ui);
  }
  const jobId = Date.now().toString(36);
  const job = { id: jobId, url, ...parsed, userId: String(userId), chatId: String(chatId), createdAt: Date.now() };
  await storageFor(env).put(coverJobKey(jobId), JSON.stringify(job), { expirationTtl: 7 * 24 * 3600 });
  const sess = { step: 'cover_making', chatId, data: freshData(), coverJobId: jobId };
  await saveSession(env, userId, sess);
  const res = await dispatchCoverMaker(env, origin, {
    kind: 'cover_maker', job_id: jobId, user_id: String(userId), chat_id: String(chatId),
    url, slug: parsed.slug, studio_slug: parsed.studioSlug, studio: parsed.studio, rest: parsed.rest,
  });
  if (!res.ok) {
    return showText(env, chatId,
      `❌ پیدا کردن آلبوم شروع نشد.\n🔍 خطا: <code>${escapeHtml(res.error)}</code>`, await panelKeyboardFor(env), ui);
  }
  return showText(env, chatId,
    `🔎 <b>پیدا کردن آلبوم عکس</b> شروع شد\n🏢 استودیو (از لینک): <code>${escapeHtml(parsed.studio || 'نامشخص')}</code>\n🎬 <code>${escapeHtml(parsed.restText)}</code>\n\nدارم توی ۶ منبع عکس دنبال آلبوم فیلم می‌گردم:\n${COVER_SITES.map((x) => '• <code>' + x + '</code>').join('\n')}\n\nچند لحظه صبر کن؛ لینک آلبوم هر سایت رو می‌فرستم 👀`,
    cancelKeyboard(), ui);
}

// Watch list: albums not published yet; per-minute cron re-dispatches due
// watches (every 6h), runner DMs album links + reports found -> watch removed.
const WATCH_KEY = 'cover:watch';
const WATCH_INTERVAL = 6 * 3600 * 1000;
async function loadWatches(env) {
  const raw = await storageFor(env).get(WATCH_KEY);
  return raw ? JSON.parse(raw) : [];
}
async function saveWatches(env, list) {
  await storageFor(env).put(WATCH_KEY, JSON.stringify(list));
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
      ...(w.film?{film:w.film,queue_id:w.queueId}:{}),
    }).catch((e) => console.error(`cover watch dispatch: ${e.message}`));
  }
  if (changed) await saveWatches(env, list);
}

async function startProcessing(env, origin, userId, sess, ui = null) {
  sess.caption = buildCaption(sess.data);
  const hasCover = !!(sess.data.coverFileId || sess.data.coverUrl);
  const limit = hasCover ? CAPTION_LIMIT : TEXT_LIMIT;
  const len = captionVisibleLength(sess.caption);
  if (len > limit) {
    sess.step = 'note';
    await saveSession(env, userId, sess);
    await showText(env, sess.chatId,
      `⚠️ کپشن ${len} کاراکتر شده و سقف ${hasCover ? 'کپشن عکس' : 'پیام'} تلگرام ${limit} کاراکتره.\nپی‌نوشت کوتاه‌تری بفرست یا بدون پی‌نوشت ادامه بده.`,
      { inline_keyboard: [[btn('⏭ بدون پی‌نوشت', 'skip_note', 'primary')], cancelRow()] }, ui);
    return;
  }
  sess.step = 'preview';
  sess.previewPending = false;
  if (!hasCover) {
    sess.previewFileId = '';
    sess.previewIsPhoto = false;
    const msg = await showText(env, sess.chatId,
      `👀 <b>پیش‌نمایش پست</b>\n\n${sess.caption}`,
      previewKeyboard({ backToQueue: !!sess.fromQueue, data: sess.data, manualQueue: !sess.draftJobId }), ui);
    sess.previewMsgId = msg?.message_id || null;
    await saveSession(env, userId, sess);
    return msg;
  }
  await ensureSessionWatermark(env, origin, userId, sess).catch(() => null);
  const photo = selectedCoverPhoto(sess.data, null, sess)
    || instantCoverPhoto(sess.data);
  const capText = captionVisibleLength(sess.caption) <= 990
    ? `👀 <b>پیش‌نمایش پست</b>\n\n${sess.caption}` : sess.caption;
  const kb = previewKeyboard({ backToQueue: !!sess.fromQueue, data: sess.data, manualQueue: !sess.draftJobId });
  try {
    const targetId = (sess.previewIsPhoto && sess.previewMsgId)
      ? sess.previewMsgId : (ui?.isPhoto ? ui.messageId : null);
    let msg;
    if (targetId) {
      try {
        msg = await tg(env, 'editMessageMedia', {
          chat_id: sess.chatId, message_id: targetId,
          media: { type: 'photo', media: photo, caption: capText,
            parse_mode: 'HTML', has_spoiler: !!sess.data.spoiler },
          reply_markup: kb,
        });
        msg = { ...msg, message_id: targetId };
      } catch (e) {
        if (!notModified(e)) throw e;
        msg = { message_id: targetId };
      }
    } else {
      if (ui?.messageId) {
        await tg(env, 'deleteMessage',
          { chat_id: sess.chatId, message_id: ui.messageId }).catch(() => {});
      }
      msg = await tg(env, 'sendPhoto', {
        chat_id: sess.chatId, photo, caption: capText,
        parse_mode: 'HTML', ...(sess.data.spoiler ? { has_spoiler: true } : {}),
        reply_markup: kb,
      });
    }
    sess.previewMsgId = msg?.message_id || null;
    sess.previewFileId = msg?.photo?.at(-1)?.file_id || photo;
    sess.previewCoverKey = coverSourceKey(sess.data);
    sess.previewWatermark = watermarkOn(sess.data)
      && photo === selectedCoverPhoto(sess.data, null, sess);
    sess.previewIsPhoto = true;
  } catch (e) {
    sess.previewFileId = '';
    sess.previewIsPhoto = false;
    const msg = await showText(env, sess.chatId,
      `⚠️ عکس کاور ارسال نشد؛ پیش‌نمایش متنیه.\n🔍 <code>${escapeHtml(e.message)}</code>\n\n👀 <b>پیش‌نمایش پست</b>\n\n${sess.caption}`,
      previewKeyboard({ backToQueue: !!sess.fromQueue, data: sess.data, manualQueue: !sess.draftJobId }),
      sess.previewMsgId ? { chatId: sess.chatId, messageId: sess.previewMsgId, isPhoto: true } : ui);
    sess.previewMsgId = msg?.message_id || null;
  }
  await saveSession(env, userId, sess);
}

// ---------------------------------------------------------------- flow
const HELP =
  'ℹ️ <b>راهنمای ربات پست‌ساز جانفدا</b>\n\n' +
  '➕ «ساخت پست جدید» رو بزن و مرحله‌به‌مرحله جلو برو:\n' +
  '🖼 کاور ← 🙈 سانسور اسپویلری (اختیاری) ← 🔥 فیلم جدید؟ ← 🏢 شرکت ← 📂 زیرمجموعه ← 🎬 عنوان ← 📅 تاریخ ← ⭐ بازیگرها ← 🎞 تک‌کیفیت/چندکیفیت ← 🔗 لینک‌ها (فایل تلگرام + مستقیم) ← 📌 پی‌نوشت\n\n' +
  '⏭ هر مرحله دکمه «رد کن» داره؛ کاور رو رد کنی پست متنی می‌شه.\n' +
  '👀 آخرش پیش‌نمایش پست رو می‌بینی و با دکمه 📢 انتشار، مستقیم توی کانال منتشر می‌شه.\n' +
  '❌ هر لحظه با دکمه لغو می‌تونی ساخت پست رو متوقف کنی.\n\n' +
  '🤖 اتوماسیون جانفدا: لینک ناتی‌بلاگ + مگنت تورنت رو با هم توی یه پیام به ربات دانلودر بده؛ دانلود که تموم شد و لینک‌ها ساخته شدن، پیش‌نمایش کامل با کاور و اطلاعات و هر چهار لینک خودش اینجا میاد و فقط ویرایش/سانسور و «✅ ثبت» می‌مونه.\n' +
  '🧲 «صف انتظار مگنت»: فیلم‌هایی که مغز پیدا کرده و مگنت ندارن اونجان؛ مگنت رو از همون‌جا بده، دانلود که تموم شد فیلم خودش میاد توی «صف انتشار». به‌دردنخورها رو هم می‌تونی تیک بزنی و یکجا حذف کنی.\n' +
  '🗓 «صف انتشار»: فیلم‌های آماده‌ی تأیید، زمان‌بندی‌شده و منتظر اطلاعات اونجان؛ از اونجا بازشون کن، ویرایش کن و با «✅ ثبت» یا همین حالا منتشر کن یا بذار تو صف زمان‌بندی (پیش‌فرض هر ۱ ساعت). تنظیمات فاصله/ساعت شروع/توقف صف هم توی خود صفه.\n' +
  '🧠 «مغز خودکار»: هر ۱ ساعت ناتی‌بلاگ رو برای شرکت‌های لیستت چک می‌کنه و فیلم جدید رو توی «صف انتظار مگنت» می‌نشونه و بهت خبر می‌ده؛ از اون صف بازش کن، «🧲 دادن مگنت» رو بزن و مگنت رو همین‌جا بفرست. روشن/خاموش، سقف منتظر مگنت و کم/زیاد کردن شرکت و زیرمجموعه توی خود مغزه.\n' +
  '🔎 «پیدا کردن آلبوم عکس» (/cover): لینک ناتی‌بلاگ فیلم رو بفرست؛ ربات توی ۶ منبع عکس دنبال آلبومش می‌گرده و لینک صفحه آلبوم رو می‌فرسته تا خودت دانلود کنی.\n' +
  '💾 «بکاپ گرفتن»: فایل بکاپ همه پست‌های ذخیره‌شده کانال اصلی رو همون لحظه برات می‌فرسته.\n' +
  '♻️ «بازیابی کانال»: اگه کانال اصلی مسدود شد، همه پست‌ها به همون ترتیب میرن توی کانال جدید.\n' +
  '🗑 حذف از صف انتشار: توی پیش‌نمایش هر فیلم صف دکمه «حذف از صف انتشار» هست و توی خود صف هم «انتخاب و حذف چندتایی»؛ حذف‌شده‌ها رو مغز دوباره نمیاره.\n' +
  '✏️ «ویرایش پست کانال»: لینک پست منتشرشده رو بفرست، توی پیش‌نمایش ویرایشش کن و با «اعمال ویرایش» همون پست سر جاش عوض می‌شه (پست جدید ساخته نمی‌شه).';


// Telegram blue menu button (next to emoji) command list. Carter 2026-12-19:
// /cover MUST be in this menu. Bump COMMANDS_VERSION whenever list changes;
// ensureCommands() refreshes automatically on any admin interaction.
export const COMMANDS = [
  { command: 'start', description: '➕ پنل ساخت پست' },
  { command: 'cover', description: '🔎 پیدا کردن آلبوم عکس /cover' },
  { command: 'queue', description: '🗓 صف انتشار' },
  { command: 'magnet', description: '🧲 صف انتظار مگنت' },
  { command: 'brain', description: '🧠 مغز خودکار' },
  { command: 'backup', description: '💾 بکاپ کانال' },
  { command: 'notifytest', description: '🔔 تست کانال اعلان بکاپ' },
  { command: 'restore', description: '♻️ بازیابی کانال' },
  { command: 'help', description: 'ℹ️ راهنما' },
  { command: 'cancel', description: '❌ لغو ساخت پست' },
];
export const COMMANDS_VERSION = 'v10-notifytest';
const commandsEnsuredFor = new WeakSet();
export async function ensureCommands(env) {
  if (commandsEnsuredFor.has(storageFor(env))) return false;
  const key = `cmds:${COMMANDS_VERSION}`;
  try {
    if (await storageFor(env).get(key)) { commandsEnsuredFor.add(storageFor(env)); return false; }
    await tg(env, 'setMyCommands', { commands: COMMANDS });
    await tg(env, 'setChatMenuButton', { menu_button: { type: 'commands' } }).catch(() => {});
    await storageFor(env).put(key, '1');
    commandsEnsuredFor.add(storageFor(env));
    return true;
  } catch (e) { console.error(`ensureCommands: ${e.message}`); return false; }
}

async function showPanel(env, chatId, ui = null) {
  const kb = await panelKeyboardFor(env);
  return showText(env, chatId, '😈 <b>ربات پست‌ساز جانفدا</b>\n\nبرای ساخت پست جدید دکمه زیر رو بزن 👇', kb, ui);
}

// MUST return the send result: callback handlers return ask(...) and
// the dispatcher treats a falsy return as "not handled", falling
// through to the default panel (Carter live bug 2026-12-20: tapping
// «دادن مگنت» sent the magnet prompt AND re-sent the start panel).
async function ask(env, sess, text, keyboard, ui = null) {
  return showText(env, sess.chatId, text, keyboard || cancelKeyboard(), ui);
}

// Stage prompts (each with its skip button).
async function goNewRelease(env, userId, sess, ui = null) {
  sess.step = 'new_release';
  await saveSession(env, userId, sess);
  return ask(env, sess,
    '🔥 این فیلم «فیلم جدیده»؟\nاگه روشن باشه خط 🔥 فیلم جدید و تاریخ اول کپشن میاد؛ برای فیلم‌های قدیمی خاموشش کن.',
    newReleaseKeyboard(sess.data.newRelease), ui);
}
async function goStudio(env, userId, sess, ui = null) {
  sess.step = 'studio';
  await saveSession(env, userId, sess);
  return ask(env, sess, '🏢 اسم شرکت سازنده رو بفرست.\nمثلاً: <code>Brazzers</code>', skipKeyboard('skip_studio'), ui);
}
async function goSeries(env, userId, sess, ui = null) {
  sess.step = 'series';
  await saveSession(env, userId, sess);
  return ask(env, sess, '📂 اگه فیلم زیرمجموعه‌ای داره اسمش رو بفرست.\nمثلاً: <code>ZZSeries</code>\nاگه نداره «رد کن» رو بزن.',
    skipKeyboard('skip_series'), ui);
}
async function goTitle(env, userId, sess, ui = null) {
  sess.step = 'title';
  await saveSession(env, userId, sess);
  return ask(env, sess, '🎬 عنوان فیلم رو بفرست.', skipKeyboard('skip_title'), ui);
}
async function goDate(env, userId, sess, ui = null) {
  sess.step = 'date';
  await saveSession(env, userId, sess);
  return ask(env, sess, '📅 تاریخ فیلم رو بفرست.\nهر کدوم از این قالب‌ها قبوله:\n<code>26 12 18</code> یا <code>2026-12-18</code> یا <code>18/12/2026</code>',
    skipKeyboard('skip_date'), ui);
}
async function goStars(env, userId, sess, ui = null) {
  sess.step = 'stars';
  await saveSession(env, userId, sess);
  return ask(env, sess, '⭐ اسم بازیگر یا بازیگرها رو بفرست؛ اگه چندتان با کاما جدا کن.\nمثلاً: <code>Anissa Kate, Blake Blossom</code>',
    skipKeyboard('skip_stars'), ui);
}
async function goQuality(env, userId, sess, ui = null) {
  // Automation draft: links already prefilled by downloader+main bot,
  // so quality/screenshot/teaser/download link stages are skipped.
  if (sess.draftJobId) return goNote(env, userId, sess, ui);
  sess.step = 'quality';
  await saveSession(env, userId, sess);
  return ask(env, sess, '🎞 فیلم تک‌کیفیته یا چندکیفیت؟', {
    inline_keyboard: [
      [btn('🎞 تک‌کیفیت', 'quality_single', 'primary'), btn('🎞🎞 چندکیفیت', 'quality_multi', 'success')],
      [btn('⏭ رد کن (بدون دانلود)', 'skip_quality')],
      manualMagnetRow(),
      cancelRow(),
    ],
  }, ui);
}
async function goShot(env, userId, sess, ui = null) {
  sess.step = 'shot_link';
  await saveSession(env, userId, sess);
  return ask(env, sess, '🖼 لینک اسکرین‌شات رو بفرست.', linkSkipKeyboard('skip_shot'), ui);
}
async function goTeaser(env, userId, sess, ui = null) {
  sess.step = 'teaser_link';
  await saveSession(env, userId, sess);
  return ask(env, sess, '🎞 لینک تیزر رو بفرست.', linkSkipKeyboard('skip_teaser'), ui);
}
async function goDlLabel(env, userId, sess, first, ui = null) {
  sess.step = 'dl_label';
  await saveSession(env, userId, sess);
  return ask(env, sess, `⬇️ برچسب کیفیت ${first ? 'اول' : 'بعدی'} رو بفرست.\nمثلاً: <code>${first ? '1080p' : '720p'}</code>`,
    linkSkipKeyboard('skip_dl_label'), ui);
}
async function goDlFile(env, userId, sess, ui = null) {
  sess.step = 'dl_file';
  await saveSession(env, userId, sess);
  const label = sess.data.pendingLabel ? ` کیفیت <code>${escapeHtml(sess.data.pendingLabel)}</code>` : '';
  return ask(env, sess, `⬇️ لینک فایل تلگرام${label} رو بفرست.`, linkSkipKeyboard('skip_dl_file'), ui);
}
async function goDlDirect(env, userId, sess, ui = null) {
  sess.step = 'dl_direct';
  await saveSession(env, userId, sess);
  const label = sess.data.pendingLabel ? ` کیفیت <code>${escapeHtml(sess.data.pendingLabel)}</code>` : '';
  return ask(env, sess, `🔗 لینک دانلود مستقیم${label} رو بفرست.`, linkSkipKeyboard('skip_dl_direct'), ui);
}
async function goNote(env, userId, sess, ui = null) {
  sess.step = 'note';
  await saveSession(env, userId, sess);
  return ask(env, sess, '📌 <b>مرحله آخر:</b> اگه فیلم نکته‌ای داره پی‌نوشتش رو بفرست؛ وگرنه «رد کن» رو بزن.',
    sess.draftJobId ? skipKeyboard('skip_note') : linkSkipKeyboard('skip_note'), ui);
}

// After both links of one quality are in (or skipped).
async function finishQuality(env, userId, sess, ui = null) {
  const d = sess.data;
  d.downloads.push({
    label: d.pendingLabel || '',
    fileUrl: d.pendingFile || '',
    directUrl: d.pendingDirect || '',
  });
  delete d.pendingLabel; delete d.pendingFile; delete d.pendingDirect;
  if (d.qualityMode !== 'multi') return goNote(env, userId, sess, ui);
  sess.step = 'dl_more';
  await saveSession(env, userId, sess);
  const list = d.downloads.map((q) =>
    `• <code>${escapeHtml(q.label)}</code>${q.fileUrl ? ' ⬇️' : ''}${q.directUrl ? ' 🔗' : ''}`).join('\n');
  return ask(env, sess, `✅ کیفیت ثبت شد.\nکیفیت‌های ثبت‌شده:\n${list}\n\nکیفیت دیگه‌ای هم هست؟`, {
    inline_keyboard: [
      [btn('➕ کیفیت بعدی', 'dl_more', 'primary'), btn('✅ تمام شد', 'dl_done', 'success')],
      manualMagnetRow(),
      cancelRow(),
    ],
  }, ui);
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
const notifyChatId = (env) => String(env.NOTIFY_CHAT_ID || '-1005796204134');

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
    views: Number.isFinite(msg.views)?msg.views:null,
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
  /** @type {Record<string, any>} */
  const payload = { ...base, [field]: snap.media.fileId };
  if (snap.caption && !['video_note', 'sticker'].includes(snap.media.type)) {
    // Bot snapshots may contain HTML, or plain text with Telegram entities.
    const htmlSource = snap.caption.includes('<code>') && !snap.captionEntities?.length;
    const knownEntities = (snap.captionEntities || []).every(e =>
      ['code','hashtag','mention','url','bold','italic','underline','strikethrough','spoiler','text_link'].includes(e.type));
    const statsBlock = /^(?:📦 Size \| حجم|⏱️ Time \| زمان):?/m.test(snap.caption);
    if (statsBlock && (htmlSource || knownEntities)) {
      const html = htmlSource ? snap.caption : captionFromMessage({
        caption: snap.caption, caption_entities: snap.captionEntities || [],
      });
      payload.caption = refreshStats(html);
      payload.parse_mode = 'HTML';
    } else {
      payload.caption = snap.caption;
      payload.caption_entities = cleanEntities(snap.captionEntities);
    }
  }
  if (snap.spoiler && ['photo', 'video', 'animation'].includes(snap.media.type)) {
    payload.has_spoiler = true;
  }
  return { method, payload };
}

// ---- KV index / snapshots
async function loadIndex(env) {
  try {
    const raw = await storageFor(env).get('bk:index');
    const ids = raw ? JSON.parse(raw) : [];
    return Array.isArray(ids) ? ids.map(Number).sort((a, b) => a - b) : [];
  } catch { return []; }
}
async function saveIndex(env, ids) {
  const clean = [...new Set(ids.map(Number))].sort((a, b) => a - b);
  await storageFor(env).put('bk:index', JSON.stringify(clean));
  return clean;
}
// KV is eventually consistent; rebuild/merge the index from stored keys so
// no captured post is ever lost from the list.
async function mergedIndex(env) {
  let ids = await loadIndex(env);
  if (typeof storageFor(env).list === 'function') {
    let cursor;
    do {
      const page = await storageFor(env).list({ prefix: 'bk:post:', limit: 1000, ...(cursor ? { cursor } : {}) });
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
  await storageFor(env).put(`bk:post:${snap.id}`, JSON.stringify(snap));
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
const webhookEnsured = new Set();
async function ensureWebhook(env, origin) {
  if (!origin || !env.WEBHOOK_SECRET || webhookEnsured.has(origin)) return;
  const key = `bk:wh:v3:${origin}`;
  if (await storageFor(env).get(key)) { webhookEnsured.add(origin); return; }
  try {
    await tg(env, 'setWebhook', {
      url: `${origin}/webhook`, secret_token: env.WEBHOOK_SECRET,
      allowed_updates: ALLOWED_UPDATES,
    });
    await tg(env, 'setMyCommands', { commands: COMMANDS });
    await tg(env, 'setChatMenuButton', { menu_button: { type: 'commands' } }).catch(() => {});
    await storageFor(env).put(key, '1');
    webhookEnsured.add(origin);
  } catch (e) { console.error(`ensureWebhook: ${e.message}`); }
}

// ---- job plumbing (self-chaining invocations, nonce = single chain)
const loadJob = async (env, kind) => {
  const raw = await storageFor(env).get(`${kind}:job`);
  return raw ? JSON.parse(raw) : null;
};
const saveJob = (env, kind, job) => storageFor(env).put(`${kind}:job`, JSON.stringify(job));

// ---- daily automatic backup state (bk:daily)
const loadDaily = async (env) => {
  const raw = await storageFor(env).get('bk:daily');
  return raw ? JSON.parse(raw) : null;
};
const saveDaily = (env, rec) => storageFor(env).put('bk:daily', JSON.stringify(rec));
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
export async function driveJobs(env, now = Date.now()) {
  // D1 storage: one-time legacy KV sweep on the first cron minute after
  // the KV limit reset (no-op before it, marker-sealed after), plus an
  // hourly expired-row cleanup. Queue loads once via the single-key
  // index + one batch SQL read, shared across all minute drivers.
  const store = storageFor(env);
  if (typeof store.migrateLegacy === 'function') {
    await store.migrateLegacy().catch(() => {});
  }
  if (new Date(now).getUTCMinutes() === 0
      && typeof store.cleanupExpired === 'function') {
    await store.cleanupExpired().catch(() => {});
  }
  await driveBrain(env, now).catch((e) => console.error(`brain: ${e.message}`));
  await driveRetroCaption(env).catch((e) => console.error(`retro caption: ${e.message}`));
  const drafts = await listQueueDrafts(env).catch(() => []);
  await driveCoverPending(env, now, drafts).catch((e) => console.error(`cover pending: ${e.message}`));
  await driveQueue(env, now, drafts).catch((e) => console.error(`queue publish: ${e.message}`));
  if (new Date(now).getUTCMinutes() % 30 === 0) {
    await driveCaptchaRetries(env, now, drafts).catch((e) => console.error(`captcha retries: ${e.message}`));
    await driveCoverWatches(env, env.WORKER_URL || '').catch((e) => console.error(`cover watches: ${e.message}`));
  }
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
      await storageFor(env).put(`bk:post:${id}`, JSON.stringify(snap));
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
      // Reza 2026-12-21: a silent daily backup looks like no backup.
      // Always deliver the JSON file (admin DM + notification channel),
      // once per Tehran day, even when 0 new posts were captured.
      await recordDaily(env, {
        status: 'ok', error: '', lastRunAt: Date.now(), lastSuccessAt: Date.now(),
        lastFound: job.found, total: all.length, lastId: all.at(-1) || 0,
      });
      await deliverDailyBackupFile(env, job, all).catch(async (e) => {
        await recordDaily(env, { fileError: e.message }).catch(() => {});
        await send(env, job.chatId,
          `⚠️ بکاپ روزانه انجام شد (مجموع ${all.length} پست) ولی ارسال فایلش نشد.\n🔍 خطا: <code>${escapeHtml(e.message)}</code>\n«💾 بکاپ گرفتن» رو بزن تا فایل رو همین حالا بگیری.`).catch(() => {});
      });
      await maybeStartGapScan(env, job, all).catch(() => {});
      return job;
    }
    if (job.gap) {
      await recordDaily(env, { gapCheckedAt: Date.now(), gapFound: job.found, total: all.length });
      await send(env, job.chatId,
        `🔎 بررسی پست‌های قدیمی‌تر از بکاپ تموم شد: <b>${job.found}</b> پست دیگه پیدا و ذخیره شد (مجموع ${all.length} پست) 💾`).catch(() => {});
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
    const admin = admins(env)[0];
    if (admin) await send(env, admin,
      `⚠️ بکاپ روزانه امروز رد شد چون یه بکاپ/بازیابی دیگه در حال انجامه؛ فردا ۰۳:۳۰ دوباره خودش میره 💾 (مجموع فعلی ${ids.length} پست)`).catch(() => {});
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

// Daily file delivery, deduped to one per Tehran day (bk:daily.lastFileDay).
export async function deliverDailyBackupFile(env, job, all) {
  const day = tehranDayKey(Date.now());
  const daily = await loadDaily(env);
  if (daily?.lastFileDay === day) return { deduped: true };
  const caption = `💾 <b>بکاپ روزانه کانال جانفدا</b>\n\n` +
    `🗄 تعداد پست: <b>${all.length}</b>` +
    (all.length ? `\n🔢 از پست ${all[0]} تا ${all.at(-1)}` : '') +
    `\n🆕 پست جدید امروز: <b>${job.found || 0}</b>` +
    `\n📅 ${tehranTime(Date.now())}` +
    `\n\n✅ این فایل رو نگه دار؛ اگه کانال اصلی مسدود شد با «♻️ بازیابی کانال» همه پست‌ها به همون ترتیب میرن توی کانال جدید.`;
  await exportBackupFile(env, job.chatId, caption);
  const notify = notifyChatId(env);
  if (notify && notify !== String(job.chatId)) {
    await exportBackupFile(env, notify, caption).catch(async (e) => {
      await send(env, job.chatId,
        `⚠️ فایل بکاپ روزانه بهت رسید ولی کپی کانال اعلان ارسال نشد.\n🔍 خطا: <code>${escapeHtml(e.message)}</code>\n` + notifyFailureHint(env, e)).catch(() => {});
    });
  }
  await recordDaily(env, { lastFileDay: day, lastFileAt: Date.now(), fileError: '' });
  return { sent: true };
}

// Why a backup copy to the notify channel can fail, in Persian, with the
// exact fix. "chat not found" from a bot means the bot is not a member of
// that (private) channel at all; a member without post rights gets a
// rights error instead. The notify channel id itself is verified correct
// in bindings, so membership/admin is the fix, not config.
export function notifyFailureHint(env, e) {
  const msg = String(e?.message || e || '');
  const bot = '@' + (env.BOT_USERNAME || 'Janfadapostxxxbot');
  if (/chat not found/i.test(msg)) {
    return `🔍 علت: ربات ${bot} عضو کانال اعلان نیست، برای همین تلگرام کانال رو بهش نشون نمی‌ده.\n` +
      `🛠 راه‌حل: توی کانال اعلان، ${bot} رو ادمین کن و اجازه‌ی «ارسال پیام» رو بهش بده؛ بعد همین‌جا /notifytest رو بزن تا فوری تستش کنم. کپی بکاپ فردا ۰۳:۳۰ خودش میاد.`;
  }
  if (/not enough rights|administrator|CHAT_ADMIN_REQUIRED|need administrator/i.test(msg)) {
    return `🔍 علت: ربات ${bot} توی کانال اعلان هست ولی اجازه‌ی ارسال پیام نداره.\n` +
      `🛠 راه‌حل: توی تنظیمات ادمین‌های کانال اعلان، اجازه‌ی «ارسال پیام» رو برای ${bot} روشن کن؛ بعد همین‌جا /notifytest رو بزن تا فوری تستش کنم.`;
  }
  return `🛠 بعد از رفع مشکل، همین‌جا /notifytest رو بزن تا فوری تستش کنم.`;
}

// Admin-only instant check of the notify channel: membership status plus a
// labelled test message, reported back in Persian. No real post is made.
export async function notifyTest(env, chatId) {
  const notify = notifyChatId(env);
  const bot = '@' + (env.BOT_USERNAME || 'Janfadapostxxxbot');
  let status = 'نامشخص';
  try {
    const me = await tg(env, 'getMe', {});
    const member = await tg(env, 'getChatMember', { chat_id: notify, user_id: me.id });
    status = member?.status || 'نامشخص';
  } catch (e) {
    return send(env, chatId,
      `❌ تست کانال اعلان ناموفق بود.\n🔍 خطا: <code>${escapeHtml(e.message)}</code>\n` +
      notifyFailureHint(env, e));
  }
  try {
    await send(env, notify, '🔔 تست کانال اعلان جانفدا پست — کپی بکاپ روزانه از این به بعد اینجا هم میاد 💾');
    return send(env, chatId,
      `✅ کانال اعلان درسته؛ وضعیت ${bot} اونجا: <code>${escapeHtml(status)}</code> و پیام تست هم رسید. کپی بکاپ فردا ۰۳:۳۰ خودش میاد 💾`);
  } catch (e) {
    return send(env, chatId,
      `❌ ${bot} توی کانال اعلانه (وضعیت: <code>${escapeHtml(status)}</code>) ولی پیام تست ارسال نشد.\n` +
      `🔍 خطا: <code>${escapeHtml(e.message)}</code>\n` + notifyFailureHint(env, e));
  }
}

// One-time gap scan: posts older than the first backed-up id (e.g. ids
// 1-9 when the index starts at 10) were never probed. Bounded by endId.
export async function maybeStartGapScan(env, job, all) {
  if (!all.length || all[0] <= 1) return { skipped: 'no-gap' };
  const daily = await loadDaily(env);
  if (daily?.gapCheckedAt) return { skipped: 'done' };
  const gap = {
    status: 'running', gap: true, silent: true, nonce: crypto.randomUUID(),
    chatId: job.chatId, nextId: 1, endId: all[0] - 1, missLimit: BK_AUTO_MISS,
    found: 0, missed: 0, consecutiveMiss: 0, progressMsgId: 0, startedAt: Date.now(),
  };
  await saveJob(env, 'bk', gap);
  return { started: true, endId: gap.endId };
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
    const raw = await storageFor(env).get(`bk:post:${id}`);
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
    await storageFor(env).put(`rs:done:${job.target}`, JSON.stringify({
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

function clearLegacyCoverError(d) {
  if (d?.publishState === 'error' && /^(?:🟡 نتیجهٔ مدل|🔴 احتمال برهنگی)/u.test(d.publishError || '')) {
    d.publishState = ''; d.publishError = ''; d.scheduledAt = null;
  }
  return d;
}
async function loadDraft(env, jobId) {
  const raw = await storageFor(env).get(draftKey(jobId));
  return raw ? clearLegacyCoverError(JSON.parse(raw)) : null;
}
// Single-key queue index. KV list() free cap is 1,000/day, so the
// per-minute cron must never scan draft:* (that alone was ~5,760
// list/day and exhausted the account limit on 2026-12-19).
const QUEUE_INDEX_KEY = 'queue:index';
const QUEUE_INDEX_REBUILD_MS = 6 * 3600 * 1000;
let queueIndexCache = null; // { at, entries }
const queueEntryOf = (d) => ({
  id: d.jobId, status: d.status || '', createdAt: d.createdAt || 0, filmKey: d.filmKey || null,
});
async function rebuildQueueIndex(env) {
  const entries = [];
  if (storageFor(env).list) {
    let cursor;
    for (let page = 0; page < 10; page++) {
      const res = await storageFor(env).list({ prefix: 'draft:', ...(cursor ? { cursor } : {}) });
      for (const k of res.keys || []) {
        const d = await loadDraft(env, k.name.slice('draft:'.length)).catch(() => null);
        if (d) entries.push(queueEntryOf(d));
      }
      if (res.list_complete || !res.cursor) break;
      cursor = res.cursor;
    }
  }
  const rec = { updatedAt: Date.now(), entries };
  await storageFor(env).put(QUEUE_INDEX_KEY, JSON.stringify(rec)).catch(() => {});
  queueIndexCache = { kv: storageFor(env), at: Date.now(), entries };
  return entries;
}
async function loadQueueIndex(env) {
  let rec = null;
  try {
    const raw = await storageFor(env).get(QUEUE_INDEX_KEY);
    rec = raw ? JSON.parse(raw) : null;
  } catch { /* rebuild below */ }
  if (!rec || !Array.isArray(rec.entries)
      || Date.now() - (rec.updatedAt || 0) > QUEUE_INDEX_REBUILD_MS) {
    return rebuildQueueIndex(env);
  }
  queueIndexCache = { kv: storageFor(env), at: Date.now(), entries: rec.entries };
  return rec.entries;
}
async function touchQueueIndex(env, draft) {
  const entries = await loadQueueIndex(env).catch(() => null);
  if (!entries) return;
  const entry = queueEntryOf(draft);
  const i = entries.findIndex((e) => e.id === entry.id);
  if (i >= 0 && entries[i].status === entry.status
      && entries[i].createdAt === entry.createdAt
      && (entries[i].filmKey || null) === entry.filmKey) return;
  const next = i >= 0
    ? entries.map((e, j) => (j === i ? entry : e))
    : [...entries, entry];
  await storageFor(env).put(QUEUE_INDEX_KEY,
    JSON.stringify({ updatedAt: Date.now(), entries: next }));
  queueIndexCache = { kv: storageFor(env), at: Date.now(), entries: next };
}
const draftWriteCache = new Map();
async function saveDraft(env, draft) {
  const raw = JSON.stringify(draft);
  if (!(draftWriteCache.get(draft.jobId)?.kv === storageFor(env) && draftWriteCache.get(draft.jobId)?.raw === raw)) {
    await storageFor(env).put(draftKey(draft.jobId), raw, { expirationTtl: DRAFT_TTL });
    draftWriteCache.set(draft.jobId, { kv: storageFor(env), raw });
  }
  await touchQueueIndex(env, draft).catch(() => {});
}

async function notifyDraft(env, draft) {
  const hasMeta = !!draft.meta;
  const candidates = draft.attachCandidates || [];
  const lines = [
    '🤖 <b>پیش‌نویس پست جدید آماده‌ست</b>',
    draft.title ? `🎬 <code>${escapeHtml(draft.title)}</code>` : '',
    '',
    '✅ اسکرین‌شات، تیزر، ویدیو و لینک مستقیم توی آرشیو ثبت و لینک‌هاشون ساخته شد.',
    hasMeta
      ? '✅ اطلاعات فیلم و کاور از ناتی‌بلاگ به پیش‌نویس چسبیده؛ مستقیم پیش‌نمایش قابل ویرایش میاد.'
      : 'برای ادامه (کاور و اطلاعات فیلم) دکمه زیر رو بزن 👇',
    (!hasMeta && candidates.length)
      ? '⚠️ مشخص نیست این لینک‌ها مال کدوم فیلم استخراج‌شده‌ست؛ اگه یکیشونه، دکمه‌ش رو بزن تا اطلاعات و کاورش بچسبه 👇'
      : '',
  ].filter(Boolean).join('\n');
  const rows = [[btn('✏️ ادامه ساخت پست', `draft_resume:${draft.jobId}`, 'primary')],
    [btn('🗓 صف انتشار', 'queue_list')]];
  if (!hasMeta) {
    for (const c of candidates.slice(0, 5)) {
      const label = [c.studio, c.title].filter(Boolean).join(' • ') || c.filmKey;
      rows.push([btn(`📌 بچسبون: ${label.slice(0, 48)}`,
        attachCallback(draft.jobId, c.filmKey), 'success')]);
    }
  }
  let sent = 0;
  for (const admin of admins(env)) {
    try {
      await send(env, admin, lines, { inline_keyboard: rows });
      sent++;
    } catch (e) { console.error(`draft notify ${admin}: ${e.message}`); }
  }
  return sent;
}

// Downloader-only flow (Carter removed stage 1, 2026-12-19): when the
// 4 links land here, the complete editable preview arrives by itself —
// no resume tap, no first ثبت in this bot. An admin mid-manual-post is
// never clobbered: he gets the resume-button DM instead.
async function presentDraft(env, origin, draft) {
  if (!draft || draft.status === 'published' || draft.waitingMagnet) return 0;
  // Phase 3: Carter already approved this one into the schedule (or it
  // is mid-publish) — a late merge must not reopen its preview.
  if (draft.publishState === 'scheduled' || draft.publishState === 'publishing') return 1;
  await ensureDraftWatermark(env, origin, draft).catch(() => null);
  let presented = 0;
  for (const admin of admins(env)) {
    const sess = await loadSession(env, admin).catch(() => null);
    if (sess && sess.draftJobId !== draft.jobId) continue;
    try {
      await activateDraft(env, admin, admin, draft, origin, {
        notice: '🤖✅ <b>دانلود تموم شد و هر چهار لینک ساخته شد</b>\n' +
          (draft.manual
            ? 'مشخصاتی که خودت وارد کرده بودی سر جاشه؛ ویرایش/سانسور کن و «✅ ثبت» رو بزن 👇'
            : draft.meta
            ? 'اطلاعات و کاور فیلم هم از ناتی‌بلاگ رسیده؛ ویرایش/سانسور کن و «✅ ثبت» رو بزن 👇'
            : draft.metaStatus === 'failed'
              ? 'اطلاعات ناتی‌بلاگ خونده نشد (کپچای سایت)؛ فیلدهای خالی رو کامل کن، دکمه‌ی تلاش دوباره هم هست 👇'
              : 'اطلاعات ناتی‌بلاگ هنوز در راهه؛ وقتی رسید همین پیش‌نمایش خودش پر می‌شه 👇'),
      });
      presented++;
    } catch (e) { console.error(`present draft ${admin}: ${e.message}`); }
  }
  if (!presented) return notifyDraft(env, draft);
  draft.notified = true;
  await saveDraft(env, draft).catch(() => {});
  return presented;
}

export async function handleInternalDraft(request, env, origin = '') {
  if (!env.AUTO_KEY || request.headers.get('x-auto-key') !== env.AUTO_KEY) {
    return Response.json({ ok: false, error: 'forbidden' }, { status: 403 });
  }
  const body = await request.json().catch(() => ({}));
  const jobId = String(body.job_id || '');
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(jobId)) {
    return Response.json({ ok: false, error: 'bad_job_id' }, { status: 400 });
  }
  const links = body.links || {};
  // Phase 3/4 model: a found film can sit in the queue as
  // «منتظر مگنت» (waiting_magnet) before any download links exist;
  // the later real-links POST for the same job fills them in.
  const waitingMagnet = body.waiting_magnet === true;
  if (!waitingMagnet) {
    for (const k of ['screenshot', 'teaser', 'video', 'direct']) {
      if (!isHttpsUrl(links[k] || '')) {
        return Response.json({ ok: false, error: `bad_link_${k}` }, { status: 400 });
      }
    }
  }
  // Phase 2 merge inputs (all optional; Phase 1 payloads unchanged).
  let filmKey = String(body.film_key || '').trim();
  if (filmKey && !/^[A-Za-z0-9_-]{1,64}$/.test(filmKey)) {
    return Response.json({ ok: false, error: 'bad_film_key' }, { status: 400 });
  }
  const nbUrl = String(body.nb_url || '').trim();
  if (nbUrl && !isNaughtyBlogUrl(nbUrl)) {
    return Response.json({ ok: false, error: 'bad_nb_url' }, { status: 400 });
  }
  if (!filmKey && nbUrl) filmKey = await filmKeyFromNbUrl(nbUrl);
  const snapshot = sanitizeMetadata(body.metadata);
  const metaStatus = ['ok', 'extracting', 'failed'].includes(body.meta_status)
    ? body.meta_status : '';
  const metaError = String(body.meta_error || '').slice(0, 500);
  const fileSize = sanitizeFileSize(body.file_size ?? body.fileSize ?? body.video_size);
  const duration = sanitizeDuration(body.file_duration ?? body.duration ?? body.video_duration);

  // Resolve metadata: exact film_key match with a ready meta record, or
  // the payload snapshot (KV meta may not be visible yet — eventual
  // consistency — so the snapshot creates/refreshes the record).
  let resolvedMeta = null;
  let resolvedRec = filmKey ? await loadMetaRec(env, filmKey) : null;
  if (resolvedRec?.status === 'ready') {
    resolvedMeta = resolvedRec.meta;
  } else if (snapshot && resolvedRec?.status !== 'published') {
    if (filmKey) {
      const { rec } = await upsertMeta(env, {
        filmKey, slug: nbUrl ? slugFromNbUrl(nbUrl) : '', nbUrl, meta: snapshot,
      });
      resolvedRec = rec;
      resolvedMeta = rec.meta;
    } else {
      resolvedMeta = snapshot;
    }
  }

  let existing = await loadDraft(env, jobId);
  if (!existing && filmKey && !waitingMagnet) {
    // Phase 4: links for a brain film merge into its waiting-magnet
    // draft (same film_key), never a duplicate queue item.
    const entries = await loadQueueIndex(env).catch(() => []);
    for (const e of entries.filter((x) => x.filmKey === filmKey)) {
      const cand = await loadDraft(env, e.id).catch(() => null);
      if (cand?.waitingMagnet && cand.status !== 'published') { existing = cand; break; }
    }
  }
  if (existing) {
    // Dedupe re-POST: fill empty fields only; never overwrite Carter's
    // edits or an active session.
    let changed = false;
    let newlyAttached = false;
    if (existing.waitingMagnet && !waitingMagnet
      && ['screenshot', 'teaser', 'video', 'direct'].every((k) => isHttpsUrl(links[k] || ''))) {
      // Links Carter already entered by hand win; download results
      // only fill the gaps (manual-to-magnet-queue drafts).
      existing.links = {
        screenshot: existing.links?.screenshot || String(links.screenshot).trim(),
        teaser: existing.links?.teaser || String(links.teaser).trim(),
        video: existing.links?.video || String(links.video).trim(),
        direct: existing.links?.direct || String(links.direct).trim(),
      };
      existing.waitingMagnet = false;
      if (existing.status === 'waiting_magnet') existing.status = 'pending';
      // Refresh any pre-magnet publishData snapshot (watermark runner
      // stored it with empty links) so publish paths see the 4 links.
      if (existing.publishData?.data) {
        existing.publishData = {
          ...existing.publishData,
          data: hydrateDataLinks(existing.publishData.data, existing),
        };
      }
      if (existing.pendingPublish?.data) {
        existing.pendingPublish = {
          ...existing.pendingPublish,
          data: hydrateDataLinks(existing.pendingPublish.data, existing),
        };
      }
      changed = true; newlyAttached = true;
    }
    // Film size from the downloader: fill once, never overwrite a
    // stored size (dedupe re-POST) or Carter's edits.
    if ((fileSize && !sanitizeFileSize(existing.fileSize))
      || (duration && !sanitizeDuration(existing.duration))) {
      if (fileSize && !sanitizeFileSize(existing.fileSize)) existing.fileSize = fileSize;
      if (duration && !sanitizeDuration(existing.duration)) existing.duration = duration;
      changed = true;
      if (existing.publishData?.data) {
        existing.publishData = { ...existing.publishData,
          data: hydrateDataLinks(existing.publishData.data, existing),
          caption: buildCaption(hydrateDataLinks(existing.publishData.data, existing)) };
      }
      if (existing.pendingPublish?.data) {
        existing.pendingPublish = { ...existing.pendingPublish,
          data: hydrateDataLinks(existing.pendingPublish.data, existing),
          caption: buildCaption(hydrateDataLinks(existing.pendingPublish.data, existing)) };
      }
    }
    if (!existing.filmKey && filmKey) { existing.filmKey = filmKey; changed = true; }
    if (!existing.nbUrl && nbUrl) { existing.nbUrl = nbUrl; changed = true; }
    if (!existing.meta && resolvedMeta && existing.status !== 'published') {
      existing.meta = resolvedMeta;
      existing.attachCandidates = [];
      if (!existing.title && resolvedMeta.title) existing.title = resolvedMeta.title;
      changed = true;
      newlyAttached = true;
    }
    if (!existing.title && body.title) {
      existing.title = String(body.title).trim().slice(0, 120);
      changed = true;
    }
    let stateChanged = false;
    if (metaStatus && existing.metaStatus !== metaStatus) {
      existing.metaStatus = metaStatus; changed = true; stateChanged = true;
    }
    if (metaError && existing.metaError !== metaError) {
      existing.metaError = metaError; changed = true; stateChanged = true;
    }
    if (changed) await saveDraft(env, existing);
    if (newlyAttached && resolvedRec && !resolvedRec.draftJobId) {
      resolvedRec.draftJobId = jobId;
      await saveMetaRec(env, resolvedRec).catch(() => {});
    }
    await ensureDraftWatermark(env, origin, existing).catch(() => null);
    if ((!existing.notified || newlyAttached || stateChanged)
      && existing.status !== 'published' && !existing.waitingMagnet) {
      const sent = existing.filmKey
        ? await presentDraft(env, origin, existing)
        : await notifyDraft(env, existing);
      if (sent) { existing.notified = true; await saveDraft(env, existing); }
      else if (!existing.notified) {
        return Response.json({ ok: false, error: 'notify_failed', deduped: true }, { status: 502 });
      }
    }
    return Response.json({
      ok: true, deduped: true, status: existing.status,
      merged: !!existing.meta,
    });
  }
  const draft = {
    jobId,
    links: {
      screenshot: String(links.screenshot).trim(), teaser: String(links.teaser).trim(),
      video: String(links.video).trim(), direct: String(links.direct).trim(),
    },
    title: String(body.title || '').trim().slice(0, 120) || resolvedMeta?.title || '',
    label: String(body.label || '').trim().slice(0, 20),
    fileSize,
    duration,
    filmKey: filmKey || null,
    nbUrl: nbUrl || resolvedRec?.nbUrl || '',
    meta: resolvedMeta,
    metaStatus: resolvedMeta ? 'ok' : metaStatus,
    metaError,
    attachCandidates: [],
    waitingMagnet,
    publishState: '', scheduledAt: null, publishError: '', publishData: null,
    captchaAttempts: 0, captchaNextAt: null, captchaExhausted: false,
    metaFailedAt: metaStatus === 'failed' ? Date.now() : null,
    status: waitingMagnet ? 'waiting_magnet' : 'pending',
    notified: false, claimedBy: null, createdAt: Date.now(),
  };
  if (waitingMagnet) {
    draft.links = { screenshot: '', teaser: '', video: '', direct: '' };
  }
  if (resolvedMeta && resolvedRec && !resolvedRec.draftJobId) {
    resolvedRec.draftJobId = jobId;
    await saveMetaRec(env, resolvedRec).catch(() => {});
  }
  if (!resolvedMeta && filmKey && nbUrl && metaStatus !== 'failed') {
    // Extraction may still be running (or its job record expired):
    // make sure a runner job exists so meta lands into this preview.
    const out = await extractMeta(env, origin, nbUrl, { purpose: 'downloader' })
      .catch(() => null);
    if (out?.status === 'ok' && out.rec?.meta) {
      draft.meta = out.rec.meta;
      draft.metaStatus = 'ok';
      if (!draft.title && out.rec.meta.title) draft.title = out.rec.meta.title;
    } else if (out?.status === 'failed') {
      draft.metaStatus = 'failed';
      draft.metaError = (out.diag || []).join(' | ').slice(0, 500);
    } else if (out?.status === 'pending') {
      draft.metaStatus = 'extracting';
    }
  }
  if (filmKey) {
    // Link the extraction job to this draft so the runner callback can
    // fill/present the preview when meta lands after the links.
    const nbJob = await loadNbJob(env, filmKey).catch(() => null);
    if (nbJob && nbJob.draftJobId !== jobId) {
      nbJob.draftJobId = jobId;
      await saveNbJob(env, nbJob).catch(() => {});
    }
    if (resolvedRec && !resolvedRec.draftJobId) {
      resolvedRec.draftJobId = jobId;
      await saveMetaRec(env, resolvedRec).catch(() => {});
    }
  }
  if (!draft.meta && !filmKey) {
    // Ambiguous: links arrived with no film_key but ready extractions
    // exist — offer attach buttons instead of guessing.
    const ready = await listReadyMetas(env, jobId);
    draft.attachCandidates = ready.map((r) => ({
      filmKey: r.filmKey, studio: r.meta?.studio || '', title: r.meta?.title || '',
    }));
  }
  await saveDraft(env, draft);
  await ensureDraftWatermark(env, origin, draft).catch(() => null);
  if (waitingMagnet) {
    // Queue-only notice; no preview auto-open until the magnet arrives.
    let sent = 0;
    for (const admin of admins(env)) {
      try {
        await send(env, admin,
          '🧲 <b>فیلم جدید توی صف انتظار مگنت نشست</b>\n' +
          (draft.title ? `🎬 <code>${escapeHtml(draft.title)}</code>\n` : '') +
          'وقتی مگنتش رو دادی و دانلود تموم شد، فیلم می‌ره توی صف انتشار و پیش‌نمایش کامل خودش میاد 👀',
          { inline_keyboard: [[btn('🧲 صف انتظار مگنت', 'magnet_list', 'primary')]] });
        sent++;
      } catch (e) { console.error(`waiting magnet notify ${admin}: ${e.message}`); }
    }
    if (!sent) return Response.json({ ok: false, error: 'notify_failed' }, { status: 502 });
    draft.notified = true;
    await saveDraft(env, draft);
    return Response.json({ ok: true, deduped: false, status: draft.status, waiting_magnet: true });
  }
  const sent = draft.filmKey
    ? await presentDraft(env, origin, draft)
    : await notifyDraft(env, draft);
  if (!sent) return Response.json({ ok: false, error: 'notify_failed' }, { status: 502 });
  draft.notified = true;
  await saveDraft(env, draft);
  return Response.json({
    ok: true, deduped: false, status: draft.status, merged: !!draft.meta,
    attach_candidates: (draft.attachCandidates || []).length,
  });
}

async function activateDraft(env, userId, chatId, draft, origin, opts = {}) {
  if (draft.publishState === 'publishing') {
    return showText(env, chatId, '⏳ این پست همین الان در حال انتشاره؛ چند لحظه دیگه صف رو چک کن.',
      { inline_keyboard: [[btn('🗓 صف انتشار', 'queue_list', 'primary')]] }, opts.ui || null);
  }
  if (draft.meta || draft.filmKey || draft.publishData || draft.waitingMagnet) {
    // Downloader-only flow: links + (meta | pending | captcha-failed)
    // go straight to the editable preview. No cover/metadata stages,
    // no stage-1 intake in this bot.
    const meta = draft.meta || {};
    const failed = !draft.meta && draft.metaStatus === 'failed';
    const sess = {
      step: 'edit_preview', chatId, draftJobId: draft.jobId, editFlow: true,
      fromQueue: !!opts.fromQueue,
      scheduledAt: draft.publishState === 'scheduled' ? draft.scheduledAt : null,
      publishError: draft.publishState === 'error' ? (draft.publishError || 'خطای انتشار') : '',
      previewFileId: '',
      previewCoverKey: '',
      waitingMagnet: !!draft.waitingMagnet,
      manualDraft: !!draft.manual,
      auto: {
        filmKey: draft.filmKey || '',
        nbUrl: draft.nbUrl || '',
        filename: meta.filename || '',
        missing: meta.missing || (draft.meta ? []
          : ['studio', 'title', 'stars', 'date', 'coverUrl']),
        extractFailed: failed,
        coverUrl: meta.coverUrl || '',
        extractPending: !draft.meta && !failed,
        extractDiag: draft.metaError || '',
      },
      data: draftDataSnapshot(draft),
    };
    if (!sess.data.title && draft.title) sess.data.title = draft.title;
    sess.watermarkPhotoId = storedCoverPhotoId(draft, sess.data);
    sess.watermarkCoverKey = sess.watermarkPhotoId ? coverSourceKey(sess.data) : '';
    sess.previewFileId = sess.watermarkPhotoId;
    sess.previewCoverKey = sess.previewFileId ? coverSourceKey(sess.data) : '';
    sess.previewWatermark = !!sess.watermarkPhotoId;
    sess.previewIsPhoto = !!sess.previewFileId;
    sess.previewPending = false;
    await saveSession(env, userId, sess);
    if (!draft.waitingMagnet) draft.status = 'active';
    draft.claimedBy = String(userId);
    await saveDraft(env, draft);
    // render:false callers (magnet prompt, cover replace) send their
    // own single message; no extra notice here (Carter 2026-12-20).
    if (opts.render === false) return sess;
    let notice = opts.notice || '';
    if (failed) {
      notice = '❌ اطلاعات فیلم از ناتی‌بلاگ خونده نشد (کپچای سایت).' +
        (draft.metaError ? `\n🔍 <code>${escapeHtml(draft.metaError)}</code>` : '') +
        '\nفیلدها رو دستی کامل کن یا «🔁 تلاش دوباره» رو بزن 👇';
    } else if (draft.waitingMagnet) {
      notice = '🧲 این فیلم <b>منتظر مگنته</b>؛ «🧲 دادن مگنت» رو بزن و مگنت، لینک مستقیم یا فایل تورنت رو همین‌جا بفرست 👀';
    } else if (!draft.meta) {
      notice = '⏳ اطلاعات فیلم هنوز در راهه؛ وقتی رسید همین پیش‌نمایش خودش پر می‌شه 👀';
    } else if (meta.missing?.length) {
      notice = `⚠️ پیدا نشد: <b>${escapeHtml(missingText(meta.missing))}</b> — با دکمه‌های زیر کاملش کن 👇`;
    }
    return renderEditPreview(env, origin, userId, sess,
      { ui: opts.ui || null, notice });
  }
  const sess = {
    step: 'cover', chatId, draftJobId: draft.jobId, fromQueue: !!opts.fromQueue,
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
    skipKeyboard('skip_cover'), opts.ui || null);
}

// ---- Phase 2: film metadata store + editable preview + merge ----
// meta:<film_key> records extraction results (TTL 7d) so the downloader
// draft (links) and Carter's intake (metadata+cover) can merge in either
// order. Carter's edits (edited:true) are never overwritten by re-extract.
export const metaKey = (filmKey) => `meta:${filmKey}`;
const META_TTL = 7 * 24 * 3600;

async function loadMetaRec(env, filmKey) {
  if (!filmKey) return null;
  try {
    const raw = await storageFor(env).get(metaKey(filmKey));
    return raw ? JSON.parse(raw) : null;
  } catch { return null; }
}

async function saveMetaRec(env, rec) {
  rec.updatedAt = Date.now();
  await storageFor(env).put(metaKey(rec.filmKey), JSON.stringify(rec), { expirationTtl: META_TTL });
}

const META_SCALARS = ['studio', 'series', 'title', 'date', 'coverUrl', 'coverPixhostUrl', 'coverFileId',
  'coverDiag', 'underCoverLine', 'filename', 'note', 'wmPos'];
function mergeMetaFields(base = {}, incoming = {}) {
  const merged = { ...base };
  for (const k of META_SCALARS) if (incoming[k]) merged[k] = incoming[k];
  // Re-extract that confidently found NO main cover clears a previously
  // auto-picked (possibly wrong/suggestion) cover instead of keeping it.
  if (incoming.coverDiag && !incoming.coverUrl && !merged.coverFileId) {
    merged.coverUrl = '';
    merged.coverPixhostUrl = '';
  }
  if (incoming.stars?.length) merged.stars = incoming.stars;
  if (incoming.newRelease !== undefined) merged.newRelease = incoming.newRelease;
  if (incoming.spoiler !== undefined) merged.spoiler = incoming.spoiler;
  if (incoming.watermark !== undefined) merged.watermark = incoming.watermark !== false;
  Object.assign(merged, cleanMetaFields(merged));
  merged.missing = computeMissing(merged);
  return merged;
}

function fillMetaEmptyOnly(base = {}, incoming = {}) {
  const merged = { ...base };
  for (const k of META_SCALARS) if (!merged[k] && incoming[k]) merged[k] = incoming[k];
  if ((!merged.stars || !merged.stars.length) && incoming.stars?.length) {
    merged.stars = incoming.stars;
  }
  if (merged.coverFileId) merged.coverUrl = base.coverUrl || '';
  Object.assign(merged, cleanMetaFields(merged));
  merged.missing = computeMissing(merged);
  return merged;
}

async function upsertMeta(env, { filmKey, slug, nbUrl, meta }) {
  const existing = await loadMetaRec(env, filmKey);
  if (existing?.edited) {
    // Carter's edits win; a late extraction (captcha retry) only fills
    // fields he left empty — never overwrites what he typed.
    if (nbUrl) existing.nbUrl = nbUrl;
    existing.meta = fillMetaEmptyOnly(existing.meta || {}, meta || {});
    await saveMetaRec(env, existing);
    return { rec: existing, deduped: true };
  }
  const rec = {
    filmKey,
    slug: slug || existing?.slug || '',
    nbUrl: nbUrl || existing?.nbUrl || '',
    meta: mergeMetaFields(existing?.meta || {}, meta || {}),
    status: existing?.status === 'published' ? 'published' : 'ready',
    edited: false,
    draftJobId: existing?.draftJobId || null,
    createdAt: existing?.createdAt || Date.now(),
    updatedAt: Date.now(),
  };
  await saveMetaRec(env, rec);
  return { rec, deduped: !!existing };
}

// Repair a stored meta whose fields absorbed the UPDATED marker
// (pre-fix drafts): clean studio/series/title/stars/under-cover line
// in place and rebuild a polluted filename from the cleaned fields.
// Everything else (cover, edits, queue state) is untouched.
export function cleanMetaFields(meta) {
  if (!meta || typeof meta !== 'object') return meta;
  const out = { ...meta };
  for (const k of ['studio', 'series', 'title', 'underCoverLine']) {
    if (typeof out[k] === 'string') out[k] = stripUpdatedMarker(out[k]);
  }
  if (Array.isArray(out.stars)) {
    out.stars = out.stars
      .map((s) => stripUpdatedMarker(String(s).trim())).filter(Boolean);
  }
  if (typeof out.filename === 'string' && out.filename) {
    const cleaned = out.filename.replace(
      /^(@Janfadaxxx\s+)[\[\(\{]*\s*UPDATED\b[\s\]\)\}>]*\s*(?:[-–—:|]\s*)?/i, '$1');
    out.filename = cleaned !== out.filename
      ? (filmFilename(out.stars || [], out.title || '', out.underCoverLine || '')
        || cleaned)
      : out.filename;
  }
  return out;
}

export function sanitizeMetadata(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const m = (raw.meta && typeof raw.meta === 'object') ? raw.meta : raw;
  const meta = {
    studio: joinSiteName(String(m.studio || '').slice(0, 80)),
    series: joinSiteName(String(m.series || '').slice(0, 80)),
    title: String(m.title || '').trim().slice(0, 200),
    stars: Array.isArray(m.stars)
      ? m.stars.map((s) => String(s).trim()).filter(Boolean).slice(0, 20) : [],
    date: parseReleasedDate(m.date || ''),
    coverUrl: isHttpsUrl(m.coverUrl || m.cover_url || '') ? String(m.coverUrl || m.cover_url).trim() : '',
    coverPixhostUrl: pixhostShowUrl(m.coverPixhostUrl || m.cover_pixhost_url || ''),
    coverFileId: String(m.coverFileId || ''),
    underCoverLine: String(m.underCoverLine || '').trim().slice(0, 300),
    filename: String(m.filename || '').trim().slice(0, 300),
    note: String(m.note || '').slice(0, 500),
    newRelease: m.newRelease !== false,
    spoiler: !!m.spoiler,
    watermark: m.watermark !== false,
    wmPos: WM_POSITIONS.includes(m.wmPos) ? m.wmPos : 'tl',
  };
  Object.assign(meta, cleanMetaFields(meta));
  if (!meta.filename) meta.filename = filmFilename(meta.stars, meta.title, meta.underCoverLine);
  meta.missing = computeMissing(meta);
  const empty = !meta.studio && !meta.title && !meta.stars.length && !meta.date && !meta.coverUrl;
  return empty ? null : meta;
}

export function linksComplete(data) {
  const d0 = (data?.downloads || [])[0] || {};
  return !!(data?.screenshots && data?.teaser && (d0.fileUrl || d0.url) && d0.directUrl);
}

const MISSING_FA = {
  studio: 'شرکت', title: 'عنوان', stars: 'بازیگرها', date: 'تاریخ',
  coverUrl: 'کاور', underCoverLine: 'خط زیر کاور (اسم فایل بازسازی شد)',
};
const missingText = (missing) => (missing || [])
  .map((k) => MISSING_FA[k] || k).join('، ');

function dataFromMeta(meta, links) {
  const data = {
    ...freshData(),
    studio: meta.studio || '', series: meta.series || '',
    title: meta.title || '', stars: meta.stars || [], date: meta.date || '',
    coverUrl: meta.coverUrl || '', coverPixhostUrl: meta.coverPixhostUrl || '',
    coverFileId: meta.coverFileId || '',
    newRelease: meta.newRelease !== false, note: meta.note || '',
    spoiler: !!meta.spoiler, watermark: meta.watermark !== false,
    wmPos: meta.wmPos || 'tl',
  };
  if (links) {
    data.screenshots = links.screenshot || '';
    data.teaser = links.teaser || '';
    data.qualityMode = 'single';
    data.downloads = [{ label: links.label || '', fileUrl: links.video || '', directUrl: links.direct || '' }];
  }
  return data;
}

// Persist Carter's edits back to meta:<film_key> (+ draft copy) so a
// later merge uses his version, never the raw extraction.
async function syncMetaFromSession(env, userId, sess) {
  const d = sess.data;
  const filename = filmFilename(d.stars, d.title, '');
  if (sess.auto) {
    sess.auto.filename = filename || sess.auto.filename || '';
    sess.auto.missing = computeMissing(d, { underCover: false });
  }
  const filmKey = sess.auto?.filmKey;
  if (filmKey) {
    const rec = await loadMetaRec(env, filmKey);
    if (rec) {
      rec.meta = {
        ...rec.meta,
        studio: d.studio, series: d.series, title: d.title, stars: d.stars,
        date: d.date, coverUrl: d.coverUrl || '', coverPixhostUrl: d.coverPixhostUrl || '', coverFileId: d.coverFileId || '',
        layout:d.layout||0,
        note: d.note || '', newRelease: d.newRelease !== false,
        spoiler: !!d.spoiler, watermark: d.watermark !== false,
        wmPos: d.wmPos || 'tl',
        filename: sess.auto.filename,
        missing: computeMissing(d, { underCover: false }),
      };
      rec.edited = true;
      if (rec.status !== 'published') rec.status = 'ready';
      await saveMetaRec(env, rec).catch((e) => console.error(`meta sync: ${e.message}`));
    }
  }
  if (sess.draftJobId) {
    const draft = await loadDraft(env, sess.draftJobId).catch(() => null);
    if (draft && draft.status !== 'published') {
      draft.meta = {
        ...(draft.meta || {}),
        studio: d.studio, series: d.series, title: d.title, stars: d.stars,
        date: d.date, coverUrl: d.coverUrl || '', coverPixhostUrl: d.coverPixhostUrl || '', coverFileId: d.coverFileId || '',
        layout:d.layout||0,
        note: d.note || '', newRelease: d.newRelease !== false,
        spoiler: !!d.spoiler, watermark: d.watermark !== false,
        wmPos: d.wmPos || 'tl',
        filename: sess.auto?.filename || draft.meta?.filename || '',
        missing: computeMissing(d, { underCover: false }),
      };
      draft.title = d.title || draft.title;
      if (d.duration !== undefined) draft.duration = sanitizeDuration(d.duration);
      const coverKey = coverSourceKey(d);
      const storedPhoto = storedCoverPhotoId(draft, d)
        || (watermarkOn(d) && sess.watermarkPhotoId
          && sess.watermarkCoverKey === coverKey ? sess.watermarkPhotoId : '')
        || (watermarkOn(d) && sess.previewWatermark
          && sess.previewCoverKey === coverKey ? sess.previewFileId : '');
      if (storedPhoto) {
        draft.coverPhotoId = storedPhoto;
        draft.coverPhotoKey = coverKey;
      } else if (draft.coverPhotoKey !== coverKey) {
        draft.coverPhotoId = '';
        draft.coverPhotoKey = '';
      }
      if (draft.publishData || draft.pendingPublish) {
        draft.publishData = {
          ...(draft.publishData || {}),
          data: { ...d },
          caption: buildCaption(d),
          spoiler: !!d.spoiler,
          photoId: watermarkOn(d) ? (storedPhoto || '') : originalCoverPhoto(d),
        };
      }
      if (draft.pendingPublish) {
        draft.pendingPublish = {
          ...draft.pendingPublish, data: { ...d },
          caption: buildCaption(d), spoiler: !!d.spoiler, coverKey,
        };
      }
      await saveDraft(env, draft).catch(() => {});
    }
  }
}

// One clean preview for NaughtyBlog covers (Reza live 2026-12-23):
// the preview used to appear with the low-quality Pixhost thumb and
// swap to the HQ JPG seconds later. Now, when the HQ cover is still
// processing, the same message shows a waiting state and the preview
// is presented ONCE with the HQ cover. Bounded wait: 45s from cover
// processing start (runner typically lands ~22s); on failure/timeout
// the preview presents with the previous thumb + Persian diagnostic,
// so posting is never blocked. A cover Reza replaces meanwhile, or
// any newer screen, wins — the wait aborts silently.
export const COVER_WAIT_MS = 45 * 1000;
const COVER_WAIT_POLL_MS = 2000;
const COVER_WAIT_TEXT = '⏳ در حال خواندن ناتی‌بلاگ و آماده‌سازی کاور باکیفیت…\nچند ثانیه صبر کن؛ پیش‌نمایش یکجا با کاور کامل میاد 👀';
function previewOpts(sess) {
  return {
    retry: !!(sess.auto?.extractFailed || sess.auto?.nbUrl),
    backToQueue: !!sess.draftJobId,
    scheduledAt: sess.scheduledAt || null,
    publishError: sess.publishError || '',
    waitingMagnet: !!sess.waitingMagnet,
    manual: !!sess.manualDraft,
    draftJobId: sess.draftJobId || '',
  };
}

async function renderEditPreview(env, origin, userId, sess, opts = {}) {
  let d = sess.data;
  if(d.layout==null&&d.studio)d.layout=await opGet(env,'style:'+opNorm(d.studio),0);
  sess.step = 'edit_preview';
  sess.editFlow = true;
  sess.caption = buildCaption(d);
  sess.previewPending = false;
  let kb = editPreviewKeyboard(d, linksComplete(d), previewOpts(sess));
  let hasCover = !!(d.coverFileId || d.coverUrl);
  let coverKey = coverSourceKey(d);
  let ui = opts.ui || null;
  let notice = opts.notice || '';
  if (!notice && sess.coverDiag && /Pixhost/.test(sess.coverDiag)) {
    notice = `🖼 <code>${escapeHtml(sess.coverDiag)}</code>`;
  }
  let draft = null;
  if (hasCover) {
    await ensureSessionWatermark(env, origin, userId, sess).catch(() => null);
    if (sess.draftJobId) {
      draft = await loadDraft(env, sess.draftJobId).catch(() => null);
      const stored = storedCoverPhotoId(draft, d);
      if (stored) {
        sess.watermarkPhotoId = stored;
        sess.watermarkCoverKey = coverKey;
      }
    }
  }
  // HQ cover still processing for an NB film: wait in place (bounded)
  // instead of flashing the thumb first. Manual covers (coverFileId)
  // and watermark-off never wait; each cover waits at most once per
  // session, so later edit renders stay instant.
  const proc0 = draft?.coverProcessing || sess.coverProcessing || {};
  const hqPending = hasCover && watermarkOn(d) && !d.coverFileId
    && !!(d.coverPixhostUrl || pixhostShowUrl(d.coverUrl || ''))
    && !!sess.auto?.nbUrl && opts.coverWait !== false
    && sess.coverWaitedKey !== coverKey
    && !selectedCoverPhoto(d, draft, sess)
    && proc0.status !== 'failed';
  if (hqPending) {
    const waitMs = Number(env.COVER_WAIT_MS) || COVER_WAIT_MS;
    const pollMs = Number(env.COVER_WAIT_POLL_MS) || COVER_WAIT_POLL_MS;
    const startedAt = proc0.startedAt || Date.now();
    const deadline = startedAt + waitMs;
    if (deadline > Date.now()) {
      sess.coverWaitedKey = coverKey;
      sess.previewPending = true;
      const waitUi = ui || (sess.previewMsgId ? {
        chatId: sess.chatId, messageId: sess.previewMsgId,
        isPhoto: !!sess.previewIsPhoto,
      } : null);
      const waitMsg = await showText(env, sess.chatId, COVER_WAIT_TEXT, kb, waitUi)
        .catch(() => null);
      const waitMsgId = waitMsg?.message_id || waitUi?.messageId || null;
      sess.previewMsgId = waitMsgId;
      sess.previewIsPhoto = false;
      await saveSession(env, userId, sess).catch(() => {});
      let outcome = 'timeout';
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, pollMs));
        const fresh = await loadSession(env, userId).catch(() => null);
        // Reza moved on / replaced the cover / edited into a new
        // screen: that newer state owns the chat, abort silently.
        if (!fresh || fresh.draftJobId !== sess.draftJobId
          || fresh.step !== 'edit_preview'
          || coverSourceKey(fresh.data || {}) !== coverKey) {
          return { message_id: waitMsgId, waitingAborted: true };
        }
        Object.assign(sess, fresh);
        sess.coverWaitedKey = coverKey;
        sess.previewPending = true;
        sess.previewMsgId = waitMsgId;
        sess.previewIsPhoto = false;
        if (sess.draftJobId) {
          draft = await loadDraft(env, sess.draftJobId).catch(() => draft);
        }
        const stored = storedCoverPhotoId(draft, sess.data)
          || (sess.watermarkPhotoId
            && sess.watermarkCoverKey === coverKey ? sess.watermarkPhotoId : '');
        if (stored) {
          sess.watermarkPhotoId = stored;
          sess.watermarkCoverKey = coverKey;
          outcome = 'ready';
          break;
        }
        const proc = draft?.coverProcessing || sess.coverProcessing || {};
        if (proc.status === 'failed' && proc.coverKey === coverKey) {
          outcome = 'failed';
          break;
        }
      }
      // Present once, with Reza's latest edits and the waiting
      // message as the in-place target.
      d = sess.data;
      hasCover = !!(d.coverFileId || d.coverUrl);
      coverKey = coverSourceKey(d);
      sess.caption = buildCaption(d);
      sess.previewPending = false;
      kb = editPreviewKeyboard(d, linksComplete(d), previewOpts(sess));
      ui = waitMsgId
        ? { chatId: sess.chatId, messageId: waitMsgId, isPhoto: false }
        : ui;
      if (outcome === 'failed') {
        const err = (draft?.coverProcessing?.error
          || sess.coverProcessing?.error || '').slice(0, 200);
        notice = '⚠️ کاور باکیفیت آماده نشد؛ کاور قبلی رو گذاشتم تا پست گیر نکنه.'
          + (err ? `\n🔍 <code>${escapeHtml(err)}</code>` : '');
      } else if (outcome === 'timeout') {
        notice = '⏳ کاور باکیفیت دیر رسید؛ فعلاً کاور قبلی رو گذاشتم و وقتی آماده شد خودش جایگزین می‌شه.';
      }
      if (sess.coverDiag && /Pixhost/.test(sess.coverDiag)
        && outcome === 'ready' && !notice) {
        notice = `🖼 <code>${escapeHtml(sess.coverDiag)}</code>`;
      }
    }
  }
  const captionText = () => {
    const head = notice ? `${notice}

` : '';
    const withHead = `${head}👀 <b>پیش‌نمایش پست</b>

${sess.caption}`;
    if (captionVisibleLength(withHead) <= CAPTION_LIMIT) return withHead;
    const bare = head + sess.caption;
    return captionVisibleLength(bare) <= CAPTION_LIMIT ? bare : sess.caption;
  };
  if (hasCover && captionVisibleLength(sess.caption) <= CAPTION_LIMIT) {
    const photo = selectedCoverPhoto(d, draft, sess)
      || instantCoverPhoto(d, draft);
    // In-place: edit the existing preview photo message (media swap
    // covers watermark on/off + cover replace), or the tapped photo
    // message. Only a text->photo transition needs delete+send.
    const targetId = (sess.previewIsPhoto && sess.previewMsgId)
      ? sess.previewMsgId
      : (ui?.isPhoto ? ui.messageId : null);
    if (targetId && photo) {
      try {
        const msg = await tg(env, 'editMessageMedia', {
          chat_id: sess.chatId, message_id: targetId,
          media: {
            type: 'photo', media: photo, caption: captionText(),
            parse_mode: 'HTML', has_spoiler: !!d.spoiler,
          },
          reply_markup: kb,
        });
        sess.previewMsgId = targetId;
        sess.previewFileId = msg?.photo?.at(-1)?.file_id || photo;
        sess.previewCoverKey = coverKey;
        sess.previewWatermark = watermarkOn(d)
          && photo === selectedCoverPhoto(d, draft, sess);
        sess.previewIsPhoto = true;
        await saveSession(env, userId, sess);
        return { message_id: targetId, edited: true };
      } catch (e) {
        if (notModified(e)) {
          sess.previewMsgId = targetId;
          sess.previewIsPhoto = true;
          await saveSession(env, userId, sess);
          return { message_id: targetId, edited: true };
        }
        // fall through: replace with a fresh photo message below
        sess.previewMsgId = null;
        sess.previewIsPhoto = false;
      }
    }
    try {
      if (ui?.messageId && !ui.isPhoto) {
        await tg(env, 'deleteMessage',
          { chat_id: sess.chatId, message_id: ui.messageId }).catch(() => {});
      }
      const msg = await tg(env, 'sendPhoto', {
        chat_id: sess.chatId, photo, caption: captionText(),
        parse_mode: 'HTML', ...(d.spoiler ? { has_spoiler: true } : {}),
        reply_markup: kb,
      });
      sess.previewMsgId = msg?.message_id || null;
      sess.previewFileId = msg?.photo?.at(-1)?.file_id || photo;
      sess.previewCoverKey = coverKey;
      sess.previewWatermark = watermarkOn(d)
        && photo === selectedCoverPhoto(d, draft, sess);
      sess.previewIsPhoto = true;
      await saveSession(env, userId, sess);
      return msg;
    } catch (e) {
      sess.previewFileId = '';
      sess.previewCoverKey = '';
      sess.previewIsPhoto = false;
      notice = `⚠️ عکس کاور ارسال نشد؛ پیش‌نمایش متنیه.
🔍 <code>${escapeHtml(e.message)}</code>`;
    }
  } else if (hasCover) {
    notice = '⚠️ کپشن از سقف کپشن عکس بلندتره؛ پی‌نوشت رو کوتاه کن. فعلاً پیش‌نمایش متنیه.';
  }
  const textUi = ui || (sess.previewMsgId ? {
    chatId: sess.chatId, messageId: sess.previewMsgId,
    isPhoto: !!sess.previewIsPhoto,
  } : null);
  const msg = await showText(env, sess.chatId,
    `${notice ? notice + '\n\n' : ''}👀 <b>پیش‌نمایش پست</b>\n\n${sess.caption}`,
    kb, textUi);
  sess.previewMsgId = msg?.message_id || null;
  sess.previewFileId = '';
  sess.previewIsPhoto = false;
  sess.previewPending = false;
  await saveSession(env, userId, sess);
  return msg;
}

// Caption-only edit: update the existing preview message in place;
// fall back to a fresh preview if Telegram refuses.
async function updateEditPreviewCaption(env, origin, userId, sess, ui = null) {
  const d = sess.data;
  sess.step = 'edit_preview';
  sess.caption = buildCaption(d);
  const draft = sess.draftJobId
    ? await loadDraft(env, sess.draftJobId).catch(() => null) : null;
  const desiredPhoto = selectedCoverPhoto(d, draft, sess)
    || originalCoverPhoto(d);
  if (desiredPhoto && sess.previewIsPhoto && sess.previewFileId
    && desiredPhoto !== sess.previewFileId) {
    return renderEditPreview(env, origin, userId, sess, { ui });
  }
  const kb = editPreviewKeyboard(d, linksComplete(d), previewOpts(sess));
  if (sess.previewMsgId && !sess.previewPending) {
    try {
      if (sess.previewIsPhoto) {
        await tg(env, 'editMessageCaption', {
          chat_id: sess.chatId, message_id: sess.previewMsgId,
          caption: sess.caption, parse_mode: 'HTML', reply_markup: kb,
        });
      } else {
        await tg(env, 'editMessageText', {
          chat_id: sess.chatId, message_id: sess.previewMsgId,
          text: `👀 <b>پیش‌نمایش پست</b>\n\n${sess.caption}`,
          parse_mode: 'HTML', reply_markup: kb,
        });
      }
      await saveSession(env, userId, sess);
      return;
    } catch (e) {
      if (/not modified/i.test(e.message)) { await saveSession(env, userId, sess); return; }
    }
  }
  return renderEditPreview(env, origin, userId, sess, { ui });
}

// Stored publish/schedule choice. New choices carry watermarkGate:
// they execute when the watermarked cover lands, or instantly with the
// original cover when Carter taps «خاموش کردن واترمارک و ادامه»
// (forceOff). Legacy pending choices (pre-watermark-toggle) execute
// instantly with the existing cover, exactly as before.
async function executeStoredPending(env, origin, draft, userId, chatId, opts = {}) {
  const pending = draft?.pendingPublish;
  if (!pending) return null;
  const data = { ...freshData(), ...(pending.data || {}) };
  if (opts.forceOff || !pending.watermarkGate) data.watermark = false;
  if (pending.watermarkGate && watermarkOn(data)
    && originalCoverPhoto(data) && !storedCoverPhotoId(draft, data)) {
    const out = await ensureDraftWatermark(env, origin, draft,
      { data, userId, chatId, force: !!opts.forceRetry });
    if (out.status === 'failed' && opts.notify !== false) {
      await sendWatermarkWait(env, chatId, draft.jobId,
        { error: out.error, pending: true, action: pending.action })
        .catch(() => {});
    }
    return { waiting: 'watermark', status: out.status };
  }
  const photoId = selectedCoverPhoto(data, draft) || originalCoverPhoto(data);
  draft.publishData = {
    data, caption: refreshStats(pending.caption) || buildCaption(data),
    spoiler: !!pending.spoiler, photoId,
  };
  if (draft.meta) draft.meta = { ...draft.meta, watermark: data.watermark !== false };
  draft.pendingPublish = null;
  if (opts.forceOff) draft.coverProcessing = null;
  await saveDraft(env, draft);
  if (pending.action === 'schedule') {
    return scheduleDraft(env, draft, userId, chatId, opts.ui || null);
  }
  return publishQueuedDraft(env, draft, Date.now(), {
    origin, userId, chatId, action: 'now', ui: opts.ui || null,
  });
}

async function scheduleDraft(env, draft, userId, chatId, ui = null) {
  const fresh = await loadDraft(env, draft.jobId).catch(() => null) || draft;
  if (fresh.status === 'published') return { skipped: 'published' };
  fresh.publishError = '';
  let slot;
  if (fresh.publishState === 'scheduled' && fresh.scheduledAt) {
    slot = fresh.scheduledAt;
  } else {
    const [drafts, settings] = await Promise.all([
      listQueueDrafts(env), loadQueueSettings(env),
    ]);
    slot = nextSlotAt({
      now: Date.now(), intervalMin: settings.intervalMin,
      startAt: settings.startAt,
      scheduledAts: drafts.filter((x) => x.jobId !== fresh.jobId
        && x.publishState === 'scheduled').map((x) => x.scheduledAt),
    });
    slot=await opLimit(env,slot,drafts.filter(x=>x.jobId!==fresh.jobId&&x.publishState==='scheduled').map(x=>x.scheduledAt));
    fresh.scheduledAt = slot;
  }
  fresh.publishState = 'scheduled';
  fresh.pendingPublish = null;
  await saveDraft(env, fresh);
  if (userId) {
    const cur = await loadSession(env, userId).catch(() => null);
    if (cur?.draftJobId === fresh.jobId) await clearSession(env, userId).catch(() => {});
  }
  const settings = await loadQueueSettings(env);
  await showText(env, chatId,
    `🗓 <b>رفت تو صف زمان‌بندی</b>\n🎬 <code>${escapeHtml(queueItemTitle(fresh))}</code>\n` +
    `🕐 انتشار: <b>${tehranDayLabel(slot)} ساعت ${tehranHHMM(slot)} تهران</b> (${escapeHtml(tehranTime(slot))})\n` +
    (settings.paused
      ? '⏸ ولی انتشار زمان‌بندی‌شده الان متوقفه؛ از صف «▶️ ادامه» رو بزن تا سر وقت منتشر بشه.'
      : 'سر وقت خودش منتشر می‌شه؛ از صف می‌تونی لغوش کنی یا همین حالا منتشرش کنی 👀'),
    { inline_keyboard: [
      [btn('🗓 صف انتشار', 'queue_list', 'primary'), btn('🏠 پنل', 'panel')],
    ] }, ui);
  return { scheduled: true, scheduledAt: slot };
}

async function executePendingDraft(env, origin, draft, userId, chatId, opts = {}) {
  return executeStoredPending(env, origin, draft, userId, chatId, opts);
}

// Shared publish path (manual preview + edit-flow «ثبت»).
// authoritative=true (edit flow): caption + spoiler come from session
// data only — toggling spoiler OFF must publish unspoilered even though
// the preview message still carries has_media_spoiler.
async function publishSession(env, origin, userId, chatId, sess, cqMessage, opts = {}) {
  const d = sess.data;
  const ui = cqMessage?.message_id ? {
    chatId, messageId: cqMessage.message_id, isPhoto: !!cqMessage.photo,
  } : null;
  let lockDraft = null;
  let prevPublishState = '';
  if (sess.draftJobId) {
    const draft = await loadDraft(env, sess.draftJobId).catch(() => null);
    if (draft?.status === 'published') {
      await showText(env, chatId, '✅ این فیلم قبلاً منتشر شده؛ دوباره منتشر نمی‌شه.', await panelKeyboardFor(env), ui);
      return false;
    }
    if (draft?.publishState === 'publishing'
      && Date.now() - (draft.publishingAt || 0) < 10 * 60 * 1000) {
      await showText(env, chatId, '⏳ این پست همین الان در حال انتشاره؛ دوباره منتشر نمی‌شه.',
        { inline_keyboard: [[btn('🗓 صف انتشار', 'queue_list', 'primary')]] }, ui);
      return false;
    }
    if (draft && watermarkOn(d) && originalCoverPhoto(d)
      && !watermarkReady(d, draft, sess)) {
      const out = await ensureDraftWatermark(env, origin, draft,
        { data: d, userId, chatId });
      const fresh = await loadDraft(env, draft.jobId).catch(() => draft);
      if (!storedCoverPhotoId(fresh, d)) {
        fresh.pendingPublish = {
          action: 'now', data: { ...d }, caption: buildCaption(d),
          spoiler: !!d.spoiler, coverKey: coverSourceKey(d),
          watermarkGate: true, userId: String(userId), chatId,
          requestedAt: Date.now(),
        };
        fresh.publishData = {
          data: { ...d }, caption: buildCaption(d),
          spoiler: !!d.spoiler, photoId: '',
        };
        await saveDraft(env, fresh).catch(() => {});
        await syncMetaFromSession(env, userId, sess).catch(() => {});
        await sendWatermarkWait(env, chatId, fresh.jobId, {
          error: out.status === 'failed' ? out.error : '',
          pending: true, action: 'now', ui,
        });
        return false;
      }
      lockDraft = fresh;
    } else if (draft) {
      lockDraft = draft;
    }
    if (lockDraft) {
      const draft = lockDraft;
      prevPublishState = draft.publishState || '';
      draft.publishState = 'publishing';
      draft.publishingAt = Date.now();
      const photoId = selectedCoverPhoto(d, draft, sess)
        || originalCoverPhoto(d);
      draft.publishData = {
        data: { ...d }, caption: buildCaption(d), spoiler: !!d.spoiler,
        photoId,
      };
      if (watermarkOn(d) && photoId && coverSourceKey(d)) {
        draft.coverPhotoId = photoId;
        draft.coverPhotoKey = coverSourceKey(d);
      }
      await saveDraft(env, draft).catch(() => {});
    }
  } else if (watermarkOn(d) && originalCoverPhoto(d)
    && !watermarkReady(d, null, sess)) {
    const out = await ensureSessionWatermark(env, origin, userId, sess);
    if (!watermarkReady(d, null, sess)) {
      sess.pendingPublish = 'now';
      await saveSession(env, userId, sess).catch(() => {});
      await sendWatermarkWait(env, chatId, '', {
        error: out.status === 'failed' ? out.error : '',
        pending: true, action: 'now', ui,
      });
      return false;
    }
  }
  const releaseLock = async () => {
    if (!lockDraft) return;
    lockDraft.publishState = prevPublishState;
    await saveDraft(env, lockDraft).catch(() => {});
  };
  const photoId = selectedCoverPhoto(d, lockDraft, sess)
    || originalCoverPhoto(d);
  const caption = opts.authoritative
    ? buildCaption(d)
    : refreshStats(sess.caption || captionFromMessage(cqMessage));
  const spoiler = opts.authoritative ? !!d.spoiler : (d.spoiler || !!cqMessage?.has_media_spoiler);
  const retryCb = opts.authoritative ? 'edit_submit' : 'publish';
  if (!caption) {
    await releaseLock();
    await showText(env, chatId, '⚠️ متن پست پیدا نشد؛ ساخت پست رو از اول انجام بده.',
      { inline_keyboard: [[btn('✏️ ساخت از اول', 'restart', 'primary')], cancelRow()] }, ui);
    return false;
  }
  try {
    const warning=await opCheck(env,d);
    if(warning){await releaseLock();await send(env,chatId,'⛔ '+warning);return false;}
    const buttons = channelButtons(d);
    const msg = photoId
      ? await tg(env, 'sendPhoto', {
          chat_id: env.CHANNEL_ID, photo: photoId, caption, parse_mode: 'HTML',
          ...(spoiler ? { has_spoiler: true } : {}), reply_markup: buttons,
        })
      : await tg(env, 'sendMessage', {
          chat_id: env.CHANNEL_ID, text: caption, parse_mode: 'HTML', reply_markup: buttons,
        });
    await opRecord(env,d,msg).catch(()=>console.error('post index'));
    await storeSnapshot(env, snapshotFromMessage(
      { ...msg, reply_markup: buttons, has_media_spoiler: spoiler }, msg.message_id,
    )).catch((e) => console.error(`backup snapshot: ${e.message}`));
    await clearSession(env, userId);
    if (lockDraft) {
      lockDraft.status = 'published';
      lockDraft.publishState = 'published';
      lockDraft.publishedAt = Date.now();
      lockDraft.channelMessageId = msg.message_id;
      lockDraft.publishError = '';
      lockDraft.pendingPublish = null;
      lockDraft.coverProcessing = null;
      await saveDraft(env, lockDraft).catch(() => {});
    }
    const filmKey = sess.auto?.filmKey;
    if (filmKey) {
      const rec = await loadMetaRec(env, filmKey).catch(() => null);
      if (rec) { rec.status = 'published'; await saveMetaRec(env, rec).catch(() => {}); }
    }
    const link = String(env.CHANNEL_ID).startsWith('@')
      ? `\n🔗 https://t.me/${String(env.CHANNEL_ID).slice(1)}/${msg.message_id}` : '';
    await showText(env, chatId, `✅ پست توی کانال منتشر شد 🎉${link}`, await panelKeyboardFor(env), ui);
    return true;
  } catch (e) {
    if (lockDraft) {
      // Stays in the queue with an error state + retry, never lost.
      lockDraft.publishState = 'error';
      lockDraft.publishError = e.message;
      await saveDraft(env, lockDraft).catch(() => {});
      sess.publishError = e.message;
      sess.scheduledAt = null;
      await saveSession(env, userId, sess).catch(() => {});
    }
    await showText(env, chatId,
      `❌ انتشار انجام نشد.\n🔍 خطا: <code>${escapeHtml(e.message)}</code>\n` +
      'مطمئن شو ربات ادمین کاناله و اجازه ارسال پست داره.' +
      (lockDraft ? '\nپست توی صف انتشار با وضعیت «خطای انتشار» موند؛ از اونجا یا با دکمه زیر دوباره تلاش کن 👇' : ''),
      { inline_keyboard: [
        [btn('📢 تلاش دوباره برای انتشار', lockDraft ? 'queue_pubnow' : retryCb, 'success')],
        ...(lockDraft ? [[btn('🗓 صف انتشار', 'queue_list')]] : []),
        cancelRow(),
      ] }, ui);
    return false;
  }
}

// POST /internal/extract { nb_url } — downloader (or intake) gets
// pending + film_key immediately (or cached meta); caller polls until
// the runner callback upserts meta:<film_key> for the merge.
export async function handleInternalExtract(request, env, origin = '') {
  if (!env.AUTO_KEY || request.headers.get('x-auto-key') !== env.AUTO_KEY) {
    return Response.json({ ok: false, error: 'forbidden' }, { status: 403 });
  }
  const body = await request.json().catch(() => ({}));
  const nbUrl = String(body.nb_url || body.url || '').trim();
  if (!isNaughtyBlogUrl(nbUrl)) {
    return Response.json({ ok: false, error: 'bad_nb_url' }, { status: 400 });
  }
  const out = await extractMeta(env, origin, nbUrl, { purpose: 'downloader', retry: body.retry === true });
  if (out.status === 'pending') {
    // Runner extraction in flight; caller polls this endpoint again.
    return Response.json({
      ok: true, pending: true, film_key: out.filmKey, meta: null, diag: out.diag,
    });
  }
  if (out.status !== 'ok') {
    return Response.json({ ok: false, error: 'extract_failed', diag: out.diag }, { status: 502 });
  }
  return Response.json({
    ok: true, film_key: out.filmKey, meta: out.rec.meta,
    missing: out.rec.meta.missing || [], deduped: !!out.deduped, diag: out.diag,
  });
}

// Stage 1 removed (Carter, 2026-12-19): the NB link no longer comes to
// this bot first. One NB+magnet message to the downloader is the whole
// intake; the complete preview arrives here automatically.
const NB_HINT =
  '🤖 دیگه لازم نیست لینک ناتی‌بلاگ رو اول اینجا بفرستی ✅\n' +
  'لینک ناتی‌بلاگ + مگنت تورنت رو با هم توی <b>یه پیام</b> به ربات دانلودر بده؛ ' +
  'دانلود که تموم شد و لینک‌ها ساخته شدن، پیش‌نمایش کامل با کاور و اطلاعات و هر چهار لینک خودش اینجا میاد و فقط ویرایش/سانسور و «✅ ثبت» می‌مونه 😈';
async function nbHint(env, chatId, ui = null) {
  return showText(env, chatId, NB_HINT, await panelKeyboardFor(env), ui);
}

// Fill only empty session fields from landed metadata (Carter's edits
// and a manually replaced cover are never overwritten).
function fillSessionFromMeta(sess, meta) {
  const d = sess.data;
  if(meta.layout!=null)d.layout=meta.layout;
  if (!d.studio && meta.studio) d.studio = meta.studio;
  if (!d.series && meta.series) d.series = meta.series;
  if (!d.title && meta.title) d.title = meta.title;
  if ((!d.stars || !d.stars.length) && meta.stars?.length) d.stars = meta.stars;
  if (!d.date && meta.date) d.date = meta.date;
  // Auto-sourced cover (no manual photo) is replaced by a re-extract:
  // this rescues a wrong suggestion cover already sitting in the
  // preview. A manually replaced cover (coverFileId) always wins.
  if (!d.coverFileId && meta.coverUrl && d.coverUrl !== meta.coverUrl) {
    d.coverUrl = meta.coverUrl;
    d.coverPixhostUrl = meta.coverPixhostUrl || pixhostShowUrl(meta.coverUrl);
    d.watermark = true;
    sess.previewFileId = '';
    sess.watermarkPhotoId = '';
    sess.watermarkCoverKey = '';
    sess.coverProcessing = null;
  } else if (!d.coverFileId && !meta.coverUrl && meta.coverDiag && d.coverUrl) {
    d.coverUrl = '';
    d.coverPixhostUrl = '';
    sess.previewFileId = '';
    sess.watermarkPhotoId = '';
    sess.watermarkCoverKey = '';
    sess.coverProcessing = null;
  }
  if (!d.coverFileId && meta.coverFileId) d.coverFileId = meta.coverFileId;
  sess.auto = sess.auto || {};
  if (meta.coverUrl) sess.auto.coverUrl = meta.coverUrl;
  sess.auto = sess.auto || {};
  if (meta.filename) sess.auto.filename = meta.filename;
  sess.auto.missing = meta.missing || [];
  sess.auto.extractFailed = false;
  sess.auto.extractPending = false;
  sess.auto.extractDiag = '';
}

// «🔁 تلاش دوباره» inside the preview: re-extract without touching the
// session, links, or Carter's edits. Success fills this same preview
// (handleNbExtractDone); failure re-renders with diag + retry again.
async function retryNbExtract(env, origin, userId, chatId, sess, ui = null) {
  const url = sess?.auto?.nbUrl;
  if (!url) return showText(env, chatId,
    '⚠️ لینک ناتی‌بلاگ این پیش‌نمایش پیدا نشد؛ فیلدها رو دستی کامل کن.', await panelKeyboardFor(env), ui);
  const out = await extractMeta(env, origin, url, { purpose: 'downloader', retry: true });
  if (out.status === 'ok' && out.rec?.meta) {
    fillSessionFromMeta(sess, out.rec.meta);
    await saveSession(env, userId, sess);
    return renderEditPreview(env, origin, userId, sess,
      { ui, notice: '✅ اطلاعات فیلم از ناتی‌بلاگ خونده شد و توی پیش‌نمایش نشست 👇' });
  }
  if (out.status === 'pending') {
    if (sess.draftJobId && sess.auto.filmKey) {
      const nbJob = await loadNbJob(env, sess.auto.filmKey).catch(() => null);
      if (nbJob && nbJob.draftJobId !== sess.draftJobId) {
        nbJob.draftJobId = sess.draftJobId;
        await saveNbJob(env, nbJob).catch(() => {});
      }
    }
    sess.auto.extractPending = true;
    sess.auto.extractFailed = false;
    await saveSession(env, userId, sess);
    return renderEditPreview(env, origin, userId, sess,
      { ui, notice: '⏳ دوباره دارم اطلاعات رو از ناتی‌بلاگ می‌خونم؛ حدود یک دقیقه صبر کن، همین پیش‌نمایش خودش پر می‌شه 👀' });
  }
  sess.auto.extractFailed = true;
  sess.auto.extractPending = false;
  sess.auto.extractDiag = (out.diag || []).join(' | ').slice(0, 500);
  await saveSession(env, userId, sess);
  return renderEditPreview(env, origin, userId, sess, { ui,
    notice: '❌ باز هم خونده نشد؛ سایت هنوز کپچا داره.' +
      (sess.auto.extractDiag ? `\n🔍 <code>${escapeHtml(sess.auto.extractDiag)}</code>` : '') +
      '\nفیلدها رو دستی کامل کن یا بعداً دوباره تلاش کن 👇' });
}

// Ready metas that could belong to a links-only draft (ambiguous merge).
async function listReadyMetas(env, excludeDraftJobId) {
  if (!storageFor(env).list) return [];
  try {
    const { keys } = await storageFor(env).list({ prefix: 'meta:' });
    const recs = [];
    for (const k of keys.slice(0, 50)) {
      const rec = await loadMetaRec(env, k.name.slice('meta:'.length));
      if (rec?.status === 'ready' && rec.draftJobId !== excludeDraftJobId
        && !rec.draftJobId) recs.push(rec);
    }
    return recs.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)).slice(0, 5);
  } catch (e) {
    console.error(`listReadyMetas: ${e.message}`);
    return [];
  }
}

const attachCallback = (jobId, filmKey) => {
  const cb = `draft_attach:${jobId}:${filmKey}`;
  // Telegram callback_data cap is 64 bytes; long job ids use the short form.
  return cb.length <= 64 ? cb : `da:${jobId}:${filmKey}`;
};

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

// Core export: build JSON from stored snapshots and send as document.
export async function exportBackupFile(env, chatId, caption) {
  const ids = await mergedIndex(env);
  const posts = [];
  const store = storageFor(env);
  for (let i = 0; i < ids.length; i += 50) {
    const chunk = ids.slice(i, i + 50);
    const raws = typeof store.getMany === 'function'
      ? [...(await store.getMany(chunk.map((id) => `bk:post:${id}`))).values()]
      : await Promise.all(chunk.map((id) => store.get(`bk:post:${id}`)));
    for (const raw of raws) { try { if (raw) posts.push(JSON.parse(raw)); } catch { /* skip */ } }
  }
  const job = await loadJob(env, 'bk');
  const data = buildBackupExport(posts, {
    channelId: mainChatId(env),
    scan: job ? { status: job.status, nextId: job.nextId, found: job.found || 0 } : null,
  });
  const form = new FormData();
  form.append('chat_id', String(chatId));
  form.append('document', new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }), backupFilename());
  form.append('caption', caption);
  form.append('parse_mode', 'HTML');
  form.append('reply_markup', JSON.stringify({
    inline_keyboard: [[btn('💾 بکاپ گرفتن', 'bk_go', 'success')], [btn('♻️ بازیابی کانال', 'rs_menu', 'primary'), btn('🏠 پنل', 'panel')]],
  }));
  await tgUpload(env, 'sendDocument', form);
  return data;
}

// Tap «💾 بکاپ گرفتن» -> backup JSON file within seconds.
export async function sendBackupFile(env, origin, ctx, chatId) {
  const scanStatus = await ensureBackgroundScan(env, origin, ctx, chatId).catch(() => 'unknown');
  const ids = await loadIndex(env);
  const job = await loadJob(env, 'bk');
  const incomplete = scanStatus === 'running' || job?.status === 'running';
  const caption =
    `💾 <b>فایل بکاپ کانال جانفدا</b>\n\n` +
    `🗄 تعداد پست: <b>${ids.length}</b>` +
    (ids.length ? `\n🔢 از پست ${ids[0]} تا ${ids.at(-1)}` : '') +
    `\n📅 تاریخ بکاپ: ${tehranTime(Date.now())}` +
    (incomplete
      ? '\n\n⏳ بکاپ‌گیری پس‌زمینه هنوز در جریانه؛ این فایل پست‌های ذخیره‌شده تا الانه. ' +
        'وقتی کامل شد بهت پیام می‌دم، دوباره «💾 بکاپ گرفتن» رو بزن تا فایل به‌روز بیاد.'
      : '\n\n✅ بکاپ کامله. این فایل رو نگه دار؛ برای بازیابی کافیه همین فایل رو برای ربات بفرستی.');
  return exportBackupFile(env, chatId, caption);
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
    await storageFor(env).put(`bk:post:${id}`, JSON.stringify(snap));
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
async function showBackupMenu(env, chatId, origin, ui = null, note = '') {
  await ensureWebhook(env, origin);
  const ids = await loadIndex(env);
  const job = await loadJob(env, 'bk');
  const daily = await loadDaily(env);
  const running = job?.status === 'running';
  return showText(env, chatId,
    (note ? note + '\n\n' : '') + `💾 <b>بکاپ کانال اصلی جانفدا</b>\n\n` +
    `🗄 پست ذخیره‌شده: <b>${ids.length}</b>` +
    (ids.length ? ` (از ${ids[0]} تا ${ids.at(-1)})` : '') +
    `\n📌 وضعیت: ${running ? 'بکاپ پس‌زمینه در حال انجامه ⏳' : 'آماده ✅'}` +
    `\n🌙 بکاپ روزانه خودکار: هر روز ساعت ۰۳:۳۰ تهران` +
    (daily?.lastRunAt ? `\n🕐 آخرین اجرای بکاپ روزانه: ${escapeHtml(tehranTime(daily.lastRunAt))} (${escapeHtml(daily.status || '—')})` : '\n🕐 بکاپ روزانه هنوز اجرا نشده') +
    (daily?.lastSuccessAt ? `\n✅ آخرین بکاپ روزانه موفق: ${escapeHtml(tehranTime(daily.lastSuccessAt))} — مجموع ${daily.total ?? ids.length} پست، جدید: ${daily.lastFound ?? 0}` : '') +
    (daily?.lastFileAt ? `\n📄 آخرین فایل بکاپ روزانه ارسال‌شده: ${escapeHtml(tehranTime(daily.lastFileAt))}` : '') +
    (daily?.error ? `\n⚠️ خطای آخرین بکاپ: <code>${escapeHtml(daily.error)}</code>` : '') +
    `\n⏭ اجرای بعدی: فردا ساعت ۰۳:۳۰ تهران (فایلش خودکار برات و کانال اعلان میاد)` +
    `\n\nفقط «💾 بکاپ گرفتن» رو بزن؛ فایل بکاپ همون لحظه برات ارسال می‌شه 📄\n` +
    'پست‌های جدید کانال اصلی هم خودکار ذخیره می‌شن. اگه یه روز کانال اصلی مسدود شد، ' +
    'با «بازیابی کانال» همه پست‌ها به همون ترتیب میرن توی کانال جدید ♻️',
    { inline_keyboard: [
      [btn('💾 بکاپ گرفتن', 'bk_go', 'success')],
      [btn('♻️ بازیابی کانال', 'rs_menu', 'primary'), btn('🏠 پنل', 'panel')],
    ] }, ui);
}

async function showRestoreMenu(env, chatId, origin, ui = null) {
  await ensureWebhook(env, origin);
  const ids = await loadIndex(env);
  const job = await loadJob(env, 'rs');
  const rows = [];
  if (job?.status === 'running') rows.push([btn('⏸ توقف بازیابی', 'rs_pause', 'danger')]);
  if (job?.status === 'paused') rows.push([btn('▶️ ادامه بازیابی', 'rs_resume', 'success')]);
  rows.push([btn('♻️ شروع بازیابی به کانال جدید', 'rs_ask', 'primary')]);
  rows.push([btn('💾 وضعیت بکاپ', 'bk_menu'), btn('🏠 پنل', 'panel')]);
  return showText(env, chatId,
    `♻️ <b>بازیابی کانال جانفدا</b>\n\n` +
    `🗄 پست آماده انتقال: <b>${ids.length}</b>\n` +
    (job ? `📌 آخرین بازیابی: ${job.done}/${job.ids.length} پست به <code>${escapeHtml(job.target)}</code> (${job.status})\n` : '') +
    '\n⚠️ قبل از شروع: ربات @' + escapeHtml(env.BOT_USERNAME || 'Janfadapostxxxbot') +
    ' رو توی کانال جدید ادمین کن (با اجازه ارسال پیام).\n' +
    'پست‌ها به همون ترتیب اصلی منتقل می‌شن؛ سین، ری‌اکشن و کامنت منتقل نمی‌شن، ' +
    'ولی دکمه‌های دانلود و لینک‌ها کار می‌کنن ✅',
    { inline_keyboard: rows }, ui);
}

async function startBackfill(env, origin, ctx, chatId) {
  await ensureBackgroundScan(env, origin, ctx, chatId);
  return sendBackupFile(env, origin, ctx, chatId);
}

async function startRestore(env, origin, ctx, chatId, target, resume, ui = null) {
  const ids = await mergedIndex(env);
  if (!ids.length) {
    return showText(env, chatId, '⚠️ هنوز هیچ پستی بکاپ نشده؛ اول «💾 بکاپ گرفتن» رو بزن.',
      { inline_keyboard: [[btn('💾 بکاپ گرفتن', 'bk_go', 'success')]] }, ui);
  }
  let todo = ids;
  let prevDone = 0;
  if (resume) {
    const raw = await storageFor(env).get(`rs:done:${target}`);
    const rec = raw ? JSON.parse(raw) : null;
    if (rec?.upTo) { todo = ids.filter((id) => id > rec.upTo); prevDone = rec.done || 0; }
  } else {
    await storageFor(env).delete(`rs:done:${target}`);
  }
  if (!todo.length) {
    return showText(env, chatId, '✅ همه پست‌های بکاپ قبلاً به این کانال منتقل شدن؛ چیزی برای انتقال نمونده.',
      { inline_keyboard: [[btn('🏠 پنل', 'panel', 'primary')]] }, ui);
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
  const ui = uiOf(cq);
  if (data === 'panel') return showPanel(env, chatId, ui);
  if (data === 'bk_menu') return showBackupMenu(env, chatId, origin, ui);
  if (data === 'rs_menu') return showRestoreMenu(env, chatId, origin, ui);

  if (data === 'bk_reindex') {
    const ids = await mergedIndex(env);
    return showBackupMenu(env, chatId, origin, ui,
      `🧹 فهرست بکاپ بازسازی شد: <b>${ids.length}</b> پست.`);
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
    return showRestoreMenu(env, chatId, origin, ui);
  }
  if (data === 'rs_resume') {
    const kind = data.slice(0, 2);
    const job = await loadJob(env, kind);
    if (!job || job.status === 'done') {
      return showRestoreMenu(env, chatId, origin, ui);
    }
    job.status = 'running';
    job.nonce = crypto.randomUUID();
    job.chatId = chatId;
    await saveJob(env, kind, job);
    kickJob(env, origin, kind, job.nonce, ctx);
    return showRestoreMenu(env, chatId, origin, ui);
  }
  if (data === 'rs_ask') {
    const sess = { step: 'rs_target', chatId, data: freshData() };
    await saveSession(env, userId, sess);
    return showText(env, chatId,
      '♻️ <b>بازیابی به کانال جدید</b>\n\n' +
      'اول ربات رو توی کانال جدید ادمین کن (اجازه ارسال پیام روشن).\n' +
      'بعد یکی از این‌ها رو بفرست:\n' +
      '• آیدی عددی کانال جدید، مثلاً <code>-1001234567890</code>\n' +
      '• آیدی عمومی کانال، مثلاً <code>@JanfadaNew</code>\n' +
      '• یا یه پست از کانال جدید رو فوروارد کن\n\n' +
      '⚠️ لینک دعوت (t.me/+...) قابل استفاده نیست.',
      { inline_keyboard: [[btn('🔙 منوی بازیابی', 'rs_menu')]] }, ui);
  }
  if (data === 'rs_resume_target' || data === 'rs_restart_target') {
    const sess = await loadSession(env, userId);
    const target = sess?.data?.rsTarget;
    if (!target) return showRestoreMenu(env, chatId, origin, ui);
    await clearSession(env, userId);
    return startRestore(env, origin, ctx, chatId, target, data === 'rs_resume_target', ui);
  }
  return showPanel(env, chatId, ui);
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
    const raw = await storageFor(env).get(`rs:done:${targetId}`);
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

// ---- Phase 3: publish queue (صف انتشار) ----
// The queue IS the draft store: every unpublished draft:<jobId> is a
// queue item. States: waiting approval / scheduled / waiting info
// (captcha or still reading) / waiting magnet (Phase 4 model) /
// publishing / publish error. Carter's final approval stays required:
// scheduling only happens from his «✅ ثبت» choice; the per-minute cron
// publishes due items one at a time, idempotently.
export const QUEUE_INTERVALS = [30, 60, 120, 180];
export const CAPTCHA_RETRY_MS = 3 * 3600 * 1000;
export const CAPTCHA_MAX_ATTEMPTS = 8;
const QUEUE_SETTINGS_KEY = 'queue:settings';
const TEHRAN_OFFSET_MS = 3.5 * 3600 * 1000; // Asia/Tehran, no DST

export function tehranHHMM(ts) {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Tehran', hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(new Date(ts));
}
function tehranDayKey(ts) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Tehran', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date(ts));
}
// Next round Tehran hours (for the start-time picker buttons).
export function nextTehranRoundHours(now = Date.now(), count = 6) {
  const t = now + TEHRAN_OFFSET_MS;
  const first = Math.ceil((t + 1) / 3600000) * 3600000 - TEHRAN_OFFSET_MS;
  return Array.from({ length: count }, (_, i) => first + i * 3600000);
}
function tehranDayLabel(ts, now = Date.now()) {
  const d = tehranDayKey(ts);
  if (d === tehranDayKey(now)) return 'امروز';
  if (d === tehranDayKey(now + 24 * 3600 * 1000)) return 'فردا';
  return tehranTime(ts);
}

let queueSettingsCache = null;
async function loadQueueSettings(env) {
  let raw = null;
  try { raw = await storageFor(env).get(QUEUE_SETTINGS_KEY); } catch { /* defaults */ }
  const s = raw ? JSON.parse(raw) : {};
  const value = {
    intervalMin: QUEUE_INTERVALS.includes(s.intervalMin) ? s.intervalMin : 60,
    paused: !!s.paused,
    startAt: Number.isFinite(s.startAt) && s.startAt > 0 ? s.startAt : null,
  };
  queueSettingsCache = { kv: storageFor(env), at: Date.now(), value };
  return value;
}
async function saveQueueSettings(env, settings) {
  queueSettingsCache = { kv: storageFor(env), at: Date.now(), value: settings };
  await storageFor(env).put(QUEUE_SETTINGS_KEY,
    JSON.stringify({ ...settings, updatedAt: Date.now() }));
}

export async function listQueueDrafts(env, { includePublished = false } = {}) {
  const entries = await loadQueueIndex(env);
  const wanted = entries.filter((e) => includePublished || e.status !== 'published');
  let drafts;
  const store = storageFor(env);
  if (typeof store.getMany === 'function') {
    // D1: one indexed SQL query for the whole queue (legacy drafts
    // lazily migrate on miss), instead of one read per draft.
    const raws = await store.getMany(wanted.map((e) => draftKey(e.id)));
    drafts = wanted.map((e) => {
      try { const r = raws.get(draftKey(e.id)); return r ? JSON.parse(r) : null; }
      catch { return null; }
    });
  } else {
    drafts = await Promise.all(
      wanted.map((e) => loadDraft(env, e.id).catch(() => null)));
  }
  return drafts
    .map(clearLegacyCoverError)
    .filter((d) => d && (includePublished || d.status !== 'published'))
    .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
}
export function queueStateOf(draft, now = Date.now()) {
  if (draft.waitingMagnet || draft.status === 'waiting_magnet') {
    return { key: 'waiting_magnet', label: 'منتظر مگنت 🧲' };
  }
  if (draft.publishState === 'publishing') {
    return { key: 'publishing', label: 'در حال انتشار ⏳' };
  }
  if (draft.publishState === 'error') {
    return { key: 'publish_error', label: 'خطای انتشار ❌' };
  }
  if (draft.publishState === 'scheduled' && draft.scheduledAt) {
    const day = tehranDayKey(draft.scheduledAt) === tehranDayKey(now)
      ? '' : ` ${tehranDayLabel(draft.scheduledAt, now)}`;
    return {
      key: 'scheduled',
      label: `زمان‌بندی‌شده ساعت ${tehranHHMM(draft.scheduledAt)} تهران${day} 🗓`,
    };
  }
  if (!draft.meta && draft.metaStatus === 'failed') {
    return { key: 'waiting_info', label: 'منتظر اطلاعات (کپچا) 🙈' };
  }
  if (!draft.meta && draft.filmKey) {
    return { key: 'reading_info', label: 'در حال خواندن اطلاعات ⏳' };
  }
  return { key: 'waiting_approval', label: 'منتظر تأیید 👀' };
}

export function queueCounts(drafts, now = Date.now()) {
  const c = {
    total: drafts.length, approval: 0, scheduled: 0, waitingInfo: 0,
    magnet: 0, error: 0, publishing: 0,
  };
  for (const d of drafts) {
    const k = queueStateOf(d, now).key;
    if (k === 'waiting_approval') c.approval++;
    else if (k === 'scheduled') c.scheduled++;
    else if (k === 'waiting_info' || k === 'reading_info') c.waitingInfo++;
    else if (k === 'waiting_magnet') c.magnet++;
    else if (k === 'publish_error') c.error++;
    else if (k === 'publishing') c.publishing++;
  }
  return c;
}

function albumFields8(d, edits={}) {
  const m=d.meta||{}, v=d.pendingPublish?.data||d.publishData?.data||{};
  const tidy=x=>String(x||'').trim().replace(/\s+/g,' ');
  const raw=[edits.stars,v.stars,m.stars].find(x=>Array.isArray(x)&&x.length)||[];
  const stars=[...new Set(raw.map(tidy).filter(Boolean))];
  const series=tidy(edits.series||v.series||m.series),sub=tidy(d.brainSub);
  const studio=tidy(edits.studio||v.studio||m.studio||d.brainCompany);
  const same=(a,b)=>a.toLowerCase().replace(/[^a-z0-9]/g,'')===b.toLowerCase().replace(/[^a-z0-9]/g,'');
  let label=sub||series||studio;
  if(series&&sub&&!same(series,sub)&&(edits.series||v.series)&&!same(studio,sub))label=series;
  if(!sub)label=label.replace(/([a-z0-9])([A-Z])/g,'$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g,'$1 $2');
  return {label,studio,title:tidy(edits.title||v.title||m.title||d.title),stars};
}
function albumLabel8(d){
  const f=albumFields8(d);
  return [f.label||'بدون مجموعه',f.stars.join(' & ')||f.title||'بدون اطلاعات'].join(' • ');
}
function albumMenu8(f,raw,id){
  const link=(text,url)=>({text,url});
  const q=encodeURIComponent([f.title,...f.stars,f.label].filter(Boolean).join(' ').slice(0,320));
  const rows=[[link('Google Images','https://www.google.com/search?tbm=isch&q='+q),link('Yandex','https://yandex.com/images/search?text='+q),link('Bing','https://www.bing.com/images/search?q='+q)]];
  if(raw&&raw.length<500&&isPublicFetchUrl(raw)){
    const u=new URL(raw);
    if(u.protocol==='https:'&&!u.search&&!u.hash&&!/(^|\.)(telegram\.org|t\.me|workers\.dev)$/i.test(u.hostname)&&!/\/(bot\d+|file\/bot|internal\/)/i.test(u.pathname)){
      const p=encodeURIComponent(raw);
      rows.push([link('🔍 Lens','https://lens.google.com/uploadbyurl?url='+p),link('🔍 Yandex','https://yandex.com/images/search?rpt=imageview&url='+p),link('🔍 Bing','https://www.bing.com/images/search?view=detailv2&iss=sbi&q=imgurl:'+p)]);
    }
  }
  return {inline_keyboard:[...rows,[btn('↩️ باز کردن پست','queue_open:'+id)]]};
}

function queueItemTitle(draft) {
  const disp = displayStudioSeries({
    studio: draft.meta?.studio || draft.publishData?.data?.studio || '',
    series: draft.meta?.series || draft.publishData?.data?.series || '',
  });
  const studio = disp.series || disp.studio;
  const title = draft.meta?.title || draft.publishData?.data?.title || draft.title || '';
  const joined = [studio, title].filter(Boolean).join(' • ');
  if (joined) return joined;
  return `فیلم بدون اطلاعات — ${tehranTime(draft.createdAt || Date.now())}`;
}

// Carter 2026-12-20 list label: LEFT = sub-series name (spaced, e.g.
// «Brazzers Exxtra»), RIGHT = porn star name(s); no sub-series ->
// studio name fallback. Never the film title.
export function magnetItemLabel(draft) {
  const meta = draft?.meta || {};
  const left = stripUpdatedMarker(String(draft?.brainSub || meta.series
    || meta.studio || draft?.brainCompany || '').trim());
  const stars = (meta.stars || [])
    .map((x) => stripUpdatedMarker(String(x).trim())).filter(Boolean);
  const right = stars.length > 2
    ? `${stars.slice(0, 2).join(', ')} & ${stars.length - 2} نفر دیگه`
    : stars.join(' & ');
  const joined = [left, right].filter(Boolean).join(' • ');
  if (joined) return joined;
  return queueItemTitle(draft);
}
export const isWaitingMagnet = (d) => !!(d?.waitingMagnet
  || d?.status === 'waiting_magnet');

async function panelKeyboardFor(env) {
  const entries = await loadQueueIndex(env).catch(() => []);
  const fresh = entries.filter((e) => e.status !== 'published'
    && Date.now() - (e.createdAt || 0) < DRAFT_TTL * 1000);
  const magnet = fresh.filter((e) => e.status === 'waiting_magnet').length;
  const brain = await loadBrain(env).catch(() => null);
  return panelKeyboard(fresh.length - magnet,
    brain ? brain.state.enabled !== false : true, magnet);
}

const intervalLabel = (min) => (min === 30 ? '۳۰ دقیقه'
  : min === 60 ? '۱ ساعت' : min === 120 ? '۲ ساعت' : '۳ ساعت');

async function showQueue(env, chatId, note = '', ui = null, selected = null) {
  const [allDrafts, settings] = await Promise.all([
    listQueueDrafts(env), loadQueueSettings(env),
  ]);
  // Carter 2026-12-20: waiting-magnet films live in their own queue
  // («🧲 صف انتظار مگنت»), never mixed into the publish queue. They
  // move here only after the magnet download finishes (4 links ready).
  const drafts = allDrafts.filter((d) => !isWaitingMagnet(d));
  const magnetCount = allDrafts.length - drafts.length;
  const c = queueCounts(drafts);
  const lines = [
    `🗓 <b>صف انتشار (${c.total})</b>`,
    '',
    `✅ آماده انتشار (منتظر تأیید تو): <b>${c.approval}</b> · 🗓 زمان‌بندی‌شده: <b>${c.scheduled}</b> · 🙈 منتظر اطلاعات: <b>${c.waitingInfo}</b>`
      + (c.error ? ` · ❌ خطای انتشار: <b>${c.error}</b>` : ''),
    `⏱ فاصله انتشار: <b>${intervalLabel(settings.intervalMin)}</b>`
      + (settings.startAt && settings.startAt > Date.now()
        ? ` · شروع صف: <b>${tehranDayLabel(settings.startAt)} ساعت ${tehranHHMM(settings.startAt)} تهران</b>` : '')
      + (settings.paused ? '\n⏸ <b>انتشار زمان‌بندی‌شده متوقفه</b>؛ تا ادامه ندی هیچ پستی خودکار منتشر نمی‌شه.' : ''),
  ];
  if (note) lines.push('', note);
  const sel = selected instanceof Set ? selected : null;
  if (!drafts.length) {
    lines.push('', 'صف خالیه 🎉 فیلم بعدی که از دانلودر بیاد اینجا می‌شینه.');
  } else if (sel) {
    lines.push('', 'فیلم‌های به‌دردنخور رو تیک بزن ✅ و بعد «حذف انتخاب‌شده‌ها» رو بزن 👇');
  } else {
    lines.push('', 'قدیمی‌تر اول 👇 روی هر فیلم بزن تا پیش‌نمایشش باز بشه:');
  }
  const rows = drafts.slice(0, 30).map((d) => {
    const state=queueStateOf(d);
    const label=(state.key==='waiting_approval'?'':state.key==='scheduled'?'🗓 '+tehranHHMM(d.scheduledAt)+' · ':state.label+' · ')+albumLabel8(d);
    const text = sel ? `${sel.has(d.jobId) ? '✅' : '⬜'} ${label}` : label;
    return [btn(text.length > 64 ? text.slice(0, 63) + '…' : text,
      sel ? `queue_toggle:${d.jobId}` : `queue_open:${d.jobId}`,
      !sel && queueStateOf(d).key === 'publish_error' ? 'danger' : undefined)];
  });
  if (drafts.length > 30) {
    lines.push(`… و ${drafts.length - 30} فیلم دیگه (بعد از خالی شدن اینا میان)`);
  }
  if (sel) {
    rows.push([btn(`🗑 حذف انتخاب‌شده‌ها (${sel.size})`,
      'queue_delete_ask', 'danger')]);
    rows.push([btn('↩️ خروج از حالت انتخاب', 'queue_list')]);
  } else {
    if (drafts.length) {
      rows.push([btn('☑️ انتخاب و حذف چندتایی', 'queue_select', 'primary')]);
    }
    rows.push([
      btn('⚙️ تنظیمات صف', 'queue_settings', 'primary'),
      settings.paused
        ? btn('▶️ ادامه انتشار زمان‌بندی‌شده', 'queue_pause:list', 'success')
        : btn('⏸ توقف انتشار زمان‌بندی‌شده', 'queue_pause:list', 'danger'),
    ]);
  }
  rows.push([
    btn(`🧲 صف انتظار مگنت (${magnetCount})`, 'magnet_list', 'primary'),
    btn('🏠 پنل', 'panel'),
  ]);
  return showText(env, chatId, lines.join('\n'), { inline_keyboard: rows }, ui);
}

// ---- waiting-magnet queue (🧲 صف انتظار مگنت) ----
// Brain-found films sit here until Carter gives the magnet and the
// download finishes; then the same draft (links merged) appears in
// the publish queue. Existing waiting drafts needed no migration:
// the publish queue simply stopped listing them.
async function showMagnetQueue(env, chatId, note = '', selected = null, ui = null) {
  const drafts = (await listQueueDrafts(env)).filter(isWaitingMagnet);
  const sel = selected instanceof Set ? selected : null;
  const lines = [
    `🧲 <b>صف انتظار مگنت (${drafts.length})</b>`,
    '',
    sel
      ? 'فیلم‌های به‌دردنخور رو تیک بزن ✅ و بعد «حذف انتخاب‌شده‌ها» رو بزن 👇'
      : 'قدیمی‌تر اول 👇 روی هر فیلم بزن تا پیش‌نمایشش باز بشه و مگنت رو بدی؛ دانلود که تموم شد خودش می‌ره توی صف انتشار:',
  ];
  if (note) lines.push('', note);
  if (!drafts.length) {
    lines.push('', 'صف انتظار مگنت خالیه 🎉 مغز فیلم جدیدی پیدا کنه همین‌جا می‌شینه و بهت خبر می‌دم.');
  }
  const rows = drafts.slice(0, 30).map((d) => {
    const label = magnetItemLabel(d);
    const text = sel
      ? `${sel.has(d.jobId) ? '✅' : '⬜'} ${label}`
      : `🧲 ${label}`;
    return [btn(text.length > 64 ? text.slice(0, 63) + '…' : text,
      sel ? `magnet_toggle:${d.jobId}` : `queue_open:${d.jobId}`)];
  });
  if (drafts.length > 30) {
    lines.push(`… و ${drafts.length - 30} فیلم دیگه (بعد از خالی شدن اینا میان)`);
  }
  if (sel) {
    rows.push([btn(`🗑 حذف انتخاب‌شده‌ها (${sel.size})`,
      'magnet_delete_ask', 'danger')]);
    rows.push([btn('↩️ خروج از حالت انتخاب', 'magnet_list')]);
  } else if (drafts.length) {
    rows.push([btn('☑️ انتخاب و حذف چندتایی', 'magnet_select', 'primary')]);
  }
  rows.push([
    btn('🗓 صف انتشار', 'queue_list', 'primary'),
    btn('🏠 پنل', 'panel'),
  ]);
  return showText(env, chatId, lines.join('\n'), { inline_keyboard: rows }, ui);
}

async function removeQueueIndexEntry(env, jobId) {
  const entries = await loadQueueIndex(env).catch(() => null);
  if (!entries) return;
  const next = entries.filter((e) => e.id !== jobId);
  if (next.length === entries.length) return;
  await storageFor(env).put(QUEUE_INDEX_KEY,
    JSON.stringify({ updatedAt: Date.now(), entries: next }));
  queueIndexCache = { kv: storageFor(env), at: Date.now(), entries: next };
}

async function showQueueSettings(env, chatId, note = '', ui = null) {
  const settings = await loadQueueSettings(env);
  const now = Date.now();
  const lines = [
    '⚙️ <b>تنظیمات صف انتشار</b>',
    '',
    `⏱ فاصله انتشار: <b>${intervalLabel(settings.intervalMin)}</b>`,
    settings.startAt && settings.startAt > now
      ? `🕐 شروع صف: <b>${tehranDayLabel(settings.startAt, now)} ساعت ${tehranHHMM(settings.startAt)} تهران</b>`
      : '🕐 شروع صف: <b>از اسلات بعدی</b> (یک فاصله بعد از حالا / بعد از آخرین مورد زمان‌بندی‌شده)',
    settings.paused
      ? '⏸ انتشار زمان‌بندی‌شده: <b>متوقف</b>'
      : '▶️ انتشار زمان‌بندی‌شده: <b>فعال</b>',
  ];
  if (note) lines.push('', note);
  lines.push('', 'فاصله انتشار 👇 (موردهای زمان‌بندی‌شده‌ی آینده با فاصله‌ی جدید بازچینی می‌شن):');
  const rows = [QUEUE_INTERVALS.map((min) => btn(
    `${settings.intervalMin === min ? '✅ ' : ''}${intervalLabel(min)}`,
    `queue_int:${min}`, settings.intervalMin === min ? 'success' : undefined))];
  lines.push('ساعت شروع صف (تهران) 👇');
  rows.push([btn('🕐 از اسلات بعدی', 'queue_start:next',
    !settings.startAt || settings.startAt <= now ? 'success' : undefined)]);
  const hours = nextTehranRoundHours(now, 6);
  for (let i = 0; i < hours.length; i += 3) {
    rows.push(hours.slice(i, i + 3).map((ts) => btn(
      `${tehranDayLabel(ts, now)} ${tehranHHMM(ts)}`, `queue_start:${ts}`,
      settings.startAt === ts ? 'success' : undefined)));
  }
  rows.push([
    settings.paused
      ? btn('▶️ ادامه انتشار زمان‌بندی‌شده', 'queue_pause:settings', 'success')
      : btn('⏸ توقف انتشار زمان‌بندی‌شده', 'queue_pause:settings', 'danger'),
  ]);
  rows.push([btn('🗓 برگشت به صف انتشار', 'queue_list'), btn('🏠 پنل', 'panel')]);
  return showText(env, chatId, lines.join('\n'), { inline_keyboard: rows }, ui);
}

// Next free slot: after the last scheduled item + interval; empty
// queue -> startAt (if in the future) or one interval from now.
export function nextSlotAt({ now, intervalMin, startAt, scheduledAts }) {
  const step = intervalMin * 60 * 1000;
  const futureStart = startAt && startAt > now ? startAt : null;
  const ats = (scheduledAts || []).filter(Boolean);
  if (!ats.length) return futureStart || now + step;
  let candidate = Math.max(...ats) + step;
  if (futureStart) candidate = Math.max(candidate, futureStart);
  if (candidate <= now) candidate = now + step;
  return candidate;
}

// Re-lay future scheduled slots sequentially (interval/start change).
async function rescheduleQueue(env, now = Date.now()) {
  const [drafts, settings] = await Promise.all([
    listQueueDrafts(env), loadQueueSettings(env),
  ]);
  const scheduled = drafts
    .filter((d) => d.publishState === 'scheduled' && d.scheduledAt)
    .sort((a, b) => a.scheduledAt - b.scheduledAt || (a.createdAt || 0) - (b.createdAt || 0));
  if (!scheduled.length) return [];
  const step = settings.intervalMin * 60 * 1000;
  let slot = settings.startAt && settings.startAt > now
    ? settings.startAt : now + step;
  const moved = [];
  for (const d of scheduled) {
    slot=await opLimit(env,slot,moved.map(x=>x.scheduledAt));
    d.scheduledAt = slot;
    await saveDraft(env, d);
    moved.push({ jobId: d.jobId, title: queueItemTitle(d), scheduledAt: slot });
    slot += step;
  }
  return moved;
}
const movedText = (moved) => (moved.length
  ? '🗓 اسلات‌های آینده بازچینی شدن:\n' + moved.map((m) =>
    `• ${escapeHtml(m.title)} — ${tehranDayLabel(m.scheduledAt)} ساعت ${tehranHHMM(m.scheduledAt)} تهران`).join('\n')
  : '');

// «✅ ثبت» on a queue item with all 4 links: Carter chooses now vs queue.
async function showPublishChoice(env, chatId, sess, ui = null) {
  const draft = sess.draftJobId
    ? await loadDraft(env, sess.draftJobId).catch(() => null) : null;
  const already = draft?.publishState === 'scheduled' && draft.scheduledAt;
  const settings = await loadQueueSettings(env);
  return showText(env, chatId,
    '✅ <b>پست آماده‌ست</b>\nچطور منتشر بشه؟ 👇\n' +
    (already
      ? `الان برای ساعت ${tehranHHMM(draft.scheduledAt)} تهران (${tehranDayLabel(draft.scheduledAt)}) زمان‌بندی شده.`
      : `اگه بذاریش تو صف، با فاصله‌ی ${intervalLabel(settings.intervalMin)} سر اسلات بعدی منتشر می‌شه.`) +
    (settings.paused ? '\n⏸ توجه: انتشار زمان‌بندی‌شده الان متوقفه؛ تا ادامه ندی منتشر نمی‌شه.' : ''),
    { inline_keyboard: [
      [btn('🚀 همین حالا منتشر کن', 'queue_choice_now', 'success')],
      [btn(already
        ? `🗓 تو صف بمونه (ساعت ${tehranHHMM(draft.scheduledAt)} تهران)`
        : '🗓 بذار تو صف زمان‌بندی', 'queue_choice_schedule', 'primary')],
      [watermarkToggleButton(sess.data || {})],
      [btn('↩️ برگشت به پیش‌نمایش', 'edit_back')],
      [btn('🗓 صف انتشار', 'queue_list')],
    ] }, ui);
}

async function scheduleSession(env, origin, userId, chatId, sess, cqMessage) {
  const d = sess.data;
  const draft = await loadDraft(env, sess.draftJobId).catch(() => null);
  if (!draft || draft.status === 'published') {
    return showText(env, chatId, '✅ این فیلم قبلاً منتشر شده؛ دوباره تو صف نمی‌ره.',
      await panelKeyboardFor(env),
      cqMessage?.message_id ? { chatId, messageId: cqMessage.message_id, isPhoto: !!cqMessage.photo } : null);
  }
  await syncMetaFromSession(env, userId, sess);
  const fresh = await loadDraft(env, sess.draftJobId) || draft;
  if (watermarkOn(d) && originalCoverPhoto(d)
    && !watermarkReady(d, fresh, sess)) {
    const out = await ensureDraftWatermark(env, origin, fresh,
      { data: d, userId, chatId });
    const reloaded = await loadDraft(env, fresh.jobId).catch(() => fresh);
    if (!storedCoverPhotoId(reloaded, d)) {
      reloaded.pendingPublish = {
        action: 'schedule', data: { ...d }, caption: buildCaption(d),
        spoiler: !!d.spoiler, coverKey: coverSourceKey(d),
        watermarkGate: true, userId: String(userId), chatId,
        requestedAt: Date.now(),
      };
      reloaded.publishData = {
        data: { ...d }, caption: buildCaption(d),
        spoiler: !!d.spoiler, photoId: '',
      };
      await saveDraft(env, reloaded);
      await sendWatermarkWait(env, chatId, reloaded.jobId, {
        error: out.status === 'failed' ? out.error : '',
        pending: true, action: 'schedule',
        ui: cqMessage?.message_id ? { chatId, messageId: cqMessage.message_id, isPhoto: !!cqMessage.photo } : null,
      });
      return { waiting: 'watermark' };
    }
    Object.assign(fresh, reloaded);
  }
  const photoId = selectedCoverPhoto(d, fresh, sess)
    || originalCoverPhoto(d);
  if (watermarkOn(d) && photoId && coverSourceKey(d)) {
    fresh.coverPhotoId = photoId;
    fresh.coverPhotoKey = coverSourceKey(d);
  }
  fresh.publishData = {
    data: { ...d }, caption: buildCaption(d), spoiler: !!d.spoiler, photoId,
  };
  fresh.pendingPublish = null;
  await saveDraft(env, fresh);
  return scheduleDraft(env, fresh, userId, chatId,
    cqMessage?.message_id ? { chatId, messageId: cqMessage.message_id, isPhoto: !!cqMessage.photo } : null);
}

// Publish one queued draft from its stored payload (cron / retry).
// In-flight guard + KV publishing state = no double publish, even if
// two cron invocations overlap in the same isolate.
const queuePublishing = new Set();
export async function publishQueuedDraft(env, draft, now = Date.now(), opts = {}) {
  if (queuePublishing.has(draft.jobId)) return { skipped: 'in_flight' };
  queuePublishing.add(draft.jobId);
  try {
    const fresh = await loadDraft(env, draft.jobId).catch(() => null);
    if (!fresh || fresh.status === 'published') return { skipped: 'published' };
    if (fresh.publishState === 'publishing'
      && now - (fresh.publishingAt || 0) < 10 * 60 * 1000) {
      return { skipped: 'publishing' };
    }
    const payload = fresh.pendingPublish?.data
      ? {
          data: fresh.pendingPublish.data,
          caption: fresh.pendingPublish.caption,
          spoiler: !!fresh.pendingPublish.spoiler,
          photoId: fresh.publishData?.photoId || '',
        }
      : fresh.publishData || {
          data: draftDataSnapshot(fresh),
          caption: '', photoId: '', spoiler: !!fresh.meta?.spoiler,
        };
    const data = hydrateDataLinks(payload.data || {}, fresh);
    const caption = ((data.fileSize && !(payload.caption || '').includes('Size | حجم'))
      || (data.duration && !(payload.caption || '').includes('Time | زمان')))
      ? buildCaption(data)
      : (refreshStats(payload.caption) || buildCaption(data));
    if (watermarkOn(data) && originalCoverPhoto(data)
      && !storedCoverPhotoId(fresh, data)) {
      const out = await ensureDraftWatermark(env, opts.origin || env.WORKER_URL || '',
        fresh, { data, userId: opts.userId, chatId: opts.chatId });
      const reloaded = await loadDraft(env, fresh.jobId).catch(() => fresh);
      if (!storedCoverPhotoId(reloaded, data)) {
        reloaded.publishState = 'error';
        reloaded.publishError = out.status === 'failed'
          ? `واترمارک کاور ارور داد: ${out.error}`
          : 'واترمارک کاور هنوز آماده نشده';
        reloaded.publishData = { ...payload, data, caption, photoId: '' };
        await saveDraft(env, reloaded).catch(() => {});
        for (const admin of admins(env)) {
          await sendWatermarkWait(env, admin, reloaded.jobId, {
            error: out.status === 'failed' ? out.error
              : 'پردازش واترمارک هنوز تموم نشده',
            pending: true, action: 'now',
          }).catch(() => {});
        }
        return { waiting: 'watermark', error: reloaded.publishError };
      }
      Object.assign(fresh, reloaded);
    }
    const photoId = selectedCoverPhoto(data, fresh)
      || originalCoverPhoto(data);
    if (watermarkOn(data) && photoId && coverSourceKey(data)) {
      fresh.coverPhotoId = photoId;
      fresh.coverPhotoKey = coverSourceKey(data);
    }
    const warning=await opCheck(env,data);
    if(warning){fresh.publishState='error';fresh.publishError=warning;fresh.pendingPublish=null;fresh.scheduledAt=null;await saveDraft(env,fresh);await send(env,opts.chatId||admins(env)[0],'⛔ '+warning,{inline_keyboard:[[btn('بازبینی پست','queue_open:'+fresh.jobId)]]});return {error:warning}}
    fresh.publishState = 'publishing';
    fresh.publishingAt = now;
    fresh.publishData = { ...payload, data, caption, photoId };
    await saveDraft(env, fresh);
    try {
      const buttons = channelButtons(data);
      const msg = photoId
        ? await tg(env, 'sendPhoto', {
          chat_id: env.CHANNEL_ID, photo: photoId, caption, parse_mode: 'HTML',
          ...(payload.spoiler ? { has_spoiler: true } : {}), reply_markup: buttons,
        })
        : await tg(env, 'sendMessage', {
          chat_id: env.CHANNEL_ID, text: caption, parse_mode: 'HTML',
          reply_markup: buttons,
        });
      await opRecord(env,data,msg).catch(()=>console.error('post index'));
      await storeSnapshot(env, snapshotFromMessage(
        { ...msg, reply_markup: buttons, has_media_spoiler: !!payload.spoiler },
        msg.message_id,
      )).catch((e) => console.error(`backup snapshot: ${e.message}`));
      fresh.status = 'published';
      fresh.publishState = 'published';
      fresh.publishedAt = Date.now();
      fresh.channelMessageId = msg.message_id;
      fresh.publishError = '';
      fresh.pendingPublish = null;
      fresh.coverProcessing = null;
      await saveDraft(env, fresh);
      if (fresh.filmKey) {
        const rec = await loadMetaRec(env, fresh.filmKey).catch(() => null);
        if (rec && rec.status !== 'published') {
          rec.status = 'published';
          await saveMetaRec(env, rec).catch(() => {});
        }
      }
      for (const admin of admins(env)) {
        const cur = await loadSession(env, admin).catch(() => null);
        if (cur?.draftJobId === fresh.jobId) await clearSession(env, admin).catch(() => {});
        await showText(env, admin,
          `${opts.action === 'now' ? '🚀✅ <b>پست منتشر شد</b>' : '🗓✅ <b>پست زمان‌بندی‌شده منتشر شد</b>'}\n🎬 <code>${escapeHtml(queueItemTitle(fresh))}</code>`,
          { inline_keyboard: [[btn('🗓 صف انتشار', 'queue_list', 'primary')]] },
          String(admin) === String(opts.chatId) ? (opts.ui || null) : null,
        ).catch(() => {});
      }
      return { published: true, messageId: msg.message_id };
    } catch (e) {
      fresh.publishState = 'error';
      fresh.publishError = e.message;
      await saveDraft(env, fresh).catch(() => {});
      for (const admin of admins(env)) {
        await showText(env, admin,
          `❌ <b>انتشار زمان‌بندی‌شده انجام نشد</b>\n🎬 <code>${escapeHtml(queueItemTitle(fresh))}</code>\n` +
          `🔍 خطا: <code>${escapeHtml(e.message)}</code>\n` +
          'پست از صف حذف نشد؛ با وضعیت «خطای انتشار» مونده. مطمئن شو ربات ادمین کاناله و اجازه ارسال پست داره، بعد تلاش دوباره رو بزن 👇',
          { inline_keyboard: [
            [btn('🔁 تلاش دوباره / انتشار فوری', `queue_pubdraft:${fresh.jobId}`, 'success')],
            [btn('🖼 تعویض کاور', `cover_replace:${fresh.jobId}`),
             btn('🗓 صف انتشار', 'queue_list')],
          ] }, String(admin) === String(opts.chatId) ? (opts.ui || null) : null).catch(() => {});
      }
      return { error: e.message };
    }
  } finally {
    queuePublishing.delete(draft.jobId);
  }
}

// Per-minute cron: publish at most ONE due item (order + spacing kept
// even after a pause); paused queue publishes nothing automatically.
export async function driveQueue(env, now = Date.now(), sharedDrafts = null) {
  const settings = await loadQueueSettings(env);
  if (settings.paused) return { skipped: 'paused' };
  const drafts = sharedDrafts || await listQueueDrafts(env);
  const due = drafts
    .filter((d) => d.publishState === 'scheduled' && d.scheduledAt
      && d.scheduledAt <= now)
    .sort((a, b) => a.scheduledAt - b.scheduledAt
      || (a.createdAt || 0) - (b.createdAt || 0));
  if (!due.length) return { skipped: 'none_due' };
  if(await opLimit(env,now,[])>now)return {skipped:'daily_cap'};
  return publishQueuedDraft(env, due[0], now);
}

// Per-minute watermark driver: start processing early for queued
// covers, execute stored choices when the watermarked cover lands,
// rescue stuck jobs with bounded retries, and surface failures once
// with the instant watermark-off escape. Legacy pending choices
// (pre-toggle) still execute instantly with the existing cover.
export async function driveCoverPending(env, now = Date.now(), sharedDrafts = null) {
  const drafts = sharedDrafts || await listQueueDrafts(env);
  let executed = 0;
  let dispatched = 0;
  for (const draft of drafts) {
    if (draft.status === 'published') continue;
    const pending = draft.pendingPublish;
    const admin = pending?.userId || draft.claimedBy || admins(env)[0];
    const chatId = pending?.chatId || admin;
    if (pending && !pending.watermarkGate) {
      await executeStoredPending(env, env.WORKER_URL || '', draft, admin, chatId);
      executed++;
      continue;
    }
    const data = draftDataSnapshot(draft);
    if (!watermarkOn(data) || !originalCoverPhoto(data)) continue;
    if (storedCoverPhotoId(draft, data)) {
      if (pending) {
        await executeStoredPending(env, env.WORKER_URL || '', draft, admin, chatId);
        executed++;
      }
      continue;
    }
    const proc = draft.coverProcessing || {};
    const same = proc.coverKey === coverSourceKey(data);
    if (same && proc.status === 'failed') {
      if (pending && !proc.notifiedAt) {
        draft.coverProcessing = { ...proc, notifiedAt: now };
        await saveDraft(env, draft).catch(() => {});
        await sendWatermarkWait(env, chatId, draft.jobId, {
          error: proc.error || 'پردازش واترمارک ناموفق بود',
          pending: true, action: pending.action,
        }).catch(() => {});
      }
      continue;
    }
    if (same && proc.status === 'processing'
      && now - (proc.lastDispatchAt || proc.startedAt || 0) < WM_STALE_MS) {
      continue;
    }
    if (dispatched >= 2) continue;
    const before = draft.coverProcessing?.attempts || 0;
    const out = await ensureDraftWatermark(env, env.WORKER_URL || '', draft,
      { data, userId: admin, chatId });
    if (out.status === 'processing'
      && (draft.coverProcessing?.attempts || 0) > before) dispatched++;
    if (out.status === 'failed' && pending) {
      const fresh = await loadDraft(env, draft.jobId).catch(() => draft);
      if (!fresh.coverProcessing?.notifiedAt) {
        fresh.coverProcessing = {
          ...(fresh.coverProcessing || {}), notifiedAt: now,
        };
        await saveDraft(env, fresh).catch(() => {});
        await sendWatermarkWait(env, chatId, draft.jobId, {
          error: out.error, pending: true, action: pending.action,
        }).catch(() => {});
      }
    }
  }
  return { executed, dispatched };
}

// Captcha: failed metas of queue items re-read every 3h, max 8 tries.
// Success lands through handleNbExtractDone (edits preserved, main-
// body cover rule) and notifies/presents like a manual retry.
export async function driveCaptchaRetries(env, now = Date.now(), sharedDrafts = null) {
  const drafts = sharedDrafts || await listQueueDrafts(env);
  let dispatched = 0;
  for (const draft of drafts) {
    if (draft.metaStatus !== 'failed' || !draft.filmKey || !draft.nbUrl) continue;
    if (draft.publishState === 'scheduled' || draft.publishState === 'publishing') continue;
    const metaComplete = draft.meta && draft.meta.studio && draft.meta.title
      && draft.meta.stars?.length && draft.meta.date;
    if (metaComplete) continue;
    const attempts = draft.captchaAttempts || 0;
    if (attempts >= CAPTCHA_MAX_ATTEMPTS || draft.captchaExhausted) continue;
    const nextAt = draft.captchaNextAt
      || ((draft.metaFailedAt || draft.createdAt || now) + CAPTCHA_RETRY_MS);
    if (now < nextAt) continue;
    const job = await loadNbJob(env, draft.filmKey).catch(() => null);
    if (job?.status === 'pending'
      && now - (job.createdAt || 0) < NB_JOB_FRESH_MS) continue;
    draft.captchaAttempts = attempts + 1;
    draft.captchaLastAt = now;
    draft.captchaNextAt = now + CAPTCHA_RETRY_MS;
    await saveDraft(env, draft);
    const out = await extractMeta(env, nbRunnerBase(env, ''), draft.nbUrl, {
      purpose: 'captcha-retry', retry: true, draftJobId: draft.jobId,
    }).catch((e) => ({ status: 'failed', diag: [e.message] }));
    if (out.status === 'ok' && out.rec?.meta) {
      // Meta already landed meanwhile: fill this item + tell Carter.
      const fresh = await loadDraft(env, draft.jobId);
      fresh.meta = fillMetaEmptyOnly(fresh.meta || {}, out.rec.meta);
      fresh.metaStatus = 'ok';
      fresh.metaError = '';
      fresh.captchaAttempts = 0;
      fresh.captchaNextAt = null;
      if (!fresh.title && out.rec.meta.title) fresh.title = out.rec.meta.title;
      await saveDraft(env, fresh);
      await presentDraft(env, nbRunnerBase(env, ''), fresh).catch(() => {});
    }
    dispatched++;
  }
  return { dispatched };
}

// POST /internal/film-status { film_key } — downloader duplicate check.
export async function handleInternalFilmStatus(request, env) {
  if (!env.AUTO_KEY || request.headers.get('x-auto-key') !== env.AUTO_KEY) {
    return Response.json({ ok: false, error: 'forbidden' }, { status: 403 });
  }
  const body = await request.json().catch(() => ({}));
  let filmKey = String(body.film_key || '').trim();
  if (!filmKey && body.nb_url && isNaughtyBlogUrl(String(body.nb_url))) {
    filmKey = await filmKeyFromNbUrl(String(body.nb_url));
  }
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(filmKey)) {
    return Response.json({ ok: false, error: 'bad_film_key' }, { status: 400 });
  }
  const rec = await loadMetaRec(env, filmKey).catch(() => null);
  const entries = await loadQueueIndex(env).catch(() => []);
  const match = entries.filter((e) => e.filmKey === filmKey);
  const loaded = (await Promise.all(
    match.map((e) => loadDraft(env, e.id).catch(() => null)),
  )).filter(Boolean);
  const queued = loaded.find((d) => d.status !== 'published');
  const publishedDraft = loaded.find((d) => d.status === 'published') || null;
  if (rec?.status === 'published' || publishedDraft) {
    return Response.json({
      ok: true, status: 'published',
      detail: {
        film_key: filmKey,
        studio: rec?.meta?.studio || publishedDraft?.meta?.studio || '',
        title: rec?.meta?.title || publishedDraft?.title || '',
        published_at: publishedDraft?.publishedAt || null,
        channel_message_id: publishedDraft?.channelMessageId || null,
      },
    });
  }
  if (queued) {
    const state = queueStateOf(queued);
    return Response.json({
      ok: true, status: queued.waitingMagnet ? 'waiting_magnet' : 'queued',
      detail: {
        film_key: filmKey, job_id: queued.jobId,
        state: state.key, state_label: state.label,
        studio: queued.meta?.studio || '', title: queued.meta?.title || queued.title || '',
        scheduled_at: queued.scheduledAt || null,
        added_at: queued.createdAt || null,
      },
    });
  }
  return Response.json({ ok: true, status: 'none', detail: { film_key: filmKey } });
}

async function openQueueItem(env, origin, userId, chatId, jobId, force, ui = null, notice = '') {
  const draft = await loadDraft(env, jobId).catch(() => null);
  if (!draft) {
    return showText(env, chatId,
      '⚠️ این فیلم توی صف پیدا نشد؛ شاید منتشر یا منقضی شده.',
      { inline_keyboard: [[btn('🗓 صف انتشار', 'queue_list', 'primary')]] }, ui);
  }
  if (draft.status === 'published') {
    return showText(env, chatId, '✅ این فیلم قبلاً منتشر شده؛ دوباره باز نمی‌شه.',
      await panelKeyboardFor(env), ui);
  }
  const cur = await loadSession(env, userId).catch(() => null);
  if (!force && cur && cur.draftJobId !== draft.jobId) {
    return showText(env, chatId,
      '⚠️ الان یه ساخت پست دیگه در جریانه. اگه این فیلم صف رو باز کنی، اون ساخت نیمه‌کاره پاک می‌شه. مطمئنی؟',
      { inline_keyboard: [
        [btn('✅ آره، فیلم صف رو باز کن', `queue_force:${draft.jobId}`, 'danger')],
        [btn('🗓 برگشت به صف انتشار', 'queue_list')],
      ] }, ui);
  }
  return activateDraft(env, userId, chatId, draft, origin, { fromQueue: true, ui, notice });
}

// Instant escape: watermark OFF -> original cover, stored choice (or
// a watermark-blocked publish error) executes right now, no runner.
async function turnOffDraftWatermark(env, origin, userId, chatId, draft, ui = null) {
  const data = draftDataSnapshot(draft);
  data.watermark = false;
  if (draft.meta) draft.meta = { ...draft.meta, watermark: false };
  if (draft.publishData) {
    draft.publishData = {
      ...draft.publishData,
      data: { ...(draft.publishData.data || data), watermark: false },
      photoId: originalCoverPhoto(data),
    };
  }
  if (draft.pendingPublish) {
    draft.pendingPublish = {
      ...draft.pendingPublish,
      data: { ...(draft.pendingPublish.data || data), watermark: false },
    };
  }
  draft.coverProcessing = null;
  await saveDraft(env, draft);
  const sess = await loadSession(env, userId).catch(() => null);
  if (sess?.draftJobId === draft.jobId && sess.data) {
    sess.data.watermark = false;
    sess.pendingPublish = null;
    await saveSession(env, userId, sess).catch(() => {});
  }
  if (draft.pendingPublish) {
    return executeStoredPending(env, origin, draft, userId, chatId,
      { forceOff: true, ui });
  }
  if (draft.publishState === 'error' && draft.publishData) {
    draft.publishState = '';
    draft.publishError = '';
    await saveDraft(env, draft);
    return publishQueuedDraft(env, draft, Date.now(),
      { origin, userId, chatId, action: 'now', ui });
  }
  return openQueueItem(env, origin, userId, chatId, draft.jobId, true, ui,
    '💧 واترمارک خاموش شد؛ کاور اصلی آنی استفاده می‌شه ✅');
}


// ---------------------------------------------------------------- Phase 4 brain
// Carter 2026-12-19 «تمام»: hourly NaughtyBlog check for the listed
// companies / sub-series names (no VR). 2026-12-23: SexMex + SexyHub
// added, Bangbros completed (Bangbros Clips, Bang POV) — 25 companies
// / 154 seed names. One runner dispatch per
// check batches every enabled company page (nb_brain in
// process_cover.py; Worker direct fetch is 403 bot-walled). Found
// films enter the publish queue as «منتظر مگنت»; Carter supplies the
// magnet inside this bot, the downloader internal intake starts the
// existing sequential download queue, and the 4 links merge back into
// the same waiting draft by film_key. Quota: state+companies are two
// D1 keys; per-minute cron reads state once (1,440 reads/day), writes
// only on change; one GitHub dispatch/hour max.
export const BRAIN_SEED = [{"name": "Brazzers", "url": "https://www.naughtyblog.st/site/brazzers/", "names": ["Brazzers Exxtra", "ZZ Series", "Brazzers VIP"]}, {"name": "Vixen Media", "url": "https://www.naughtyblog.st/site/tushy/", "names": ["Vixen", "Tushy", "Tushy Raw", "Blacked", "Blacked Raw", "Deeper", "Slayed", "WIFEY", "MILFY"]}, {"name": "Naughty America", "url": "https://www.naughtyblog.st/site/naughtyamerica/", "names": ["My Sister's Hot Friend", "My First Sex Teacher", "ThunderCock", "Naughty Office", "Dirty Wives Club", "Ass Masterpiece", "Big Cock Bully", "2 Chicks Same Time", "Tonight's Girlfriend", "My Friend's Hot Mom", "American Tradwife", "My Friend's Hot Girl", "My Daughter's Hot Friend", "American Daydreams", "Neighbor Affair", "My Dad's Hot Girlfriend"]}, {"name": "PornPros", "url": "https://www.naughtyblog.st/site/pornpros/", "names": ["Porn Plus", "POVD", "Holed", "BBC Pie", "Facials 4K", "Cum 4K", "Passion HD", "Spy Fam", "Tiny 4K", "Girl Cum", "Pure Mature", "Lubed", "Exotic 4K", "Casting Couch X"]}, {"name": "Nubiles-Porn", "url": "https://www.naughtyblog.st/site/nubiles-porn/", "names": ["Nubiles", "Glowing Desire", "Bratty Sis", "Milf In My Bed", "Nubile Films", "Step Siblings Caught", "Anilos", "Deep Lush", "Family Swap", "Mom Swapped", "Moms Teach Sex", "Mom Wants To Breed", "My Family Pies", "She's In My Bed", "Bratty MILF", "Cum Swapping Sis", "Mom Wants Creampie", "NF Busty", "Double Pies", "Princess Cum"]}, {"name": "Evil Angel", "url": "https://www.naughtyblog.st/site/evil-angel/", "names": ["Evil Angel"]}, {"name": "BangBros", "url": "https://www.naughtyblog.st/site/bangbros/", "names": ["Big Tits Round Asses", "Public Bang", "Brown Bunnies", "Bang Bus", "Pussy Patrol", "Ass Parade", "Bang Bros 18", "Filthy Family", "Sex Selector", "Mom Is Horny", "My Dirty Maid", "Dads Love Porn", "Monsters Of Cock", "Big Tit Cream Pie", "Bangbros Clips", "Bang POV"]}, {"name": "Mofos", "url": "https://www.naughtyblog.st/site/mofos/", "names": ["Let's Post It", "Public Pickups"]}, {"name": "Digital Playground", "url": "https://www.naughtyblog.st/site/digital-playground/", "names": ["Digital Playground"]}, {"name": "FakeHub", "url": "https://www.naughtyblog.st/site/fakehub/", "names": ["Fake College", "Fake Taxi", "Public Agent", "Fakehub Originals", "Fake Hostel", "Fake Driving School"]}, {"name": "JerkPay", "url": "https://www.naughtyblog.st/site/jerkpay/", "names": ["Oops Family", "Only Tarts"]}, {"name": "Private", "url": "https://www.naughtyblog.st/site/private/", "names": ["Private"]}, {"name": "Porn World", "url": "https://www.naughtyblog.st/site/ddfprod/", "names": ["Porn World"]}, {"name": "Team Skeet", "url": "https://www.naughtyblog.st/site/teamskeet/", "names": ["Sis Loves Me", "Shoplyfter", "Hijab Hookup", "Family Strokes", "Exxxtra Small", "Mom Swap", "Dad Crush", "Freeuse Fantasy", "She's New", "Perv Massage", "Oye Loca", "Perv Mom", "My Babysitter's Club", "Sis Swap", "Team Skeet Singles", "Breeding Material", "Tomboyz", "Daughter Swap", "Step Siblings", "Perv Therapy", "Freaky Fembots", "Brat Tamer", "Team Skeet Allstars", "Freeuse Singles"]}, {"name": "New Sensations", "url": "https://www.naughtyblog.st/site/new-sensations/", "names": ["New Sensations", "Family XXX", "Hot Wife XXX"]}, {"name": "Reality Kings", "url": "https://www.naughtyblog.st/site/realitykings/", "names": ["RK Prime"]}, {"name": "Penthouse", "url": "https://www.naughtyblog.st/site/penthouse/", "names": ["Penthouse Gold"]}, {"name": "LetsDoeIt (PornDoe)", "url": "https://www.naughtyblog.st/site/porndoe/", "names": ["A Girl Knows", "Latina MILF", "She's So Wild", "Her Limit", "Horny Hostel"]}, {"name": "Adult Time", "url": "https://www.naughtyblog.st/site/adult-time/", "names": ["Mixed X", "Glory Hole Secrets", "Gangbang Creampie", "Adult Time", "Lez Be Bad", "Mommy's Boy"]}, {"name": "XEmpire", "url": "https://www.naughtyblog.st/site/xempire/", "names": ["Erotica X", "Hard X", "Dark X", "Lesbian X"]}, {"name": "Rocco Siffredi", "url": "https://www.naughtyblog.st/site/rocco-siffredi/", "names": ["Rocco Siffredi"]}, {"name": "MYLF", "url": "https://www.naughtyblog.st/site/mylf/", "names": ["MYLF Singles", "Mom Drips", "Tiger Moms", "Milfty", "Oye Mami", "Hijab Mylfs", "Anal Mom", "Ask Your Mother", "Mylf Of The Month", "Got Mylf"]}, {"name": "AV Revenue", "url": "https://www.naughtyblog.st/site/av-revenue/", "names": ["Japan HDV"]}, {"name": "SexMex", "url": "https://www.naughtyblog.st/site/sex-mex/", "names": ["Sex Mex"]}, {"name": "SexyHub", "url": "https://www.naughtyblog.st/site/sexyhub/", "names": ["Fitness Rooms", "Dane Jones", "Massage Rooms", "Mom XXX", "Lesbea"]}, {"name": "Sex With Muslims", "url": "https://www.naughtyblog.st/site/sex-with-muslims/", "names": ["Sex With Muslims", "SexWithMuslims"]}, {"name": "Wicked", "url": "https://www.naughtyblog.st/site/wicked/", "names": ["Wicked", "Wicked Pictures"]}];
const BRAIN_STATE_KEY = 'brain:state';
const BRAIN_COMPANIES_KEY = 'brain:companies';
// Carter-deleted waiting-magnet films: slug + film_key tombstones in
// D1 so the next hourly scan never re-adds them (even if brain seen
// state is lost). Zero KV contact, like all brain state.
const BRAIN_DISMISSED_KEY = 'brain:dismissed';
async function loadBrainDismissed(env) {
  try {
    const raw = await storageFor(env).get(BRAIN_DISMISSED_KEY);
    const v = raw ? JSON.parse(raw) : null;
    return {
      slugs: new Set(v?.slugs || []),
      filmKeys: new Set(v?.filmKeys || []),
    };
  } catch {
    return { slugs: new Set(), filmKeys: new Set() };
  }
}
async function dismissBrainDrafts(env, drafts) {
  const dis = await loadBrainDismissed(env);
  for (const d of drafts) {
    const slug = d.nbUrl ? slugFromNbUrl(d.nbUrl) : '';
    if (slug) dis.slugs.add(slug);
    if (d.filmKey) dis.filmKeys.add(d.filmKey);
  }
  await storageFor(env).put(BRAIN_DISMISSED_KEY, JSON.stringify({
    slugs: [...dis.slugs].slice(-3000),
    filmKeys: [...dis.filmKeys].slice(-3000),
  }));
}
// Delete waiting-magnet drafts for good: tombstone first (no re-add),
// then draft record + queue index entry. Published/ready items are
// never touched by this path.
async function deleteMagnetDrafts(env, jobIds) {
  const gone = [];
  for (const id of jobIds) {
    const d = await loadDraft(env, id).catch(() => null);
    if (d && isWaitingMagnet(d) && d.status !== 'published') gone.push(d);
  }
  if (!gone.length) return 0;
  await dismissBrainDrafts(env, gone);
  for (const d of gone) {
    await storageFor(env).delete(draftKey(d.jobId)).catch(() => {});
    draftWriteCache.delete(d.jobId);
    await removeQueueIndexEntry(env, d.jobId).catch(() => {});
  }
  return gone.length;
}
// Publish-queue delete (Carter 2026-12-21): ready / scheduled /
// publish-error / waiting-metadata items leave the queue for good.
// Tombstone first (same brain:dismissed slug+film_key set as magnet
// delete) so the hourly brain scan never re-adds them; then draft
// record + queue index entry, so driveQueue can never resurrect a
// scheduled item. Published posts and a post mid-publish are refused
// with a reason; waiting-magnet items keep their own delete path.
export async function deleteQueueDrafts(env, jobIds) {
  const gone = [];
  const refused = [];
  for (const id of jobIds) {
    const d = await loadDraft(env, id).catch(() => null);
    if (!d) { refused.push({ id, reason: 'missing' }); continue; }
    if (d.status === 'published' || d.publishState === 'published') {
      refused.push({ id, reason: 'published' }); continue;
    }
    if (isWaitingMagnet(d)) { refused.push({ id, reason: 'waiting_magnet' }); continue; }
    if (d.publishState === 'publishing') {
      refused.push({ id, reason: 'publishing' }); continue;
    }
    gone.push(d);
  }
  if (gone.length) {
    await dismissBrainDrafts(env, gone);
    for (const d of gone) {
      await storageFor(env).delete(draftKey(d.jobId)).catch(() => {});
      draftWriteCache.delete(d.jobId);
      await removeQueueIndexEntry(env, d.jobId).catch(() => {});
    }
  }
  return { deleted: gone.length, refused };
}
export async function brainDismissedHas(env, { slug = '', filmKey = '' } = {}) {
  if (!slug && !filmKey) return false;
  const dis = await loadBrainDismissed(env);
  return (!!slug && dis.slugs.has(slug)) || (!!filmKey && dis.filmKeys.has(filmKey));
}
export async function clearBrainDismissed(env, { slug = '', filmKey = '' } = {}) {
  const dis = await loadBrainDismissed(env);
  if (slug) dis.slugs.delete(slug);
  if (filmKey) dis.filmKeys.delete(filmKey);
  await storageFor(env).put(BRAIN_DISMISSED_KEY, JSON.stringify({
    slugs: [...dis.slugs].slice(-3000),
    filmKeys: [...dis.filmKeys].slice(-3000),
  }));
}
export const BRAIN_CAPS = [0, 10, 20, 30, 50]; // 0 = unlimited (Carter: accept all found)
const BRAIN_CHECK_MS = 55 * 60 * 1000;
const BRAIN_LOCK_MS = 20 * 60 * 1000;

export function brainNormName(s) {
  return String(s || '').toLowerCase().replace(/['’]/g, '')
    .replace(/[^a-z0-9]+/g, ' ').trim();
}
export function brainIsVr(s) {
  return /(^|[^a-z])vr([^a-z]|$)/i.test(String(s || ''));
}
export function brainIsUpdated(entry) {
  const h = `${entry?.headline || ''} ${entry?.title || ''}`;
  return /^\s*updated\b/i.test(entry?.headline || '')
    || /\bsiterip\b/i.test(h) || /\bcompilation\b/i.test(h)
    || /\bcum comp\b/i.test(h);
}
// Pure filter: runner entries -> accepted new films. Title shape is
// "SubSeries - Stars - Title"; sub-series must match an enabled
// company's listed name (spaced form), VR and UPDATED/compilation/
// siterip are always dropped, seen slugs are deduped.
export function filterBrainCandidates(entries, companies, seen) {
  const seenSet = seen instanceof Set ? seen : new Set(seen || []);
  const byNorm = new Map();
  for (const c of companies || []) {
    if (c.enabled === false) continue;
    for (const n of c.names || []) {
      if (!brainIsVr(n)) byNorm.set(brainNormName(n), { company: c.name, sub: n });
    }
  }
  const accepted = [];
  const skipped = { seen: 0, updated: 0, vr: 0, unmatched: 0 };
  for (const e of entries || []) {
    const slug = String(e?.slug || '').trim();
    if (!slug) continue;
    if (seenSet.has(slug)) { skipped.seen++; continue; }
    if (brainIsUpdated(e)) { skipped.updated++; continue; }
    const subRaw = String(e.title || '').split(' - ')[0].trim();
    if (brainIsVr(subRaw)) { skipped.vr++; continue; }
    const hit = byNorm.get(brainNormName(subRaw));
    if (!hit) { skipped.unmatched++; continue; }
    accepted.push({
      slug, title: String(e.title || ''), headline: String(e.headline || ''),
      released: String(e.released || ''), company: hit.company, sub: hit.sub,
      nbUrl: `https://www.naughtyblog.st/${slug}/`,
    });
  }
  return { accepted, skipped };
}

async function loadBrain(env) {
  const store = storageFor(env);
  // A transient read error must NOT seed-overwrite live brain state
  // (seen list / companies); only a successful empty read seeds.
  let stateReadOk = true;
  let companiesReadOk = true;
  const [rawState, rawCompanies] = await Promise.all([
    store.get(BRAIN_STATE_KEY).catch(() => { stateReadOk = false; return null; }),
    store.get(BRAIN_COMPANIES_KEY).catch(() => { companiesReadOk = false; return null; }),
  ]);
  let state = null;
  let companies = null;
  try { state = rawState ? JSON.parse(rawState) : null; } catch {}
  try { companies = rawCompanies ? JSON.parse(rawCompanies) : null; } catch {}
  if (!state) {
    state = {
      enabled: true, cap: 0, seeded: false, seen: [],
      lastDispatchAt: 0, lastCheckAt: 0, lastFound: 0,
      lastError: '', checkingSince: 0, checkId: '',
    };
    if (stateReadOk) {
      await store.put(BRAIN_STATE_KEY, JSON.stringify(state)).catch(() => {});
    }
  }
  if (!Array.isArray(companies) || !companies.length) {
    companies = BRAIN_SEED.map((c) => ({ ...c, enabled: true }));
    if (companiesReadOk) {
      await store.put(BRAIN_COMPANIES_KEY, JSON.stringify(companies)).catch(() => {});
    }
  }
  // Merge BRAIN_SEED sites added after the live companies list was first
  // seeded. Idempotent by URL: existing entries (even disabled ones) are
  // never re-added or modified; pendingBaseline seeds the catalogue as
  // seen on first scan so only recent releases intake.
  if (Array.isArray(companies) && companies.length) {
    const knownUrls = new Set(companies.map((c) => c && c.url).filter(Boolean));
    let addedSeed = false;
    for (const seed of BRAIN_SEED) {
      if (!knownUrls.has(seed.url)) {
        companies.push({ ...seed, enabled: true, pendingBaseline: true });
        knownUrls.add(seed.url);
        addedSeed = true;
      }
    }
    if (addedSeed && companiesReadOk) {
      await store.put(BRAIN_COMPANIES_KEY, JSON.stringify(companies)).catch(() => {});
    }
  }
  return { state, companies };
}
async function saveBrainState(env, state) {
  state.seen = [...new Set(state.seen || [])].slice(-3000);
  await storageFor(env).put(BRAIN_STATE_KEY, JSON.stringify(state));
}
async function saveBrainCompanies(env, companies) {
  await storageFor(env).put(BRAIN_COMPANIES_KEY, JSON.stringify(companies));
}

async function dispatchBrainCheck(env, origin, { manual = false } = {}) {
  const { state, companies } = await loadBrain(env);
  const now = Date.now();
  if (!manual && !state.enabled) return { ok: false, reason: 'off' };
  if (state.checkingSince && now - state.checkingSince < BRAIN_LOCK_MS) {
    return { ok: false, reason: 'checking' };
  }
  if (!manual && state.lastDispatchAt
      && now - state.lastDispatchAt < BRAIN_CHECK_MS) {
    return { ok: false, reason: 'recent' };
  }
  const pages = companies.filter((c) => c.enabled !== false)
    .map((c) => ({ company: c.name, url: c.url }));
  if (!pages.length) return { ok: false, reason: 'no_companies' };
  state.checkId = now.toString(36) + Math.random().toString(36).slice(2, 8);
  state.checkingSince = now;
  state.lastDispatchAt = now;
  await saveBrainState(env, state);
  const res = await dispatchCoverMaker(env, nbRunnerBase(env, origin), {
    kind: 'nb_brain', check_id: state.checkId, pages,
    user_id: String(admins(env)[0] || ''), chat_id: String(admins(env)[0] || ''),
  });
  if (!res.ok) {
    state.checkingSince = 0;
    state.lastError = `رانر مغز شروع نشد: ${res.error}`;
    await saveBrainState(env, state);
    return { ok: false, reason: 'dispatch', error: res.error };
  }
  return { ok: true, checkId: state.checkId, pages: pages.length };
}

// Hourly driver, called from the existing per-minute cron: one D1
// state read per minute, dispatch at most once an hour.
export async function driveBrain(env, now = Date.now()) {
  // Idle cost: ONE D1 get per minute (state only; companies load on
  // dispatch/UI). 1,440 reads/day vs 5M free D1 row-reads.
  let state = null;
  try {
    const raw = await storageFor(env).get(BRAIN_STATE_KEY);
    state = raw ? JSON.parse(raw) : null;
  } catch {}
  if (!state) { await loadBrain(env); return; }
  if (!state.enabled) return;
  if (state.checkingSince && now - state.checkingSince >= BRAIN_LOCK_MS) {
    state.checkingSince = 0;
    state.lastError = 'چک قبلی مغز بی‌جواب موند (رانر نتیجه نداد)؛ چک بعدی خودکار انجام می‌شه.';
    await saveBrainState(env, state);
  }
  if (now - (state.lastDispatchAt || 0) >= BRAIN_CHECK_MS) {
    await dispatchBrainCheck(env, env.WORKER_URL || '');
  }
}

// Pure baseline filter (see handleBrainDone): candidates from a
// pendingBaseline company — or any company before the global first
// scan — intake only when released within the last 48h.
export function brainBaselineFilter(fresh, companies, seeded, now = Date.now()) {
  const pending = new Set((companies || [])
    .filter((c) => c.pendingBaseline).map((c) => c.name));
  if (seeded && !pending.size) return fresh;
  const cutoff = now - 48 * 3600 * 1000;
  return (fresh || []).filter((c) => {
    if (seeded && !pending.has(c.company)) return true;
    const t = Date.parse(c.released || '');
    return Number.isFinite(t) && t >= cutoff;
  });
}

async function handleBrainDone(env, body) {
  const { state, companies } = await loadBrain(env);
  if (body.check_id && state.checkId && body.check_id !== state.checkId) {
    return Response.json({ ok: true, skipped: true });
  }
  const pages = Array.isArray(body.pages) ? body.pages : [];
  const entries = pages.flatMap((p) => (p.ok && Array.isArray(p.entries))
    ? p.entries : []);
  const failedPages = pages.filter((p) => !p.ok);
  const seen = new Set(state.seen || []);
  const dismissed = await loadBrainDismissed(env);
  for (const slug of dismissed.slugs) seen.add(slug);
  const { accepted, skipped } = filterBrainCandidates(entries, companies, seen);
  // Dedupe against queue/published by exact film_key.
  const drafts = await listQueueDrafts(env, { includePublished: true })
    .catch(() => []);
  const queuedKeys = new Set(drafts.map((d) => d.filmKey).filter(Boolean));
  const waitingCount = drafts.filter((d) => d.waitingMagnet
    && d.status !== 'published').length;
  // Carter 2026-12-19: every film found in a check goes to the
  // waiting-magnet queue; a safety cap only defers overflow to the
  // next check (unseen), never discards. Default cap 0 = unlimited.
  const room = state.cap > 0
    ? Math.max(0, state.cap - waitingCount) : Number.POSITIVE_INFINITY;
  const fresh = [];
  for (const cand of accepted) {
    const filmKey = await filmKeyFromNbUrl(cand.nbUrl);
    if (dismissed.filmKeys.has(filmKey)) { seen.add(cand.slug); continue; }
    if (queuedKeys.has(filmKey)) { seen.add(cand.slug); continue; }
    const rec = await loadMetaRec(env, filmKey).catch(() => null);
    if (rec?.status === 'published') { seen.add(cand.slug); continue; }
    fresh.push({ ...cand, filmKey });
  }
  // Baseline: the first successful scan (global) and the first scan
  // of a newly added company (pendingBaseline, Reza 2026-12-23
  // SexMex/SexyHub) intake only films released in the last 48h; the
  // existing catalogue is seeded as seen so the queue never floods.
  const freshIntake = brainBaselineFilter(fresh, companies, state.seeded);
  const intake = freshIntake.slice(0, room);
  const overflow = freshIntake.slice(room);
  for (const e of entries) {
    if (e?.slug && !overflow.some((o) => o.slug === e.slug)) seen.add(e.slug);
  }
  const origin = nbRunnerBase(env, '');
  const added = [];
  for (const cand of intake) {
    const jobId = 'brain' + cand.filmKey.slice(0, 16);
    const existing = await loadDraft(env, jobId).catch(() => null);
    if (existing) continue;
    const draft = {
      jobId,
      links: { screenshot: '', teaser: '', video: '', direct: '' },
      title: cand.headline || cand.title, label: '',
      filmKey: cand.filmKey, nbUrl: cand.nbUrl, meta: null,
      metaStatus: 'extracting', metaError: '', attachCandidates: [],
      waitingMagnet: true, brainCompany: cand.company, brainSub: cand.sub,
      publishState: '', scheduledAt: null, publishError: '', publishData: null,
      captchaAttempts: 0, captchaNextAt: null, captchaExhausted: false,
      metaFailedAt: null, status: 'waiting_magnet', notified: true,
      claimedBy: null, createdAt: Date.now(),
    };
    await saveDraft(env, draft);
    const out = await extractMeta(env, origin, cand.nbUrl,
      { purpose: 'brain', draftJobId: jobId }).catch(() => null);
    if (out?.status === 'ok' && out.rec?.meta) {
      draft.meta = out.rec.meta;
      draft.metaStatus = 'ok';
      if (out.rec.meta.title) draft.title = out.rec.meta.title;
      await saveDraft(env, draft);
      await ensureDraftWatermark(env, origin, draft).catch(() => null);
    } else if (out?.status === 'failed') {
      draft.metaStatus = 'failed';
      draft.metaError = (out.diag || []).join(' | ').slice(0, 500);
      await saveDraft(env, draft);
    }
    added.push(cand);
  }
  // A pendingBaseline company whose page read OK this scan is now
  // baselined (catalogue seeded as seen above); a failed page keeps
  // the flag so its first good scan still cannot flood the queue.
  const okCompanies = new Set(pages.filter((p) => p.ok).map((p) => p.company));
  let companiesChanged = false;
  for (const c of companies) {
    if (c.pendingBaseline && okCompanies.has(c.name)) {
      delete c.pendingBaseline;
      companiesChanged = true;
    }
  }
  if (companiesChanged) await saveBrainCompanies(env, companies).catch(() => {});
  state.seen = [...seen];
  state.seeded = true;
  state.checkingSince = 0;
  state.lastCheckAt = Date.now();
  state.lastFound = added.length;
  state.lastError = failedPages.length
    ? `${failedPages.length} صفحه از ${pages.length} صفحه خونده نشد (کپچا/خطای سایت): `
      + failedPages.slice(0, 3).map((p) => p.company).join('، ')
    : '';
  await saveBrainState(env, state);
  // Carter 2026-12-20: after every scan (hourly or manual) that adds
  // films, notify in Janfada Post; zero found = no spam.
  if (added.length) {
    const waitingTotal = waitingCount + added.length;
    const lines = [
      `🧠 <b>${added.length} فیلم در انتظار مگنت اضافه شد 🧲</b>`,
      ...added.slice(0, 15).map((c) =>
        `• <b>${escapeHtml(c.sub || c.company)}</b> — <code>${escapeHtml(c.headline || c.title)}</code>`),
      '',
      `صف انتظار مگنت الان <b>${waitingTotal}</b> فیلم داره. از اونجا بازشون کن و «🧲 دادن مگنت» رو بزن؛ دانلود که تموم شد فیلم خودش می‌ره توی صف انتشار 👀`,
    ];
    for (const admin of admins(env)) {
      await send(env, admin, lines.join('\n'), { inline_keyboard: [
        [btn(`🧲 صف انتظار مگنت (${waitingTotal})`, 'magnet_list', 'primary')],
        [btn('🧠 مغز خودکار', 'brain_menu')],
      ] }).catch(() => {});
    }
  }
  return Response.json({
    ok: true, added: added.length, overflow: overflow.length,
    skipped, failed_pages: failedPages.length,
  });
}

function brainStatusText(state, companies) {
  const on = state.enabled !== false;
  const names = companies.filter((c) => c.enabled !== false)
    .reduce((n, c) => n + (c.names || []).length, 0);
  return [
    '🧠 <b>مغز خودکار جانفدا</b>',
    '',
    `وضعیت: <b>${on ? 'روشن ✅' : 'خاموش ⬜'}</b> — هر ۱ ساعت ناتی‌بلاگ رو چک می‌کنه.`,
    `شرکت‌های فعال: <b>${companies.filter((c) => c.enabled !== false).length}</b> از ${companies.length} · اسم زیرمجموعه: <b>${names}</b> (بدون VR)`,
    state.cap > 0
      ? `سقف ایمنی منتظر مگنت: <b>${state.cap}</b> (اضافه‌ها دور ریخته نمی‌شن؛ چک بعدی میان)`
      : 'سقف منتظر مگنت: <b>نداره</b> — هر چند فیلم پیدا بشه همه میان توی صف منتظر مگنت',
    state.lastCheckAt
      ? `آخرین چک: <b>${tehranTime(state.lastCheckAt)}</b> تهران · پیدا شد: <b>${state.lastFound || 0}</b>`
      : 'هنوز چکی انجام نشده؛ اولین چک مبناست و فقط فیلم‌های ۴۸ ساعت اخیر رو می‌نشونه، کاتالوگ قبلی دیده‌شده حساب می‌شه.',
    state.checkingSince ? '⏳ الان در حال چک کردنه…' : '',
    state.lastError ? `⚠️ <code>${escapeHtml(state.lastError)}</code>` : '',
  ].filter(Boolean).join('\n');
}
async function showBrain(env, chatId, note = '', ui = null) {
  const { state, companies } = await loadBrain(env);
  const on = state.enabled !== false;
  const text = brainStatusText(state, companies) + (note ? `\n\n${note}` : '');
  return showText(env, chatId, text, { inline_keyboard: [
    [btn(`🧠 مغز خودکار: ${on ? 'روشن ✅' : 'خاموش ⬜'}`, 'brain_toggle',
      on ? 'success' : undefined)],
    [btn('🔎 چک کن الان', 'brain_check', 'primary')],
    [btn(`🧲 سقف ایمنی منتظر مگنت: ${state.cap > 0 ? state.cap : 'بدون سقف'}`, 'brain_cap')],
    [btn('🏢 شرکت‌ها و زیرمجموعه‌ها', 'brain_companies', 'primary')],
    [btn('🧲 صف انتظار مگنت', 'magnet_list', 'primary'), btn('🏠 پنل', 'panel')],
  ] }, ui);
}
async function showBrainCompanies(env, chatId, note = '', ui = null) {
  const { companies } = await loadBrain(env);
  const rows = companies.map((c, i) => [btn(
    `${c.enabled === false ? '⬜' : '✅'} ${c.name} (${(c.names || []).length})`,
    `brain_company:${i}`)]);
  rows.push([btn('➕ اضافه کردن شرکت', 'brain_add_company', 'success')]);
  rows.push([btn('🧠 برگشت به مغز', 'brain_menu'), btn('🏠 پنل', 'panel')]);
  return showText(env, chatId,
    '🏢 <b>شرکت‌های مغز</b>\nروی هر شرکت بزن تا روشن/خاموشش کنی یا زیرمجموعه‌هاش رو کم و زیاد کنی 👇'
    + (note ? `\n\n${note}` : ''), { inline_keyboard: rows }, ui);
}
async function showBrainCompany(env, chatId, idx, note = '', ui = null) {
  const { companies } = await loadBrain(env);
  const c = companies[idx];
  if (!c) return showBrainCompanies(env, chatId, '⚠️ این شرکت پیدا نشد.', ui);
  const rows = [
    [btn(c.enabled === false ? '✅ روشن کردن شرکت' : '⬜ خاموش کردن شرکت',
      `brain_company_toggle:${idx}`, c.enabled === false ? 'success' : 'danger')],
    ...(c.names || []).map((n, j) => [btn(`🗑 ${n}`, `brain_name_del:${idx}:${j}`)]),
    [btn('➕ اضافه کردن زیرمجموعه', `brain_name_add:${idx}`, 'success')],
    [btn('🗑 حذف کامل شرکت', `brain_company_del:${idx}`, 'danger')],
    [btn('🏢 برگشت به شرکت‌ها', 'brain_companies'), btn('🏠 پنل', 'panel')],
  ];
  return showText(env, chatId,
    `🏢 <b>${escapeHtml(c.name)}</b> ${c.enabled === false ? '(خاموش)' : '(روشن)'}\n`
    + `<code>${escapeHtml(c.url)}</code>\n\nزیرمجموعه‌ها (${(c.names || []).length}) — روی هر اسم بزنی حذف می‌شه 👇`
    + (note ? `\n\n${note}` : ''), { inline_keyboard: rows }, ui);
}

async function handleBrainCallback(env, origin, cq) {
  const userId = cq.from.id;
  const chatId = cq.message?.chat?.id;
  const data = cq.data || '';
  const ui = uiOf(cq);
  if (data === 'brain_menu') return showBrain(env, chatId, '', ui);
  if (data === 'brain_toggle') {
    const { state } = await loadBrain(env);
    state.enabled = state.enabled === false;
    await saveBrainState(env, state);
    return showBrain(env, chatId, state.enabled
      ? '✅ مغز روشن شد؛ چک بعدی حداکثر تا یک ساعت دیگه‌ست، یا «چک کن الان» رو بزن.'
      : '⬜ مغز خاموش شد؛ فیلم‌های منتظر مگنت سر جاشون می‌مونن.', ui);
  }
  if (data === 'brain_check') {
    const out = await dispatchBrainCheck(env, origin, { manual: true });
    return showBrain(env, chatId, out.ok
      ? `🔎 چک شروع شد (${out.pages} صفحه)؛ نتیجه تا چند دقیقه دیگه همین‌جا و توی صف میاد 👀`
      : out.reason === 'checking'
        ? '⏳ یه چک همین الان در حال انجامه؛ صبر کن نتیجه‌ش بیاد.'
        : `❌ چک شروع نشد: <code>${escapeHtml(out.error || out.reason || '')}</code>`, ui);
  }
  if (data === 'brain_cap') {
    const { state } = await loadBrain(env);
    const i = BRAIN_CAPS.indexOf(state.cap || 0);
    state.cap = BRAIN_CAPS[(i + 1) % BRAIN_CAPS.length];
    await saveBrainState(env, state);
    return showBrain(env, chatId,
      state.cap > 0
        ? `✅ سقف ایمنی شد <b>${state.cap}</b>؛ اضافه‌ها دور ریخته نمی‌شن و چک بعدی میان.`
        : '✅ سقف برداشته شد؛ همه‌ی فیلم‌های پیدا‌شده میان توی صف منتظر مگنت.', ui);
  }
  if (data === 'brain_companies') return showBrainCompanies(env, chatId, '', ui);
  if (data === 'brain_add_company') {
    const sess = { step: 'brain_add_company', chatId, data: freshData() };
    await saveSession(env, userId, sess);
    return ask(env, sess,
      '🏢 اسم شرکت و لینک صفحه‌ش توی ناتی‌بلاگ رو توی یه پیام بفرست:\n<code>اسم شرکت | https://www.naughtyblog.st/site/xxx/</code>',
      cancelKeyboard(), ui);
  }
  let m = data.match(/^brain_company:(\d+)$/);
  if (m) return showBrainCompany(env, chatId, Number(m[1]), '', ui);
  m = data.match(/^brain_company_toggle:(\d+)$/);
  if (m) {
    const { companies } = await loadBrain(env);
    const c = companies[Number(m[1])];
    if (c) {
      c.enabled = c.enabled === false;
      await saveBrainCompanies(env, companies);
    }
    return showBrainCompany(env, chatId, Number(m[1]),
      c ? (c.enabled ? '✅ شرکت روشن شد.' : '⬜ شرکت خاموش شد؛ مغز دیگه چکش نمی‌کنه.') : '', ui);
  }
  m = data.match(/^brain_company_del:(\d+)$/);
  if (m) {
    const { companies } = await loadBrain(env);
    const [gone] = companies.splice(Number(m[1]), 1);
    await saveBrainCompanies(env, companies);
    return showBrainCompanies(env, chatId,
      gone ? `🗑 شرکت <b>${escapeHtml(gone.name)}</b> حذف شد.` : '', ui);
  }
  m = data.match(/^brain_name_del:(\d+):(\d+)$/);
  if (m) {
    const { companies } = await loadBrain(env);
    const c = companies[Number(m[1])];
    const gone = c?.names?.splice(Number(m[2]), 1)?.[0];
    if (c) await saveBrainCompanies(env, companies);
    return showBrainCompany(env, chatId, Number(m[1]),
      gone ? `🗑 زیرمجموعه <b>${escapeHtml(gone)}</b> حذف شد.` : '', ui);
  }
  m = data.match(/^brain_name_add:(\d+)$/);
  if (m) {
    const sess = {
      step: 'brain_add_name', chatId, brainCompanyIdx: Number(m[1]),
      data: freshData(),
    };
    await saveSession(env, userId, sess);
    return ask(env, sess,
      '📂 اسم زیرمجموعه رو دقیقاً همون‌طور که توی عنوان ناتی‌بلاگ میاد بفرست (با فاصله‌ها):',
      cancelKeyboard(), ui);
  }
  m = data.match(/^brain_magnet:([A-Za-z0-9_-]{1,40})$/);
  if (m) {
    const draft = await loadDraft(env, m[1]).catch(() => null);
    if (!draft || draft.status === 'published') {
      return showText(env, chatId, '✅ این فیلم منتشر شده یا پیدا نشد.',
        await panelKeyboardFor(env), ui);
    }
    if (!draft.waitingMagnet) return openQueueItem(env, origin, userId, chatId, draft.jobId, false, ui);
    const sess = await activateDraft(env, userId, chatId, draft, origin,
      { fromQueue: true, render: false });
    if (!sess?.data) return sess;
    sess.step = 'brain_magnet';
    sess.brainDraftJobId = draft.jobId;
    await saveSession(env, userId, sess);
    return ask(env, sess,
      `🧲 <b>مگنت این فیلم رو بفرست</b>\n🎬 <code>${escapeHtml(queueItemTitle(draft))}</code>\n\n`
      + 'مگنت تورنت (<code>magnet:?...</code>)، لینک مستقیم دانلود، یا فایل <code>.torrent</code> رو همین‌جا بفرست؛ '
      + 'دانلودر خودش شروع می‌کنه و بعد از آماده شدن چهار لینک، پیش‌نمایش کامل همین‌جا میاد 👀',
      { inline_keyboard: [
        [btn('↩️ برگشت به پیش‌نمایش', 'edit_back', 'primary')],
        [btn('🧲 صف انتظار مگنت', 'magnet_list')],
      ] }, ui);
  }
  m = data.match(/^manual_links:([A-Za-z0-9_-]{1,40})$/);
  if (m) {
    const draft = await loadDraft(env, m[1]).catch(() => null);
    if (!draft || draft.status === 'published') {
      return showText(env, chatId, '✅ این فیلم منتشر شده یا پیدا نشد.',
        await panelKeyboardFor(env), ui);
    }
    if (!draft.waitingMagnet) return openQueueItem(env, origin, userId, chatId, draft.jobId, false, ui);
    const sess = await activateDraft(env, userId, chatId, draft, origin,
      { fromQueue: true, render: false });
    if (!sess?.data) return sess;
    sess.step = 'manual_links_menu';
    sess.brainDraftJobId = draft.jobId;
    await saveSession(env, userId, sess);
    return ask(env, sess,
      `🔗 <b>ارسال دستی لینک‌های این فیلم</b>\n🎬 <code>${escapeHtml(queueItemTitle(draft))}</code>\n\n`
      + 'چطور می‌خوای لینک‌ها رو بفرستی؟',
      { inline_keyboard: [
        [btn('📦 ارسال تمام لینک‌ها', `manual_all:${draft.jobId}`, 'success')],
        [btn('🧩 ارسال لینک‌ها جدا جدا', `manual_sep:${draft.jobId}`, 'primary')],
        [btn('↩️ برگشت به پیش‌نمایش', 'edit_back')],
        [btn('🧲 صف انتظار مگنت', 'magnet_list')],
      ] }, ui);
  }
  m = data.match(/^manual_(all|sep):([A-Za-z0-9_-]{1,40})$/);
  if (m) {
    const draft = await loadDraft(env, m[2]).catch(() => null);
    if (!draft || !draft.waitingMagnet) {
      return showText(env, chatId, '⚠️ این فیلم دیگه منتظر مگنت نیست.',
        await panelKeyboardFor(env), ui);
    }
    const sess = await activateDraft(env, userId, chatId, draft, origin,
      { fromQueue: true, render: false });
    if (!sess?.data) return sess;
    sess.brainDraftJobId = draft.jobId;
    if (m[1] === 'all') {
      sess.step = 'manual_links';
      sess.manualLinks = {};
      await saveSession(env, userId, sess);
      return ask(env, sess,
        '📦 <b>ارسال تمام لینک‌ها</b>\n\n'
        + 'چهار لینک رو به همین ترتیب، هر کدوم توی یه خط، توی یه پیام بفرست:\n'
        + '۱) 🖼 لینک اسکرین‌شات\n۲) 🎞 لینک تیزر\n۳) ⬇️ لینک فایل\n۴) 🔗 لینک مستقیم',
        { inline_keyboard: [
          [btn('↩️ برگشت به پیش‌نمایش', 'edit_back', 'primary')],
          [btn('🧲 صف انتظار مگنت', 'magnet_list')],
        ] }, ui);
    }
    sess.step = 'manual_sep_menu';
    await saveSession(env, userId, sess);
    return showManualSepMenu(env, sess, draft, ui);
  }
  m = data.match(/^manual_one:([A-Za-z0-9_-]{1,40}):(screenshot|teaser|video|direct)$/);
  if (m) {
    const draft = await loadDraft(env, m[1]).catch(() => null);
    if (!draft || !draft.waitingMagnet) {
      return showText(env, chatId, '⚠️ این فیلم دیگه منتظر مگنت نیست.',
        await panelKeyboardFor(env), ui);
    }
    const sess = await activateDraft(env, userId, chatId, draft, origin,
      { fromQueue: true, render: false });
    if (!sess?.data) return sess;
    sess.step = 'manual_one';
    sess.brainDraftJobId = draft.jobId;
    sess.manualField = m[2];
    await saveSession(env, userId, sess);
    const label = MANUAL_LINK_FIELDS.find(([k]) => k === m[2])[1];
    return ask(env, sess,
      `${label} رو بفرست 👇` + (draft.links?.[m[2]] ? '\n(لینک قبلی با این جایگزین می‌شه)' : ''),
      { inline_keyboard: [
        [btn('🧩 برگشت به لیست لینک‌ها', `manual_sep:${draft.jobId}`, 'primary')],
        [btn('🧲 صف انتظار مگنت', 'magnet_list')],
      ] }, ui);
  }
  m = data.match(/^manual_done:([A-Za-z0-9_-]{1,40})$/);
  if (m) {
    const draft = await loadDraft(env, m[1]).catch(() => null);
    if (!draft || !draft.waitingMagnet) {
      return showText(env, chatId, '⚠️ این فیلم دیگه منتظر مگنت نیست.',
        await panelKeyboardFor(env), ui);
    }
    const sess = await activateDraft(env, userId, chatId, draft, origin,
      { fromQueue: true, render: false });
    if (!sess?.data) return sess;
    sess.brainDraftJobId = draft.jobId;
    return finishManualLinks(env, origin, userId, sess, draft, ui);
  }
  return null;
}

function manualSepKeyboard(draft) {
  return { inline_keyboard: [
    ...MANUAL_LINK_FIELDS.map(([key, label]) => [
      btn(`${draft.links?.[key] ? '✅' : '⬜'} ${label}`,
        `manual_one:${draft.jobId}:${key}`,
        draft.links?.[key] ? 'success' : 'primary'),
    ]),
    [btn('✅ تمام شد، برو پیش‌نمایش', `manual_done:${draft.jobId}`, 'success')],
    [btn('↩️ برگشت به پیش‌نمایش', 'edit_back')],
    [btn('🧲 صف انتظار مگنت', 'magnet_list')],
  ] };
}

async function showManualSepMenu(env, sess, draft, ui = null, notice = '') {
  const ready = MANUAL_LINK_FIELDS.filter(([k]) => draft.links?.[k]).length;
  return ask(env, sess,
    (notice ? notice + '\n\n' : '')
    + `🧩 <b>ارسال لینک‌ها جدا جدا</b>\n🎬 <code>${escapeHtml(queueItemTitle(draft))}</code>\n`
    + `تا الان ${ready} از ۴ لینک ثبت شده. هر کدوم رو خواستی بزن و لینکش رو بفرست؛ `
    + 'اگه سه‌تاش آماده‌ست فقط چهارمی رو اضافه کن 👀',
    manualSepKeyboard(draft), ui);
}

// All 4 manual links present: leave waiting_magnet, open preview.
async function finishManualLinks(env, origin, userId, sess, draft, ui = null) {
  const missing = MANUAL_LINK_FIELDS.filter(([k]) => !isHttpsUrl(draft.links?.[k] || ''));
  if (missing.length) {
    sess.step = 'manual_sep_menu';
    await saveSession(env, userId, sess);
    return showManualSepMenu(env, sess, draft, ui,
      `⚠️ هنوز اینا ثبت نشدن: ${missing.map(([, l]) => l).join('، ')}`);
  }
  draft.waitingMagnet = false;
  if (draft.status === 'waiting_magnet') draft.status = 'pending';
  if (draft.publishData?.data) {
    draft.publishData = { ...draft.publishData,
      data: hydrateDataLinks(draft.publishData.data, draft) };
  }
  if (draft.pendingPublish?.data) {
    draft.pendingPublish = { ...draft.pendingPublish,
      data: hydrateDataLinks(draft.pendingPublish.data, draft) };
  }
  await saveDraft(env, draft);
  sess.waitingMagnet = false;
  sess.manualLinks = {};
  sess.manualField = '';
  sess.step = 'edit_preview';
  if (sess.data) {
    sess.data.screenshots = draft.links.screenshot;
    sess.data.teaser = draft.links.teaser;
    sess.data.downloads = [{ label: draft.label || '',
      fileUrl: draft.links.video, directUrl: draft.links.direct }];
  }
  await saveSession(env, userId, sess);
  await send(env, sess.chatId,
    '✅ هر چهار لینک دستی ثبت شد؛ پست از انتظار مگنت اومد بیرون 🎉');
  return renderEditPreview(env, origin, userId, sess, { forceNew: true, ui });
}

// One separate manual link (add or replace a single field).
async function submitManualOne(env, origin, userId, sess, text) {
  const draft = await loadDraft(env, sess.brainDraftJobId || sess.draftJobId)
    .catch(() => null);
  if (!draft || !draft.waitingMagnet) {
    return send(env, sess.chatId,
      '⚠️ این فیلم دیگه منتظر مگنت نیست؛ صف انتشار رو چک کن.',
      { inline_keyboard: [[btn('🗓 صف انتشار', 'queue_list', 'primary')],
        [btn('🧲 صف انتظار مگنت', 'magnet_list')]] });
  }
  const url = (String(text || '').match(/https:\/\/[^\s]+/i) || [])[0] || '';
  const clean = url.replace(/[)\]}>.,،]+$/, '');
  const field = sess.manualField;
  const label = MANUAL_LINK_FIELDS.find(([k]) => k === field)?.[1] || 'لینک';
  if (!field || !isHttpsUrl(clean)) {
    return ask(env, sess,
      `⚠️ لینک معتبر نیست؛ ${label} رو با <code>https://</code> بفرست 👇`,
      { inline_keyboard: [
        [btn('🧩 برگشت به لیست لینک‌ها', `manual_sep:${draft.jobId}`, 'primary')],
      ] });
  }
  draft.links = { screenshot: '', teaser: '', video: '', direct: '',
    ...(draft.links || {}), [field]: clean };
  await saveDraft(env, draft);
  sess.manualField = '';
  sess.step = 'manual_sep_menu';
  await saveSession(env, userId, sess);
  if (MANUAL_LINK_FIELDS.every(([k]) => isHttpsUrl(draft.links[k] || ''))) {
    return finishManualLinks(env, origin, userId, sess, draft);
  }
  return showManualSepMenu(env, sess, draft, null, `✅ ${label} ثبت شد.`);
}

const MANUAL_LINK_FIELDS = [
  ['screenshot', '🖼 لینک اسکرین‌شات'],
  ['teaser', '🎞 لینک تیزر'],
  ['video', '⬇️ لینک فایل'],
  ['direct', '🔗 لینک مستقیم'],
];

// Nick manually supplies the 4 output links for a waiting-magnet post
// (screenshot, teaser, file, direct), in one message or one by one.
// Saved into draft.links exactly like automation results; the post
// then leaves waiting_magnet and opens the editable preview.
async function submitManualLinks(env, origin, userId, sess, text) {
  const draft = await loadDraft(env, sess.brainDraftJobId || sess.draftJobId)
    .catch(() => null);
  if (!draft || !draft.waitingMagnet) {
    return send(env, sess.chatId,
      '⚠️ این فیلم دیگه منتظر مگنت نیست؛ صف انتشار رو چک کن.',
      { inline_keyboard: [[btn('🗓 صف انتشار', 'queue_list', 'primary')],
        [btn('🧲 صف انتظار مگنت', 'magnet_list')]] });
  }
  const urls = (String(text || '').match(/https:\/\/[^\s]+/gi) || [])
    .map((u) => u.replace(/[)\]}>.,،]+$/, ''))
    .filter((u) => isHttpsUrl(u));
  sess.manualLinks = sess.manualLinks || {};
  for (const [key] of MANUAL_LINK_FIELDS) {
    if (!sess.manualLinks[key] && urls.length) sess.manualLinks[key] = urls.shift();
  }
  const next = MANUAL_LINK_FIELDS.find(([key]) => !sess.manualLinks[key]);
  if (next) {
    await saveSession(env, userId, sess);
    const done = MANUAL_LINK_FIELDS.filter(([key]) => sess.manualLinks[key])
      .map(([, label]) => `✅ ${label}`).join('\n');
    return ask(env, sess,
      (done ? done + '\n\n' : '')
      + `حالا ${next[1]} رو بفرست 👇`,
      { inline_keyboard: [
        [btn('↩️ برگشت به پیش‌نمایش', 'edit_back', 'primary')],
        [btn('🧲 صف انتظار مگنت', 'magnet_list')],
      ] });
  }
  draft.links = {
    screenshot: sess.manualLinks.screenshot,
    teaser: sess.manualLinks.teaser,
    video: sess.manualLinks.video,
    direct: sess.manualLinks.direct,
  };
  await saveDraft(env, draft);
  return finishManualLinks(env, origin, userId, sess, draft);
}

// Carter supplied the magnet/direct link inside Janfada Post: hand it
// to the downloader internal intake (AUTO_KEY, service binding), which
// starts the existing sequential NB download queue with default
// options. The 4 links merge back into this waiting draft by film_key.
function isIntakeMediaUrl(raw) {
  // Validate only. Pass the original path, port and signed query to the runner.
  if (!/^https?:\/\/[^/\s?#]+/i.test(raw) || /[\s\\\x00-\x1f\x7f]/.test(raw)) return false;
  try {
    const u = new URL(raw);
    if (!u.hostname || u.username || u.password) return false;
    if (u.protocol === 'https:') return true;
    const name = u.hostname.replace(/\.$/, '');
    return u.protocol === 'http:' && name.includes('.') && /^[a-z0-9.-]+$/.test(name)
      && !/(?:^|\.)(?:localhost|local|internal|lan|home|arpa|\d+)$/.test(name);
  } catch { return false; }
}

async function submitBrainMagnet(env, origin, userId, sess, text, doc = null) {
  const draft = await loadDraft(env, sess.brainDraftJobId || sess.draftJobId)
    .catch(() => null);
  if (!draft || !draft.waitingMagnet) {
    return send(env, sess.chatId,
      '⚠️ این فیلم دیگه منتظر مگنت نیست؛ صف انتشار رو چک کن.',
      { inline_keyboard: [[btn('🗓 صف انتشار', 'queue_list', 'primary')],
        [btn('🧲 صف انتظار مگنت', 'magnet_list')]] });
  }
  const magnet = (text.match(/magnet:\?[^\s]+/i) || [])[0] || '';
  const direct = !magnet && isIntakeMediaUrl(text.trim()) ? text.trim() : '';
  const torrent = !magnet && !direct && doc
    && (/\.torrent$/i.test(doc.file_name || '')
      || doc.mime_type === 'application/x-bittorrent')
    && /^[A-Za-z0-9_-]{10,200}$/.test(String(doc.file_id || '')) ? doc : null;
  if (!magnet && !direct && !torrent) {
    return ask(env, sess,
      (doc
        ? '⚠️ این فایل تورنت نیست؛ فایل با پسوند <code>.torrent</code> بفرست، یا مگنت (<code>magnet:?...</code>) یا لینک مستقیم HTTP یا HTTPS بفرست، یا برگرد به پیش‌نمایش 👇'
        : '⚠️ مگنت (<code>magnet:?...</code>)، لینک مستقیم HTTP یا HTTPS، یا فایل <code>.torrent</code> بفرست، یا برگرد به پیش‌نمایش 👇'),
      { inline_keyboard: [
        [btn('↩️ برگشت به پیش‌نمایش', 'edit_back', 'primary')],
        [btn('🧲 صف انتظار مگنت', 'magnet_list')],
      ] });
  }
  if (!env.AUTO_KEY) {
    return send(env, sess.chatId, '❌ AUTO_KEY روی ورکر تنظیم نشده است.');
  }
  // Carter 2026-12-19: the brain already extracted metadata here, so
  // the auto filename travels with the magnet and the downloader must
  // NOT re-run extraction for this job. Carter's preview edits win.
  const meta = draft.meta || {};
  const filename = (sess.data?.stars?.length && sess.data?.title)
    ? filmFilename(sess.data.stars, sess.data.title, meta.underCoverLine || '')
    : (meta.filename || filmFilename(meta.stars || [], meta.title || draft.title || '', meta.underCoverLine || ''));
  // Current preview specs (Carter's edits / manual specs) travel with
  // the intake; extraction never overwrites them.
  const curMeta = {
    ...(draft.meta || {}),
    ...(sess.data ? {
      studio: sess.data.studio || '', series: sess.data.series || '',
      title: sess.data.title || draft.title || '',
      stars: sess.data.stars || [], date: sess.data.date || '',
      coverUrl: sess.data.coverUrl || '', coverFileId: sess.data.coverFileId || '',
      note: sess.data.note || '', newRelease: sess.data.newRelease !== false,
      spoiler: !!sess.data.spoiler, watermark: sess.data.watermark !== false,
      wmPos: sess.data.wmPos || 'tl', layout: sess.data.layout || 0,
      filename: filename || draft.meta?.filename || '',
    } : {}),
  };
  const payload = {
    nb_url: draft.nbUrl || '', film_key: draft.filmKey || '',
    magnet, direct_url: direct,
    torrent_file_id: torrent ? String(torrent.file_id) : '',
    torrent_name: torrent ? String(torrent.file_name || '').slice(0, 200) : '',
    user_id: String(userId),
    title: curMeta.title || draft.title || '', filename: filename || '',
    metadata: curMeta,
  };
  let res = null;
  try {
    const init = {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-auto-key': env.AUTO_KEY },
      body: JSON.stringify(payload),
    };
    const r = env.DOWNLOADER
      ? await env.DOWNLOADER.fetch('https://internal/internal/intake', init)
      : await fetch((env.DOWNLOADER_URL
        || 'https://tg-dl-bot.r-danger7.workers.dev') + '/internal/intake', init);
    res = await r.json().catch(() => null);
    if (!r.ok || !res?.ok) {
      throw new Error(res?.error || `HTTP ${r.status}`);
    }
  } catch (e) {
    return send(env, sess.chatId,
      `❌ درخواست به دانلودر نرسید؛ فیلم منتظر مگنت سر جاش مونده، دوباره بفرست.\n🔍 خطا: <code>${escapeHtml(e.message)}</code>`,
      { inline_keyboard: [
        [btn('🧲 دوباره دادن مگنت', `brain_magnet:${draft.jobId}`, 'primary')],
        [btn('🧲 صف انتظار مگنت', 'magnet_list')],
      ] });
  }
  draft.magnetGivenAt = Date.now();
  await saveDraft(env, draft);
  sess.step = 'edit_preview';
  await saveSession(env, userId, sess);
  return send(env, sess.chatId,
    (direct ? '✅ <b>لینک مستقیم به دانلودر رسید.</b> پس از دانلود، اسکرین‌شات و تیزر ساخته می‌شن.\n'
      : torrent ? '✅ <b>فایل تورنت رسید و دانلود شروع شد</b> 🚀\n'
      : '✅ <b>مگنت رسید و دانلود شروع شد</b> 🚀\n')
    + (res.queue_position > 1
      ? `⏳ توی صف دانلود نفر <b>${res.queue_position}</b> هست؛ فیلم قبلی که تموم بشه خودش شروع می‌شه.\n` : '')
    + 'وضعیت دانلود توی ربات دانلودر میاد؛ چهار لینک که آماده شدن فیلم می‌ره توی صف انتشار و پیش‌نمایش کامل همین‌جا خودش میاد 👀',
    { inline_keyboard: [[btn('🧲 صف انتظار مگنت', 'magnet_list', 'primary')],
      [btn('🗓 صف انتشار', 'queue_list')]] });
}

// ----------------------------------------------------------------
// ✏️ ویرایش پست کانال (Carter 2026-12-21): edit an already-published
// channel post IN PLACE from its link. Bot API cannot fetch an
// arbitrary channel post by id, so the editable data comes from the
// bk:post:<id> backup snapshot and/or the published draft record
// (channelMessageId). Nothing on the channel changes until
// «✅ اعمال ویرایش روی پست کانال» is tapped. Admin-only via the
// global handleUpdate gate; channel allowlist = main + backup only.
export const BACKUP_CHANNEL_ID = '-1006000755352';
export const BACKUP_USERNAME = 'janfadaxxx';

export function parseChannelPostLink(input, env = {}) {
  const main = String(env.CHANNEL_ID || '-1005947719477');
  const s = String(input || '').trim();
  if (/^\d+$/.test(s)) return { channelId: main, msgId: Number(s), assumed: true };
  let m = s.match(/(?:https?:\/\/)?(?:www\.)?(?:t\.me|telegram\.me)\/c\/(\d+)\/(\d+)/i);
  if (m) {
    const channelId = `-100${m[1]}`;
    if (channelId === main || channelId === BACKUP_CHANNEL_ID) {
      return { channelId, msgId: Number(m[2]) };
    }
    return { error: 'wrong_channel', channelId, msgId: Number(m[2]) };
  }
  m = s.match(/(?:https?:\/\/)?(?:www\.)?(?:t\.me|telegram\.me)\/([A-Za-z0-9_]+)\/(\d+)/i);
  if (m) {
    if (m[1].toLowerCase() === BACKUP_USERNAME) {
      return { channelId: BACKUP_CHANNEL_ID, msgId: Number(m[2]) };
    }
    return { error: 'wrong_channel', username: `@${m[1]}`, msgId: Number(m[2]) };
  }
  return null;
}

// Recover caption fields from a stored snapshot caption (classic
// layout). Snapshot-only posts have no draft record, so this is the
// only field source; an unrecognised caption stays locked (original
// text preserved verbatim, only cover/spoiler can change).
export function parseCaptionFields(caption) {
  const c = String(caption || '');
  const data = { ...freshData(), downloads: [] };
  data.newRelease = c.includes('🔥 New Release');
  const date = c.match(/📅 (?:Date \| تاریخ:\n)?(?:<code>)?(\d{4})\/(\d{2})\/(\d{2})(?:<\/code>)?(?=\n|$)/);
  if (date) data.date = `${date[1]}-${date[2]}-${date[3]}`;
  const note = c.match(/📌 Note \| نکته: ([^\n]+)/);
  if (note) data.note = decodeEntities(note[1]).trim();
  const studio = c.match(/🏢 Studio \| شرکت:\n(?:<code>)?([^<\n•]+?)(?:<\/code>)?(?: • (?:<code>)?([^<\n]+?)(?:<\/code>)?)?(?:\n|$)/);
  if (studio) {
    data.studio = decodeEntities(studio[1]).trim();
    data.series = decodeEntities(studio[2] || '').trim();
  }
  const title = c.match(/🎬 Title \| عنوان:\n(?:<code>)?([^<\n]+?)(?:<\/code>)?(?:\n|$)/);
  if (title) data.title = decodeEntities(title[1]).trim();
  const stars = c.match(/⭐ Porn Stars? \| [^:\n]+:\n([^\n]+)/);
  if (stars) {
    const coded = [...stars[1].matchAll(/<code>([^<]+)<\/code>/g)]
      .map((x) => decodeEntities(x[1]).trim()).filter(Boolean);
    data.stars = coded.length ? coded
      : stars[1].split(' • ').map((x) => decodeEntities(x).trim()).filter(Boolean);
  }
  // Legacy size, inline pair, stacked pair and either single value.
  const stats = refreshStats(c).replace(/<\/?code>/g, '');
  const sizes = [...stats.matchAll(/^📦 Size \| حجم(?: \(([^)\n]+)\))?:(?: • ⏱️ Time \| زمان:)?\n(\d+)MB/gm)];
  if (sizes.length === 1 && !sizes[0][1]) {
    data.fileSize = Number(sizes[0][2]) * 1024 * 1024;
  } else if (sizes.length) {
    data.downloads = sizes.map((x) => ({
      label: decodeEntities(x[1] || ''), fileUrl: '', directUrl: '',
      fileSize: Number(x[2]) * 1024 * 1024,
    }));
  }
  const time = stats.match(/⏱️ Time \| زمان:\n(?:\d+MB • )?(\d+):([0-5]\d)(?::([0-5]\d))?/);
  if (time) {
    data.duration = time[3] !== undefined
      ? Number(time[1]) * 3600 + Number(time[2]) * 60 + Number(time[3])
      : Number(time[1]) * 60 + Number(time[2]);
  }
  if (stars && studio && stars.index < studio.index) data.layout = 2;
  const parsed = !!(data.studio || data.title || data.stars.length);
  return { parsed, data };
}

function chanEditKeyboard(sess) {
  const ce = sess.ce;
  const d = sess.data;
  const rows = [
    [btn(`🙈 سانسور: ${ce.spoiler ? 'روشن ✅' : 'خاموش ⬜'}`, 'ce_spoiler',
      ce.spoiler ? 'success' : undefined),
     btn(`💧 واترمارک: ${ce.wmKnown ? (ce.wmOn ? 'روشن ✅' : 'خاموش ⬜') : 'نامشخص ❔'}`,
       'ce_wm', ce.wmKnown && ce.wmOn ? 'success' : undefined)],
  ];
  if (!ce.captionLocked) {
    rows.push(
      [btn('🏢 شرکت', 'ce_f:studio'), btn('🎬 عنوان', 'ce_f:title')],
      [btn('⭐ بازیگرها', 'ce_f:stars'), btn('📅 تاریخ', 'ce_f:date')],
      [btn(`🔥 فیلم جدید: ${d.newRelease !== false ? 'روشن ✅' : 'خاموش ⬜'}`,
        'ce_new', d.newRelease !== false ? 'success' : undefined),
       btn('📌 پی‌نوشت', 'ce_f:note')],
      [btn('⏱️ زمان فیلم', 'ce_f:duration')],
    );
  }
  rows.push(
    [btn('🖼 تعویض کاور', 'ce_cover', 'primary')],
    [btn('✅ اعمال ویرایش روی پست کانال', 'ce_apply', 'success')],
    [btn('❌ لغو', 'ce_cancel', 'danger'), btn('🏠 پنل', 'panel')],
  );
  return { inline_keyboard: rows };
}

function chanEditCaption(sess, notice = '') {
  const ce = sess.ce;
  const head = [
    `✏️ <b>ویرایش پست کانال #${ce.msgId}</b>`,
    ce.channelId === BACKUP_CHANNEL_ID
      ? '📢 کانال پشتیبان @Janfadaxxx'
      : '📢 کانال اصلی جانفدا',
    ce.assumed ? 'ℹ️ فقط شماره دادی؛ کانال اصلی فرض شد.' : '',
    ce.backupWarn
      ? '⚠️ داده‌ی این پست از بکاپ پست اصلی با همین شماره اومده؛ کاور و کپشن رو با پست پشتیبان چک کن، اگه همینه اعمال کن.'
      : '',
    ce.captionLocked
      ? '⚠️ قالب کپشن این پست شناخته نشد؛ متن اصلی دست‌نخورده می‌مونه و فقط کاور/سانسور قابل تغییره.'
      : '',
    !ce.wmKnown
      ? '❔ وضعیت واترمارک و کاور اصلی این پست ذخیره نشده؛ برای تغییرش «🖼 تعویض کاور» رو بزن و عکس جدید بفرست.'
      : '',
    ce.wmPending && ce.wmOn && !ce.wmId
      ? '💧⏳ واترمارک کاور در حال پردازشه؛ آماده که شد همین پیش‌نمایش خودش به‌روز می‌شه.'
      : '',
    notice,
  ].filter(Boolean).join('\n');
  const caption = ce.captionLocked ? ce.origCaption : buildCaption(sess.data);
  const full = `${head}\n\n${caption}`;
  if (captionVisibleLength(full) <= CAPTION_LIMIT) return full;
  // Never drop the notice (Reza 2026-12-21: apply-deferred notice was
  // buried/lost and the tap looked dead). Head+notice wins over caption.
  return captionVisibleLength(head) <= CAPTION_LIMIT ? head : caption;
}

async function renderChanEdit(env, origin, userId, sess, ui = null, notice = '') {
  sess.step = 'ce_preview';
  const ce = sess.ce;
  const kb = chanEditKeyboard(sess);
  const text = chanEditCaption(sess, notice);
  if (ce.curId && captionVisibleLength(text) <= CAPTION_LIMIT) {
    const targetId = (sess.previewIsPhoto && sess.previewMsgId)
      ? sess.previewMsgId
      : (ui?.isPhoto ? ui.messageId : null);
    if (targetId) {
      try {
        await tg(env, 'editMessageMedia', {
          chat_id: sess.chatId, message_id: targetId,
          media: {
            type: 'photo', media: ce.curId, caption: text,
            parse_mode: 'HTML', has_spoiler: !!ce.spoiler,
          },
          reply_markup: kb,
        });
        sess.previewMsgId = targetId;
        sess.previewIsPhoto = true;
        await saveSession(env, userId, sess);
        return { message_id: targetId, edited: true };
      } catch (e) {
        if (notModified(e)) {
          sess.previewMsgId = targetId;
          sess.previewIsPhoto = true;
          await saveSession(env, userId, sess);
          return { message_id: targetId, edited: true };
        }
        sess.previewMsgId = null;
        sess.previewIsPhoto = false;
      }
    }
    if (ui?.messageId && !ui.isPhoto) {
      await tg(env, 'deleteMessage',
        { chat_id: sess.chatId, message_id: ui.messageId }).catch(() => {});
    }
    const msg = await tg(env, 'sendPhoto', {
      chat_id: sess.chatId, photo: ce.curId, caption: text,
      parse_mode: 'HTML', ...(ce.spoiler ? { has_spoiler: true } : {}),
      reply_markup: kb,
    });
    sess.previewMsgId = msg?.message_id || null;
    sess.previewIsPhoto = true;
    await saveSession(env, userId, sess);
    return msg;
  }
  const textUi = ui || (sess.previewMsgId ? {
    chatId: sess.chatId, messageId: sess.previewMsgId,
    isPhoto: !!sess.previewIsPhoto,
  } : null);
  const msg = await showText(env, sess.chatId, text, kb, textUi);
  sess.previewMsgId = msg?.message_id || null;
  sess.previewIsPhoto = false;
  await saveSession(env, userId, sess);
  return msg;
}

const CE_LINK_HELP =
  '✏️ <b>ویرایش پست کانال</b>\n' +
  'لینک پست منتشرشده رو بفرست تا همون پست، سر جاش ویرایش بشه 👇\n' +
  '• کانال اصلی: <code>https://t.me/c/5947719477/15</code>\n' +
  '• کانال پشتیبان: <code>https://t.me/Janfadaxxx/15</code>\n' +
  '• یا فقط شماره پست کانال اصلی: <code>15</code>';

async function loadChanEdit(env, origin, userId, chatId, parsed, ui = null) {
  const { channelId, msgId } = parsed;
  const isMain = channelId === mainChatId(env);
  const snapRaw = await storageFor(env).get(`bk:post:${msgId}`).catch(() => null);
  const snap = snapRaw ? JSON.parse(snapRaw) : null;
  let draft = null;
  if (isMain) {
    const drafts = await listQueueDrafts(env, { includePublished: true })
      .catch(() => []);
    draft = drafts.find((d) => Number(d.channelMessageId) === msgId) || null;
  }
  if (!snap && !draft) {
    return showText(env, chatId,
      `⚠️ پست <b>#${msgId}</b> نه توی بکاپ هست نه پیش‌نویس منتشرشده‌ش پیدا شد.\n` +
      'تلگرام اجازه نمی‌ده ربات یه پست کانال رو فقط با شماره‌ش بخونه؛ فقط پست‌هایی قابل ویرایش‌ان که توی بکاپ ذخیره شدن یا خودم منتشرشون کردم.\n' +
      'اگه پست توی کانال اصلیه، یه اسکن بکاپ دستی از «💾 وضعیت بکاپ» بگیر تا ذخیره بشه، بعد دوباره لینکش رو بفرست. یا لینک یه پست دیگه رو بفرست 👇',
      { inline_keyboard: [
        [btn('✏️ لینک پست دیگه', 'ce_start', 'primary')],
        [btn('🏠 پنل', 'panel')],
      ] }, ui);
  }
  let data;
  let ce;
  if (draft) {
    data = draftDataSnapshot(draft);
    const savedStats = parseCaptionFields(snap?.caption || draft.publishData?.caption).data;
    if (!data.duration && savedStats.duration) data.duration = savedStats.duration;
    if (!data.fileSize && savedStats.fileSize) data.fileSize = savedStats.fileSize;
    const origId = originalCoverPhoto(data);
    const wmId = draft.coverPhotoId
      || storedCoverPhotoId(draft, { ...data, watermark: true }) || '';
    const publishedId = snap?.media?.fileId
      || draft.publishData?.photoId || wmId || origId || '';
    ce = {
      channelId, msgId, assumed: !!parsed.assumed, backupWarn: false,
      buttons: snap?.buttons?.length ? snap.buttons
        : channelButtons(data).inline_keyboard,
      curId: publishedId, publishedId,
      origId, wmId, origKnown: !!origId, wmKnown: true,
      wmOn: watermarkOn(data), wmPending: false,
      spoiler: snap ? !!snap.spoiler : !!data.spoiler,
      publishedSpoiler: snap ? !!snap.spoiler : !!data.spoiler,
      source: snap ? 'draft+snapshot' : 'draft',
      draftJobId: draft.jobId, captionLocked: false,
      origCaption: snap?.caption || buildCaption(data),
    };
  } else {
    const { parsed: ok, data: fields } = parseCaptionFields(snap.caption || snap.text || '');
    data = fields;
    const publishedId = snap.media?.type === 'photo' ? snap.media.fileId : '';
    ce = {
      channelId, msgId, assumed: !!parsed.assumed,
      backupWarn: !isMain,
      buttons: snap.buttons || [],
      curId: publishedId, publishedId,
      origId: '', wmId: '', origKnown: false, wmKnown: false,
      wmOn: false, wmPending: false,
      spoiler: !!snap.spoiler, publishedSpoiler: !!snap.spoiler,
      source: 'snapshot', draftJobId: '',
      captionLocked: !ok, origCaption: snap.caption || snap.text || '',
    };
  }
  data.spoiler = ce.spoiler;
  data.watermark = ce.wmOn;
  if (ce.origId && !/^https?:\/\//i.test(ce.origId)) {
    data.coverFileId = ce.origId;
    data.coverUrl = '';
    data.coverPixhostUrl = '';
  } else if (ce.origId) {
    data.coverUrl = ce.origId;
    data.coverFileId = '';
  }
  const sess = {
    step: 'ce_preview', chatId, data, ce,
    previewMsgId: null, previewIsPhoto: false,
  };
  await saveSession(env, userId, sess);
  return renderChanEdit(env, origin, userId, sess, ui);
}

// Reza live 2026-12-21: apply tap produced NO visible reaction.
// Guarantee: every apply attempt is recorded on the session (evidence
// in D1), and ANY failure — Telegram or unexpected exception outside
// the inner edit try — surfaces a Persian diagnostic with the exact
// error plus retry, never a silent no-op (webhook catch only logs).
async function applyChanEdit(env, origin, userId, chatId, sess, ui = null) {
  if (sess?.ce) {
    sess.ce.lastApplyAt = Date.now();
    sess.ce.lastError = '';
    await saveSession(env, userId, sess).catch(() => {});
  }
  try {
    return await applyChanEditInner(env, origin, userId, chatId, sess, ui);
  } catch (e) {
    console.error(`ce_apply: ${e.stack || e.message}`);
    if (sess?.ce) {
      sess.ce.lastError = String(e.message || e);
      sess.ce.lastErrorAt = Date.now();
      sess.ce.pendingApply = false;
      await saveSession(env, userId, sess).catch(() => {});
    }
    const text = '⛔ ویرایش روی پست کانال اعمال نشد؛ پیش‌نمایشت سر جاشه و چیزی توی کانال عوض نشده.\n'
      + `🔍 <code>${escapeHtml(e.message || String(e))}</code>`;
    const kb = { inline_keyboard: [
      [btn('🔁 تلاش دوباره', 'ce_apply', 'primary')],
      [btn('↩️ برگشت به پیش‌نمایش ویرایش', 'ce_back')],
    ] };
    try {
      return await showText(env, chatId, text, kb, ui);
    } catch {
      return send(env, chatId, text, kb);
    }
  }
}

async function applyChanEditInner(env, origin, userId, chatId, sess, ui = null) {
  const ce = sess.ce;
  const d = sess.data;
  if (ce.wmPending && ce.wmOn && !ce.wmId) {
    // Reza live 2026-12-21 (post 26): cover sent 10:53:19, apply
    // tapped 10:53:22 while watermark still processing, ready
    // 10:53:45 — apply was silently dropped and channel never
    // changed. Store the choice; /runner/done executes it itself
    // the moment the watermark lands. No second tap needed.
    ce.pendingApply = true;
    ce.pendingApplyAt = Date.now();
    await saveSession(env, userId, sess).catch(() => {});
    return renderChanEdit(env, origin, userId, sess, ui,
      '✅ <b>انتخابت ثبت شد: اعمال ویرایش</b>\n💧⏳ واترمارک هنوز در حال پردازشه؛ آماده که شد ویرایش خودش روی پست کانال اعمال می‌شه و لازم نیست دوباره بزنی. اگه نمی‌خوای صبر کنی، واترمارک رو خاموش کن تا با کاور اصلی آنی اعمال بشه.');
  }
  const caption = ce.captionLocked ? ce.origCaption : buildCaption(d);
  if (ce.publishedId && captionVisibleLength(caption) > CAPTION_LIMIT) {
    return renderChanEdit(env, origin, userId, sess, ui,
      '⚠️ کپشن از سقف کپشن عکس تلگرام بلندتره؛ پی‌نوشت رو کوتاه کن.');
  }
  const markup = ce.buttons?.length ? { inline_keyboard: ce.buttons } : undefined;
  let notMod = false;
  const doEdit = async (mk) => {
    if (ce.publishedId) {
      if (ce.curId !== ce.publishedId || ce.spoiler !== ce.publishedSpoiler) {
        // editMessageMedia InputMediaPhoto.has_spoiler: same API the
        // preview spoiler toggle already uses live in this bot.
        await tg(env, 'editMessageMedia', {
          chat_id: ce.channelId, message_id: ce.msgId,
          media: {
            type: 'photo', media: ce.curId, caption,
            parse_mode: 'HTML', has_spoiler: !!ce.spoiler,
          },
          ...(mk ? { reply_markup: mk } : {}),
        });
      } else {
        await tg(env, 'editMessageCaption', {
          chat_id: ce.channelId, message_id: ce.msgId,
          caption, parse_mode: 'HTML',
          ...(mk ? { reply_markup: mk } : {}),
        });
      }
    } else {
      await tg(env, 'editMessageText', {
        chat_id: ce.channelId, message_id: ce.msgId,
        text: caption, parse_mode: 'HTML',
        ...(mk ? { reply_markup: mk } : {}),
      });
    }
  };
  try {
    try {
      await doEdit(markup);
    } catch (e) {
      // One retry without button `style` fields: same content, in
      // case Telegram rejects styled markup on a channel edit.
      const hasStyle = markup?.inline_keyboard?.flat()
        .some((b) => b.style);
      if (!hasStyle || notModified(e)) throw e;
      const plain = { inline_keyboard: markup.inline_keyboard
        .map((row) => row.map(({ style, ...b }) => b)) };
      await doEdit(plain);
      ce.buttons = plain.inline_keyboard;
    }
  } catch (e) {
    if (notModified(e)) {
      notMod = true;
    } else {
      ce.lastError = String(e.message || e);
      ce.lastErrorAt = Date.now();
      ce.pendingApply = false;
      await saveSession(env, userId, sess).catch(() => {});
      const hint = /can't be edited|not enough rights|chat not found|message to edit not found/i
        .test(e.message || '')
        ? '\nℹ️ این یعنی تلگرام اجازه ویرایش این پست رو به ربات نمی‌ده؛ ربات باید ادمین کانال با دسترسی ویرایش پیام‌ها باشه و پست رو خودش منتشر کرده باشه.'
        : '';
      return showText(env, chatId,
        `⛔ ویرایش روی پست کانال اعمال نشد؛ پیش‌نمایشت سر جاشه.${hint}\n🔍 <code>${escapeHtml(e.message)}</code>`,
        { inline_keyboard: [
          [btn('🔁 تلاش دوباره', 'ce_apply', 'primary')],
          [btn('↩️ برگشت به پیش‌نمایش ویرایش', 'ce_back')],
        ] }, ui);
    }
  }
  // Keep backup snapshot + draft record in sync with the channel.
  if (ce.channelId === mainChatId(env)) {
    const snapRaw = await storageFor(env).get(`bk:post:${ce.msgId}`).catch(() => null);
    let prev = null;
    try { prev = snapRaw ? JSON.parse(snapRaw) : null; } catch { prev = null; }
    await storeSnapshot(env, {
      ...(prev || {
        v: 1, id: ce.msgId, views: null, date: 0, text: '', entities: [],
        mediaGroupId: '',
      }),
      id: ce.msgId, caption, captionEntities: [],
      media: ce.curId ? { type: 'photo', fileId: ce.curId } : (prev?.media || null),
      spoiler: !!ce.spoiler, buttons: ce.buttons || prev?.buttons || [],
    }).catch((e) => console.error(`ce snapshot: ${e.message}`));
  }
  if (ce.draftJobId) {
    const draft = await loadDraft(env, ce.draftJobId).catch(() => null);
    if (draft) {
      draft.publishData = {
        data: { ...d }, caption, spoiler: !!ce.spoiler, photoId: ce.curId,
      };
      if (ce.wmId) {
        draft.coverPhotoId = ce.wmId;
        draft.coverPhotoKey = coverSourceKey(d);
      }
      if (draft.meta) {
        draft.meta = {
          ...draft.meta, studio: d.studio, series: d.series,
          title: d.title, stars: d.stars, date: d.date, note: d.note,
          newRelease: d.newRelease !== false, spoiler: !!ce.spoiler,
          watermark: !!ce.wmOn,
        };
      }
      await saveDraft(env, draft).catch(() => {});
    }
  }
  await clearSession(env, userId).catch(() => {});
  const link = ce.channelId === BACKUP_CHANNEL_ID
    ? `https://t.me/Janfadaxxx/${ce.msgId}`
    : `https://t.me/c/${String(ce.channelId).replace(/^-100/, '')}/${ce.msgId}`;
  return showText(env, chatId,
    `✅ <b>ویرایش روی همون پست کانال اعمال شد</b>${notMod ? ' (چیزی عوض نشده بود)' : ''}\n🔗 ${link}`,
    { inline_keyboard: [
      [{ text: '👀 دیدن پست', url: link }],
      [btn('✏️ ویرایش پست دیگه', 'ce_start', 'primary'), btn('🏠 پنل', 'panel')],
    ] }, ui);
}

async function handleChanEditCallback(env, origin, cq) {
  const userId = cq.from.id;
  const chatId = cq.message?.chat?.id;
  const data = cq.data || '';
  const ui = uiOf(cq);
  if (data === 'ce_start') {
    const sess = { step: 'ce_link', chatId, data: freshData(), ce: null };
    await saveSession(env, userId, sess);
    return showText(env, chatId, CE_LINK_HELP,
      { inline_keyboard: [[btn('❌ لغو', 'ce_cancel', 'danger')]] }, ui);
  }
  const sess = await loadSession(env, userId).catch(() => null);
  if (!sess?.ce) {
    return showText(env, chatId,
      '⚠️ ویرایش فعالی پیدا نشد؛ از پنل «✏️ ویرایش پست کانال» رو بزن و لینک پست رو بفرست.',
      await panelKeyboardFor(env), ui);
  }
  sess.chatId = chatId;
  const ce = sess.ce;
  const d = sess.data;
  if (data === 'ce_cancel') {
    await clearSession(env, userId).catch(() => {});
    return showText(env, chatId, '❌ ویرایش پست کانال لغو شد؛ پست دست نخورد.',
      await panelKeyboardFor(env), ui);
  }
  if (data === 'ce_back') return renderChanEdit(env, origin, userId, sess, ui);
  if (data === 'ce_apply') return applyChanEdit(env, origin, userId, chatId, sess, ui);
  if (data === 'ce_spoiler') {
    ce.spoiler = !ce.spoiler;
    d.spoiler = ce.spoiler;
    return renderChanEdit(env, origin, userId, sess, ui,
      ce.publishedId ? '' : 'ℹ️ این پست متنیه؛ سانسور فقط روی کاور اثر داره.');
  }
  if (data === 'ce_new') {
    d.newRelease = !(d.newRelease !== false);
    return renderChanEdit(env, origin, userId, sess, ui);
  }
  if (data === 'ce_wm') {
    if (!ce.wmKnown) {
      return renderChanEdit(env, origin, userId, sess, ui,
        '❔ کاور اصلی و وضعیت واترمارک این پست ذخیره نشده، پس نمی‌تونم الکی روشن/خاموشش کنم. «🖼 تعویض کاور» رو بزن و عکس رو بفرست؛ اون‌وقت واترمارک روش ساخته می‌شه و دکمه‌ش کار می‌کنه.');
    }
    if (ce.wmOn) {
      if (!ce.origKnown) {
        return renderChanEdit(env, origin, userId, sess, ui,
          '❔ کاور اصلی بدون واترمارک این پست ذخیره نشده؛ خاموش کردن واترمارک ممکن نیست. «🖼 تعویض کاور» رو بزن و عکس اصلی رو بفرست.');
      }
      ce.wmOn = false;
      ce.wmPending = false;
      ce.curId = ce.origId;
      d.watermark = false;
      if (ce.pendingApply) {
        ce.pendingApply = false;
        return applyChanEdit(env, origin, userId, chatId, sess, ui);
      }
      return renderChanEdit(env, origin, userId, sess, ui,
        '💧 واترمارک خاموش شد؛ کاور اصلی روی پیش‌نمایش نشست ✅');
    }
    ce.wmOn = true;
    d.watermark = true;
    if (ce.wmId) {
      ce.curId = ce.wmId;
      return renderChanEdit(env, origin, userId, sess, ui,
        '💧 واترمارک روشن شد؛ کاور واترمارک‌دار روی پیش‌نمایش نشست ✅');
    }
    if (!ce.origKnown) {
      ce.wmOn = false;
      d.watermark = false;
      return renderChanEdit(env, origin, userId, sess, ui,
        '❔ کاور اصلی این پست ذخیره نشده تا واترمارک روش بسازم. «🖼 تعویض کاور» رو بزن و عکس رو بفرست.');
    }
    ce.wmPending = true;
    await saveSession(env, userId, sess);
    const out = await ensureSessionWatermark(env, origin, userId, sess)
      .catch(() => null);
    const fresh = await loadSession(env, userId).catch(() => sess);
    if (fresh?.watermarkPhotoId) {
      fresh.ce.wmId = fresh.watermarkPhotoId;
      fresh.ce.curId = fresh.watermarkPhotoId;
      fresh.ce.wmPending = false;
      return renderChanEdit(env, origin, userId, fresh, ui,
        '💧✅ واترمارک آماده‌ست و روی پیش‌نمایش نشست.');
    }
    return renderChanEdit(env, origin, userId, fresh || sess, ui,
      out?.status === 'failed'
        ? `⚠️ پردازش واترمارک شروع نشد: ${escapeHtml(out.error || '')} — می‌تونی واترمارک رو خاموش کنی و با کاور اصلی اعمال کنی.`
        : '💧⏳ پردازش واترمارک شروع شد؛ آماده که شد پیش‌نمایش خودش به‌روز می‌شه.');
  }
  if (data === 'ce_cover') {
    if (!ce.publishedId) {
      return renderChanEdit(env, origin, userId, sess, ui,
        '⚠️ این پست متنیه و تلگرام اجازه نمی‌ده با ویرایش بهش عکس اضافه کنم؛ فقط کپشنش قابل ویرایشه.');
    }
    sess.step = 'ce_cover';
    await saveSession(env, userId, sess);
    return showText(env, chatId,
      '🖼 عکس کاور جدید رو بفرست.\n💧 واترمارک پیش‌فرض روشنه و پردازشش همون لحظه شروع می‌شه؛ توی پیش‌نمایش می‌تونی خاموشش کنی تا با همین عکسِ بدون واترمارک اعمال بشه.',
      { inline_keyboard: [[btn('↩️ برگشت به پیش‌نمایش ویرایش', 'ce_back', 'primary')]] }, ui);
  }
  const fieldMatch = data.match(/^ce_f:(studio|title|stars|date|note|duration)$/);
  if (fieldMatch) {
    const field = fieldMatch[1];
    sess.step = 'ce_field';
    ce.field = field;
    await saveSession(env, userId, sess);
    const prompts = {
      studio: `🏢 شرکت رو این‌طوری بفرست: <code>شرکت اصلی • زیرمجموعه</code>\nالان: <code>${escapeHtml([d.studio, d.series].filter(Boolean).join(' • ') || '—')}</code>`,
      title: `🎬 عنوان فیلم رو بفرست.\nالان: <code>${escapeHtml(d.title || '—')}</code>`,
      stars: `⭐ اسم بازیگرها رو با کاما جدا کن و بفرست.\nالان: <code>${escapeHtml((d.stars || []).join(', ') || '—')}</code>`,
      date: `📅 تاریخ فیلم رو بفرست؛ مثلاً <code>2026-12-16</code>\nالان: <code>${escapeHtml(d.date ? slashDate(d.date) : '—')}</code>`,
      note: `📌 پی‌نوشت رو بفرست؛ برای پاک کردنش «-» بفرست.\nالان: <code>${escapeHtml(d.note || '—')}</code>`,
      duration: `⏱️ زمان فیلم رو بفرست؛ مثلاً <code>32:15</code> یا <code>1:02:03</code>\nبرای پاک کردنش «-» بفرست.\nالان: <code>${escapeHtml(formatDuration(d.duration) || '—')}</code>`,
    };
    return showText(env, chatId, prompts[field],
      { inline_keyboard: [[btn('↩️ برگشت به پیش‌نمایش ویرایش', 'ce_back', 'primary')]] }, ui);
  }
  return null;
}

async function handleChanEditMessage(env, origin, msg, sess) {
  const userId = msg.from.id;
  const chatId = msg.chat.id;
  const text = (msg.text || '').trim();
  sess.chatId = chatId;
  if (sess.step === 'ce_link') {
    if (!text) {
      return showText(env, chatId, CE_LINK_HELP,
        { inline_keyboard: [[btn('❌ لغو', 'ce_cancel', 'danger')]] });
    }
    const parsed = parseChannelPostLink(text, env);
    if (!parsed || parsed.error) {
      const why = parsed?.error === 'wrong_channel'
        ? `⛔ این لینک مال کانال دیگه‌ایه${parsed.username ? ` (${escapeHtml(parsed.username)})` : ''}؛ فقط کانال اصلی جانفدا و پشتیبان @Janfadaxxx قابل ویرایش‌ان.`
        : '⚠️ لینک رو نفهمیدم.';
      return showText(env, chatId, `${why}\n\n${CE_LINK_HELP}`,
        { inline_keyboard: [[btn('❌ لغو', 'ce_cancel', 'danger')]] });
    }
    return loadChanEdit(env, origin, userId, chatId, parsed);
  }
  const ce = sess.ce;
  const d = sess.data;
  if (!ce) return showPanel(env, chatId);
  if (sess.step === 'ce_cover') {
    const photo = msg.photo?.[msg.photo.length - 1];
    const doc = msg.document?.mime_type?.startsWith('image/') ? msg.document : null;
    const fileId = photo?.file_id || doc?.file_id;
    if (!fileId) {
      return showText(env, chatId, '🖼 عکس کاور جدید رو به‌صورت عکس بفرست.',
        { inline_keyboard: [[btn('↩️ برگشت به پیش‌نمایش ویرایش', 'ce_back', 'primary')]] });
    }
    ce.origId = fileId;
    ce.origKnown = true;
    ce.wmKnown = true;
    ce.wmId = '';
    ce.wmOn = true;
    ce.wmPending = true;
    ce.curId = fileId;
    d.coverFileId = fileId;
    d.coverUrl = '';
    d.coverPixhostUrl = '';
    d.watermark = true;
    sess.watermarkPhotoId = '';
    sess.watermarkCoverKey = '';
    sess.coverProcessing = null;
    sess.previewMsgId = null;
    sess.previewIsPhoto = false;
    await saveSession(env, userId, sess);
    await ensureSessionWatermark(env, origin, userId, sess).catch(() => null);
    const fresh = await loadSession(env, userId).catch(() => sess);
    if (fresh?.watermarkPhotoId) {
      fresh.ce.wmId = fresh.watermarkPhotoId;
      fresh.ce.curId = fresh.watermarkPhotoId;
      fresh.ce.wmPending = false;
    }
    return renderChanEdit(env, origin, userId, fresh || sess, null,
      '🖼 کاور جدید رسید؛ واترمارک روشنه و پردازشش شروع شد. خاموشش کنی با همین عکسِ بدون واترمارک اعمال می‌شه.');
  }
  if (sess.step === 'ce_field') {
    const field = ce.field;
    if (field === 'studio') {
      if (!text) return showText(env, chatId, '🏢 شرکت رو بفرست؛ مثلاً <code>PornPros • Cum 4K</code>');
      if (text === '-') { d.studio = ''; d.series = ''; }
      else {
        const parts = text.split(/[•,،|]/).map((s) => s.trim()).filter(Boolean);
        d.studio = joinSiteName(parts[0] || '');
        d.series = joinSiteName(parts[1] || '');
      }
    } else if (field === 'title') {
      if (!text) return showText(env, chatId, '🎬 عنوان فیلم رو بفرست.');
      d.title = text === '-' ? '' : text;
    } else if (field === 'stars') {
      if (!text) return showText(env, chatId, '⭐ اسم بازیگرها رو با کاما جدا کن و بفرست.');
      d.stars = text === '-' ? [] : splitStars(text);
    } else if (field === 'date') {
      if (text === '-') d.date = '';
      else {
        const parsedDate = parseDate(text) || parseReleasedDate(text);
        if (!parsedDate) {
          return showText(env, chatId,
            '⚠️ تاریخ رو نفهمیدم؛ مثلاً <code>2026-12-16</code> بفرست یا «-» برای پاک کردن.');
        }
        d.date = parsedDate;
      }
    } else if (field === 'note') {
      d.note = text === '-' ? '' : text;
    } else if (field === 'duration') {
      const parsed = parseDurationInput(text);
      if (parsed === null) {
        return showText(env, chatId,
          '⚠️ زمان رو نفهمیدم؛ مثلاً <code>32:15</code> بفرست یا «-» برای پاک کردن.');
      }
      d.duration = parsed;
    }
    ce.field = '';
    return renderChanEdit(env, origin, userId, sess);
  }
  // ce_preview: stray text/photo -> back to the preview, nothing applied.
  return renderChanEdit(env, origin, userId, sess, null,
    '👆 از دکمه‌های زیر ویرایش کن و آخرش «✅ اعمال ویرایش روی پست کانال» رو بزن؛ تا اون موقع پست کانال دست نمی‌خوره.');
}

// 🧲 صف انتظار مگنت callbacks: list, multi-select delete, single delete.
async function handleMagnetCallback(env, origin, cq) {
  const userId = cq.from.id;
  const chatId = cq.message?.chat?.id;
  const data = cq.data || '';
  const ui = uiOf(cq);
  if (data === 'magnet_list') return showMagnetQueue(env, chatId, '', null, ui);
  if (data === 'magnet_select') {
    const sess = { step: 'magnet_select', chatId, magnetSelected: [], data: freshData() };
    await saveSession(env, userId, sess);
    return showMagnetQueue(env, chatId, '', new Set(), ui);
  }
  let m = data.match(/^magnet_toggle:([A-Za-z0-9_-]{1,40})$/);
  if (m) {
    const sess = await loadSession(env, userId).catch(() => null);
    const sel = new Set(sess?.step === 'magnet_select' ? sess.magnetSelected || [] : []);
    if (sel.has(m[1])) sel.delete(m[1]); else sel.add(m[1]);
    await saveSession(env, userId, {
      step: 'magnet_select', chatId, magnetSelected: [...sel], data: freshData(),
    });
    return showMagnetQueue(env, chatId, '', sel, ui);
  }
  if (data === 'magnet_delete_ask') {
    const sess = await loadSession(env, userId).catch(() => null);
    const sel = sess?.step === 'magnet_select' ? sess.magnetSelected || [] : [];
    if (!sel.length) {
      return showMagnetQueue(env, chatId,
        '⚠️ اول حداقل یه فیلم رو تیک بزن ✅', new Set(sel), ui);
    }
    return showText(env, chatId,
      `🗑 <b>${sel.length} فیلم</b> از صف انتظار مگنت حذف بشه؟\nمغز دیگه اینا رو دوباره نمیاره.`,
      { inline_keyboard: [
        [btn('✅ آره، حذف کن', 'magnet_delete_confirm', 'danger')],
        [btn('↩️ برگشت به انتخاب', 'magnet_select')],
      ] }, ui);
  }
  if (data === 'magnet_delete_confirm') {
    const sess = await loadSession(env, userId).catch(() => null);
    const sel = sess?.step === 'magnet_select' ? sess.magnetSelected || [] : [];
    const gone = await deleteMagnetDrafts(env, sel);
    await clearSession(env, userId).catch(() => {});
    return showMagnetQueue(env, chatId,
      gone ? `🗑 <b>${gone} فیلم</b> حذف شد و مغز دیگه نمیارتشون ✅` : '⚠️ چیزی حذف نشد.', null, ui);
  }
  m = data.match(/^magnet_del_one:([A-Za-z0-9_-]{1,40})$/);
  if (m) {
    const draft = await loadDraft(env, m[1]).catch(() => null);
    if (!draft || !isWaitingMagnet(draft)) return showMagnetQueue(env, chatId, '', null, ui);
    return showText(env, chatId,
      `🗑 این فیلم از صف انتظار مگنت حذف بشه؟\n🎬 <code>${escapeHtml(magnetItemLabel(draft))}</code>\nمغز دیگه نمیارتش.`,
      { inline_keyboard: [
        [btn('✅ آره، حذف کن', `magnet_del_one_confirm:${draft.jobId}`, 'danger')],
        [btn('🧲 برگشت به صف انتظار مگنت', 'magnet_list')],
      ] }, ui);
  }
  m = data.match(/^magnet_del_one_confirm:([A-Za-z0-9_-]{1,40})$/);
  if (m) {
    const gone = await deleteMagnetDrafts(env, [m[1]]);
    const sess = await loadSession(env, userId).catch(() => null);
    if (sess?.draftJobId === m[1]) await clearSession(env, userId).catch(() => {});
    return showMagnetQueue(env, chatId,
      gone ? '🗑 فیلم حذف شد و مغز دیگه نمیارتش ✅' : '⚠️ چیزی حذف نشد.', null, ui);
  }
  return null;
}

async function handleQueueCallback(env, origin, cq) {
  const userId = cq.from.id;
  const chatId = cq.message?.chat?.id;
  const data = cq.data || '';
  const ui = uiOf(cq);
  if (data === 'queue_list') return showQueue(env, chatId, '', ui);
  if (data === 'queue_settings') return showQueueSettings(env, chatId, '', ui);
  const wmMatch = data.match(/^wm_(off|retry)_draft:([A-Za-z0-9_-]{1,40})$/);
  if (wmMatch) {
    const draft = await loadDraft(env, wmMatch[2]).catch(() => null);
    if (!draft || draft.status === 'published') {
      return showText(env, chatId, '✅ این فیلم قبلاً منتشر شده یا پیدا نشد.',
        await panelKeyboardFor(env), ui);
    }
    if (wmMatch[1] === 'off') {
      return turnOffDraftWatermark(env, origin, userId, chatId, draft, ui);
    }
    const dataSnap = draftDataSnapshot(draft);
    if (!watermarkOn(dataSnap)) {
      return turnOffDraftWatermark(env, origin, userId, chatId, draft, ui);
    }
    const out = await ensureDraftWatermark(env, origin, draft,
      { data: dataSnap, userId, chatId, force: true });
    const fresh = await loadDraft(env, draft.jobId).catch(() => draft);
    if (storedCoverPhotoId(fresh, dataSnap)) {
      if (fresh.pendingPublish) {
        return executeStoredPending(env, origin, fresh, userId, chatId);
      }
      return openQueueItem(env, origin, userId, chatId, fresh.jobId, true, ui, '💧✅ واترمارک کاور آماده شد.');
    }
    return sendWatermarkWait(env, chatId, fresh.jobId, {
      error: out.status === 'failed' ? out.error : '',
      pending: !!fresh.pendingPublish,
      action: fresh.pendingPublish?.action, ui,
    });
  }
  if (data.startsWith('queue_pause:')) {
    const settings = await loadQueueSettings(env);
    settings.paused = !settings.paused;
    await saveQueueSettings(env, settings);
    const note = settings.paused
      ? '⏸ انتشار زمان‌بندی‌شده متوقف شد؛ هیچ پستی خودکار منتشر نمی‌شه.'
      : '▶️ انتشار زمان‌بندی‌شده ادامه پیدا کرد؛ موردهای سررسیدشده یکی‌یکی منتشر می‌شن.';
    return data.endsWith(':settings')
      ? showQueueSettings(env, chatId, note, ui)
      : showQueue(env, chatId, note, ui);
  }
  const intMatch = data.match(/^queue_int:(30|60|120|180)$/);
  if (intMatch) {
    const settings = await loadQueueSettings(env);
    settings.intervalMin = Number(intMatch[1]);
    await saveQueueSettings(env, settings);
    const moved = await rescheduleQueue(env);
    return showQueueSettings(env, chatId,
      `✅ فاصله انتشار شد <b>${intervalLabel(settings.intervalMin)}</b>.` +
      (moved.length ? `\n${movedText(moved)}` : '\nاز مورد بعدی همین فاصله اعمال می‌شه.'), ui);
  }
  const startMatch = data.match(/^queue_start:(next|\d{10,})$/);
  if (startMatch) {
    const settings = await loadQueueSettings(env);
    if (startMatch[1] === 'next') {
      settings.startAt = null;
      await saveQueueSettings(env, settings);
      return showQueueSettings(env, chatId,
        '✅ شروع صف شد «از اسلات بعدی»؛ اسلات‌های فعلی سر جاشون موندن.', ui);
    }
    settings.startAt = Number(startMatch[1]);
    await saveQueueSettings(env, settings);
    const moved = await rescheduleQueue(env);
    return showQueueSettings(env, chatId,
      `✅ شروع صف: <b>${tehranDayLabel(settings.startAt)} ساعت ${tehranHHMM(settings.startAt)} تهران</b>.` +
      (moved.length ? `\n${movedText(moved)}` : ''), ui);
  }
  const openMatch = data.match(/^queue_(open|force):([A-Za-z0-9_-]{1,40})$/);
  if (openMatch) {
    return openQueueItem(env, origin, userId, chatId, openMatch[2],
      openMatch[1] === 'force', ui);
  }
  const pubMatch = data.match(/^queue_pubdraft:([A-Za-z0-9_-]{1,40})$/);
  if (pubMatch) {
    const draft = await loadDraft(env, pubMatch[1]).catch(() => null);
    if (!draft || draft.status === 'published') {
      return showText(env, chatId, '✅ این فیلم قبلاً منتشر شده یا پیدا نشد.',
        await panelKeyboardFor(env), ui);
    }
    if (!draft.publishData && !draft.pendingPublish) {
      return openQueueItem(env, origin, userId, chatId, draft.jobId, false, ui);
    }
    const out = await publishQueuedDraft(env, draft, Date.now(), {
      origin, userId, chatId, action: 'now',
    });
    if (out.skipped) {
      return showText(env, chatId, '⏳ این پست همین الان در حال انتشاره.',
        { inline_keyboard: [[btn('🗓 صف انتشار', 'queue_list', 'primary')]] }, ui);
    }
    return showQueue(env, chatId, '', ui);
  }
  const coverMatch = data.match(/^cover_(retry|replace):([A-Za-z0-9_-]{1,40})$/);
  if (coverMatch) {
    const draft = await loadDraft(env, coverMatch[2]).catch(() => null);
    if (!draft || draft.status === 'published') {
      return showText(env, chatId, '✅ این فیلم قبلاً منتشر شده یا پیدا نشد.',
        await panelKeyboardFor(env), ui);
    }
    if (coverMatch[1] === 'replace') {
      const sess = await activateDraft(env, userId, chatId, draft, origin,
        { fromQueue: true, render: false });
      if (!sess?.data) return sess;
      sess.step = 'edit_cover';
      await saveSession(env, userId, sess);
      return ask(env, sess,
        '🖼 عکس کاور جدید رو بفرست؛ واترمارک پیش‌فرض روشنه و پردازشش همون لحظه شروع می‌شه. توی پیش‌نمایش دکمه خاموش کردنش هم هست.\nاگه کاور نمی‌خوای «-» بفرست تا پست متنی بشه.',
        { inline_keyboard: [
          [btn('↩️ برگشت به پیش‌نمایش', 'edit_back', 'primary')],
          [btn('🗓 صف انتشار', 'queue_list')],
        ] }, ui);
    }
    // Legacy «تلاش دوباره پردازش کاور» buttons: processing is gone, so
    // a stored choice executes instantly; otherwise reopen the item.
    if (draft.pendingPublish) {
      const pending = draft.pendingPublish;
      await executeStoredPending(env, origin, draft,
        pending.userId || userId, pending.chatId || chatId);
      return showQueue(env, chatId, '', ui);
    }
    return openQueueItem(env, origin, userId, chatId, draft.jobId, false);
  }
  // ---- publish-queue delete: multi-select + single (Carter 2026-12-21)
  if (data === 'queue_select') {
    await saveSession(env, userId, {
      step: 'queue_select', chatId, queueSelected: [], data: freshData(),
    });
    return showQueue(env, chatId, '', ui, new Set());
  }
  const toggleMatch = data.match(/^queue_toggle:([A-Za-z0-9_-]{1,40})$/);
  if (toggleMatch) {
    const sess = await loadSession(env, userId).catch(() => null);
    const sel = new Set(sess?.step === 'queue_select' ? sess.queueSelected || [] : []);
    if (sel.has(toggleMatch[1])) sel.delete(toggleMatch[1]);
    else sel.add(toggleMatch[1]);
    await saveSession(env, userId, {
      step: 'queue_select', chatId, queueSelected: [...sel], data: freshData(),
    });
    return showQueue(env, chatId, '', ui, sel);
  }
  if (data === 'queue_delete_ask') {
    const sess = await loadSession(env, userId).catch(() => null);
    const sel = sess?.step === 'queue_select' ? sess.queueSelected || [] : [];
    if (!sel.length) {
      return showQueue(env, chatId, '⚠️ اول حداقل یه فیلم رو تیک بزن ✅', ui, new Set(sel));
    }
    return showText(env, chatId,
      `🗑 مطمئنی؟ <b>${sel.length} فیلم</b> از صف انتشار حذف بشه؟\nاگه زمان‌بندی‌شده باشن، زمان‌بندی‌شون هم لغو می‌شه و مغز دیگه اینا رو دوباره نمیاره.`,
      { inline_keyboard: [
        [btn('✅ بله، حذف کن', 'queue_delete_confirm', 'danger')],
        [btn('↩️ نه، برگرد', 'queue_select')],
      ] }, ui);
  }
  if (data === 'queue_delete_confirm') {
    const sess = await loadSession(env, userId).catch(() => null);
    const sel = sess?.step === 'queue_select' ? sess.queueSelected || [] : [];
    const out = await deleteQueueDrafts(env, sel);
    await clearSession(env, userId).catch(() => {});
    return showQueue(env, chatId,
      out.deleted
        ? `🗑 <b>${out.deleted} فیلم</b> از صف انتشار حذف شد و مغز دیگه نمیارتشون ✅`
        : '⚠️ چیزی حذف نشد؛ شاید قبلاً منتشر یا حذف شده بودن.', ui);
  }
  const delOneMatch = data.match(/^queue_del_one:([A-Za-z0-9_-]{1,40})$/);
  if (delOneMatch) {
    const draft = await loadDraft(env, delOneMatch[1]).catch(() => null);
    if (!draft) return showQueue(env, chatId, '⚠️ این فیلم توی صف پیدا نشد.', ui);
    if (draft.status === 'published' || draft.publishState === 'published') {
      return showText(env, chatId,
        '⛔ این پست قبلاً منتشر شده و از این مسیر حذف نمی‌شه.\nبرای ویرایشش از «✏️ ویرایش پست کانال» توی پنل استفاده کن.',
        { inline_keyboard: [[btn('🗓 صف انتشار', 'queue_list', 'primary')],
          [btn('🏠 پنل', 'panel')]] }, ui);
    }
    if (isWaitingMagnet(draft)) return showMagnetQueue(env, chatId, '', null, ui);
    if (draft.publishState === 'publishing') {
      return showText(env, chatId,
        '⏳ این پست همین الان در حال انتشاره؛ چند لحظه دیگه صف رو چک کن.',
        { inline_keyboard: [[btn('🗓 صف انتشار', 'queue_list', 'primary')]] }, ui);
    }
    const scheduled = draft.publishState === 'scheduled' && draft.scheduledAt;
    return showText(env, chatId,
      `🗑 مطمئنی؟ این فیلم از صف انتشار حذف بشه؟\n🎬 <code>${escapeHtml(queueItemTitle(draft))}</code>` +
      (scheduled
        ? `\n🗓 برای ساعت ${tehranHHMM(draft.scheduledAt)} تهران زمان‌بندی شده؛ حذفش یعنی زمان‌بندی لغو و منتشر نمی‌شه.`
        : '') +
      '\nمغز دیگه این فیلم رو دوباره نمیاره.',
      { inline_keyboard: [
        [btn('✅ بله، حذف کن', `queue_del_one_confirm:${draft.jobId}`, 'danger')],
        [btn('↩️ نه، برگرد', `queue_open:${draft.jobId}`)],
      ] }, ui);
  }
  const delOneConfirm = data.match(/^queue_del_one_confirm:([A-Za-z0-9_-]{1,40})$/);
  if (delOneConfirm) {
    const out = await deleteQueueDrafts(env, [delOneConfirm[1]]);
    const sess = await loadSession(env, userId).catch(() => null);
    if (sess?.draftJobId === delOneConfirm[1]) {
      await clearSession(env, userId).catch(() => {});
    }
    const refusedPublished = out.refused.some((r) => r.reason === 'published');
    return showQueue(env, chatId,
      out.deleted
        ? '🗑 فیلم از صف انتشار حذف شد و مغز دیگه نمیارتش ✅'
        : refusedPublished
          ? '⛔ این پست قبلاً منتشر شده و از این مسیر حذف نمی‌شه.'
          : '⚠️ چیزی حذف نشد؛ شاید قبلاً منتشر یا حذف شده بود.', ui);
  }
  return null;
}


async function handleCallback(env, origin, cq, ctx) {
  const userId = cq.from.id;
  const chatId = cq.message?.chat?.id;
  const data = cq.data || '';
  const ui = uiOf(cq);
  await tg(env, 'answerCallbackQuery', {
    callback_query_id: cq.id,
    // Apply must visibly react even if the edit then fails/hangs.
    ...(data === 'ce_apply' ? { text: '⏳ در حال اعمال ویرایش روی پست کانال…' } : {}),
  }).catch(() => {});
  if(data==='panel'||data==='cancel')await storageFor(env).delete('ops:input:'+userId).catch(()=>{});
  if(data.startsWith('ops:'))return opScreen(env,origin,cq,ui,ctx);

  const lookup8=data.match(/^album8:([A-Za-z0-9_-]{1,48})$/);
  if(lookup8){
    const id=lookup8[1],d=await loadDraft(env,id);
    if(!d||d.status==='published'||isWaitingMagnet(d))return send(env,chatId,'این پست در صف انتشار نیست.');
    const sess=await loadSession(env,userId);
    const f=albumFields8(d,sess?.draftJobId===id?sess.data||{}:{});
    if(!f.title||!f.stars.length)return send(env,chatId,'اول عنوان و نام بازیگرها را در پیش‌نمایش کامل کن.');
    const menu=albumMenu8(f,d.meta?.coverUrl,id);
    const store=storageFor(env),lock='album8:'+id,now=Date.now();
    let notice='جست‌وجو به‌تازگی درخواست شده. نتیجه در همین گفتگو می‌آید.';
    if(now-Number(await store.get(lock)||0)>60000){
      const jobId=crypto.randomUUID().replace(/-/g,'');
      const url=isNaughtyBlogUrl(d.nbUrl||'')?d.nbUrl:'';
      const parsed=parseNaughtySlug(url)||{slug:''};
      const film={title:f.title,stars:f.stars,studio:f.studio||f.label,series:f.label};
      const job={...parsed,id:jobId,url,studio:film.studio,stars:film.stars,title:film.title,film,queueId:id,userId:String(userId),chatId:String(chatId),createdAt:now};
      await store.put(coverJobKey(jobId),JSON.stringify(job),{expirationTtl:604800});
      const r=await dispatchCoverMaker(env,origin,{kind:'cover_maker',job_id:jobId,user_id:job.userId,chat_id:job.chatId,url,slug:parsed.slug||'',studio:film.studio,film,queue_id:id}).catch(()=>null);
      if(r?.ok){await store.put(lock,String(now),{expirationTtl:120});notice='جست‌وجوی شش منبع شروع شد. نتیجهٔ بررسی و دکمه‌های جست‌وجوی دستی جداگانه می‌آید.';}
      else notice='جست‌وجوی خودکار شروع نشد. می‌تونی از دکمه‌های زیر استفاده کنی.';
    }
    return send(env,chatId,'🔎 <b>'+escapeHtml(f.label)+' • '+escapeHtml(f.stars.join(' & '))+'</b>\n'+escapeHtml(f.title)+'\n\n'+notice+'\nردیف اول جست‌وجوی عنوان و بازیگرهاست.'+(menu.inline_keyboard.length===3?'\nبا لمس 🔍 آدرس عمومی عکس مرجع به همان موتور داده می‌شود.':'\nلینک عمومی قابل استفاده برای عکس مرجع موجود نیست.')+'\nعکس بدون برهنگی را خودت بررسی کن و با «تعویض کاور» روی همین پست بگذار.',menu);
  }
  const choice7=data.match(/^rss_ok:([0-9a-f]{32})$/);
  if(choice7){
    const saved=JSON.parse(await storageFor(env).get('rss7:pick:'+choice7[1])||'null');
    if(!saved||saved.until<Date.now()||saved.user!==String(userId)||saved.chat!==String(chatId))return send(env,chatId,'این پیشنهاد منقضی شده. دوباره دریافت مگنت فوری را بزن.');
    const d=await loadDraft(env,saved.id);
    if(!d||d.filmKey!==saved.film||JSON.stringify(rssFields6(d))!==saved.fields||!rssMatches5(d,[saved.row],true).length)return send(env,chatId,'وضعیت پست تغییر کرده یا مگنت گرفته است.');
    const outcome=await (await processRss7(env,{id:saved.id,rows:[saved.row],preview:false},null,saved.film)).json();
    return send(env,chatId,outcome.accepted?'✅ مگنت تأییدشده به دانلودر رسید.':outcome.previous?'قبلاً به دانلودر رسیده.':'تحویل تأیید نشد. وضعیت صف را بررسی کن.');
  }
  const instant=data.match(/^rss_now:([A-Za-z0-9_-]{1,40})$/);
  if(instant){
    const id=instant[1],d=await loadDraft(env,id);
    if(!isWaitingMagnet(d)||d.magnetGivenAt)return send(env,chatId,'این پست دیگر منتظر مگنت نیست.');
    const store=storageFor(env),secret=JSON.parse(await store.get('rss6:instant')||'null');
    if(!secret)return send(env,chatId,'اتصال گوگل هنوز آماده نیست.');
    const ts=Date.now();
    if(ts-Number(await store.get('rss6:last:'+id)||0)<20000)return send(env,chatId,'جست‌وجوی این پست همین الان درخواست شده.');
    await store.put('rss6:last:'+id,String(ts),{expirationTtl:120});
    const sig=await rssSign6(secret,id+'.'+ts);
    const label=escapeHtml(magnetItemLabel(d).slice(0,100));
    await send(env,chatId,'🔎 در حال جست‌وجوی مگنت ۴۸۰ برای '+label);
    let msg='ارتباط با گوگل تأیید نشد. بررسی ساعتی ادامه دارد.';
    try{
      const res=await fetch('https://script.google.com/macros/s/AKfycbxqHzA1Lxe62_23Z0iuXiJcEa41T7Vm1US6tvLi23O-2gmO3u3f81bWsIvmKcm2VfSq/exec',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({id,ts,sig}),redirect:'follow'});
      const x=await res.json();
      if(res.ok&&x.missing===1&&!x.failed){
        const candidate=JSON.parse(await store.get('rss7:near:'+id)||'null');
        if(candidate&&candidate.at>=ts-2000&&candidate.film===d.filmKey&&rssMatches5(d,[candidate.row],true).length){
          const token=crypto.randomUUID().replace(/-/g,'');
          const pick={...candidate,id,user:String(userId),chat:String(chatId),fields:JSON.stringify(rssFields6(d)),until:Date.now()+600000};
          await store.put('rss7:pick:'+token,JSON.stringify(pick),{expirationTtl:600});
          return await send(env,chatId,label+'\nتاریخ پست '+escapeHtml(rssFields6(d).date)+' است. تاریخ این نتیجه فرق دارد و عنوان فیلم در تورنت نیست. فقط اگر از تطبیق مطمئنی تأیید کن.\n<code>'+escapeHtml(candidate.row.title)+'</code>',{inline_keyboard:[[btn('تأیید مگنت و ارسال به دانلودر','rss_ok:'+token,'primary')]]});
        }
      }
      if(res.ok&&Number.isInteger(x.total))msg=x.accepted?'✅ مگنت به دانلودر تحویل شد.':x.previous?'✅ قبلاً به دانلودر تحویل شده.':x.failed?'⚠️ تحویل تأیید نشد. وضعیت دانلودر را بررسی کن.':x.ambiguous?'چند نتیجه پیدا شد. انتخاب خودکار انجام نشد.':!x.total?'پست دیگر در صف نیست.':'فعلاً مگنت مطمئن پیدا نشد. در نوبت ساعتی بعد دوباره بررسی می‌شود.';
    }catch{}
    return send(env,chatId,label+'\n'+msg);
  }
  if (data === 'help') return showText(env, chatId, HELP, await panelKeyboardFor(env), ui);
  if (data === 'nb_readd') {
    const sess = await loadSession(env, userId).catch(() => null);
    if (sess?.step !== 'nb_dismissed' || !sess.nbUrl) {
      return showText(env, chatId,
        '⚠️ درخواست برگردوندن فیلم پیدا نشد؛ لینک ناتی‌بلاگ رو دوباره بفرست.',
        await panelKeyboardFor(env), ui);
    }
    await clearSession(env, userId).catch(() => {});
    return manualNbAdd(env, origin, userId, chatId, sess.nbUrl, { force: true });
  }
  if (data === 'nb_add') {
    const sess = { step: 'nb_add', chatId, data: freshData() };
    await saveSession(env, userId, sess);
    return ask(env, sess,
      '➕ <b>ساخت پست از ناتی‌بلاگ</b>\nلینک پست فیلم رو از ناتی‌بلاگ بفرست:\n<code>https://www.naughtyblog.st/fake-college-katy-rose-daruma-rai/</code>\n\nاطلاعات و کاورش رو خودم درمیارم و فیلم مستقیم می‌ره توی «🧲 صف انتظار مگنت»؛ اونجا فقط مگنت رو می‌دی 👀',
      cancelKeyboard(), ui);
  }
  if (data.startsWith('ce_')) {
    const out = await handleChanEditCallback(env, origin, cq);
    if (out) return out;
  }
  if (data.startsWith('brain_') || data.startsWith('manual_')) {
    const out = await handleBrainCallback(env, origin, cq);
    if (out) return out;
  }
  if (data.startsWith('magnet_')) {
    const out = await handleMagnetCallback(env, origin, cq);
    if (out) return out;
  }
  if ((data.startsWith('queue_') || data.startsWith('cover_')
    || data.startsWith('wm_off_draft:') || data.startsWith('wm_retry_draft:'))
    && !['queue_choice_now', 'queue_choice_schedule', 'queue_pubnow',
      'queue_unschedule'].includes(data)) {
    const handled = await handleQueueCallback(env, origin, cq);
    if (handled !== null) return handled;
  }
  if (data === 'panel' || data.startsWith('bk_') || data.startsWith('rs_')) {
    return handleBackupCallback(env, origin, ctx, cq);
  }

  if (data === 'cover_maker') {
    const sess = { step: 'cover_link', chatId, data: freshData() };
    await saveSession(env, userId, sess);
    return ask(env, sess,
      '🔎 <b>پیدا کردن آلبوم عکس</b>\nلینک پست فیلم رو از ناتی‌بلاگ بفرست:\n<code>https://www.naughtyblog.st/fake-college-katy-rose-daruma-rai/</code>\n\nربات توی ۶ منبع عکس (sweet-pornstars، auntmia، babesandgirls، pornpics، Porn-W، PornPic) دنبال آلبوم فیلم می‌گرده و لینک صفحه آلبوم رو می‌فرسته؛ عکس نمی‌فرسته، خودت دانلود می‌کنی.',
      cancelKeyboard());
  }

  if (data === 'nb_new' || data === 'nb_new_force' || data === 'nb_force') {
    // Stage-1 entry points removed; old buttons just explain the flow.
    return nbHint(env, chatId, ui);
  }

  if (data === 'nb_retry') {
    const cur = await loadSession(env, userId);
    if (!cur?.auto?.nbUrl) {
      return showText(env, chatId,
        '⚠️ پیش‌نمایش فعالی با لینک ناتی‌بلاگ پیدا نشد؛ لینک + مگنت رو به دانلودر بده تا پیش‌نمایش بیاد.',
        await panelKeyboardFor(env), ui);
    }
    return retryNbExtract(env, origin, userId, chatId, cur, ui);
  }

  const attachMatch = data.match(/^(?:draft_attach|da):([A-Za-z0-9_-]{1,40}):([A-Za-z0-9_-]{1,64})$/);
  if (attachMatch) {
    const draft = await loadDraft(env, attachMatch[1]);
    const rec = await loadMetaRec(env, attachMatch[2]);
    if (!draft || !rec) {
      return showText(env, chatId, '⚠️ پیش‌نویس یا اطلاعات فیلم پیدا نشد؛ شاید منقضی شده.', await panelKeyboardFor(env), ui);
    }
    if (draft.status === 'published') {
      return showText(env, chatId, '✅ این فیلم قبلاً منتشر شده؛ پیش‌نویسش دوباره باز نمی‌شه.', await panelKeyboardFor(env), ui);
    }
    draft.meta = rec.meta;
    draft.filmKey = rec.filmKey;
    draft.nbUrl = draft.nbUrl || rec.nbUrl || '';
    draft.attachCandidates = [];
    if (!draft.title && rec.meta?.title) draft.title = rec.meta.title;
    await saveDraft(env, draft);
    await ensureDraftWatermark(env, origin, draft).catch(() => null);
    if (!rec.draftJobId) { rec.draftJobId = draft.jobId; await saveMetaRec(env, rec).catch(() => {}); }
    const cur = await loadSession(env, userId);
    if (cur && cur.draftJobId === draft.jobId) {
      return activateDraft(env, userId, chatId, draft, origin,
        { ui, notice: '📌 اطلاعات و کاور فیلم به پیش‌نویس چسبید ✅' });
    }
    return showText(env, chatId,
      '📌 اطلاعات و کاور فیلم به پیش‌نویس چسبید ✅\nبرای دیدن پیش‌نمایش قابل ویرایش دکمه زیر رو بزن 👇',
      { inline_keyboard: [
        [btn('✏️ ادامه ساخت پست', `draft_resume:${draft.jobId}`, 'primary')],
      ] }, ui);
  }

  const watchMatch = data.match(/^cover_watch_(\w+)$/);
  if (watchMatch) {
    const raw = await storageFor(env).get(coverJobKey(watchMatch[1]));
    if (!raw) return showText(env, chatId, '⚠️ این درخواست قدیمی شده؛ دوباره /cover رو بزن.', await panelKeyboardFor(env), ui);
    const job = JSON.parse(raw);
    const list = await loadWatches(env);
    if (!list.some((w) => w.id === job.id)) {
      list.push({ ...job, lastCheckAt: Date.now() });
      await saveWatches(env, list);
    }
    return showText(env, chatId,
      '👀 چشم؛ این فیلم رو زیر نظر گرفتم. هر ۶ ساعت هر ۶ منبع رو چک می‌کنم و به محض اومدن آلبوم، لینکش رو همین‌جا برات می‌فرستم.',
      await panelKeyboardFor(env), ui);
  }

  const draftMatch = data.match(/^draft_(resume|force):([A-Za-z0-9_-]{1,40})$/);
  if (draftMatch) {
    const draft = await loadDraft(env, draftMatch[2]);
    if (!draft) {
      return showText(env, chatId,
        '⚠️ این پیش‌نویس پیدا نشد؛ شاید منقضی شده یا چند ثانیه دیگه می‌رسه. یه بار دیگه دکمه رو بزن.',
        await panelKeyboardFor(env), ui);
    }
    if (draft.status === 'published') {
      return showText(env, chatId, '✅ این فیلم قبلاً منتشر شده؛ پیش‌نویسش دوباره باز نمی‌شه.', await panelKeyboardFor(env), ui);
    }
    const cur = await loadSession(env, userId);
    if (cur && cur.draftJobId === draft.jobId) {
      return showText(env, chatId, '✏️ همین پیش‌نویس الان در حال ساخته؛ از همون مرحله‌ای که بودی ادامه بده.', null, ui);
    }
    if (cur && draftMatch[1] !== 'force') {
      return showText(env, chatId,
        '⚠️ الان یه ساخت پست دیگه در جریانه. اگه پیش‌نویس خودکار رو باز کنی، اون ساخت نیمه‌کاره پاک می‌شه. مطمئنی؟',
        { inline_keyboard: [
          [btn('✅ آره، پیش‌نویس رو باز کن', `draft_force:${draft.jobId}`, 'danger')],
          [btn('🏠 پنل', 'panel')],
        ] }, ui);
    }
    return activateDraft(env, userId, chatId, draft, origin, { ui });
  }

  if (data === 'restart') {
    const cur = await loadSession(env, userId);
    if (cur && cur.draftJobId) {
      const draft = await loadDraft(env, cur.draftJobId);
      if (draft && draft.status !== 'published') return activateDraft(env, userId, chatId, draft, origin, { ui });
    }
  }
  if (data === 'new' || data === 'restart') {
    const sess = { step: 'cover', chatId, data: freshData() };
    await saveSession(env, userId, sess);
    return ask(env, sess, '🖼 <b>مرحله ۱:</b> عکس کاور فیلم رو بفرست.\nاگه کاور نمی‌خوای «رد کن» رو بزن تا پست متنی بشه.',
      skipKeyboard('skip_cover'));
  }

  const sess = await loadSession(env, userId);
  if (!sess) return showPanel(env, chatId, ui);
  sess.chatId = chatId;
  const d = sess.data;
  const editKb = (kb) => tg(env, 'editMessageReplyMarkup', {
    chat_id: chatId, message_id: cq.message.message_id, reply_markup: kb,
  }).catch(() => {});

  const editBackKb = { inline_keyboard: [
    [btn('↩️ برگشت به پیش‌نمایش', 'edit_back', 'primary')], cancelRow(),
  ] };
  const goEditStep = async (step, text) => {
    sess.step = step;
    await saveSession(env, userId, sess);
    return ask(env, sess, text, editBackKb, ui);
  };

  switch (data) {
    case 'cancel':
      await clearSession(env, userId);
      return showText(env, chatId,
        '❌ ساخت پست لغو شد.\n\n😈 <b>ربات پست‌ساز جانفدا</b>\n\nبرای ساخت پست جدید دکمه زیر رو بزن 👇',
        await panelKeyboardFor(env), ui);

    // ---- Phase 2 editable preview buttons ----
    case 'edit_back':
      return updateEditPreviewCaption(env, origin, userId, sess, ui);

    case 'edit_cover':
      return goEditStep('edit_cover',
        '🖼 عکس کاور جدید رو بفرست؛ واترمارک پیش‌فرض روشنه و پردازشش همون لحظه شروع می‌شه. توی پیش‌نمایش دکمه خاموش کردنش هم هست.\nاگه کاور نمی‌خوای «-» بفرست تا پست متنی بشه.');

    case 'edit_studio':
      return goEditStep('edit_studio',
        `🏢 شرکت رو این‌طوری بفرست: <code>شرکت اصلی • زیرمجموعه</code>\nمثلاً: <code>PornPros • Cum 4K</code> یا فقط <code>Evil Angel</code>\n(سرهم نوشته می‌شه: PornPros • Cum4k)\nالان: <code>${escapeHtml([d.studio, d.series].filter(Boolean).join(' • ') || '—')}</code>`);

    case 'edit_title':
      return goEditStep('edit_title',
        `🎬 عنوان فیلم رو بفرست.\nالان: <code>${escapeHtml(d.title || '—')}</code>`);

    case 'edit_stars':
      return goEditStep('edit_stars',
        `⭐ اسم بازیگرها رو با کاما جدا کن و بفرست.\nالان: <code>${escapeHtml((d.stars || []).join(', ') || '—')}</code>`);

    case 'edit_date':
      return goEditStep('edit_date',
        `📅 تاریخ فیلم رو بفرست؛ مثلاً <code>2026-12-16</code> یا <code>26 12 16</code>\nالان: <code>${escapeHtml(d.date ? slashDate(d.date) : '—')}</code>`);

    case 'edit_note':
      return goEditStep('edit_note',
        `📌 پی‌نوشت رو بفرست؛ برای پاک کردنش «-» بفرست.\nالان: <code>${escapeHtml(d.note || '—')}</code>`);

    case 'edit_duration':
      return goEditStep('edit_duration',
        `⏱️ زمان فیلم رو بفرست؛ مثلاً <code>32:15</code> یا <code>1:02:03</code> یا فقط دقیقه <code>32</code>\nبرای پاک کردنش «-» بفرست.\nالان: <code>${escapeHtml(formatDuration(d.duration) || '—')}</code>`);

    case 'layout_next': {
      d.layout=((d.layout||0)+1)%3;
      if(d.studio)await opSet(env,'style:'+opNorm(d.studio),d.layout);
      await syncMetaFromSession(env,userId,sess);
      return updateEditPreviewCaption(env,origin,userId,sess,ui);
    }
    case 'edit_new':
      d.newRelease = !(d.newRelease !== false);
      await syncMetaFromSession(env, userId, sess);
      return updateEditPreviewCaption(env, origin, userId, sess, ui);

    case 'edit_spoiler': {
      d.spoiler = !d.spoiler;
      sess.caption = buildCaption(d);
      await syncMetaFromSession(env, userId, sess);
      const kb = editPreviewKeyboard(d, linksComplete(d), previewOpts(sess));
      if (sess.previewIsPhoto && sess.previewFileId && sess.previewMsgId) {
        try {
          await tg(env, 'editMessageMedia', {
            chat_id: chatId, message_id: sess.previewMsgId,
            media: {
              type: 'photo', media: sess.previewFileId,
              caption: sess.caption, parse_mode: 'HTML',
              has_spoiler: !!d.spoiler,
            },
            reply_markup: kb,
          });
          sess.step = 'edit_preview';
          await saveSession(env, userId, sess);
          return;
        } catch (e) {
          if (!/not modified/i.test(e.message)) {
            await showText(env, chatId,
              `⚠️ سانسور پیش‌نمایش عوض نشد ولی برای انتشار ثبت شد: <b>${d.spoiler ? 'روشن 🙈' : 'خاموش'}</b>\n🔍 <code>${escapeHtml(e.message)}</code>`,
              kb, ui);
          }
          sess.step = 'edit_preview';
          await saveSession(env, userId, sess);
          return;
        }
      }
      // Text-only preview: toggle is recorded; applies once a cover exists.
      sess.step = 'edit_preview';
      await saveSession(env, userId, sess);
      if (sess.previewMsgId || ui) return editKb(kb);
      return showText(env, chatId,
        `🙈 سانسور کاور: <b>${d.spoiler ? 'روشن' : 'خاموش'}</b> (پیش‌نمایش متنیه؛ وقتی کاور بیاد اعمال می‌شه)`,
        kb, ui);
    }

    case 'edit_watermark': {
      d.watermark = !watermarkOn(d);
      if (sess.step === 'cover_opts') {
        if (watermarkOn(d)) {
          await ensureSessionWatermark(env, origin, userId, sess).catch(() => null);
        }
        await saveSession(env, userId, sess);
        return editKb(coverOptionsKeyboard(d.spoiler, d.watermark));
      }
      await syncMetaFromSession(env, userId, sess);
      if (!watermarkOn(d)) {
        if (sess.draftJobId) {
          const draft = await loadDraft(env, sess.draftJobId).catch(() => null);
          if (draft?.pendingPublish) {
            return turnOffDraftWatermark(env, origin, userId, chatId, draft, ui);
          }
        }
        if (sess.pendingPublish === 'now') {
          sess.pendingPublish = null;
          await saveSession(env, userId, sess);
          return publishSession(env, origin, userId, chatId, sess, cq.message,
            { authoritative: !!(sess.editFlow || sess.auto) });
        }
        var wmNotice = '💧 واترمارک خاموش شد؛ کاور اصلی آنی استفاده می‌شه ✅';
      } else {
        const out = await ensureSessionWatermark(env, origin, userId, sess)
          .catch(() => null);
        var wmNotice = out?.status === 'ready'
          ? '💧 واترمارک روشن شد و کاور واترمارک‌دار آماده‌ست ✅'
          : '💧 واترمارک روشن شد؛ پردازشش شروع شد. اگه گیر کرد، همین دکمه رو خاموش کن تا آنی ادامه بدیم 👀';
      }
      if (sess.editFlow || sess.auto) {
        return renderEditPreview(env, origin, userId, sess, { ui, notice: wmNotice });
      }
      return startProcessing(env, origin, userId, sess, ui);
    }

    case 'wm_off_continue': {
      d.watermark = false;
      await syncMetaFromSession(env, userId, sess);
      if (sess.draftJobId) {
        const draft = await loadDraft(env, sess.draftJobId).catch(() => null);
        if (draft) return turnOffDraftWatermark(env, origin, userId, chatId, draft, ui);
      }
      sess.pendingPublish = null;
      await saveSession(env, userId, sess);
      return publishSession(env, origin, userId, chatId, sess, cq.message,
        { authoritative: !!(sess.editFlow || sess.auto) });
    }

    case 'wm_retry': {
      d.watermark = true;
      await syncMetaFromSession(env, userId, sess);
      const out = await ensureSessionWatermark(env, origin, userId, sess,
        { force: true });
      const draft = sess.draftJobId
        ? await loadDraft(env, sess.draftJobId).catch(() => null) : null;
      if (watermarkReady(d, draft, sess)) {
        if (draft?.pendingPublish) {
          return executeStoredPending(env, origin, draft, userId, chatId, { ui });
        }
        if (sess.pendingPublish === 'now') {
          sess.pendingPublish = null;
          await saveSession(env, userId, sess);
          return publishSession(env, origin, userId, chatId, sess, cq.message,
            { authoritative: !!(sess.editFlow || sess.auto) });
        }
        return (sess.editFlow || sess.auto)
          ? renderEditPreview(env, origin, userId, sess,
            { ui, notice: '💧✅ واترمارک کاور آماده شد.' })
          : startProcessing(env, origin, userId, sess, ui);
      }
      return sendWatermarkWait(env, chatId, sess.draftJobId || '', {
        ui, error: out.status === 'failed' ? out.error : '',
        pending: !!(draft?.pendingPublish || sess.pendingPublish),
        action: draft?.pendingPublish?.action || sess.pendingPublish,
      });
    }

    case 'edit_submit': {
      // Authoritative gate: links may have merged into the draft
      // record after this session snapshot was taken (brain magnet
      // flow). Reload and hydrate before deciding (Carter 2026-12-20).
      if (sess.draftJobId) {
        const freshDraft = await loadDraft(env, sess.draftJobId).catch(() => null);
        if (freshDraft) {
          sess.data = hydrateDataLinks(sess.data, freshDraft);
          sess.waitingMagnet = isWaitingMagnet(freshDraft)
            && !linksComplete(sess.data);
          await saveSession(env, userId, sess).catch(() => {});
        }
      }
      if (linksComplete(sess.data)) {
        if (sess.draftJobId) return showPublishChoice(env, chatId, sess, ui);
        return publishSession(env, origin, userId, chatId, sess, cq.message,
          { authoritative: true });
      }
      // Links not here yet: metadata is saved; downloader step is next.
      await syncMetaFromSession(env, userId, sess);
      sess.step = 'edit_preview';
      await saveSession(env, userId, sess);
      const filename = sess.auto?.filename || filmFilename(d.stars, d.title, '');
      return showText(env, chatId,
        '✅ <b>اطلاعات فیلم ذخیره شد</b>\n' +
        (filename ? `🎞 اسم فایل فیلم:\n<code>${escapeHtml(filename)}</code>\n\n` : '') +
        'قدم بعدی: مگنت فیلم رو همراه با <b>همون لینک ناتی‌بلاگ</b> به ربات دانلودر بده؛ ' +
        'وقتی خروجی‌ها آماده شدن، لینک‌ها خودکار به همین پیش‌نمایش می‌چسبن و پیش‌نمایش نهایی برای انتشار میاد 👀\n' +
        'تا اون موقع با دکمه‌های پیش‌نمایش می‌تونی هر مشخصاتی رو ویرایش کنی.',
        editPreviewKeyboard(d, linksComplete(d), previewOpts(sess)), ui);
    }

    case 'queue_choice_now':
    case 'queue_pubnow':
      if (sess.draftJobId) {
        const freshDraft = await loadDraft(env, sess.draftJobId).catch(() => null);
        if (freshDraft) sess.data = hydrateDataLinks(sess.data, freshDraft);
      }
      return publishSession(env, origin, userId, chatId, sess, cq.message,
        { authoritative: true });

    case 'queue_choice_schedule':
      if (sess.draftJobId) {
        const freshDraft = await loadDraft(env, sess.draftJobId).catch(() => null);
        if (freshDraft) sess.data = hydrateDataLinks(sess.data, freshDraft);
      }
      if (!linksComplete(sess.data) || !sess.draftJobId) {
        return showText(env, chatId,
          '⚠️ لینک‌های فیلم کامل نیست؛ اول هر چهار لینک باید برسه.',
          { inline_keyboard: [[btn('🗓 صف انتشار', 'queue_list', 'primary')]] }, ui);
      }
      return scheduleSession(env, origin, userId, chatId, sess, cq.message);

    case 'queue_unschedule': {
      if (sess.draftJobId) {
        const draft = await loadDraft(env, sess.draftJobId).catch(() => null);
        if (draft && (draft.publishState === 'scheduled'
          || draft.pendingPublish?.action === 'schedule')) {
          draft.publishState = '';
          draft.scheduledAt = null;
          if (draft.pendingPublish?.action === 'schedule') draft.pendingPublish = null;
          await saveDraft(env, draft);
        }
      }
      sess.scheduledAt = null;
      await saveSession(env, userId, sess);
      return renderEditPreview(env, origin, userId, sess, { ui,
        notice: '↩️ زمان‌بندی لغو شد؛ فیلم برگشت به «منتظر تأیید» و خودکار منتشر نمی‌شه.' });
    }

    case 'skip_cover':
      d.coverFileId = '';
      return goNewRelease(env, userId, sess, ui);

    case 'spoiler_toggle':
      d.spoiler = !d.spoiler;
      await saveSession(env, userId, sess);
      return editKb(coverOptionsKeyboard(d.spoiler));

    case 'cover_done':
      return goNewRelease(env, userId, sess, ui);

    case 'wm_tl': case 'wm_tr': case 'wm_bl': case 'wm_br':
      d.wmPos = data.slice(3);
      await saveSession(env, userId, sess);
      return editKb(watermarkKeyboard(d.wmPos));

    case 'wm_done':
    case 'skip_wm':
      return goNewRelease(env, userId, sess, ui);

    case 'new_toggle':
      d.newRelease = !d.newRelease;
      await saveSession(env, userId, sess);
      return editKb(newReleaseKeyboard(d.newRelease));

    case 'new_done':
      return goStudio(env, userId, sess, ui);

    case 'skip_studio':
      d.studio = '';
      return goSeries(env, userId, sess, ui);

    case 'skip_series':
      d.series = '';
      return goTitle(env, userId, sess, ui);

    case 'skip_title':
      d.title = '';
      return goDate(env, userId, sess, ui);

    case 'skip_date':
      d.date = '';
      return goStars(env, userId, sess, ui);

    case 'skip_stars':
      d.stars = [];
      return goQuality(env, userId, sess, ui);

    case 'skip_quality':
      d.qualityMode = '';
      d.downloads = [];
      return goShot(env, userId, sess, ui);

    case 'quality_single':
    case 'quality_multi': {
      d.qualityMode = data === 'quality_multi' ? 'multi' : 'single';
      await saveSession(env, userId, sess);
      const label = d.qualityMode === 'multi' ? 'چندکیفیت 🎞🎞' : 'تک‌کیفیت 🎞';
      return goShot(env, userId, sess, ui);
    }

    case 'skip_shot':
      d.screenshots = '';
      return goTeaser(env, userId, sess, ui);

    case 'skip_teaser':
      d.teaser = '';
      return afterTeaser(env, userId, sess, ui);

    case 'skip_dl_label':
      // No (more) qualities.
      return goNote(env, userId, sess, ui);

    case 'skip_dl_file':
      d.pendingFile = '';
      return goDlDirect(env, userId, sess, ui);

    case 'skip_dl_direct':
      d.pendingDirect = '';
      return finishQuality(env, userId, sess, ui);

    case 'dl_more':
      return goDlLabel(env, userId, sess, false, ui);

    case 'dl_done':
      if (!d.downloads.length) {
        return ask(env, sess, '⚠️ هنوز هیچ کیفیتی ثبت نشده؛ اول برچسب کیفیت رو بفرست.', linkSkipKeyboard('skip_dl_label'), ui);
      }
      return goNote(env, userId, sess, ui);

    case 'skip_note':
      d.note = '';
      return startProcessing(env, origin, userId, sess, ui);

    case 'manual_to_magnet':
      return manualToMagnetQueue(env, origin, userId, chatId, sess, ui);

    case 'manual_queue_force':
      if (sess.step !== 'manual_dup') {
        return showText(env, chatId,
          '⚠️ درخواست اضافه‌کردن پیدا نشد؛ ساخت پست رو از اول شروع کن.',
          await panelKeyboardFor(env), ui);
      }
      return manualToMagnetQueue(env, origin, userId, chatId, sess, ui,
        { force: true });

    case 'retry_preview':
      if (sess.editFlow || sess.auto) {
        return renderEditPreview(env, origin, userId, sess, { ui });
      }
      return startProcessing(env, origin, userId, sess, ui);

    case 'publish':
      return publishSession(env, origin, userId, chatId, sess, cq.message, {});

    default:
      return showPanel(env, chatId, ui);
  }
}

async function afterTeaser(env, userId, sess, ui = null) {
  const d = sess.data;
  if (!d.qualityMode) return goNote(env, userId, sess, ui); // downloads skipped
  if (d.qualityMode === 'multi') return goDlLabel(env, userId, sess, true, ui);
  d.pendingLabel = '';
  return goDlFile(env, userId, sess, ui);
}

// Carter 2026-12-23: manual post creation -> park the fully-specified
// post in «🧲 صف انتظار مگنت» at the four-files stage, then give the
// magnet / direct link / .torrent file from the queue item. Identity
// is a stable hash of the entered specs (no NB url exists), which is
// also the merge key when the 4 download links come back — the same
// film_key merge brain films use. Deterministic id = double-tap safe.
export async function manualFilmKey(data = {}) {
  const norm = (v) => String(v ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
  const identity = [
    norm(data.studio), norm(data.series), norm(data.title),
    (data.stars || []).map(norm).filter(Boolean).join(','),
    norm(data.date),
  ].join('|');
  if (!identity.replace(/\|/g, '')) return '';
  const buf = await crypto.subtle.digest('SHA-256',
    new TextEncoder().encode('manual|' + identity));
  return 'man' + [...new Uint8Array(buf)]
    .map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 16);
}

async function manualToMagnetQueue(env, origin, userId, chatId, sess, ui = null, opts = {}) {
  if (sess.draftJobId) {
    return showText(env, chatId,
      '⚠️ این پست خودش یه پیش‌نویس صفیه؛ از همون پیش‌نمایش ادامه بده.',
      { inline_keyboard: [[btn('🧲 صف انتظار مگنت', 'magnet_list', 'primary')],
        [btn('🏠 پنل', 'panel')]] }, ui);
  }
  // Fold a half-entered quality into downloads so nothing typed is lost.
  const src = opts.force && sess.manualPendingData ? sess.manualPendingData : sess.data;
  const data = { ...freshData(), ...(src || {}),
    downloads: [...((src || {}).downloads || [])] };
  if (data.pendingLabel || data.pendingFile || data.pendingDirect) {
    data.downloads.push({
      label: data.pendingLabel || '',
      fileUrl: data.pendingFile || '',
      directUrl: data.pendingDirect || '',
    });
  }
  delete data.pendingLabel; delete data.pendingFile; delete data.pendingDirect;

  let filmKey = sess.manualFilmKey || await manualFilmKey(data);
  if (!filmKey) {
    // No specs at all: random identity, kept on the session so a
    // double-tap still lands on the same draft.
    filmKey = 'man' + [...crypto.getRandomValues(new Uint8Array(8))]
      .map((b) => b.toString(16).padStart(2, '0')).join('');
    sess.manualFilmKey = filmKey;
    await saveSession(env, userId, sess).catch(() => {});
  }
  if (opts.force) {
    // A separate copy: fresh identity so link merge stays unambiguous.
    filmKey = filmKey + 'x' + [...crypto.getRandomValues(new Uint8Array(2))]
      .map((b) => b.toString(16).padStart(2, '0')).join('');
    await clearBrainDismissed(env, { filmKey: sess.manualFilmKey || '' })
      .catch(() => {});
  }
  const jobId = filmKey;

  if (!opts.force) {
    const drafts = await listQueueDrafts(env, { includePublished: true })
      .catch(() => []);
    const dup = drafts.find((x) => x.filmKey === filmKey);
    if (dup && dup.jobId === jobId && isWaitingMagnet(dup)
        && dup.status !== 'published') {
      // Double-tap / already parked: idempotent, no second draft.
      await clearSession(env, userId).catch(() => {});
      return showMagnetQueue(env, chatId,
        `✅ این فیلم از قبل توی صف انتظار مگنته: <b>${escapeHtml(magnetItemLabel(dup))}</b>\nبازش کن و «🧲 دادن مگنت» رو بزن 👀`,
        null, ui);
    }
    const dismissed = await brainDismissedHas(env, { filmKey })
      .catch(() => false);
    if (dup || dismissed) {
      const where = dismissed && !dup
        ? 'قبلاً خودت حذفش کردی 🗑'
        : dup.status === 'published'
          ? 'قبلاً منتشر شده ✅'
          : isWaitingMagnet(dup)
            ? 'همین الان توی «🧲 صف انتظار مگنت» هست 🧲'
            : 'همین الان توی «🗓 صف انتشار» هست 🗓';
      sess.step = 'manual_dup';
      sess.manualDupWhere = where;
      sess.manualPendingData = data;
      sess.manualFilmKey = filmKey;
      await saveSession(env, userId, sess);
      return showText(env, chatId,
        `⚠️ این فیلم تکراریه؛ ${where}\nمشخصاتی که وارد کردی سر جاشه و پاک نشده. اگه بازم می‌خوای یه نسخه جدا توی صف انتظار مگنت بشینه، دکمه زیر رو بزن 👇`,
        { inline_keyboard: [
          [btn('➕ با این حال اضافه کن', 'manual_queue_force', 'primary')],
          [btn('🧲 صف انتظار مگنت', 'magnet_list'), btn('🏠 پنل', 'panel')],
        ] }, ui);
    }
  }

  const meta = {
    studio: data.studio || '', series: data.series || '',
    title: data.title || '', stars: data.stars || [],
    date: data.date || '', coverUrl: data.coverUrl || '',
    coverFileId: data.coverFileId || '', layout: data.layout || 0,
    note: data.note || '', newRelease: data.newRelease !== false,
    spoiler: !!data.spoiler, watermark: data.watermark !== false,
    wmPos: data.wmPos || 'tl', manual: true,
    filename: filmFilename(data.stars, data.title, ''),
    missing: computeMissing(data, { underCover: false }),
  };
  const d0 = data.downloads[0] || {};
  const coverKey = coverSourceKey(data);
  const storedPhoto = watermarkOn(data) && sess.watermarkPhotoId
    && sess.watermarkCoverKey === coverKey ? sess.watermarkPhotoId : '';
  const draft = {
    jobId,
    links: {
      screenshot: data.screenshots || '', teaser: data.teaser || '',
      video: d0.fileUrl || d0.url || '', direct: d0.directUrl || '',
    },
    title: data.title || '', label: d0.label || '',
    fileSize: sanitizeFileSize(data.fileSize),
    duration: sanitizeDuration(data.duration),
    filmKey, nbUrl: '', meta, metaStatus: 'ok', metaError: '',
    attachCandidates: [], waitingMagnet: true, manual: true,
    brainCompany: '', brainSub: '',
    publishState: '', scheduledAt: null, publishError: '',
    publishData: {
      data: { ...data }, caption: buildCaption(data),
      spoiler: !!data.spoiler, photoId: storedPhoto || '',
    },
    coverPhotoId: storedPhoto, coverPhotoKey: storedPhoto ? coverKey : '',
    captchaAttempts: 0, captchaNextAt: null, captchaExhausted: false,
    metaFailedAt: null, status: 'waiting_magnet', notified: true,
    claimedBy: String(userId), createdAt: Date.now(),
  };
  await saveDraft(env, draft);
  await ensureDraftWatermark(env, origin, draft).catch(() => null);
  await clearSession(env, userId).catch(() => {});
  return showMagnetQueue(env, chatId,
    `✅ فیلم با مشخصات کامل رفت توی صف انتظار مگنت: <b>${escapeHtml(magnetItemLabel(draft))}</b>\n` +
    'بازش کن و «🧲 دادن مگنت» رو بزن؛ مگنت، لینک مستقیم یا فایل تورنت رو بده تا دانلود خودش شروع بشه و فیلم با همون مشخصات بره توی صف انتشار 👀',
    null, ui);
}

// Carter 2026-12-20: manual add from NaughtyBlog. Tap the panel
// button, send the link, extraction runs (existing nb_extract runner
// path, captcha diag + retry, no bypass) and the film goes straight
// into «🧲 صف انتظار مگنت» like a brain-found film — no ثبت stage.
async function manualNbAdd(env, origin, userId, chatId, nbUrl, opts = {}) {
  const filmKey = await filmKeyFromNbUrl(nbUrl);
  // Deleted before (queue/magnet delete tombstone): never silently
  // re-add; Carter explicitly confirms with «با این حال اضافه کن».
  if (!opts.force && await brainDismissedHas(env,
    { slug: slugFromNbUrl(nbUrl), filmKey })) {
    await saveSession(env, userId, {
      step: 'nb_dismissed', chatId, nbUrl, data: freshData(),
    });
    return showText(env, chatId,
      '🗑 این فیلم رو قبلاً خودت حذف کردی؛ برای همین مغز و اضافه‌کردن دستی دوباره نمیارنش.\nاگه نظرت عوض شده، با دکمه زیر برش گردون 👇',
      { inline_keyboard: [
        [btn('➕ با این حال اضافه کن', 'nb_readd', 'primary')],
        [btn('🧲 صف انتظار مگنت', 'magnet_list'), btn('🏠 پنل', 'panel')],
      ] });
  }
  if (opts.force) {
    await clearBrainDismissed(env, { slug: slugFromNbUrl(nbUrl), filmKey });
  }
  const drafts = await listQueueDrafts(env, { includePublished: true })
    .catch(() => []);
  const dup = drafts.find((d) => d.filmKey === filmKey);
  const rec = await loadMetaRec(env, filmKey).catch(() => null);
  if (dup || rec?.status === 'published') {
    const where = (!dup || dup.status === 'published'
      || rec?.status === 'published')
      ? 'قبلاً منتشر شده ✅'
      : isWaitingMagnet(dup)
        ? 'همین الان توی «🧲 صف انتظار مگنت» هست 🧲'
        : 'همین الان توی «🗓 صف انتشار» هست 🗓';
    return showText(env, chatId,
      `⚠️ این فیلم تکراریه؛ ${where}\nدوباره اضافه‌ش نمی‌کنم که صف شلوغ نشه.`,
      { inline_keyboard: [
        [btn('🧲 صف انتظار مگنت', 'magnet_list', 'primary'),
         btn('🗓 صف انتشار', 'queue_list', 'primary')],
        [btn('🏠 پنل', 'panel')],
      ] });
  }
  const jobId = 'nb' + filmKey;
  const draft = {
    jobId,
    links: { screenshot: '', teaser: '', video: '', direct: '' },
    title: '', label: '', filmKey, nbUrl, meta: null,
    metaStatus: 'extracting', metaError: '', attachCandidates: [],
    waitingMagnet: true, brainCompany: '', brainSub: '', manualNb: true,
    publishState: '', scheduledAt: null, publishError: '', publishData: null,
    captchaAttempts: 0, captchaNextAt: null, captchaExhausted: false,
    metaFailedAt: null, status: 'waiting_magnet', notified: true,
    claimedBy: null, createdAt: Date.now(),
  };
  await saveDraft(env, draft);
  // One in-place waiting message while NB is read; the queue list
  // replaces it on the same message (no silent gap, no spam).
  const waitMsg = await showText(env, chatId, COVER_WAIT_TEXT,
    { inline_keyboard: [[btn('🧲 صف انتظار مگنت', 'magnet_list')]] })
    .catch(() => null);
  const waitUi = waitMsg?.message_id
    ? { chatId, messageId: waitMsg.message_id, isPhoto: false } : null;
  const out = await extractMeta(env, origin, nbUrl, {
    purpose: 'manual_nb', draftJobId: jobId, userId, chatId,
  }).catch(() => null);
  if (out?.status === 'ok' && out.rec?.meta) {
    draft.meta = cleanMetaFields(out.rec.meta);
    draft.metaStatus = 'ok';
    if (draft.meta.title) draft.title = draft.meta.title;
    await saveDraft(env, draft);
    await ensureDraftWatermark(env, origin, draft).catch(() => null);
    return showMagnetQueue(env, chatId,
      `✅ فیلم با اطلاعات کامل رفت توی صف انتظار مگنت: <b>${escapeHtml(magnetItemLabel(draft))}</b>\nبازش کن و «🧲 دادن مگنت» رو بزن؛ دانلود خودش شروع می‌شه 👀`,
      null, waitUi);
  }
  if (out?.status === 'failed') {
    draft.metaStatus = 'failed';
    draft.metaError = (out.diag || []).join(' | ').slice(0, 500);
    draft.metaFailedAt = Date.now();
    draft.captchaNextAt = Date.now() + CAPTCHA_RETRY_MS;
    await saveDraft(env, draft);
    return showMagnetQueue(env, chatId,
      '⚠️ فیلم رفت توی صف انتظار مگنت ولی اطلاعاتش از ناتی‌بلاگ خونده نشد (کپچای سایت). ' +
      'بازش کن؛ دکمه‌ی «🔁 تلاش دوباره خواندن ناتی‌بلاگ» هست و خودم هم هر ۳ ساعت دوباره چک می‌کنم 👀',
      null, waitUi);
  }
  return showMagnetQueue(env, chatId,
    '⏳ فیلم رفت توی صف انتظار مگنت و دارم اطلاعاتش رو از ناتی‌بلاگ می‌خونم؛ حدود یک دقیقه دیگه آماده‌ست و خبرت می‌کنم 👀',
    null, waitUi);
}

async function handleMessage(env, origin, msg, ctx) {
  const userId = msg.from.id;
  const chatId = msg.chat.id;
  const text = (msg.text || '').trim();
  if(msg.chat.type==='private'&&!text.startsWith('/')&&await opInput(env,userId,chatId,text))return;

  if (text === '/start' || text === '/panel' || text === '/admin') {
    await storageFor(env).delete('ops:input:'+userId).catch(()=>{});
    await clearSession(env, userId);
    return showPanel(env, chatId);
  }
  if (text === '/help') return send(env, chatId, HELP, await panelKeyboardFor(env));
  if (text === '/queue') return showQueue(env, chatId);
  if (text === '/magnet') return showMagnetQueue(env, chatId);
  if (text === '/brain') return showBrain(env, chatId);
  if (text === '/cover') {
    const sess = { step: 'cover_link', chatId, data: freshData() };
    await saveSession(env, userId, sess);
    return ask(env, sess,
      '🔎 <b>پیدا کردن آلبوم عکس</b>\nلینک پست فیلم رو از ناتی‌بلاگ بفرست:\n<code>https://www.naughtyblog.st/fake-college-katy-rose-daruma-rai/</code>',
      cancelKeyboard());
  }
  if (text === '/auto') return nbHint(env, chatId);
  if (text === '/backup') return sendBackupFile(env, origin, ctx, chatId);
  if (text === '/notifytest') {
    if (!admins(env).includes(String(userId))) return send(env, chatId, '⛔ این دستور فقط برای ادمینه.');
    return notifyTest(env, chatId);
  }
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
  if (sess?.step === 'nb_add' && text) {
    const url = (text.match(/https?:\/\/[^\s]+/i) || [])[0] || '';
    if (!isNaughtyBlogUrl(url)) {
      return ask(env, sess,
        '⚠️ این لینک ناتی‌بلاگ نیست. لینک پست فیلم رو از naughtyblog.st یا naughtyblog.me بفرست:\n<code>https://www.naughtyblog.st/fake-college-katy-rose-daruma-rai/</code>',
        cancelKeyboard());
    }
    await clearSession(env, userId);
    return manualNbAdd(env, origin, userId, chatId, url);
  }
  if (sess?.step?.startsWith('ce_')) {
    return handleChanEditMessage(env, origin, msg, sess);
  }
  if (!sess) {
    // Plain NaughtyBlog link: stage 1 is gone, explain downloader flow.
    if (isNaughtyBlogUrl(text)) return nbHint(env, chatId);
    return showPanel(env, chatId);
  }
  sess.chatId = chatId;
  const d = sess.data;
  if (isNaughtyBlogUrl(text) && sess.step !== 'cover_link') {
    if (sess.auto?.nbUrl && slugFromNbUrl(sess.auto.nbUrl) === slugFromNbUrl(text)) {
      await send(env, chatId, 'ℹ️ همین فیلم الان در حال ساخته؛ از پیش‌نمایش ادامه بده 👇');
      return updateEditPreviewCaption(env, origin, userId, sess);
    }
    // Different film's NB link mid-session: never clobber; explain flow.
    return nbHint(env, chatId);
  }
  if (sess.step === 'bk_end' || sess.step === 'rs_target') {
    return handleBackupMessage(env, origin, ctx, msg, sess);
  }

  const badUrl = (skipCb) => ask(env, sess,
    '⚠️ لینک معتبر نیست؛ یه لینک کامل با <code>https://</code> بفرست یا «رد کن» رو بزن.', linkSkipKeyboard(skipCb));

  switch (sess.step) {
    case 'brain_magnet':
      return submitBrainMagnet(env, origin, userId, sess, text, msg.document || null);
    case 'manual_links':
      return submitManualLinks(env, origin, userId, sess, text);
    case 'manual_one':
      return submitManualOne(env, origin, userId, sess, text);
    case 'manual_dup':
      return ask(env, sess,
        `⚠️ این فیلم تکراریه؛ ${sess.manualDupWhere || 'قبلاً ثبت شده'}\nاگه بازم می‌خوای یه نسخه جدا توی صف انتظار مگنت بشینه، دکمه زیر رو بزن 👇`,
        { inline_keyboard: [
          [btn('➕ با این حال اضافه کن', 'manual_queue_force', 'primary')],
          [btn('🧲 صف انتظار مگنت', 'magnet_list'), btn('🏠 پنل', 'panel')],
        ] });
    case 'brain_add_name': {
      if (!text) return ask(env, sess, '📂 اسم زیرمجموعه رو بفرست:', cancelKeyboard());
      if (brainIsVr(text)) {
        return ask(env, sess, '⚠️ زیرمجموعه VR طبق قانون خودت وارد مغز نمی‌شه؛ اسم دیگه‌ای بفرست یا لغو کن.', cancelKeyboard());
      }
      const { companies } = await loadBrain(env);
      const c = companies[sess.brainCompanyIdx];
      if (!c) { await clearSession(env, userId); return showBrainCompanies(env, chatId); }
      if (!(c.names || []).some((n) => brainNormName(n) === brainNormName(text))) {
        c.names = [...(c.names || []), text];
        await saveBrainCompanies(env, companies);
      }
      await clearSession(env, userId);
      return showBrainCompany(env, chatId, sess.brainCompanyIdx,
        `✅ زیرمجموعه <b>${escapeHtml(text)}</b> اضافه شد.`);
    }
    case 'brain_add_company': {
      const [namePart, urlPart] = text.split('|').map((x) => (x || '').trim());
      if (!namePart || !isNaughtyBlogUrl(urlPart || '')) {
        return ask(env, sess,
          '⚠️ این‌طوری بفرست:\n<code>اسم شرکت | https://www.naughtyblog.st/site/xxx/</code>',
          cancelKeyboard());
      }
      const { companies } = await loadBrain(env);
      companies.push({ name: namePart, url: urlPart, names: [namePart], enabled: true, pendingBaseline: true });
      await saveBrainCompanies(env, companies);
      await clearSession(env, userId);
      return showBrainCompany(env, chatId, companies.length - 1,
        '✅ شرکت اضافه شد؛ زیرمجموعه‌هاش رو از همین‌جا کم و زیاد کن. اسم خود شرکت به‌عنوان اولین زیرمجموعه نشست.');
    }
    case 'cover_link': {
      if (!isHttpsUrl(text) || !parseNaughtySlug(text)) {
        return ask(env, sess,
          '⚠️ لینک ناتی‌بلاگ معتبر بفرست؛ مثلاً:\n<code>https://www.naughtyblog.st/fake-college-katy-rose-daruma-rai/</code>',
          cancelKeyboard());
      }
      return startCoverMaker(env, origin, userId, chatId, text);
    }
    case 'cover_making':
      return ask(env, sess, '⏳ در حال جستجوی آلبوم توی ۶ منبع؛ چند لحظه صبر کن 👀', cancelKeyboard());

    case 'cover': {
      const photo = msg.photo?.[msg.photo.length - 1];
      const doc = msg.document?.mime_type?.startsWith('image/') ? msg.document : null;
      const fileId = photo?.file_id || doc?.file_id;
      if (!fileId) return ask(env, sess, '🖼 لطفاً عکس کاور رو به‌صورت عکس بفرست یا «رد کن» رو بزن.', skipKeyboard('skip_cover'));
      d.coverFileId = fileId;
      d.coverUrl = '';
      d.coverPixhostUrl = '';
      d.watermark = true;
      sess.watermarkPhotoId = '';
      sess.watermarkCoverKey = '';
      sess.coverProcessing = null;
      sess.step = 'cover_opts';
      await saveSession(env, userId, sess);
      await ensureSessionWatermark(env, origin, userId, sess).catch(() => null);
      return ask(env, sess,
        '✅ کاور رسید.\n\n💧 واترمارک پیش‌فرض روشنه و پردازشش از همین حالا شروع شد؛ توی پیش‌نمایش می‌تونی خاموشش کنی تا با کاور اصلی آنی منتشر بشه.\n🙈 سانسور اسپویلری پیش‌فرض خاموشه.',
        coverOptionsKeyboard(d.spoiler, d.watermark));
    }

    case 'cover_opts':
      return ask(env, sess, '👆 از دکمه‌های بالا ادامه بده.', coverOptionsKeyboard(d.spoiler, d.watermark));

    case 'wm_pos':
      return goNewRelease(env, userId, sess);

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
      if (!text) return ask(env, sess, '🎞 برچسب کیفیت رو بفرست؛ مثلاً <code>1080p</code> یا «رد کن» رو بزن.', linkSkipKeyboard('skip_dl_label'));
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

    case 'nb_link':
      return nbHint(env, chatId);

    // ---- Phase 2 field edits: apply, sync meta, back to edit preview ----
    case 'edit_cover': {
      if (text === '-') {
        d.coverFileId = '';
        d.coverUrl = '';
        d.coverPixhostUrl = '';
        sess.previewFileId = '';
        sess.previewMsgId = null;
        sess.previewIsPhoto = false;
        sess.previewCoverKey = '';
        await syncMetaFromSession(env, userId, sess);
        if (sess.draftJobId) {
          const draft = await loadDraft(env, sess.draftJobId).catch(() => null);
          if (draft?.pendingPublish) {
            return executePendingDraft(env, origin, draft, userId, chatId);
          }
        }
        return renderEditPreview(env, origin, userId, sess, { forceNew: true });
      }
      const photo = msg.photo?.[msg.photo.length - 1];
      const doc = msg.document?.mime_type?.startsWith('image/') ? msg.document : null;
      const fileId = photo?.file_id || doc?.file_id;
      if (!fileId) {
        return ask(env, sess, '🖼 عکس کاور جدید رو بفرست یا برای پست متنی «-» بفرست.',
          { inline_keyboard: [[btn('↩️ برگشت به پیش‌نمایش', 'edit_back', 'primary')], cancelRow()] });
      }
      d.coverFileId = fileId;
      d.coverUrl = '';
      d.coverPixhostUrl = '';
      d.watermark = true;
      sess.watermarkPhotoId = '';
      sess.watermarkCoverKey = '';
      sess.coverProcessing = null;
      sess.previewFileId = '';
      sess.previewCoverKey = '';
      sess.previewWatermark = false;
      sess.previewMsgId = null;
      sess.previewIsPhoto = false;
      if (sess.draftJobId) {
        const draft = await loadDraft(env, sess.draftJobId).catch(() => null);
        if (draft) {
          draft.coverPhotoId = '';
          draft.coverPhotoKey = '';
          draft.coverProcessing = null;
          await saveDraft(env, draft).catch(() => {});
        }
      }
      await syncMetaFromSession(env, userId, sess);
      await ensureSessionWatermark(env, origin, userId, sess).catch(() => null);
      return renderEditPreview(env, origin, userId, sess, { forceNew: true });
    }

    case 'edit_studio': {
      if (!text) return ask(env, sess, '🏢 شرکت رو بفرست؛ مثلاً <code>PornPros • Cum 4K</code>');
      if (text === '-') { d.studio = ''; d.series = ''; }
      else {
        const parts = text.split(/[•,،|]/).map((s) => s.trim()).filter(Boolean);
        d.studio = joinSiteName(parts[0] || '');
        d.series = joinSiteName(parts[1] || '');
      }
      await syncMetaFromSession(env, userId, sess);
      return updateEditPreviewCaption(env, origin, userId, sess);
    }

    case 'edit_title':
      if (!text) return ask(env, sess, '🎬 عنوان فیلم رو بفرست.');
      d.title = text === '-' ? '' : text;
      await syncMetaFromSession(env, userId, sess);
      return updateEditPreviewCaption(env, origin, userId, sess);

    case 'edit_stars':
      if (!text) return ask(env, sess, '⭐ اسم بازیگرها رو با کاما جدا کن و بفرست.');
      d.stars = text === '-' ? [] : splitStars(text);
      await syncMetaFromSession(env, userId, sess);
      return updateEditPreviewCaption(env, origin, userId, sess);

    case 'edit_date': {
      if (text === '-') {
        d.date = '';
      } else {
        const parsed = parseDate(text) || parseReleasedDate(text);
        if (!parsed) {
          return ask(env, sess, '⚠️ تاریخ رو نفهمیدم؛ مثلاً <code>2026-12-16</code> بفرست یا «-» برای پاک کردن.');
        }
        d.date = parsed;
      }
      await syncMetaFromSession(env, userId, sess);
      return updateEditPreviewCaption(env, origin, userId, sess);
    }

    case 'edit_note':
      d.note = text === '-' ? '' : text;
      await syncMetaFromSession(env, userId, sess);
      return updateEditPreviewCaption(env, origin, userId, sess);

    case 'edit_duration': {
      const parsed = parseDurationInput(text);
      if (parsed === null) {
        return ask(env, sess, '⚠️ زمان رو نفهمیدم؛ مثلاً <code>32:15</code> بفرست یا «-» برای پاک کردن.');
      }
      d.duration = parsed;
      await syncMetaFromSession(env, userId, sess);
      return updateEditPreviewCaption(env, origin, userId, sess);
    }

    case 'edit_preview':
      return ask(env, sess,
        '👆 از دکمه‌های زیر پیش‌نمایش ویرایش کن و آخرش «✅ ثبت» رو بزن.');

    case 'processing':
      return startProcessing(env, origin, userId, sess);

    case 'preview':
    case 'ready':
      return ask(env, sess, '👆 از دکمه‌های پیش‌نمایش ادامه بده.');

    default:
      return showPanel(env, chatId);
  }
}

export const ALLOWED_UPDATES = ['message', 'callback_query', 'my_chat_member', 'channel_post', 'edited_channel_post','message_reaction_count'];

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
  if (await storageFor(env).get(key)) return;
  let sent = false;
  for (const adminId of admins(env)) {
    try {
      await send(env, adminId, channelIdMessage(chat));
      sent = true;
    } catch (e) {
      console.error(`channel id DM to ${adminId} failed: ${e.message}`);
    }
  }
  if (sent) await storageFor(env).put(key, '1', { expirationTtl: 365 * 24 * 3600 });
}

export async function handleUpdate(update, env, origin, ctx) {
  const react=update.message_reaction_count;
  if(react&&String(react.chat.id)===mainChatId(env))return opSet(env,'react:'+react.message_id,react.reactions.reduce((s,r)=>s+r.total_count,0));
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

// Runner extraction callback: raw NaughtyBlog page text (or failure
// diag). Parses here, upserts meta, then fills/presents the matching
// downloader draft preview (links already there) — Carter never
// re-sends anything. Legacy nb_extracting sessions still resolve.
async function handleNbExtractDone(env, body) {
  const job = await loadNbJob(env, String(body.film_key || ''));
  if (!job || job.jobId !== body.job_id) {
    return Response.json({ ok: true, skipped: true });
  }
  const diag = Array.isArray(body.diag) ? body.diag : []; // runner routes only
  let meta = null;
  if (body.ok && body.text) {
    const parsed = parseNaughtyBlogPage(String(body.text).slice(0, 1024 * 1024),
      String(body.final_url || job.nbUrl));
    if (parsed.studio || parsed.title || parsed.stars.length) meta = parsed;
    else diag.push('رانر: متن رسید ولی مشخصات فیلم توش پیدا نشد');
  }
  const origin = nbRunnerBase(env, '');
  // Stage timings (measured, never guessed): dispatch -> runner
  // fetch start is GitHub queue+setup; fetch_ms is the page fetch.
  const doneAt = Date.now();
  job.timing = {
    dispatchToDoneMs: job.dispatchedAt ? doneAt - job.dispatchedAt : null,
    fetchMs: Number(body.fetch_ms) || null,
    runnerQueueSetupMs: (Number(body.runner_elapsed_ms) && Number(body.fetch_ms))
      ? Math.max(0, Number(body.runner_elapsed_ms) - Number(body.fetch_ms)) : null,
  };
  if (job.timing.dispatchToDoneMs) {
    const sec = (ms) => `${(ms / 1000).toFixed(1)}s`;
    diag.push(`رانر زمان‌بندی: دیسپچ تا نتیجه ${sec(job.timing.dispatchToDoneMs)}` +
      (job.timing.runnerQueueSetupMs != null
        ? ` (صف+آماده‌سازی رانر ${sec(job.timing.runnerQueueSetupMs)}، fetch ${sec(job.timing.fetchMs)})` : ''));
  }
  let sess = null;
  let waiting = false;
  if (!meta) {
    sess = job.userId ? await loadSession(env, job.userId) : null;
    waiting = sess?.step === 'nb_extracting' && sess.auto?.jobId === job.jobId;
    // One automatic re-dispatch: a fresh GitHub runner = a fresh IP,
    // and the CF challenge verdict is per-IP (MomSwapped passed via
    // runner .me, AssMasterpiece 403d on the next run). Carter should
    // not have to re-send the link for that coin flip.
    if ((job.attempt || 1) < 2) {
      job.attempt = (job.attempt || 1) + 1;
      job.jobId = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
      job.status = 'pending'; job.diag = diag; job.createdAt = Date.now();
      job.dispatchedAt = Date.now();
      await saveNbJob(env, job);
      const res = await dispatchCoverMaker(env, origin, {
        kind: 'nb_extract', job_id: job.jobId, film_key: job.filmKey,
        nb_url: job.nbUrl, user_id: job.userId, chat_id: job.chatId,
        dispatched_at: job.dispatchedAt,
      });
      if (res.ok) {
        if (waiting) {
          sess.auto.jobId = job.jobId;
          await saveSession(env, job.userId, sess);
          await send(env, sess.chatId,
            '⏳ تلاش اول خواندن ناتی‌بلاگ جواب نداد؛ خودم دوباره از یه مسیر تازه می‌خونمش، حدود یک دقیقه دیگه صبر کن 👀',
            cancelKeyboard()).catch(() => {});
        }
        return Response.json({ ok: true, extracted: false, retrying: true });
      }
      diag.push(`رانر تلاش دوم شروع نشد: ${res.error}`);
    }
    job.status = 'failed'; job.diag = diag;
    await saveNbJob(env, job);
    if (waiting) {
      // Graceful fallback (site captcha up, Carter confirmed live
      // 2026-12-19): never guess studio/date/cover from the slug.
      // Open the editable preview with every field marked missing so
      // Carter can fill it manually, plus a retry button for when
      // the challenge lifts.
      const next = {
        step: 'edit_preview', chatId: sess.chatId, editFlow: true,
        auto: {
          filmKey: job.filmKey, nbUrl: job.nbUrl, filename: '',
          missing: ['studio', 'title', 'stars', 'date', 'coverUrl'],
        },
        data: freshData(),
      };
      await saveSession(env, job.userId, next);
      await send(env, sess.chatId,
        '❌ اطلاعات فیلم از ناتی‌بلاگ خونده نشد؛ به‌نظر می‌رسه سایت الان کپچای «من ربات نیستم» گذاشته و صفحه‌ی واقعی رو به ربات نمی‌ده.\n🔍 تشخیص:\n' +
        diag.map((x) => `• <code>${escapeHtml(x)}</code>`).join('\n') +
        '\n\nگیر نمی‌کنی: پیش‌نمایش قابل ویرایش رو با فیلدهای خالی باز کردم تا خودت کاملش کنی، یا وقتی کپچا برداشته شد دکمه‌ی تلاش دوباره رو بزن 👇',
        { inline_keyboard: [[btn('🔁 تلاش دوباره خواندن ناتی‌بلاگ', 'nb_retry', 'primary')]] }
      ).catch(() => {});
      await renderEditPreview(env, origin, job.userId, next, { forceNew: true })
        .catch(() => {});
    }
    // Downloader draft already arrived (links waiting): show the empty
    // editable preview + captcha diag + retry in that same preview.
    const failDraft = job.draftJobId
      ? await loadDraft(env, job.draftJobId).catch(() => null) : null;
    if (failDraft && failDraft.status !== 'published'
      && failDraft.publishState !== 'scheduled') {
      failDraft.metaStatus = 'failed';
      failDraft.metaError = diag.join(' | ').slice(0, 500);
      failDraft.metaFailedAt = Date.now();
      failDraft.captchaNextAt = Date.now() + CAPTCHA_RETRY_MS;
      const exhausted = (failDraft.captchaAttempts || 0) >= CAPTCHA_MAX_ATTEMPTS
        && !failDraft.captchaExhausted;
      if (exhausted) failDraft.captchaExhausted = true;
      await saveDraft(env, failDraft);
      if (exhausted) {
        for (const admin of admins(env)) {
          await send(env, admin,
            `🙈 <b>تلاش خودکار خواندن اطلاعات متوقف شد</b>\n🎬 <code>${escapeHtml(queueItemTitle(failDraft))}</code>\n` +
            `ناتی‌بلاگ بعد از ${CAPTCHA_MAX_ATTEMPTS} تلاش خودکار (هر ۳ ساعت) هنوز کپچا داره. ` +
            'فیلم توی صف مونده؛ فیلدها رو دستی کامل کن یا هر وقت خواستی دکمه‌ی «🔁 تلاش دوباره خواندن ناتی‌بلاگ» زیر پیش‌نمایش رو بزن 👇',
            { inline_keyboard: [
              [btn('✏️ باز کردن فیلم', `queue_open:${failDraft.jobId}`, 'primary')],
              [btn('🗓 صف انتشار', 'queue_list')],
            ] }).catch(() => {});
        }
      }
      let updated = false;
      for (const admin of admins(env)) {
        const cur = await loadSession(env, admin).catch(() => null);
        if (cur?.draftJobId !== failDraft.jobId || cur.step !== 'edit_preview') continue;
        cur.auto = cur.auto || {};
        cur.auto.extractFailed = true;
        cur.auto.extractPending = false;
        cur.auto.extractDiag = failDraft.metaError;
        await saveSession(env, admin, cur);
        await send(env, admin,
          '❌ اطلاعات فیلم از ناتی‌بلاگ خونده نشد؛ سایت کپچای «من ربات نیستم» گذاشته.\n🔍 تشخیص:\n' +
          diag.map((x) => `• <code>${escapeHtml(x)}</code>`).join('\n') +
          '\nلینک‌ها سر جاشونن؛ فیلدها رو دستی کامل کن یا دکمه‌ی تلاش دوباره زیر پیش‌نمایش رو بزن 👇')
          .catch(() => {});
        await renderEditPreview(env, origin, admin, cur, { forceNew: true })
          .catch(() => {});
        updated = true;
      }
      if (!updated && failDraft.manualNb && failDraft.waitingMagnet) {
        for (const admin of admins(env)) {
          await send(env, admin,
            '❌ اطلاعات فیلم دستی از ناتی‌بلاگ خونده نشد؛ سایت کپچای «من ربات نیستم» گذاشته.\n🔍 تشخیص:\n' +
            diag.map((x) => `• <code>${escapeHtml(x)}</code>`).join('\n') +
            '\nفیلم توی صف انتظار مگنت مونده؛ بازش کن و «🔁 تلاش دوباره» رو بزن یا فیلدها رو دستی کامل کن 👇',
            { inline_keyboard: [
              [btn('✏️ باز کردن فیلم', `queue_open:${failDraft.jobId}`, 'primary')],
              [btn('🧲 صف انتظار مگنت', 'magnet_list')],
            ] }).catch(() => {});
        }
      }
      if (!updated && !failDraft.meta && !failDraft.waitingMagnet) {
        await presentDraft(env, origin, failDraft).catch(() => {});
      }
    }
    return Response.json({ ok: true, extracted: false });
  }
  const { rec } = await upsertMeta(env, {
    filmKey: job.filmKey, slug: slugFromNbUrl(job.nbUrl), nbUrl: job.nbUrl, meta,
  });
  if (meta.coverDiag) diag.push(meta.coverDiag);
  job.status = 'done'; job.diag = diag;
  await saveNbJob(env, job);
  sess = job.userId ? await loadSession(env, job.userId) : null;
  waiting = sess?.step === 'nb_extracting' && sess.auto?.jobId === job.jobId;
  if (waiting) {
    const effective = rec.meta;
    const next = {
      step: 'edit_preview', chatId: sess.chatId, editFlow: true,
      auto: {
        filmKey: job.filmKey, nbUrl: job.nbUrl,
        filename: effective.filename || '', missing: effective.missing || [],
      },
      data: dataFromMeta(effective),
    };
    await saveSession(env, job.userId, next);
    if (effective.missing?.length) {
      await send(env, sess.chatId,
        `⚠️ این مشخصات از ناتی‌بلاگ پیدا نشد: <b>${escapeHtml(missingText(effective.missing))}</b>\nبا دکمه‌های زیر پیش‌نمایش می‌تونی خودت کاملشون کنی 👇`).catch(() => {});
    }
    await renderEditPreview(env, origin, job.userId, next, { forceNew: true });
  }
  // Meta landed after the links (or after a captcha retry): fill the
  // same preview/draft — empty fields only, Carter's edits preserved —
  // or present the complete preview if it is not open yet.
  const draft = job.draftJobId
    ? await loadDraft(env, job.draftJobId).catch(() => null) : null;
  if (draft && draft.status !== 'published') {
    if (!draft.meta) draft.meta = rec.meta;
    else {
      // Carter's edits preserved; late extraction fills empty fields.
      draft.meta = fillMetaEmptyOnly(draft.meta, rec.meta);
      if (!draft.meta.coverFileId && rec.meta.coverUrl
        && draft.meta.coverUrl !== rec.meta.coverUrl
        && !draft.publishData) {
        // Rescue: re-extracted main-body cover replaces auto-picked one.
        draft.meta.coverUrl = rec.meta.coverUrl;
        draft.meta.coverPixhostUrl = rec.meta.coverPixhostUrl || '';
        if (rec.meta.coverDiag) draft.meta.coverDiag = rec.meta.coverDiag;
      }
    }
    draft.metaStatus = 'ok';
    draft.metaError = '';
    draft.captchaAttempts = 0;
    draft.captchaNextAt = null;
    draft.captchaExhausted = false;
    if (!draft.title && rec.meta?.title) draft.title = rec.meta.title;
    await saveDraft(env, draft);
    await ensureDraftWatermark(env, origin, draft).catch(() => null);
    let filled = false;
    for (const admin of admins(env)) {
      const cur = await loadSession(env, admin).catch(() => null);
      if (cur?.draftJobId !== draft.jobId || cur.step !== 'edit_preview') continue;
      fillSessionFromMeta(cur, rec.meta);
      await saveSession(env, admin, cur);
      await send(env, admin,
        '✅ اطلاعات و کاور فیلم از ناتی‌بلاگ رسید و توی پیش‌نمایش نشست؛ ویرایش/سانسور کن و «✅ ثبت» رو بزن 👇')
        .catch(() => {});
      await renderEditPreview(env, origin, admin, cur, { forceNew: true })
        .catch(() => {});
      filled = true;
    }
    if (!filled && draft.manualNb && draft.waitingMagnet) {
      for (const admin of admins(env)) {
        await send(env, admin,
          `✅ اطلاعات فیلم دستی از ناتی‌بلاگ رسید: <b>${escapeHtml(magnetItemLabel(draft))}</b>\nتوی صف انتظار مگنته؛ بازش کن و «🧲 دادن مگنت» رو بزن 👀`,
          { inline_keyboard: [
            [btn('✏️ باز کردن فیلم', `queue_open:${draft.jobId}`, 'primary')],
            [btn('🧲 صف انتظار مگنت', 'magnet_list')],
          ] }).catch(() => {});
      }
    }
    if (!filled && !draft.waitingMagnet) await presentDraft(env, origin, draft).catch(() => {});
  }
  return Response.json({ ok: true, extracted: true });
}

// Runner (GitHub Actions) reports metadata/album results here. Legacy
// processed-cover callbacks are still accepted, but never gate publish.
export async function handleRunnerDone(request, env) {
  if (!env.RUNNER_KEY || request.headers.get('x-runner-key') !== env.RUNNER_KEY) {
    return new Response('forbidden', { status: 403 });
  }
  const body = await request.json().catch(() => ({}));
  if (body.kind === 'nb_extract') return handleNbExtractDone(env, body);
  if (body.kind === 'nb_brain') return handleBrainDone(env, body);
  if (body.kind === 'cover_meta' && body.job_id) {
    const raw = await storageFor(env).get(coverJobKey(body.job_id));
    const job = raw ? JSON.parse(raw) : { id: body.job_id };
    if (body.studio) job.studio = body.studio;
    if (body.title) job.title = body.title;
    if (Array.isArray(body.stars)) job.stars = body.stars;
    await storageFor(env).put(coverJobKey(body.job_id), JSON.stringify(job), { expirationTtl: 7 * 24 * 3600 });
    return Response.json({ ok: true });
  }
  if (body.kind === 'cover_found' && body.job_id) {
    const list = await loadWatches(env);
    await saveWatches(env, list.filter((w) => w.id !== body.job_id));
    return Response.json({ ok: true });
  }
  const coverJob = String(body.cover_job || '');
  const dot = coverJob.lastIndexOf('.');
  const draftJobId = dot > 0 ? coverJob.slice(0, dot) : '';
  const jobId = dot > 0 ? coverJob.slice(dot + 1) : '';
  const draft = draftJobId && draftJobId !== 'manual'
    ? await loadDraft(env, draftJobId).catch(() => null) : null;

  if (body.kind === 'cover_failed') {
    const error = String(body.error || 'پردازش واترمارک ناموفق بود');
    let pending = null;
    if (draft && draft.status !== 'published') {
      const data = draftDataSnapshot(draft);
      const proc = draft.coverProcessing || {};
      if ((proc.id && jobId && proc.id !== jobId)
        || (proc.coverKey && proc.coverKey !== coverSourceKey(data))) {
        return Response.json({ ok: true, stale: true });
      }
      draft.coverProcessing = {
        ...proc, status: 'failed', error, failedAt: Date.now(),
        notifiedAt: Date.now(),
      };
      pending = draft.pendingPublish || null;
      await saveDraft(env, draft).catch(() => {});
      // A preview in the bounded HQ-cover wait renders the thumb +
      // diagnostic itself; no separate watermark-wait message.
      const waitSess = await loadSession(env, body.user_id).catch(() => null);
      const inCoverWait = !pending && waitSess?.previewPending
        && waitSess.draftJobId === draft.jobId
        && waitSess.coverWaitedKey === coverSourceKey(data);
      if (!inCoverWait) {
        const chatId = pending?.chatId || body.chat_id
          || pending?.userId || body.user_id || admins(env)[0];
        await sendWatermarkWait(env, chatId, draft.jobId, {
          error, pending: !!pending, action: pending?.action,
        }).catch(() => {});
      }
    }
    const sess = await loadSession(env, body.user_id).catch(() => null);
    if (sess && (!draftJobId || draftJobId === 'manual'
      || sess.draftJobId === draftJobId)) {
      const proc = sess.coverProcessing || {};
      if (!proc.id || !jobId || proc.id === jobId) {
        sess.coverProcessing = {
          ...proc, status: 'failed', error, failedAt: Date.now(),
          notifiedAt: Date.now(),
        };
        sess.previewPending = false;
        await saveSession(env, body.user_id, sess).catch(() => {});
        if (sess.step?.startsWith('ce_') && sess.ce?.pendingApply) {
          sess.ce.pendingApply = false;
          sess.ce.wmPending = false;
          await saveSession(env, body.user_id, sess).catch(() => {});
          await renderChanEdit(env, env.WORKER_URL || '', body.user_id,
            sess, null,
            `⛔ واترمارک خطا داد و ویرایش اعمال نشد؛ پست کانال دست نخورده.\n🔍 <code>${escapeHtml(error)}</code>\n💧 واترمارک رو خاموش کن و «✅ اعمال ویرایش» رو بزن تا با کاور اصلی اعمال بشه.`)
            .catch(() => {});
        } else if (!draft) {
          await saveSession(env, body.user_id, sess).catch(() => {});
          await sendWatermarkWait(env, sess.chatId || body.chat_id,
            sess.draftJobId || '', {
              error, pending: sess.pendingPublish === 'now',
              action: sess.pendingPublish,
            }).catch(() => {});
        }
      }
    }
    return Response.json({ ok: true, failed: true, pending: !!pending });
  }

  if (!body.file_id) return Response.json({ ok: false, error: 'no_file_id' }, { status: 400 });
  // store_only runner sends the watermarked photo to the admin DM only
  // to mint a file_id, then deletes it; that delete failed live
  // (Reza 2026-12-21, stray cover photo under the preview), so the
  // worker deletes the temp message itself too.
  if (body.temp_message_id && body.chat_id) {
    await tg(env, 'deleteMessage', {
      chat_id: body.chat_id, message_id: body.temp_message_id,
    }).catch(() => {});
  }
  let pending = null;
  if (draft && draft.status !== 'published') {
    const data = draftDataSnapshot(draft);
    const coverKey = coverSourceKey(data);
    const proc = draft.coverProcessing || {};
    if ((proc.id && jobId && proc.id !== jobId)
      || (proc.coverKey && coverKey && proc.coverKey !== coverKey)) {
      return Response.json({ ok: true, stale: true });
    }
    draft.coverPhotoId = body.file_id;
    draft.coverPhotoKey = coverKey;
    if (body.cover_diag) draft.coverDiag = String(body.cover_diag).slice(0, 300);
    draft.coverProcessing = {
      ...proc, status: 'ready', error: '', readyAt: Date.now(),
    };
    if (watermarkOn(data)) {
      draft.publishData = {
        data: { ...data }, caption: buildCaption(data),
        spoiler: !!data.spoiler, photoId: body.file_id,
      };
    }
    pending = draft.pendingPublish || null;
    await saveDraft(env, draft);
  }

  const sess = await loadSession(env, body.user_id).catch(() => null);
  const sessMatches = sess && (!draftJobId
    || (draftJobId === 'manual' ? !sess.draftJobId : sess.draftJobId === draftJobId))
    && (!sess.coverProcessing?.id || !jobId
      || sess.coverProcessing.id === jobId);
  if (sessMatches) {
    sess.watermarkPhotoId = body.file_id;
    if (body.cover_diag) sess.coverDiag = String(body.cover_diag).slice(0, 300);
    sess.watermarkCoverKey = coverSourceKey(sess.data || {});
    sess.coverProcessing = {
      ...(sess.coverProcessing || {}), status: 'ready', error: '',
      readyAt: Date.now(),
    };
    sess.previewPending = false;
    await saveSession(env, body.user_id, sess);
    if (!pending && watermarkOn(sess.data || {})
      && (sess.editFlow || sess.auto || sess.step === 'preview')
      && sess.previewMsgId && sess.previewIsPhoto
      && sess.previewCoverKey === coverSourceKey(sess.data || {})) {
      await renderEditPreview(env, env.WORKER_URL || '', body.user_id, sess,
        { forceNew: true }).catch(() => {});
    } else if (sess.step?.startsWith('ce_') && sess.ce) {
      sess.ce.wmId = body.file_id;
      sess.ce.wmPending = false;
      if (sess.ce.wmOn) sess.ce.curId = body.file_id;
      const autoApply = !!(sess.ce.pendingApply && sess.ce.wmOn);
      if (autoApply) sess.ce.pendingApply = false;
      await saveSession(env, body.user_id, sess);
      if (autoApply) {
        // Stored apply choice executes itself now (post 26 fix).
        const ui = sess.previewMsgId ? {
          chatId: sess.chatId, messageId: sess.previewMsgId,
          isPhoto: !!sess.previewIsPhoto,
        } : null;
        await applyChanEdit(env, env.WORKER_URL || '', body.user_id,
          sess.chatId, sess, ui).catch((e) =>
          console.error(`ce auto-apply: ${e.message}`));
      } else {
        await renderChanEdit(env, env.WORKER_URL || '', body.user_id, sess,
          null, '💧✅ واترمارک کاور آماده شد و روی پیش‌نمایش نشست.')
          .catch(() => {});
      }
    } else if (!draft && sess.pendingPublish === 'now') {
      sess.pendingPublish = null;
      await saveSession(env, body.user_id, sess);
      await publishSession(env, env.WORKER_URL || '', body.user_id,
        sess.chatId, sess, null,
        { authoritative: !!(sess.editFlow || sess.auto) });
    }
  }

  if (draft && pending) {
    const userId = pending.userId || body.user_id;
    const chatId = pending.chatId || body.chat_id || userId;
    await executePendingDraft(env, env.WORKER_URL || '', draft, userId, chatId);
  }
  return Response.json({ ok: true, pending_executed: !!pending });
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

// Per-minute rescue: an nb_extract job left 'pending' without a
// dispatch (lost dispatch / externally queued re-extract, e.g. wrong
// cover rescue) is dispatched by cron so the preview heals itself.
async function driveNbJobs(env, now = Date.now()) {
  // Rescue only; normal extraction dispatches immediately. Scanning
  // nbjob:* every minute burned the KV list quota, so scan every 10m.
  if (new Date(now).getUTCMinutes() % 10 !== 0) return;
  if (!storageFor(env).list) return;
  const { keys } = await storageFor(env).list({ prefix: 'nbjob:' });
  for (const k of keys.slice(0, 20)) {
    const job = await loadNbJob(env, k.name.slice('nbjob:'.length)).catch(() => null);
    if (!job || job.status !== 'pending' || job.dispatchedAt) continue;
    job.dispatchedAt = Date.now();
    job.createdAt = Date.now();
    await saveNbJob(env, job);
    const res = await dispatchCoverMaker(env, nbRunnerBase(env, ''), {
      kind: 'nb_extract', job_id: job.jobId, film_key: job.filmKey,
      nb_url: job.nbUrl, user_id: job.userId || '', chat_id: job.chatId || '',
      dispatched_at: job.dispatchedAt,
    });
    if (!res.ok) {
      job.status = 'failed';
      job.diag = [...(job.diag || []), `رانر شروع نشد: ${res.error}`];
      await saveNbJob(env, job);
    }
  }
}

// ================================================================
// Retroactive caption fix (Reza 2026-12-22): apply star-above-title
// + one-line Size•Time to ALL existing film posts in the MAIN
// channel only. One-time job, state in D1 (`retro:cap20261222`),
// driven by the per-minute cron in small batches. First post is
// edited alone and verified from the edit response before the rest.
// Caption-only surgery on the live caption (probe-forward to the
// private notify channel, deleted immediately): cover, spoiler and
// the exact buttons are preserved. Duration comes from the
// downloader record / archive video probe — never invented.
export function transformRetroCaption(html, { duration = 0, sizeBytes = 0 } = {}) {
  const blocks = String(html || '').split('\n\n');
  const isTitle = (b) => b.startsWith('🎬 Title');
  const isStars = (b) => b.startsWith('⭐ Porn Star');
  const isSize = (b) => b.startsWith('📦 Size') || b.startsWith('⏱️ Time');
  const film = blocks.some((b) => b.startsWith('🏢 Studio') || isTitle(b) || isStars(b));
  if (!film) return { caption: html, changed: false, film: false };
  const ti = blocks.findIndex(isTitle);
  const si = blocks.findIndex(isStars);
  if (ti >= 0 && si > ti) {
    const [stars] = blocks.splice(si, 1);
    blocks.splice(ti, 0, stars);
  }
  const dur = sanitizeDuration(duration) || parseCaptionFields(html).data.duration;
  const sizeIdx = blocks.map((b, i) => (isSize(b) ? i : -1)).filter((i) => i >= 0);
  if (sizeIdx.length) {
    sizeIdx.forEach((idx, k) => {
      const m = blocks[idx].match(/(\d+)MB/);
      const labelM = blocks[idx].match(/📦 Size \| حجم( \([^)]+\))?:/);
      const existing = m ? Number(m[1]) * 1024 * 1024 : 0;
      blocks[idx] = sizeTimeLine(
        k === 0 && sanitizeFileSize(sizeBytes) ? sizeBytes : existing,
        k === 0 ? dur : 0, labelM?.[1] || '');
    });
  } else if (dur || sanitizeFileSize(sizeBytes)) {
    const line = sizeTimeLine(sizeBytes, dur);
    let at = blocks.findIndex((b) => b.startsWith('#'));
    if (at < 0) at = blocks.findIndex((b) => b.startsWith('🆔'));
    if (at < 0) at = blocks.length;
    blocks.splice(at, 0, line);
  }
  const caption = blocks.filter((b) => b !== '').join('\n\n');
  return {
    caption, changed: caption !== html, film: true,
    hasTime: caption.includes('⏱️ Time | زمان'),
    hasSize: caption.includes('📦 Size | حجم'),
  };
}

const RETRO_KEY = 'retro:cap20261222';
async function retroDurationFor(env, draft) {
  const jobId = draft?.jobId || '';
  if (!jobId || !env.AUTO_KEY) return null;
  try {
    const init = {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-auto-key': env.AUTO_KEY },
      // Brain drafts carry a brain jobId; the downloader record is
      // keyed by its own job id, so film_key/nb_url ride along.
      body: JSON.stringify({
        job_id: jobId, film_key: draft.filmKey || '',
        nb_url: draft.nbUrl || '', title: draft.meta?.title || draft.title || '',
      }),
    };
    const r = env.DOWNLOADER
      ? await env.DOWNLOADER.fetch('https://internal/internal/duration', init)
      : await fetch((env.DOWNLOADER_URL
        || 'https://tg-dl-bot.r-danger7.workers.dev') + '/internal/duration', init);
    const res = await r.json().catch(() => null);
    return res?.ok ? res : null;
  } catch { return null; }
}

export async function driveRetroCaption(env) {
  const store = storageFor(env);
  let state = null;
  try { state = JSON.parse(await store.get(RETRO_KEY) || 'null'); } catch { state = null; }
  if (state?.status === 'done' || state?.status === 'error') return state;
  if (state?.status === 'armed') state = null; // one-time trigger row
  else if (!state && env.RETRO_CAP_20261222 !== 'on') return null;
  if (!state) {
    // Inventory from the backup snapshot index; snapshot captions
    // first (reversible) before touching anything.
    const ids = await mergedIndex(env).catch(() => loadIndex(env));
    const snaps = {};
    for (const id of ids) {
      const raw = await store.get(`bk:post:${id}`).catch(() => null);
      try { const j = JSON.parse(raw || 'null'); if (j) snaps[id] = j.caption || j.text || ''; }
      catch { /* ignore */ }
    }
    state = {
      status: 'running', ids, idx: 0, results: {}, snapshot: snaps,
      startedAt: Date.now(), firstVerified: false,
    };
    await store.put(RETRO_KEY, JSON.stringify(state));
  }
  // Draft map: channelMessageId -> draft; title -> draft (old posts
  // published before channelMessageId was recorded).
  let drafts = [];
  try {
    if (env.POSTBOT_DB) {
      const rows = (await env.POSTBOT_DB.prepare(
        "SELECT value FROM kv_store WHERE key LIKE 'draft:%'").all()).results || [];
      drafts = rows.map((r) => { try { return JSON.parse(r.value); } catch { return null; } })
        .filter(Boolean);
    } else {
      drafts = await listQueueDrafts(env, { includePublished: true });
    }
  } catch { drafts = []; }
  const byMsg = new Map(), byTitle = new Map();
  for (const d of drafts) {
    if (d.channelMessageId) byMsg.set(Number(d.channelMessageId), d);
    const t = String(d.meta?.title || d.title || '').trim().toLowerCase();
    if (t && d.status === 'published' && !byTitle.has(t)) byTitle.set(t, d);
  }
  const batch = state.firstVerified ? 4 : 1;
  let done = 0;
  while (done < batch && state.idx < state.ids.length) {
    const id = state.ids[state.idx];
    if (state.results[id]) { state.idx++; continue; }
    done++;
    try {
      // Authoritative live caption/buttons: probe-forward to the
      // private notify channel, delete immediately, verify delete.
      const probe = await tg(env, 'forwardMessage', {
        chat_id: notifyChatId(env), from_chat_id: mainChatId(env),
        message_id: id, disable_notification: true,
      });
      const del = await tg(env, 'deleteMessage', {
        chat_id: notifyChatId(env), message_id: probe.message_id,
      }).catch(() => false);
      const captionHtml = captionFromMessage(probe);
      const buttons = sanitizeButtons(probe.reply_markup);
      const parsed = parseCaptionFields(captionHtml);
      const isFilm = !!(probe.photo && buttons.length
        && (captionHtml.includes('🏢 Studio') || captionHtml.includes('🎬 Title')
          || captionHtml.includes('⭐ Porn Star')));
      if (!isFilm) {
        state.results[id] = { status: 'skipped_non_film', probeDeleted: !!del };
        state.idx++;
        await store.put(RETRO_KEY, JSON.stringify(state));
        continue;
      }
      const draft = byMsg.get(id)
        || byTitle.get(String(parsed.data.title || '').trim().toLowerCase()) || null;
      let duration = sanitizeDuration(draft?.duration);
      let sizeBytes = sanitizeFileSize(draft?.fileSize);
      if ((!duration || !sizeBytes) && draft?.jobId) {
        const info = await retroDurationFor(env, draft);
        if (info) {
          duration = duration || sanitizeDuration(info.duration);
          sizeBytes = sizeBytes || sanitizeFileSize(info.file_size);
        }
      }
      const out = transformRetroCaption(captionHtml, { duration, sizeBytes });
      let edited = null;
      if (out.changed) {
        const markup = buttons.length ? { inline_keyboard: buttons } : undefined;
        try {
          edited = await tg(env, 'editMessageCaption', {
            chat_id: mainChatId(env), message_id: id,
            caption: out.caption, parse_mode: 'HTML',
            ...(markup ? { reply_markup: markup } : {}),
          });
        } catch (e) {
          if (notModified(e)) edited = probe;
          else if (e.retryAfter) throw e;
          else {
            // Retry once without button styles (same content).
            const plain = { inline_keyboard: buttons.map((row) =>
              row.map(({ style, ...b }) => b)) };
            edited = await tg(env, 'editMessageCaption', {
              chat_id: mainChatId(env), message_id: id,
              caption: out.caption, parse_mode: 'HTML', reply_markup: plain,
            });
          }
        }
      } else {
        edited = probe;
      }
      // Verify from the edit response: order, size•time, buttons.
      const checkHtml = captionFromMessage(edited);
      const starAt = checkHtml.indexOf('⭐ Porn Star');
      const titleAt = checkHtml.indexOf('🎬 Title');
      const orderOk = starAt < 0 || titleAt < 0 || starAt < titleAt;
      const btnOk = JSON.stringify(sanitizeButtons(edited.reply_markup))
        === JSON.stringify(buttons);
      if (!orderOk || !btnOk) {
        throw new Error(`verify_failed order=${orderOk} buttons=${btnOk}`);
      }
      // Sync backup snapshot + draft record with the channel.
      const snapRaw = await store.get(`bk:post:${id}`).catch(() => null);
      let prev = null;
      try { prev = snapRaw ? JSON.parse(snapRaw) : null; } catch { prev = null; }
      await storeSnapshot(env, {
        ...(prev || { v: 1, id, views: null, date: 0, text: '', entities: [], mediaGroupId: '' }),
        id, caption: out.caption, captionEntities: [],
        spoiler: !!probe.has_media_spoiler, buttons,
      }, false).catch(() => {});
      if (draft && (duration || sizeBytes)) {
        const fresh = await loadDraft(env, draft.jobId).catch(() => null);
        if (fresh) {
          if (duration) fresh.duration = duration;
          if (sizeBytes && !sanitizeFileSize(fresh.fileSize)) fresh.fileSize = sizeBytes;
          await saveDraft(env, fresh).catch(() => {});
        }
      }
      state.results[id] = {
        status: out.changed ? 'edited' : 'already_ok',
        duration: duration || 0, hasTime: out.hasTime, hasSize: out.hasSize,
        probeDeleted: !!del, jobId: draft?.jobId || '',
      };
      if (!state.firstVerified) state.firstVerified = true;
      state.idx++;
      await store.put(RETRO_KEY, JSON.stringify(state));
      await sleep(600);
    } catch (e) {
      if (/message to forward not found|message to edit not found/i.test(e.message || '')) {
        // Deleted from the channel since the backup snapshot: skip,
        // the next post becomes the first-verification candidate.
        state.results[id] = { status: 'skipped_deleted', error: String(e.message).slice(0, 200) };
        state.idx++; done--;
        await store.put(RETRO_KEY, JSON.stringify(state));
        continue;
      }
      if (e.retryAfter) {
        // Flood-wait: pause this batch, cron resumes next minute.
        state.pausedUntil = Date.now() + e.retryAfter * 1000;
        await store.put(RETRO_KEY, JSON.stringify(state));
        return state;
      }
      state.results[id] = { status: 'failed', error: String(e.message || e).slice(0, 300) };
      state.idx++;
      await store.put(RETRO_KEY, JSON.stringify(state));
      const fails = Object.values(state.results)
        .filter((r) => r.status === 'failed').length;
      if (!state.firstVerified || fails >= 3) {
        state.status = 'error';
        state.error = `stopped after ${fails} failure(s), firstVerified=${state.firstVerified}`;
        await store.put(RETRO_KEY, JSON.stringify(state));
        return state;
      }
      await sleep(600);
    }
  }
  if (state.idx >= state.ids.length) {
    state.status = 'done';
    state.finishedAt = Date.now();
    await store.put(RETRO_KEY, JSON.stringify(state));
  }
  return state;
}

export default {
  // Daily automatic channel backup: 00:00 UTC = 03:30 Asia/Tehran.
  async scheduled(event, env, ctx) {
    if(event.cron===DAILY_CRON){
      ctx.waitUntil((async()=>{const {state,companies}=await loadBrain(env);await opSet(env,'backup:'+tehranDayKey(Date.now()),{companies,enabled:state.enabled,settings:await loadQueueSettings(env),cap:await opGet(env,'cap',0),date:Date.now()},30*86400)})());
      ctx.waitUntil(opAudit(env).catch(()=>console.error('link audit')));
    }
    if (event.cron !== DAILY_CRON) {
      ctx.waitUntil(Promise.all([
        driveJobs(env).catch((e) => console.error(`driveJobs: ${e.message}`)),
        driveNbJobs(env).catch((e) => console.error(`driveNbJobs: ${e.message}`)),
      ]));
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
      if (url.pathname === '/internal/rss5') return await rss5(request,env);
      if (url.pathname === '/health') return new Response('ok');
      if (url.pathname === '/setup') return await handleSetup(request, env, origin);
      if (url.pathname === '/internal/draft' && request.method === 'POST') {
        return await handleInternalDraft(request, env, origin);
      }
      if (url.pathname === '/internal/extract' && request.method === 'POST') {
        return await handleInternalExtract(request, env, origin);
      }
      if (url.pathname === '/internal/film-status' && request.method === 'POST') {
        return await handleInternalFilmStatus(request, env);
      }
      if (url.pathname === '/internal/health') {
        if (!env.AUTO_KEY || request.headers.get('x-auto-key') !== env.AUTO_KEY) {
          return Response.json({ ok: false, error: 'forbidden' }, { status: 403 });
        }
        return Response.json({
          ok: true, admins: admins(env).length,
          storage: env.POSTBOT_DB ? 'd1' : 'kv',
          kv_fallback_at: Number(env.KV_FALLBACK_AT) || KV_FALLBACK_AT,
        });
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
        if (update) ctx.waitUntil(handleUpdate(update, env, origin, ctx).catch(async (e) => {
          console.error(e);
          // Never die silently on an admin tap (Reza 2026-12-21:
          // apply button, no reaction at all). Surface the error.
          const from = update.callback_query?.from || update.message?.from;
          const chatId = update.callback_query?.message?.chat?.id
            || update.message?.chat?.id || from?.id;
          if (from && chatId && admins(env).includes(String(from.id))) {
            await send(env, chatId,
              '⛔ یه خطای داخلی پیش اومد و عملیات انجام نشد.\n'
              + `🔍 <code>${escapeHtml(e.message || String(e))}</code>`)
              .catch(() => {});
          }
        }));
        return Response.json({ ok: true });
      }
      return new Response('janfada-post-bot', { status: 200 });
    } catch (e) {
      console.error(e);
      return new Response(`error: ${e.message}`, { status: 500 });
    }
  },
};

// Phase 5. Only queue matches can reach intake. No publish action.
function rssFields6(d){
  const m=draftDataSnapshot(d), title=String(d.title||'').split(/\s+[-–—]\s+/);
  const cast=m.stars?.length?m.stars:d.meta?.stars?.length?d.meta.stars:title.length>1?title[0].split(/\s*(?:&|,|\band\b)\s*/i):[];
  const site=String(d.brainSub||m.series||m.studio||d.brainCompany||'').replace(/[^a-zA-Z0-9]/g,'');
  const stars=cast.map(x=>String(x).trim()).filter(Boolean);
  const name=title.length>1?title.slice(1).join(' - '):m.title||d.title||'';
  return {site,stars,name,date:parseDate(m.date||d.meta?.date)};
}
function rssMatches5(d, rows, nearby=false) {
  if(!d?.waitingMagnet || d.status!=='waiting_magnet' || d.magnetGivenAt || !d.filmKey || !d.nbUrl || d.publishState || d.links?.video) return [];
  const norm=s=>brainNormName(String(s||'').normalize('NFKD').replace(/[\u0300-\u036f]/g,'')).replace(/ /g,'');
  const f=rssFields6(d), site=norm(f.site), stars=f.stars.map(norm), title=norm(f.name);
  if(!site||!stars.length||stars.some(s=>s.length<3))return [];
  const hits=[],exact=[];
  for(const r of rows){
    const a=r.title.match(/^(\S+) (\d\d \d\d \d\d) (.+?) XXX 480p MP4-(?:XXX|P2P)(?: \[XC\])?$/i);
    if(!a||norm(a[1])!==site||!parseDate(a[2]))continue;
    const words=a[3].split(/\s+/).map(norm);
    if(!stars.every(s=>words.some((_,i)=>words.slice(i).some((_,j)=>words.slice(i,i+j+1).join('')===s))))continue;
    const full=title.length>=8&&norm(a[3]).endsWith(title)&&!stars.includes(title);
    if(nearby){
      const gap=Math.abs(Date.parse(parseDate(a[2]))-Date.parse(f.date))/86400000;
      if(gap>0&&gap<=7&&norm(a[3].replace(/\band\b/gi,''))===stars.join(''))hits.push(r);
      continue;
    }
    if(full)exact.push(r);
    if(f.date&&parseDate(a[2])===f.date)hits.push(r);
  }
  return exact.length?exact:hits;
}
async function rssSign6(key,message){
  const enc=new TextEncoder();
  const k=await crypto.subtle.importKey('raw',enc.encode(key),{name:'HMAC',hash:'SHA-256'},false,['sign']);
  const buf=await crypto.subtle.sign('HMAC',k,enc.encode(message));
  return Array.from(new Uint8Array(buf),n=>n.toString(16).padStart(2,'0')).join('');
}
async function rss5(request,env){
  const deny=()=>new Response('Forbidden',{status:403});
  const key=request.headers.get('X-RSS-Access')||'';
  if(request.method!=='POST'||key.length!==72) return deny();
  const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(key));
  if(Array.from(new Uint8Array(digest),n=>n.toString(16).padStart(2,'0')).join('')!=='ef16ebfb0dd8aae131505c609dac27d744bcc838afb3ea98111daf7076497e29') return deny();
  const body=await request.json();
  await opSet(env,'rss',{time:Date.now(),count:body.rows?.length||0}).catch(()=>{});
  return processRss7(env,body,key);
}
async function processRss7(env,body,key,confirmedFilm=null){
  const rows=body.rows;
  if(!Array.isArray(rows)||rows.length>300||rows.some(r=>typeof r.title!=='string'||r.title.length>400||!(/^[a-f0-9]{40}$/).test(r.hash))) return new Response('Invalid',{status:400});
  const db=env.POSTBOT_DB, uid=admins(env)[0];
  const stats={ok:true,preview:body.preview!==false,rows:rows.length,enabled:!!(await loadBrain(env)).state.enabled,waiting:0,matched:0,accepted:0,previous:0,failed:0};
  if(!db||!uid||!env.AUTO_KEY) return Response.json({...stats,ok:false});
  const dis=await loadBrainDismissed(env);
  const queue=(await listQueueDrafts(env)).filter(d=>d.waitingMagnet&&!d.magnetGivenAt&&!dis.filmKeys.has(d.filmKey)&&!dis.slugs.has(slugFromNbUrl(d.nbUrl||'')));
  stats.waiting=queue.length;
  const target=String(body.id||'');
  if(body.op==='plan'){
    const store=storageFor(env);
    const signingKey=JSON.stringify(await rssSign6(key,'instant-v1'));
    if(await store.get('rss6:instant')!==signingKey)await store.put('rss6:instant',signingKey);
    const items=[];
    if(stats.enabled||target){
      const taken=new Set((await db.prepare("SELECT film FROM rss5_jobs WHERE state='accepted'").all()).results.map(x=>x.film));
      for(const d of queue){
        if(target&&d.jobId!==target)continue;
        const f=rssFields6(d);
        const q=f.site&&f.stars[0]?(f.site+' '+f.stars[0]).slice(0,120):'';
        items.push({id:d.jobId,q,done:taken.has(d.filmKey)});
      }
    }
    return Response.json({ok:true,enabled:stats.enabled,items});
  }
  stats.ambiguous=0;
  const match=d=>rssMatches5(d,rows,!!confirmedFilm&&d?.filmKey===confirmedFilm&&d.jobId===target);
  const sets=queue.map(match);
  for(const [i,set] of sets.entries()){
    if(target&&queue[i].jobId!==target)continue;
    if(!set.length){
      if(target&&!stats.preview&&!confirmedFilm){
        const near=rssMatches5(queue[i],rows,true);
        const candidate=near.length===1&&!sets.some(s=>s.some(r=>r.hash===near[0].hash))?{at:Date.now(),film:queue[i].filmKey,row:near[0]}:null;
        await storageFor(env).put('rss7:near:'+target,JSON.stringify(candidate),{expirationTtl:120});
      }
      continue;
    }
    if(set.length!==1||sets.filter(ss=>ss.some(x=>x.hash===set[0].hash)).length!==1){stats.ambiguous++;continue;}
    stats.matched++;
    if(stats.preview||(!stats.enabled&&!target)) continue;
    const d=await loadDraft(env,queue[i].jobId);
    const r=set[0];
    if(d?.filmKey!==queue[i].filmKey||match(d).length!==1||!match(d).includes(r)) continue;
    await db.prepare('CREATE TABLE IF NOT EXISTS rss5_jobs (film TEXT PRIMARY KEY, hash TEXT UNIQUE, state TEXT, stamp INTEGER)').run();
    const claim=await db.prepare('INSERT OR IGNORE INTO rss5_jobs VALUES (?,?,?,?)').bind(d.filmKey,r.hash,'sending',Date.now()).run();
    if(!claim.meta.changes){
      const existing=await db.prepare('SELECT state FROM rss5_jobs WHERE film=? OR hash=?').bind(d.filmKey,r.hash).first();
      if(existing?.state==='accepted') stats.previous++; else stats.failed++;
      continue;
    }
    try {
      const current=await loadDraft(env,d.jobId);
      if(current?.filmKey!==d.filmKey||!match(current).includes(r)) throw Error('changed');
      const m=draftDataSnapshot(current),fields=rssFields6(current);
      if(!m.stars?.length)m.stars=fields.stars;
      if(!current.meta?.title)m.title=fields.name;
      const magnet='magnet:?xt=urn:btih:'+r.hash+'&dn='+encodeURIComponent(r.title)+'&tr=udp%3A%2F%2Ftracker.torrent.eu.org%3A451%2Fannounce&tr=udp%3A%2F%2Ftracker.opentrackr.org%3A1337%2Fannounce';
      const payload={nb_url:d.nbUrl,film_key:d.filmKey,magnet,direct_url:'',user_id:String(uid),title:m.title||d.title||'',filename:filmFilename(m.stars,m.title||d.title||'',d.meta?.underCoverLine||''),metadata:current.meta||{stars:fields.stars,title:fields.name,series:fields.site,date:parseDate(r.title.split(' ').slice(1,4).join(' '))}};
      const init={method:'POST',redirect:'manual',headers:{'content-type':'application/json','x-auto-key':env.AUTO_KEY},body:JSON.stringify(payload)};
      const res=env.DOWNLOADER?await env.DOWNLOADER.fetch('https://internal/internal/intake',init):await fetch((env.DOWNLOADER_URL||'https://tg-dl-bot.r-danger7.workers.dev')+'/internal/intake',init);
      const ack=await res.json();
      if(!res.ok||!ack.ok||!ack.job_id){stats.intakeStatus=res.status;throw Error('intake');}
      await db.prepare('UPDATE rss5_jobs SET state=? WHERE film=?').bind('accepted',d.filmKey).run();
      stats.accepted++;
    } catch(e) {stats.issue=e.name;stats.failed++;await db.prepare('UPDATE rss5_jobs SET state=? WHERE film=?').bind('review',d.filmKey).run();}
  }
  return Response.json(stats);
}


// Operations • data stays in the existing post database.
const opNorm=x=>String(x||'').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu,'');
async function opGet(env,k,f=null){const raw=await storageFor(env).get('ops:'+k);return raw?JSON.parse(raw):f}
const opSet=(env,k,v,sec)=>storageFor(env).put('ops:'+k,JSON.stringify(v),sec?{expirationTtl:sec}:{});
const opBack=()=>[btn('🎛 اتاق فرمان','ops:home'),btn('🏠 پنل','panel')];
const opAt=t=>t?tehranTime(t):'ثبت نشده';
async function opHash(s){const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(s));return [...new Uint8Array(bytes)].slice(0,16).map(n=>n.toString(16).padStart(2,'0')).join('')}
async function opIds(d){
 const ids=(d.downloads||[]).map(x=>x.fileUrl||x.url).filter(Boolean);
 if(d.title&&(d.series||d.studio))ids.push('title:'+opNorm(d.series||d.studio)+':'+opNorm(d.title)+':'+(d.stars||[]).map(opNorm).sort().join(','));
 return Promise.all([...new Set(ids)].map(x=>opHash(x)));
}
async function opCheck(env,d){
 for(const k of await opIds(d)){const prev=await opGet(env,'sent:'+k);if(prev)return 'این فایل یا عنوان با همین بازیگرها قبلاً در پست '+prev+' منتشر شده.'}
 const file=(d.downloads||[])[0]?.fileUrl||(d.downloads||[])[0]?.url;
 if(file&&env.POSTBOT_DB){const row=await env.POSTBOT_DB.prepare("SELECT json_extract(value,'$.id') AS id FROM kv_store WHERE key GLOB 'bk:post:*' AND EXISTS (SELECT 1 FROM json_tree(kv_store.value,'$.buttons') j WHERE j.key='url' AND j.value=?) LIMIT 1").bind(file).first();if(row)return 'این فایل در آرشیو پست '+row.id+' وجود دارد.'}
 return '';
}
async function opRecord(env,d,msg){
 const id=msg.message_id;
 await Promise.all([...(await opIds(d)).map(k=>opSet(env,'sent:'+k,id)),opSet(env,'pub:'+id,{id,day:tehranDayKey(Date.now()),title:d.title,studio:d.studio,stars:d.stars})]);
}
async function opLimit(env,t,others){
 const cap=await opGet(env,'cap',0);if(!cap)return t;
 const used={};for(const ts of others.filter(Boolean)){let k=tehranDayKey(ts);used[k]=(used[k]||0)+1}
 const day=tehranDayKey(Date.now());
 if(env.POSTBOT_DB)used[day]=(used[day]||0)+Number((await env.POSTBOT_DB.prepare("SELECT count(*) n FROM kv_store WHERE key GLOB 'ops:pub:*' AND json_extract(value,'$.day')=?").bind(day).first()).n);
 while((used[tehranDayKey(t)]||0)>=cap)t+=86400000;
 return t;
}
async function opArchive(env,q='',limit=10,offset=0){
 if(!env.POSTBOT_DB)return [];
 const sql="SELECT value FROM kv_store WHERE key GLOB 'bk:post:*' AND instr(lower(COALESCE(json_extract(value,'$.caption'),'')||' '||COALESCE(json_extract(value,'$.text'),'')),lower(?))>0 ORDER BY CAST(substr(key,9) AS INTEGER) DESC LIMIT ? OFFSET ?";
 return (await env.POSTBOT_DB.prepare(sql).bind(q,limit,offset).all()).results.map(x=>JSON.parse(x.value));
}
const opLabel=p=>String(p.caption||p.text||'').split('\n').filter(Boolean).join(' ').slice(0,100);
async function opSearch(env,chat,q,page=0){
 const ds=(await listQueueDrafts(env)).filter(d=>{const x=draftDataSnapshot(d);return opNorm([x.title,x.studio,x.series,...(x.stars||[])].join(' ')).includes(opNorm(q))});
 const rows=ds.slice(page*8,page*8+8).map(d=>[btn('🗓 '+magnetItemLabel(d).slice(0,52),'queue_open:'+d.jobId)]);
 const posts=await opArchive(env,q,9,page*8);
 for(const p of posts.slice(0,8))rows.push([btn('#'+p.id+' '+opLabel(p).slice(0,46),'ops:post:'+p.id)]);
 if(posts.length>8||ds.length>(page+1)*8)rows.push([btn('بعدی','ops:next:'+(page+1))]);
 return send(env,chat,rows.length?'🔍 '+escapeHtml(q):'موردی پیدا نشد.',{inline_keyboard:[...rows,opBack()]});
}
async function opInput(env,user,chat,text){
 const k='input:'+user,p=await opGet(env,k);if(!p)return false;
 const clear=()=>storageFor(env).delete('ops:'+k);
 const say=async t=>{await send(env,chat,t,{inline_keyboard:[opBack()]});return true};
 if(!text){await clear();return false;}
 if(p==='find'){await clear();const q=text.slice(0,100);await opSet(env,'query:'+user,q,900);await opSearch(env,chat,q);return true}
 if(String(user)!==admins(env)[0])return false;
 const num=text.replace(/[۰-۹]/g,c=>String('۰۱۲۳۴۵۶۷۸۹'.indexOf(c)));
 if(p==='cap'){
 if(!/^\d{1,3}$/.test(num))return say('یک عدد بین صفر و ۹۹۹ بفرست.');
 await opSet(env,'cap',+num);await clear();await rescheduleQueue(env);return say(+num?'سقف روزانه زمان‌بندی '+num:'سقف روزانه برداشته شد.')}
 if(p==='sandbox'){
 if(!/^-100\d{6,16}$/.test(num))return say('آیدی عددی کانال خصوصی رو بفرست.');
 const [target,main]=await Promise.all([num,env.CHANNEL_ID].map(chat_id=>tg(env,'getChat',{chat_id}).catch(()=>null)));
 if(!main||!target||target.type!=='channel'||target.username||target.active_usernames?.length||target.id===main.id)return say('کانال خصوصی جداگانه رو بررسی کن. ربات باید اونجا ادمین باشه.');
 await clear();await opSet(env,'sandbox',num);return say('مقصد آزمایش ثبت شد • '+escapeHtml(target.title))}
 if(p.id){
 const post=await opPost(env,p.id),b=post?.buttons?.flat()[p.i];
 if(!b||b.url!==p.old)return say('پست تغییر کرده. دوباره بازش کن.');
 let u;try{u=new URL(text)}catch{return say('آدرس معتبر HTTPS بفرست.')}
 if(u.protocol!=='https:'||u.username||u.password||text.length>1500)return say('آدرس معتبر HTTPS بفرست.');
 b.url=u.href;
 await tg(env,'editMessageReplyMarkup',{chat_id:env.CHANNEL_ID,message_id:p.id,reply_markup:{inline_keyboard:post.buttons}});
 await storeSnapshot(env,post,false);await storageFor(env).delete('ops:broken:'+p.id);await clear();return say('لینک همان دکمه در کانال و بکاپ به‌روز شد.')}
 return false;
}
const opPost=async(env,id)=>JSON.parse(await storageFor(env).get('bk:post:'+id)||'null');

async function opProbe(link){
 let u;try{u=new URL(link)}catch{return '❌'}
 if(u.protocol!=='https:')return '⚠️';
 if(u.hostname==='t.me')return u.searchParams.has('start')?'🤖':'🔗';
 if(!['dl.janfadaxxx.fun','janfadaxxx.r-danger7.workers.dev','tg-dl-bot.r-danger7.workers.dev'].includes(u.host)||u.username||u.password)return '❔';
 try{const r=await fetch(u,{method:'HEAD',redirect:'manual',signal:AbortSignal.timeout(4500)});return [404,410].includes(r.status)?'❌':r.ok?'✅':'❔'}catch{return '❔'}
}
async function opAudit(env){
 const offset=await opGet(env,'offset',0),posts=await opArchive(env,'',5,offset);
 for(const p of posts){const urls=(p.buttons||[]).flat().slice(0,6);const checks=await Promise.all(urls.map(b=>opProbe(b.url)));
 if(checks.includes('❌')&&!(await opGet(env,'broken:'+p.id))){await send(env,admins(env)[0],'⚠️ لینک خراب در پست '+p.id,{inline_keyboard:[[btn('بررسی و تعمیر','ops:post:'+p.id)]]});await opSet(env,'broken:'+p.id,1,86400)}}
 await opSet(env,'offset',posts.length===5?offset+5:0);
}
async function opScreen(env,origin,cq,ui,ctx){
 const user=cq.from.id,chat=cq.message?.chat?.id,owner=admins(env)[0]===String(user);
 if(user!==chat||cq.message.chat.type!=='private')return;
 const [,act,arg,idx]=cq.data.split(':'),id=Number(arg),store=storageFor(env);
 const say=(text,rows=[])=>send(env,chat,text,{inline_keyboard:[...rows,opBack()]});
 const prompt=async(p,t)=>{await opSet(env,'input:'+user,p,300);return say(t)};
 if(act==='home'||act==='find')await store.delete('ops:input:'+user);
 if(act==='find')return prompt('find','عنوان، بازیگر یا نام شرکت رو تا پنج دقیقه بفرست.');
 if(act==='next')return opSearch(env,chat,await opGet(env,'query:'+user,''),id);
 if(act==='cap'&&owner)return prompt('cap','سقف پست زمان‌بندی‌شده در روز تهران؟ صفر یعنی نامحدود. صف تأییدشده بازچینی می‌شه.');
 if(act==='sandbox'&&owner)return prompt('sandbox','آیدی عددی کانال خصوصی آزمایش رو بفرست. ارسال آزمایش فقط با دکمهٔ خودت انجام می‌شه.');
 if(act==='test'){
 const s=await loadSession(env,user);if(!s?.data)return say('اول پیش‌نمایش یک فیلم رو باز کن.');
 const d=s.data,dr=s.draftJobId?await loadDraft(env,s.draftJobId):null;
 const photo=selectedCoverPhoto(d,dr,s)||originalCoverPhoto(d);
 const target=await opGet(env,'sandbox');if(!target)return say('کانال آزمایش هنوز تنظیم نشده.',owner?[[btn('تنظیم کانال','ops:sandbox')]]:[]);
 const [a,b]=await Promise.all([target,env.CHANNEL_ID].map(chat_id=>tg(env,'getChat',{chat_id}).catch(()=>null)));
 if(!a||!b||a.type!=='channel'||a.id===b.id||a.username||a.active_usernames?.length)return say('ارسال آزمایشی متوقف شد. مقصد خصوصی جداگانه رو بررسی کن.');
 if(watermarkOn(d)&&photo&&!watermarkReady(d,dr,s))return say('واترمارک هنوز آماده نیست.');
 const common={chat_id:target,parse_mode:'HTML',disable_notification:true,reply_markup:channelButtons(d)};
 const msg=photo?await tg(env,'sendPhoto',{...common,photo,caption:buildCaption(d),has_spoiler:!!d.spoiler}):await tg(env,'sendMessage',{...common,text:buildCaption(d)});
 return say('🧪 آزمایش ارسال شد • '+msg.message_id);
 }
 if(act==='post'||act==='fix'){
 const p=await opPost(env,id);if(!p)return say('این پست در بکاپ نیست.');const buttons=(p.buttons||[]).flat();
 if(act==='fix'&&owner&&buttons[+idx])return prompt({id,i:+idx,old:buttons[+idx].url},'لینک HTTPS جایگزین برای '+escapeHtml(buttons[+idx].text)+' در پست '+id+' رو بفرست. با ارسال، همین دکمه در کانال ویرایش می‌شه.');
 const status=await Promise.all(buttons.slice(0,12).map(b=>opProbe(b.url)));
 const rows=status.map((v,i)=>[owner?btn(v+' '+buttons[i].text.slice(0,42)+' • تعویض','ops:fix:'+id+':'+i):{text:v+' '+buttons[i].text,url:buttons[i].url}]);
 const target=mainChatId(env);if(/^(-100\d+|@\w+)$/.test(target))rows.unshift([{text:'باز کردن پست',url:'https://t.me/'+target.replace(/^-100/,'c/').replace(/^@/,'')+'/'+id}]);
 return say('#'+id+' • '+escapeHtml(opLabel(p))+'\n🤖 لینک ربات • ❔ نامشخص • ❌ خراب • ✅ پاسخ موفق',rows);
 }
 if(act==='stats'){
 const posts=await opArchive(env,'',50),list=await Promise.all(posts.map(async p=>({id:p.id,name:opLabel(p),count:await opGet(env,'react:'+p.id),views:p.views})));
 return say('📊 آخرین '+posts.length+' پست، مرتب‌شده بر اساس واکنش‌ها\nخط تیره یعنی آماری دریافت نشده.' ,list.sort((a,b)=>(b.count??-1)-(a.count??-1)).slice(0,10).map(p=>[btn('❤️ '+(p.count??'—')+' 👁 '+(p.views??'—')+' • '+p.name.slice(0,32),'ops:post:'+p.id)]))}
 if(act==='links'){const posts=await opArchive(env,'',10);return say('🔗 برای بررسی دکمه‌ها روی پست بزن. برای قدیمی‌ترها از جست‌وجو استفاده کن.',posts.map(p=>[btn('#'+p.id+' '+opLabel(p).slice(0,50),'ops:post:'+p.id)]))}
 if(act==='health'){
 const results=await Promise.all([tg(env,'getMe',{}).then(x=>x.is_bot).catch(()=>false),env.DOWNLOADER&&env.AUTO_KEY?env.DOWNLOADER.fetch('https://internal/internal/health',{headers:{'x-auto-key':env.AUTO_KEY}}).then(r=>r.ok).catch(()=>false):null,env.GH_TOKEN&&env.GH_REPO?fetch(GH_API+'/repos/'+env.GH_REPO+'/actions/runs?per_page=1',{headers:{Authorization:'Bearer '+env.GH_TOKEN,'User-Agent':'janfada-post-bot'}}).then(async r=>{if(!r.ok)return null;const run=(await r.json()).workflow_runs?.[0];return run?.conclusion||run?.status||null}).catch(()=>null):null]);
 const mark=x=>x==null?'نامشخص':x===true?'✅':x===false?'⚠️':escapeHtml(x);
 return say('کلودفلر و پایگاه داده ✅\nتلگرام '+mark(results[0])+'\nدانلودر '+mark(results[1])+'\nآخرین اجرای مخزن '+mark(results[2])+'\nآخرین RSS '+opAt((await opGet(env,'rss'))?.time))}
 ctx.waitUntil(ensureWebhook(env,origin));
 const [ds,{state},daily,rss,cap,settings]=await Promise.all([listQueueDrafts(env),loadBrain(env),loadDaily(env),opGet(env,'rss'),opGet(env,'cap',0),loadQueueSettings(env)]);
 const normal=ds.filter(d=>!isWaitingMagnet(d)),c=queueCounts(normal);
 const report=['🎛 <b>اتاق فرمان جانفدا</b>','🧲 مگنت '+(ds.length-normal.length)+' • منتظر تأیید '+c.approval,'🗓 زمان‌بندی '+c.scheduled+' • اطلاعات ناقص '+c.waitingInfo+' • خطا '+c.error,'🖼 بدون کاور '+normal.filter(d=>!originalCoverPhoto(draftDataSnapshot(d))).length,'تقویم '+(settings.paused?'متوقف':'فعال')+' • هر '+settings.intervalMin+' دقیقه • سقف '+(cap||'آزاد'),'استعلام '+opAt(state.lastCheckAt),'RSS '+opAt(rss?.time),'بکاپ موفق '+opAt(daily?.lastSuccessAt)];
 const today=tehranDayKey(Date.now());
 const count=env.POSTBOT_DB?await env.POSTBOT_DB.prepare("SELECT count(*) n FROM kv_store WHERE key GLOB 'ops:pub:*' AND json_extract(value,'$.day')=?").bind(today).first():null;
 report.push('انتشار ثبت‌شده امروز '+(count?.n??'—'),'شناسایی در آخرین بررسی '+(state.lastFound??'—'));
 if(state.enabled&&state.lastDispatchAt)report.push('نوبت بعدی از '+opAt(state.lastDispatchAt+BRAIN_CHECK_MS));
 const rows=[[btn('🩺 سلامت','ops:health'),btn('📊 محبوبیت','ops:stats')],[btn('🔗 بررسی لینک','ops:links'),btn('🔍 جست‌وجو','ops:find')],[btn('📆 تقویم','queue_settings'),btn('💾 بکاپ','bk_menu')]];
 if(owner)rows.push([btn('🧪 کانال آزمایش','ops:sandbox'),btn('سقف روزانه','ops:cap')]);
 return showText(env,chat,report.join('\n'),{inline_keyboard:[...rows,[btn('🗓 صف','queue_list'),btn('🏠 پنل','panel')]]},ui);
}

