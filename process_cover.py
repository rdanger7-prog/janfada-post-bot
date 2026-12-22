#!/usr/bin/env python3
"""Janfada post-maker cover processor (GitHub Actions runner).

Downloads the cover via Telegram getFile, overlays the small Janfada
watermark banner in the chosen corner, sends the preview post (photo +
caption + publish buttons, Telegram spoiler when requested) to the admin,
then reports the preview file_id back to the Worker so the publish callback
can re-send it to the channel.

Env: BOT_TOKEN, RUNNER_KEY (secrets). Payload comes from the
repository_dispatch client_payload in GITHUB_EVENT_PATH.
Local test: python3 process_cover.py --input in.jpg --output out.jpg [--wm-pos tl|tr|bl|br]

Phase 2: payload may carry cover_url (NaughtyBlog first image) instead of
cover_file_id (Carter's own photo), plus reply_markup (editable-preview
keyboard). Source dimensions are preserved (no Full HD upscale); only the
tiny watermark (default top-left) is composited, JPEG q96 4:4:4.
mode=store_only silently stores the watermarked photo file_id on the
draft via the Worker and deletes the temporary admin-chat photo.
"""
import argparse
import base64
import io
import json
import os
import re
import sys
import time
import traceback
from pathlib import Path

import requests

try:
    from PIL import Image, ImageFilter
except ImportError:  # nb_extract path needs no Pillow
    Image = ImageFilter = None

ROOT = Path(__file__).resolve().parent
JPEG_QUALITY = 96
JPEG_SUBSAMPLING = 0  # 4:4:4, no chroma smearing on the small watermark text
WM_WIDTH_RATIO = 0.17   # tiny/minimal watermark (~half the old 0.34), still readable
WM_MIN_WIDTH = 56
WM_MARGIN_RATIO = 0.02
WM_POSITIONS = ("tl", "tr", "bl", "br")  # default top-left


def load_watermark():
    """Approved Janfada banner (girl + jan[fada] + @Janfadaxxx), transparent corners.
    Stored base64 in the repo because the push path is UTF-8 only."""
    b64 = (ROOT / "assets" / "watermark-janfada.b64").read_text().strip()
    return Image.open(io.BytesIO(base64.b64decode(b64))).convert("RGBA")


def save_jpeg(img, buf) -> None:
    img.save(buf, "JPEG", quality=JPEG_QUALITY, subsampling=JPEG_SUBSAMPLING,
             optimize=True, progressive=True)


def process_cover(img, watermark, wm_pos: str = "tl"):
    """Watermark only (censoring is Telegram has_spoiler, not pixel blur).

    Native dimensions are preserved exactly: no upscale/downscale, only
    the small watermark is composited in the chosen corner."""
    img = img.convert("RGB")
    if wm_pos not in WM_POSITIONS:
        wm_pos = "tl"
    wm_w = min(img.width, max(WM_MIN_WIDTH, int(img.width * WM_WIDTH_RATIO)))
    wm_h = int(watermark.height * wm_w / watermark.width)
    wm = watermark.resize((wm_w, wm_h), Image.LANCZOS)
    # Gentle sharpen of the downscaled banner (alpha preserved) so the
    # jan[fada] / @Janfadaxxx text survives Telegram photo recompression.
    r, g, b, a = wm.split()
    rgb = Image.merge("RGB", (r, g, b)).filter(
        ImageFilter.UnsharpMask(radius=2, percent=90, threshold=2))
    wm = rgb.convert("RGBA")
    wm.putalpha(a)
    margin = int(img.width * WM_MARGIN_RATIO)
    x = margin if wm_pos in ("tl", "bl") else img.width - wm_w - margin
    y = margin if wm_pos in ("tl", "tr") else img.height - wm_h - margin
    base = img.convert("RGBA")
    base.alpha_composite(wm, (x, y))
    return base.convert("RGB")


