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
"""
import argparse
import base64
import io
import json
import os
import sys
import traceback
from pathlib import Path

import requests
from PIL import Image, ImageFilter

ROOT = Path(__file__).resolve().parent
TARGET_WIDTH = 1920  # Full HD output width (Carter round-2: watermark quality)
JPEG_QUALITY = 96
JPEG_SUBSAMPLING = 0  # 4:4:4, no chroma smearing on the small watermark text
WM_WIDTH_RATIO = 0.17   # tiny/minimal watermark (~half the old 0.34), still readable
WM_MIN_WIDTH = 56
WM_MARGIN_RATIO = 0.02
WM_POSITIONS = ("tl", "tr", "bl", "br")  # default top-left


def load_watermark() -> Image.Image:
    """Approved Janfada banner (girl + jan[fada] + @Janfadaxxx), transparent corners.
    Stored base64 in the repo because the push path is UTF-8 only."""
    b64 = (ROOT / "assets" / "watermark-janfada.b64").read_text().strip()
    return Image.open(io.BytesIO(base64.b64decode(b64))).convert("RGBA")


def save_jpeg(img: Image.Image, buf) -> None:
    img.save(buf, "JPEG", quality=JPEG_QUALITY, subsampling=JPEG_SUBSAMPLING,
             optimize=True, progressive=True)


def process_cover(img: Image.Image, watermark: Image.Image, wm_pos: str = "tl") -> Image.Image:
    """Watermark only (censoring is Telegram has_spoiler, not pixel blur).

    Full HD: cover is scaled to 1920px wide (Lanczos up or down) BEFORE the
    watermark is composited, so the 860px-wide watermark source is only ever
    downscaled (1920*0.17=326px) and stays sharp instead of being baked into
    a small 1280px cover and re-compressed."""
    img = img.convert("RGB")
    if img.width != TARGET_WIDTH:
        h = max(1, round(img.height * TARGET_WIDTH / img.width))
        img = img.resize((TARGET_WIDTH, h), Image.LANCZOS)
    if wm_pos not in WM_POSITIONS:
        wm_pos = "tl"
    wm_w = max(WM_MIN_WIDTH, int(img.width * WM_WIDTH_RATIO))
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


def tg_api(token: str, method: str, **kwargs):
    r = requests.post(f"https://api.telegram.org/bot{token}/{method}", timeout=60, **kwargs)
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


def run_job(payload: dict) -> None:
    token = os.environ["BOT_TOKEN"]
    chat_id = payload["chat_id"]
    try:
        info = tg_api(token, "getFile", data={"file_id": payload["cover_file_id"]})
        url = f"https://api.telegram.org/file/bot{token}/{info['file_path']}"
        raw = requests.get(url, timeout=120)
        raw.raise_for_status()
        cover = Image.open(io.BytesIO(raw.content))
        out = process_cover(cover, watermark=load_watermark(), wm_pos=payload.get("wm_pos") or "tl")
        buf = io.BytesIO()
        save_jpeg(out, buf)
        buf.seek(0)
        # Preview header only if it cannot push the caption past Telegram's 1024 cap.
        import re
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
        if payload.get("spoiler") == "1":
            photo_data["has_spoiler"] = "true"  # tap-to-reveal censor, like Hot Kompani
        msg = tg_api(
            token, "sendPhoto",
            data=photo_data,
            files={"photo": ("cover.jpg", buf, "image/jpeg")},
        )
        file_id = msg["photo"][-1]["file_id"]
        # Report back to the Worker FIRST, then attach the publish buttons.
        # Even if this callback fails, publish still works: the Worker takes
        # the photo file_id straight from the preview message Carter clicks.
        try:
            r = requests.post(
                payload["base"].rstrip("/") + "/runner/done",
                json={"user_id": payload["user_id"], "file_id": file_id},
                headers={"X-Runner-Key": os.environ.get("RUNNER_KEY", "")},
                timeout=30,
            )
            print(f"worker /runner/done HTTP {r.status_code}")
        except Exception as e:
            print(f"worker /runner/done failed (publish still OK via preview message): {e}")
        tg_api(token, "editMessageReplyMarkup", data={
            "chat_id": chat_id,
            "message_id": msg["message_id"],
            "reply_markup": json.dumps(preview_keyboard()),
        })
        print("preview sent + buttons attached OK")
    except Exception as e:  # diagnostic to admin, never fake success
        traceback.print_exc()
        try:
            tg_api(token, "sendMessage", data={
                "chat_id": chat_id,
                "text": "❌ پردازش کاور ناموفق بود.\n🔍 خطا: <code>"
                        + str(e).replace("&", "&amp;").replace("<", "&lt;")[:300] + "</code>",
                "parse_mode": "HTML",
                "reply_markup": json.dumps({"inline_keyboard": [
                    [{"text": "🔁 تلاش دوباره", "callback_data": "retry_preview", "style": "primary"}],
                    [{"text": "❌ لغو", "callback_data": "cancel", "style": "danger"}],
                ]}),
            })
        except Exception:
            traceback.print_exc()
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
    if payload.get("kind") == "cover_maker":
        from cover_maker import run_cover_maker
        run_cover_maker(payload)
        return
    run_job(payload)


if __name__ == "__main__":
    main()
