import io, sys, unittest
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from PIL import Image
import process_cover as pc

SHOW = "https://pixhost.cc/show/8102/832141948_poster_01.webp"
FULL = "https://img3.pixhost.cc/images/8102/832141948_poster_01.webp"
THUMB = "https://t3.pixhost.cc/thumbs/8102/832141948_poster_01.webp"
GATE_HTML = """<html><head>
<script type="application/ld+json">{"contentUrl":"%s","width":1280,"height":720}</script>
<meta property="og:image" content="%s"></head><body>
<div class="age-gate"><h1>Adult content</h1>
<button data-age-gate-enter>Enter — I am 18+</button></div>
<img src="%s">
</body></html>""" % (FULL, THUMB, FULL)


def webp_bytes(size=(1280, 720), mode="RGB"):
    buf = io.BytesIO()
    img = Image.effect_noise(size, 64).convert(mode)
    img.save(buf, "WEBP", quality=90)
    return buf.getvalue()


class Resp:
    def __init__(self, status=200, text="", content=b""):
        self.status_code, self.text, self.content = status, text, content
    def raise_for_status(self):
        if self.status_code >= 400:
            raise RuntimeError(f"HTTP {self.status_code}")


class Pixhost(unittest.TestCase):
    def test_show_url_derive(self):
        self.assertEqual(pc.pixhost_show_url(THUMB), SHOW)
        self.assertEqual(pc.pixhost_show_url(SHOW), SHOW)
        self.assertEqual(pc.pixhost_show_url(FULL), "")
        self.assertEqual(pc.pixhost_show_url("https://example.com/x.jpg"), "")

    def test_parse_full_url_never_thumb(self):
        self.assertEqual(pc.parse_pixhost_full_url(GATE_HTML), FULL)
        self.assertEqual(pc.parse_pixhost_full_url(
            f'<meta property="og:image" content="{THUMB}">'), "")

    def test_fetch_gate_download_convert(self):
        def get(url, headers=None, timeout=None):
            if url == SHOW:
                return Resp(200, text=GATE_HTML)
            if url == FULL:
                return Resp(200, content=webp_bytes())
            raise AssertionError(url)
        img, diag = pc.fetch_pixhost_cover(SHOW, get=get)
        self.assertEqual(img.size, (1280, 720))
        self.assertIn("Pixhost", diag)
        self.assertIn("۱۸", diag)
        jpg = pc.convert_to_jpeg_bytes(img)
        check = Image.open(io.BytesIO(jpg)); check.load()
        self.assertEqual(check.format, "JPEG")
        self.assertEqual(check.size, (1280, 720))

    def test_convert_alpha_and_palette(self):
        for mode in ("RGBA", "P", "L"):
            img = Image.new(mode, (64, 36))
            jpg = pc.convert_to_jpeg_bytes(img)
            check = Image.open(io.BytesIO(jpg)); check.load()
            self.assertEqual(check.format, "JPEG")
            self.assertEqual(check.mode, "RGB")
            self.assertEqual(check.size, (64, 36))

    def test_failure_stages(self):
        cases = [
            ("fetch", lambda u, **k: Resp(503, text="down")),
            ("captcha", lambda u, **k: Resp(200, text="<title>Just a moment...</title>")),
            ("parse", lambda u, **k: Resp(200, text="<html>no image</html>")),
            ("download", lambda u, **k: Resp(200, text=GATE_HTML) if u == SHOW else Resp(404)),
            ("decode", lambda u, **k: Resp(200, text=GATE_HTML) if u == SHOW else Resp(200, content=b"not an image")),
            ("validate", lambda u, **k: Resp(200, text=GATE_HTML) if u == SHOW else Resp(200, content=webp_bytes((100, 60)))),
        ]
        for stage, get in cases:
            with self.assertRaises(pc.PixhostError) as cm:
                pc.fetch_pixhost_cover(SHOW, get=get)
            self.assertEqual(cm.exception.stage, stage, stage)

    def test_download_cover_url_falls_back_to_thumb(self):
        thumb = webp_bytes((622, 350))
        orig = pc.requests.get
        def fake_get(url, headers=None, timeout=None):
            if url == SHOW:
                return Resp(503, text="down")
            if url == THUMB:
                return Resp(200, content=thumb)
            raise AssertionError(url)
        pc.requests.get = fake_get
        try:
            img, size, diag = pc.download_cover_url(
                {"cover_url": THUMB, "cover_pixhost_url": SHOW, "base": ""})
        finally:
            pc.requests.get = orig
        self.assertEqual(size, "622x350")
        self.assertIn("Pixhost ناموفق (fetch)", diag)
        self.assertIn("کاور قبلی", diag)

    def test_download_cover_url_pixhost_success(self):
        orig = pc.requests.get
        def fake_get(url, headers=None, timeout=None):
            if url == SHOW:
                return Resp(200, text=GATE_HTML)
            if url == FULL:
                return Resp(200, content=webp_bytes())
            raise AssertionError(url)
        pc.requests.get = fake_get
        try:
            img, size, diag = pc.download_cover_url(
                {"cover_url": THUMB, "cover_pixhost_url": SHOW, "base": ""})
        finally:
            pc.requests.get = orig
        self.assertEqual(size, "1280x720")
        self.assertIn("کاور کامل", diag)

    def test_non_pixhost_unchanged(self):
        png = io.BytesIO(); Image.new("RGB", (800, 450)).save(png, "PNG")
        orig = pc.requests.get
        pc.requests.get = lambda url, headers=None, timeout=None: Resp(200, content=png.getvalue())
        try:
            img, size, diag = pc.download_cover_url(
                {"cover_url": "https://cdn.example.com/c.jpg", "base": ""})
        finally:
            pc.requests.get = orig
        self.assertEqual((size, diag), ("800x450", ""))


if __name__ == "__main__":
    unittest.main()