def post_cover(url, **kwargs):
    # Both callers supply immutable JPEG bytes so every upload starts at byte zero.
    for attempt in range(6):
        delay = 2 ** (attempt + 1)
        try:
            response = requests.post(url, timeout=(10, 60), **kwargs)
        except requests.exceptions.SSLError:
            raise RuntimeError("Telegram sendPhoto: TLS error") from None
        except (requests.ConnectionError, requests.ConnectTimeout) as exc:
            reason = type(exc).__name__
            if attempt == 5:
                raise RuntimeError(f"Telegram sendPhoto: {reason} after 6 attempts") from None
        else:
            status = response.status_code
            if attempt == 5 or status not in (429, 500, 502, 503, 504):
                return response
            reason = f"HTTP {status}"
            if status == 429:
                try:
                    delay = max(delay, int(response.json()["parameters"]["retry_after"]))
                except (KeyError, TypeError, ValueError):
                    pass
                if delay > 120:
                    return response
        print(f"Telegram sendPhoto: {reason}, retry {attempt + 1}/5 in {delay}s")
        time.sleep(delay)


def tg_api(token: str, method: str, **kwargs):
    url = f"https://api.telegram.org/bot{token}/{method}"
    if method == "sendPhoto":
        r = post_cover(url, **kwargs)
    else:
        r = requests.post(url, timeout=60, **kwargs)
    j = r.json()
    if not j.get("ok"):
        raise RuntimeError(f"Telegram {method}: {j.get('description', r.status_code)}")
    return j["result"]


def preview_keyboard():
    return {"inline_keyboard": [
        [{"text": "📢 انتشار در کانال", "callback_data": "publish", "style": "success"}],
        [{"text": "✏️ ساخت از اول", "callback_data": "restart", "style": "primary"},
         {"text": "❌ لغو", "callback_data": "cancel", "style": "danger"}],
    ]}


def choose_reply_markup(payload):
    """Worker-supplied keyboard (Phase 2 edit preview) wins; manual flow
    keeps the classic publish keyboard."""
    kb = payload.get("reply_markup")
    if isinstance(kb, dict) and isinstance(kb.get("inline_keyboard"), list) \
            and kb["inline_keyboard"]:
        return kb
    return preview_keyboard()


BROWSER_HEADERS = {
    "User-Agent": ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
                   "AppleWebKit/537.36 (KHTML, like Gecko) "
                   "Chrome/124.0 Safari/537.36"),
    "Accept": "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9",
    "Referer": "https://www.naughtyblog.st/",
}


# ---------------------------------------------------------------- Pixhost
# Reza 2026-12-23: the NaughtyBlog article cover is a Pixhost
# thumbnail linked to a Pixhost show page (18+ age gate, then the
# full-size poster, usually .webp). Fetch the full image there and
# convert WebP->JPG (Telegram sends .webp as a sticker). The gate is
# a client-side age-confirmation dialog: the server returns the full
# page (incl. the direct image URL) without any cookie/form step, so
# "entering" over HTTP is just reading the page Reza, an adult, told
# the bot to open. A real captcha/challenge is NOT bypassed: it
# raises and the caller falls back to the previous thumbnail cover.
class PixhostError(RuntimeError):
    def __init__(self, stage, msg):
        super().__init__(f"{stage}: {msg}")
        self.stage = stage


def pixhost_show_url(url):
    m = re.match(r"https?://(?:[a-z0-9-]+\.)?pixhost\.(?:cc|to)/(?:show|thumbs)/(\d+)/([^/?#]+)",
                 str(url or ""))
    return f"https://pixhost.cc/show/{m.group(1)}/{m.group(2)}" if m else ""


def parse_pixhost_full_url(html):
    """Direct full-image URL from a Pixhost show page (never a thumb)."""
    t = html or ""
    for pat in (r'"contentUrl"\s*:\s*"(https://[^"]+)"',
                r'<img[^>]+src=["\x27](https://img\d*\.pixhost\.(?:cc|to)/images/[^"\x27]+)["\x27]',
                r'(https://img\d*\.pixhost\.(?:cc|to)/images/[^"\x27\s\]]+)'):
        for m in re.finditer(pat, t):
            url = m.group(1).replace("\\/", "/")
            if "/thumbs/" not in url:
                return url
    return ""


