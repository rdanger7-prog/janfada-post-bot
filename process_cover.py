#!/usr/bin/env python3
"""Janfada post-maker cover processor (GitHub Actions runner).

Downloads the cover via Telegram getFile, optionally blurs it, overlays the
approved Janfada watermark banner, sends the preview post (photo + caption +
publish buttons) to the admin, then reports the preview file_id back to the
Worker so the publish callback can re-send it to the channel.

Env: BOT_TOKEN, RUNNER_KEY (secrets). Payload comes from the
repository_dispatch client_payload in GITHUB_EVENT_PATH.
Local test: python3 process_cover.py --input in.jpg --output out.jpg [--blur]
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
MAX_SIDE = 1280
BLUR_RADIUS = 18
WM_WIDTH_RATIO = 0.34   # watermark width relative to cover width (small banner)
WM_MARGIN_RATIO = 0.025


def load_watermark() -> Image.Image:
    """Approved Janfada banner (girl + jan[fada] + @Janfadaxxx), transparent corners.
    Stored base64 in the repo because the push path is UTF-8 only."""
    b64 = (ROOT / "assets" / "watermark-janfada.b64").read_text().strip()
    return Image.open(io.BytesIO(base64.b64decode(b64))).convert("RGBA")


def process_cover(img: Image.Image, blur: bool, watermark: Image.Image) -> Image.Image:
    img = img.convert("RGB")
    if max(img.size) > MAX_SIDE:
        img.thumbnail((MAX_SIDE, MAX_SIDE), Image.LANCZOS)
    if blur:
        img = img.filter(ImageFilter.GaussianBlur(BLUR_RADIUS))
    # Watermark AFTER blur so the brand stays sharp and readable.
    wm_w = max(80, int(img.width * WM_WIDTH_RATIO))
    wm_h = int(watermark.height * wm_w / watermark.width)
    wm = watermark.resize((wm_w, wm_h), Image.LANCZOS)
    margin = int(img.width * WM_MARGIN_RATIO)
    x = margin
    y = img.height - wm_h - margin  # bottom-left corner, nothing cropped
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
        out = process_cover(cover, blur=payload.get("blur") == "1", watermark=load_watermark())
        buf = io.BytesIO()
        out.save(buf, "JPEG", quality=90)
        buf.seek(0)
        # Preview header only if it cannot push the caption past Telegram's 1024 cap.
        import re
        visible = len(re.sub(r"<[^>]+>", "", payload["caption"]))
        caption = ("👀 <b>پیش‌نمایش پست</b>\n\n" + payload["caption"]) if visible <= 990 else payload["caption"]
        msg = tg_api(
            token, "sendPhoto",
            data={
                "chat_id": chat_id,
                "caption": caption,
                "parse_mode": "HTML",
                "reply_markup": json.dumps(preview_keyboard()),
            },
            files={"photo": ("cover.jpg", buf, "image/jpeg")},
        )
        file_id = msg["photo"][-1]["file_id"]
        # Report back to the Worker so «انتشار» can re-send this exact photo.
        r = requests.post(
            payload["base"].rstrip("/") + "/runner/done",
            json={"user_id": payload["user_id"], "file_id": file_id},
            headers={"X-Runner-Key": os.environ.get("RUNNER_KEY", "")},
            timeout=30,
        )
        if r.status_code != 200:
            raise RuntimeError(f"worker /runner/done HTTP {r.status_code}: {r.text[:200]}")
        print("preview sent + file_id reported OK")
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
    ap.add_argument("--blur", action="store_true")
    args = ap.parse_args()
    if args.input:  # local test mode
        out = process_cover(Image.open(args.input), blur=args.blur, watermark=load_watermark())
        out.save(args.output, "JPEG", quality=90)
        print(f"saved {args.output} {out.size}")
        return
    event = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text())
    run_job(event["client_payload"])


if __name__ == "__main__":
    main()