def convert_to_jpeg_bytes(img):
    """Any format (WebP/PNG/palette/alpha) -> high-quality JPG bytes,
    dimensions preserved, no upscale."""
    if img.mode in ("RGBA", "LA", "P"):
        rgba = img.convert("RGBA")
        bg = Image.new("RGB", rgba.size, (255, 255, 255))
        bg.paste(rgba, mask=rgba.split()[-1])
        img = bg
    else:
        img = img.convert("RGB")
    buf = io.BytesIO()
    save_jpeg(img, buf)
    return buf.getvalue()


def fetch_pixhost_cover(show_url, get=None):
    """(image, diag) for the full Pixhost poster. Raises PixhostError
    with the failing stage; caller falls back to the old cover."""
    get = get or (lambda u, **kw: requests.get(u, **kw))
    headers = dict(BROWSER_HEADERS)
    headers["Accept"] = "text/html,application/xhtml+xml,*/*;q=0.8"
    try:
        r = get(show_url, headers=headers, timeout=30)
    except Exception as e:
        raise PixhostError("fetch", f"{type(e).__name__} {str(e)[:80]}")
    if r.status_code != 200:
        raise PixhostError("fetch", f"HTTP {r.status_code}")
    html = r.text or ""
    head = html[:4000].lower()
    if any(k in head for k in ("just a moment", "cf-challenge",
                               "challenge-platform", "verify you are human")):
        raise PixhostError("captcha", "چالش/کپچا روی صفحه Pixhost")
    gate = "age-gate" in html or "I am 18+" in html
    full_url = parse_pixhost_full_url(html)
    if not full_url:
        raise PixhostError("parse", "لینک عکس کامل در صفحه Pixhost پیدا نشد")
    try:
        ir = get(full_url, headers=BROWSER_HEADERS, timeout=60)
    except Exception as e:
        raise PixhostError("download", f"{type(e).__name__} {str(e)[:80]}")
    if ir.status_code != 200:
        raise PixhostError("download", f"HTTP {ir.status_code}")
    try:
        img = Image.open(io.BytesIO(ir.content))
        img.load()
    except Exception as e:
        raise PixhostError("decode", f"{type(e).__name__} {str(e)[:80]}")
    if img.width < 400 or img.height < 200 or len(ir.content) < 5000:
        raise PixhostError(
            "validate",
            f"ابعاد مشکوک {img.width}x{img.height}، {len(ir.content)} بایت")
    # Verify the WebP->JPG conversion round-trips before trusting it.
    try:
        jpg = convert_to_jpeg_bytes(img)
        check = Image.open(io.BytesIO(jpg))
        check.load()
        assert check.format == "JPEG" and check.size == img.size
    except Exception as e:
        raise PixhostError("convert", f"{type(e).__name__} {str(e)[:80]}")
    diag = (f"Pixhost: کاور کامل {img.width}x{img.height} "
            f"({img.format or '?'}) گرفته و JPG شد"
            + ("؛ گیت +۱۸ رد شد" if gate else ""))
    return img, diag


def download_cover_url(payload):
    """Download exactly the supplied NaughtyBlog cover URL (source
    dimensions preserved; no upgraded-variant hunt), then the Worker
    /runner/fetch binary proxy for the same URL if the CDN blocks the
    runner IP. Returns (image, source_size_str)."""
    url = payload["cover_url"]
    errors = []
    show_url = (pixhost_show_url(payload.get("cover_pixhost_url") or "")
                or pixhost_show_url(url))
    pixhost_diag = ""
    if show_url:
        try:
            img, diag = fetch_pixhost_cover(show_url)
            return img, f"{img.width}x{img.height}", diag
        except PixhostError as e:
            pixhost_diag = (f"Pixhost ناموفق ({e.stage})؛ "
                            f"کاور قبلی استفاده شد: {e}")
            print("pixhost fallback:", pixhost_diag.encode(
                "ascii", "backslashreplace").decode())
        except Exception as e:  # never let Pixhost break the cover
            pixhost_diag = (f"Pixhost ناموفق (unknown)؛ کاور قبلی "
                            f"استفاده شد: {type(e).__name__} {str(e)[:80]}")
    try:
        r = requests.get(url, headers=BROWSER_HEADERS, timeout=60)
        r.raise_for_status()
        img = Image.open(io.BytesIO(r.content))
        img.load()
        if img.width >= 50 and img.height >= 50:
            return img, f"{img.width}x{img.height}", pixhost_diag
        errors.append(f"tiny {img.size}")
    except Exception as e:
        errors.append(f"{type(e).__name__} {str(e)[:100]}")
    try:
        import cover_maker as cm
        cm.WORKER_BASE = payload.get("base") or ""
        img = cm.worker_fetch_image(url)
        if img is not None:
            img.load()
            if img.width >= 50 and img.height >= 50:
                return img, f"{img.width}x{img.height}", pixhost_diag
            errors.append(f"proxy tiny {img.size}")
    except Exception as e:
        errors.append(f"proxy {type(e).__name__} {str(e)[:100]}")
    raise RuntimeError("کاور از لینک ناتی‌بلاگ دانلود نشد: "
                       + " | ".join(errors[:3]))

def load_cover(payload, token):
    """(image, source_size, cover_diag) from photo file_id or cover_url."""
    if payload.get("cover_file_id"):
        info = tg_api(token, "getFile", data={"file_id": payload["cover_file_id"]})
        url = f"https://api.telegram.org/file/bot{token}/{info['file_path']}"
        raw = requests.get(url, timeout=120)
        raw.raise_for_status()
        img = Image.open(io.BytesIO(raw.content))
        img.load()
        return img, f"{img.width}x{img.height}", ""
    if payload.get("cover_url"):
        return download_cover_url(payload)
    raise RuntimeError("نه cover_file_id هست نه cover_url")


def run_job(payload: dict) -> None:
    token = os.environ["BOT_TOKEN"]
    chat_id = payload["chat_id"]
    # wm_pos may carry the spoiler flag as "tl:1" (payload property cap:
    # cover_job replaced the old separate spoiler field). Old payloads
    # with a separate spoiler field keep working.
    wm_raw = str(payload.get("wm_pos") or "tl")
    wm_pos, _, wm_spoiler = wm_raw.partition(":")
    spoiler = payload.get("spoiler") == "1" or wm_spoiler == "1"
    try:
        cover, source_size, cover_diag = load_cover(payload, token)
        print(f"cover source {source_size} -> native size + watermark")
        out = process_cover(cover, watermark=load_watermark(), wm_pos=wm_pos or "tl")
        buf = io.BytesIO()
        save_jpeg(out, buf)
        buf.seek(0)
        if payload.get("mode") == "store_only":
            msg = tg_api(
                token, "sendPhoto",
                data={"chat_id": chat_id, "disable_notification": "true"},
                files={"photo": ("cover.jpg", buf.getvalue(), "image/jpeg")},
            )
            file_id = msg["photo"][-1]["file_id"]
            try:
                r = requests.post(
                    payload["base"].rstrip("/") + "/runner/done",
                    json={"kind": "cover", "user_id": payload["user_id"],
                          "chat_id": chat_id,
                          "cover_job": payload.get("cover_job") or "",
                          "file_id": file_id, "message_id": msg["message_id"],
                          "temp_message_id": msg["message_id"],
                          "source_size": source_size, "cover_diag": cover_diag},
                    headers={"X-Runner-Key": os.environ.get("RUNNER_KEY", "")},
                    timeout=30,
                )
                print(f"worker /runner/done HTTP {r.status_code}")
                if r.status_code != 200:
                    raise RuntimeError(f"worker /runner/done HTTP {r.status_code}")
            finally:
                try:
                    tg_api(token, "deleteMessage", data={
                        "chat_id": chat_id, "message_id": msg["message_id"]})
                except Exception as de:
                    print(f"temporary cover delete failed: {de}")
            print("watermarked cover stored on draft OK")
            return
        # Preview header only if it cannot push the caption past Telegram's 1024 cap.
        visible = len(re.sub(r"<[^>]+>", "", payload["caption"]))
        caption = ("👀 <b>پیش‌نمایش پست</b>\n\n" + payload["caption"]) if visible <= 990 else payload["caption"]
        photo_data = {
            "chat_id": chat_id,
            "caption": caption,
            "parse_mode": "HTML",
            # NO publish buttons yet: they are added only AFTER the Worker
            # has stored the preview file_id (see below), so «انتشار» can
            # never be pressed before the Worker knows the photo.
        }
        if spoiler:
            photo_data["has_spoiler"] = "true"  # tap-to-reveal censor, like Hot Kompani
        msg = tg_api(
            token, "sendPhoto",
            data=photo_data,
            files={"photo": ("cover.jpg", buf.getvalue(), "image/jpeg")},
        )
        file_id = msg["photo"][-1]["file_id"]
        # Report back to the Worker FIRST, then attach the publish buttons.
        # Even if this callback fails, publish still works: the Worker takes
        # the photo file_id straight from the preview message Carter clicks.
        try:
            r = requests.post(
                payload["base"].rstrip("/") + "/runner/done",
                json={"kind": "cover", "user_id": payload["user_id"],
                      "chat_id": chat_id,
                      "cover_job": payload.get("cover_job") or "",
                      "file_id": file_id, "message_id": msg["message_id"],
                      "source_size": source_size, "cover_diag": cover_diag},
                headers={"X-Runner-Key": os.environ.get("RUNNER_KEY", "")},
                timeout=30,
            )
            print(f"worker /runner/done HTTP {r.status_code}")
        except Exception as e:
            print(f"worker /runner/done failed (publish still OK via preview message): {e}")
        tg_api(token, "editMessageReplyMarkup", data={
            "chat_id": chat_id,
            "message_id": msg["message_id"],
            "reply_markup": json.dumps(choose_reply_markup(payload)),
        })
        print("preview sent + buttons attached OK")
    except Exception as e:  # diagnostic to admin, never fake success
        traceback.print_exc()
        cover_job = str(payload.get("cover_job") or "")
        draft_id = cover_job.rpartition(".")[0]
        reported = False
        if cover_job and payload.get("base"):
            try:
                r = requests.post(
                    payload["base"].rstrip("/") + "/runner/done",
                    json={"kind": "cover_failed", "user_id": payload["user_id"],
                          "chat_id": chat_id, "cover_job": cover_job,
                          "error": str(e)[:500]},
                    headers={"X-Runner-Key": os.environ.get("RUNNER_KEY", "")},
                    timeout=30,
                )
                reported = r.status_code == 200
                print(f"worker cover_failed HTTP {r.status_code}")
            except Exception as re_:
                print(f"worker cover_failed report failed: {re_}")
        if not reported:
            try:
                if draft_id and draft_id != "manual":
                    kb = {"inline_keyboard": [
                        [{"text": "💧 خاموش کردن واترمارک و ادامه",
                          "callback_data": f"wm_off_draft:{draft_id}", "style": "success"}],
                        [{"text": "🔁 تلاش دوباره واترمارک",
                          "callback_data": f"wm_retry_draft:{draft_id}", "style": "primary"}],
                        [{"text": "🖼 تعویض کاور",
                          "callback_data": f"cover_replace:{draft_id}"},
                         {"text": "🗓 صف انتشار", "callback_data": "queue_list"}],
                    ]}
                else:
                    kb = {"inline_keyboard": [
                        [{"text": "💧 خاموش کردن واترمارک و ادامه",
                          "callback_data": "wm_off_continue", "style": "success"}],
                        [{"text": "🔁 تلاش دوباره واترمارک",
                          "callback_data": "wm_retry", "style": "primary"}],
                        [{"text": "❌ لغو", "callback_data": "cancel", "style": "danger"}],
                    ]}
                tg_api(token, "sendMessage", data={
                    "chat_id": chat_id,
                    "text": "❌ پردازش واترمارک کاور ناموفق بود.\n🔍 خطا: <code>"
                            + str(e).replace("&", "&amp;").replace("<", "&lt;")[:300] + "</code>",
                    "parse_mode": "HTML",
                    "reply_markup": json.dumps(kb),
                })
            except Exception:
                traceback.print_exc()
        sys.exit(1)



# ---------------------------------------------------------------- nb_extract
# Phase 2 live fix 2026-12-19: NaughtyBlog 403s the Worker edge (CF
# challenge) and r.jina.ai 429s the Workers egress IP, while jina from
# a normal IP returns the full markdown. The runner therefore fetches
# the page itself: curl_cffi direct first, then r.jina.ai direct from
# the runner IP. Raw text goes back to the Worker, which owns parsing.
NB_BROWSER_HEADERS = {
    "User-Agent": ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
                   "AppleWebKit/537.36 (KHTML, like Gecko) "
                   "Chrome/124.0 Safari/537.36"),
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9",
    "Referer": "https://www.google.com/",
}


def nb_marker_counts(text):
    t = text or ""
    return {m: len(re.findall(m + r"\s*:", t, re.I))
            for m in ("Site", "Cast", "Released")}


def nb_marker_count(text):
    return sum(1 for v in nb_marker_counts(text).values() if v)


def nb_page_title(text):
    t = text or ""
    m = re.search(r"^Title:\s*(.+)$", t, re.M)
    if not m:
        m = re.search(r"<title[^>]*>([^<]+)</title>", t, re.I)
    if not m:
        m = re.search(r"^#\s+(.+)$", t, re.M)
    return re.sub(r"\s+", " ", m.group(1)).strip()[:80] if m else ""


def nb_diag_line(label, status, text):
    counts = nb_marker_counts(text)
    markers = sum(1 for v in counts.values() if v)
    title = nb_page_title(text)
    return (f"رانر {label} → {status}، نشانگر {markers} "
            f"(Site {counts['Site']}، Cast {counts['Cast']}، "
            f"Released {counts['Released']})، حجم {len(text or '') // 1024}KB"
            + (f"، عنوان «{title}»" if title else "، بدون عنوان"))


def nb_path(url):
    m = re.match(r"https?://[^/]+(/.*)", url or "")
    return m.group(1) if m else "/"


def nb_variants(url):
    # .me first: it is the only direct variant proven live (MomSwapped
    # 2026-12-19: runner naughtyblog.me -> 200 with markers, while
    # www.st 403d; the next film 403d on both — the CF challenge is
    # per-runner-IP, so every variant gets a fresh-session attempt).
    path = nb_path(url)
    out = []
    for cand in ("https://naughtyblog.me" + path,
                 "https://www.naughtyblog.st" + path,
                 "https://naughtyblog.st" + path,
                 "https://www.naughtyblog.me" + path, url):
        if cand and cand not in out:
            out.append(cand)
    return out


def nb_fetch_routes(url, get, sleep=lambda s: None):
    """Direct variants (fresh session per attempt via `get`), then jina
    variants, then one direct retry round. `get(url, headers, timeout)`
    -> (status, text, final_url). Returns (text, final_url, diag).
    Evidence 2026-12-19: direct .me 200/markers for one film, 403 for
    the next; jina 200 with 0 markers (challenge body) — so a single
    attempt per route is not enough, and diag carries body size/title
    to tell a challenge page from a real unparsed page."""
    diag = []

    def attempt(label, target, headers, timeout):
        try:
            status, text, final = get(target, headers, timeout)
        except Exception as e:
            diag.append(f"رانر {label} → خطا: {type(e).__name__} {str(e)[:80]}")
            return None
        diag.append(nb_diag_line(label, status, text))
        if status == 200 and nb_marker_count(text) >= 2:
            return text, final or target
        return (status,)

    variants = nb_variants(url)
    for variant in variants:
        host = re.match(r"https?://([^/]+)", variant).group(1)
        hit = attempt(host, variant, NB_BROWSER_HEADERS, 12)
        if hit and len(hit) == 2:
            return hit[0], hit[1], diag
    # jina: .me target first, then original with no-cache (a cached
    # challenge body is the likely 200/0-markers shape). Stop on 429.
    jina_targets = [
        ("r.jina.ai (.me)", "https://r.jina.ai/https://naughtyblog.me" + nb_path(url),
         {"Accept": "text/plain", "User-Agent": NB_BROWSER_HEADERS["User-Agent"]}),
        ("r.jina.ai (بدون کش)", "https://r.jina.ai/" + url,
         {"Accept": "text/plain", "User-Agent": NB_BROWSER_HEADERS["User-Agent"],
          "x-no-cache": "true", "x-return-format": "markdown"}),
    ]
    for label, target, headers in jina_targets:
        hit = attempt(label, target, headers, 30)
        if hit and len(hit) == 2:
            return hit[0], url, diag
        if hit and hit[0] == 429:
            break
    # Direct retry round: challenge verdicts vary per session/IP.
    sleep(1)
    for variant in variants[:2]:
        host = re.match(r"https?://([^/]+)", variant).group(1)
        hit = attempt(host + " (تلاش دوم)", variant, NB_BROWSER_HEADERS, 12)
        if hit and len(hit) == 2:
            return hit[0], hit[1], diag
    return "", url, diag


def run_nb_extract(payload):
    url = payload.get("nb_url") or ""
    cffi_requests = None
    try:
        from curl_cffi import requests as cffi_requests
        print("nb_extract engine curl_cffi/chrome124")
    except Exception as e:
        print(f"curl_cffi unavailable, plain requests: {e}")

    def get(u, headers, timeout):
        # Fresh session per attempt: the CF challenge verdict varies
        # per session/IP (one film 200 via .me, the next 403).
        if cffi_requests is not None:
            r = cffi_requests.Session(impersonate="chrome124").get(
                u, headers=headers, timeout=timeout)
        else:
            r = requests.get(u, headers=headers, timeout=timeout)
        return r.status_code, r.text, str(r.url)

    fetch_started = time.time()
    text, final, diag = nb_fetch_routes(url, get, sleep=time.sleep)
    fetch_ms = int((time.time() - fetch_started) * 1000)
    dispatched_at = payload.get("dispatched_at") or 0
    runner_elapsed_ms = (int(time.time() * 1000) - int(dispatched_at)
                         if dispatched_at else 0)
    for line in diag:
        print("nb_extract diag:", line.encode("ascii", "backslashreplace").decode())
    base = (payload.get("base") or "").rstrip("/")
    r = requests.post(
        base + "/runner/done",
        json={"kind": "nb_extract", "job_id": payload.get("job_id"),
              "film_key": payload.get("film_key"), "ok": bool(text),
              "diag": diag, "text": text[:600000], "final_url": final,
              "fetch_ms": fetch_ms, "runner_elapsed_ms": runner_elapsed_ms},
        headers={"X-Runner-Key": os.environ.get("RUNNER_KEY", "")},
        timeout=60,
    )
    print(f"worker /runner/done nb_extract HTTP {r.status_code} ok={bool(text)}")
    if r.status_code != 200:
        sys.exit(1)



# ---------------------------------------------------------------- nb_brain
# Phase 4 brain scan: fetch every enabled company /site/ page in ONE
# runner job and return post entries (slug, title, headline, released).
# Worker owns filtering (sub-series match, VR/UPDATED exclusion, dedupe).
def _strip_tags(s):
    import html as _html
    return re.sub(r"\s+", " ", _html.unescape(re.sub(r"<[^>]+>", " ", s or ""))).strip()


def parse_brain_entries(text):
    """Entries from a company page, HTML or jina markdown."""
    t = text or ""
    out = {}
    # HTML: <a href="https://www.naughtyblog.st/<slug>/">Sub - Stars</a>
    # followed by <strong>Stars - Title</strong> and Released: <date>.
    for m in re.finditer(
            r'<a[^>]+href="https?://(?:www\.)?naughtyblog\.(?:st|me)/([a-z0-9][a-z0-9-]*)/"[^>]*>(.*?)</a>',
            t, re.I | re.S):
        slug, title = m.group(1), _strip_tags(m.group(2))
        if " - " not in title or slug in out:
            continue
        window = t[m.end():m.end() + 3000]
        head = re.search(r"<strong>(.*?)</strong>", window, re.I | re.S)
        rel = re.search(r"Released:\s*([A-Za-z]+ \d{1,2}, \d{4})", window)
        out[slug] = {
            "slug": slug, "title": title,
            "headline": _strip_tags(head.group(1)) if head else "",
            "released": rel.group(1) if rel else "",
        }
    if out:
        return list(out.values())[:40]
    # Jina markdown: ## [Sub - Stars](https://www.naughtyblog.st/<slug>/)
    for m in re.finditer(
            r"\[([^\]]+)\]\(https?://(?:www\.)?naughtyblog\.(?:st|me)/([a-z0-9][a-z0-9-]*)/\)",
            t):
        title, slug = m.group(1).strip(), m.group(2)
        if " - " not in title or slug in out:
            continue
        window = t[m.end():m.end() + 2000]
        head = re.search(r"\*\*(.+?)\*\*", window, re.S)
        rel = re.search(r"Released:\s*([A-Za-z]+ \d{1,2}, \d{4})", window)
        out[slug] = {
            "slug": slug, "title": title,
            "headline": _strip_tags(head.group(1)) if head else "",
            "released": rel.group(1) if rel else "",
        }
    return list(out.values())[:40]


def run_nb_brain(payload):
    pages_in = payload.get("pages") or []
    cffi_requests = None
    try:
        from curl_cffi import requests as cffi_requests
    except Exception as e:
        print(f"curl_cffi unavailable, plain requests: {e}")

    def get(u, headers, timeout):
        if cffi_requests is not None:
            r = cffi_requests.Session(impersonate="chrome124").get(
                u, headers=headers, timeout=timeout)
        else:
            r = requests.get(u, headers=headers, timeout=timeout)
        return r.status_code, r.text, str(r.url)

    pages = []
    for page in pages_in[:40]:
        url = page.get("url") or ""
        entries, diag = [], []
        for variant in nb_variants(url)[:3]:
            try:
                status, text, _final = get(variant, NB_BROWSER_HEADERS, 15)
            except Exception as e:
                diag.append(f"{variant} خطا {type(e).__name__}")
                continue
            entries = parse_brain_entries(text) if status == 200 else []
            diag.append(f"{variant} → {status}، {len(entries)} پست")
            if entries:
                break
        if not entries:
            # Jina fallback from the runner IP (challenge body = 0 entries).
            try:
                status, text, _f = get(
                    "https://r.jina.ai/https://naughtyblog.me" + nb_path(url),
                    {"Accept": "text/plain",
                     "User-Agent": NB_BROWSER_HEADERS["User-Agent"]}, 30)
                entries = parse_brain_entries(text) if status == 200 else []
                diag.append(f"r.jina.ai → {status}، {len(entries)} پست")
            except Exception as e:
                diag.append(f"r.jina.ai خطا {type(e).__name__}")
        print("nb_brain", page.get("company"), diag)
        pages.append({
            "company": page.get("company") or "", "url": url,
            "ok": bool(entries), "entries": entries, "diag": diag,
        })
    base = (payload.get("base") or "").rstrip("/")
    r = requests.post(
        base + "/runner/done",
        json={"kind": "nb_brain", "check_id": payload.get("check_id"),
              "pages": pages},
        headers={"X-Runner-Key": os.environ.get("RUNNER_KEY", "")},
        timeout=60,
    )
    print(f"worker /runner/done nb_brain HTTP {r.status_code} "
          f"pages={len(pages)} ok={sum(1 for p in pages if p['ok'])}")
    if r.status_code != 200:
        sys.exit(1)

def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--input")
    ap.add_argument("--output")
    ap.add_argument("--wm-pos", choices=WM_POSITIONS, default="tl")
    args = ap.parse_args()
    if args.input:  # local test mode
        out = process_cover(Image.open(args.input), watermark=load_watermark(), wm_pos=args.wm_pos)
        save_jpeg(out, args.output)
        print(f"saved {args.output} {out.size}")
        return
    event = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text())
    payload = event["client_payload"]
    kind = payload.get("kind")
    if kind == "nb_extract":
        run_nb_extract(payload)
        return
    if kind == "nb_brain":
        run_nb_brain(payload)
        return
    if kind == "cover_maker":
        from cover_maker import run_cover_maker
        run_cover_maker(payload)
        return
    if kind in (None, "", "cover"):
        run_job(payload)
        return
    # Unknown kind: diagnostic, never guess-run the cover job.
    print(f"unknown job kind: {kind!r}")
    try:
        tg_api(os.environ["BOT_TOKEN"], "sendMessage", data={
            "chat_id": payload["chat_id"],
            "text": "❌ نوع کار رانر شناخته نشد.\n🔍 kind: <code>"
                    + str(kind).replace("&", "&amp;").replace("<", "&lt;")[:100]
                    + "</code>",
            "parse_mode": "HTML",
        })
    except Exception:
        traceback.print_exc()
    sys.exit(1)


if __name__ == "__main__":
    main()
