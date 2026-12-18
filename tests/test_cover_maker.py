import sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from PIL import Image
from cover_maker import (parse_film_title, extract_images, compose_cover,
                         pick_photos, diag_text, slugify)

def test_parse():
    st, stars, t = parse_film_title("Fake College - Katy Rose & Daruma Rai - STUCK in a Desk Chair")
    assert st == "Fake College" and stars == ["Katy Rose", "Daruma Rai"] and t == "STUCK in a Desk Chair", (st, stars, t)
    st, stars, t = parse_film_title("OnlyTarts - Lika Lovelle - Santa's Little Slut")
    assert st == "OnlyTarts" and stars == ["Lika Lovelle"]

def test_extract():
    html = '<img src="/a/logo.png"><img data-src="https://x.com/1.jpg"><img src="https://x.com/1_thumb.jpg"><img src="https://x.com/2.jpg">'
    imgs = extract_images(html, "https://x.com/album/")
    assert imgs == ["https://x.com/1.jpg", "https://x.com/2.jpg"], imgs

def test_compose():
    out = compose_cover(Image.new("RGB", (800, 1200), (200, 100, 50)),
                        "Fake College", "STUCK in a Desk Chair", watermark=None)
    assert out.size == (1280, 720)

def test_pick_and_diag():
    results = {
        "sweet-pornstars.com": ("found", "u", [f"https://x/{i}.jpg" for i in range(30)], "30 عکس"),
        "Google Lens": ("notfound", "", [], "نتیجه‌ای نداشت"),
        "auntmia.com": ("notfound", "", [], "جستجو نتیجه‌ای نداشت"),
        "babesandgirls.com": ("blocked", "", [], "جستجو HTTP 403"),
        "pornpics.com": ("error", "", [], "HTTP 0"),
    }
    source, picks = pick_photos(results)
    assert source[0] == "sweet-pornstars.com" and len(picks) == 4
    assert picks[0].endswith("/0.jpg")  # earliest = clothed heuristic
    d = diag_text(results)
    assert "sweet-pornstars.com: پیدا شد" in d and "babesandgirls.com: مسدود" in d

def test_strict_and_parse2():
    from cover_maker import album_matches, filter_album_images
    st, stars, t = parse_film_title("Only Tarts with Lika Lovelle in Santa's Little Slut - NABLOG")
    assert (st, stars, t) == ("Only Tarts", ["Lika Lovelle"], "Santa's Little Slut"), (st, stars, t)
    film = {"studio": "Only Tarts", "stars": ["Lika Lovelle"], "title": "Santa's Little Slut"}
    assert album_matches("https://sweet-pornstars.com/lika-lovelle/lika-lovelle-onlytarts-santas-little-slut/", "<title>x</title>", film)
    assert not album_matches("https://babesandgirls.com/gallery/hot-blondes/", "<title>Hot Blondes</title>", film)
    imgs = ["https://cdn.x/lika-lovelle-1.jpg", "https://cdn.x/lika-lovelle-2.jpg",
            "https://ads.y/banner-girl.jpg"]
    assert filter_album_images(imgs, film) == imgs[:2]
    # sweet priority even if another site has more photos
    results = {"sweet-pornstars.com": ("found", "u", ["https://x/a.jpg"] * 3, ""),
               "Google Lens": ("notfound", "", [], ""),
               "auntmia.com": ("notfound", "", [], ""), "babesandgirls.com": ("found", "v", ["https://y/b.jpg"] * 50, ""),
               "pornpics.com": ("notfound", "", [], "")}
    assert pick_photos(results)[0][0] == "sweet-pornstars.com"

class _Resp:
    def __init__(self, status, text, url):
        self.status_code, self.text, self.url = status, text, url

class _Session:
    """Mock: dict url -> (status, html). Unknown URL = 404."""
    def __init__(self, pages): self.pages = pages
    def get(self, url, headers=None, timeout=None, allow_redirects=True):
        st, html = self.pages.get(url, (404, ""))
        return _Resp(st, html, url)

ALBUM_HTML = ("<title>Lika Lovelle OnlyTarts Santas Little Slut</title>"
              '<img src="https://cdn.sweet/lika-lovelle-1.jpg">'
              '<img src="https://cdn.sweet/lika-lovelle-2.jpg">'
              '<img src="https://cdn.sweet/lika-lovelle-3.jpg">')
ALBUM_URL = "https://sweet-pornstars.com/lika-lovelle/lika-lovelle-onlytarts-santas-little-slut/"

def test_sweet_lika():
    from cover_maker import search_sweet, sweet_candidates
    film = {"studio": "Only Tarts", "stars": ["Lika Lovelle"], "title": "Santa's Little Slut"}
    # apostrophe slug: santas, never santa-s; studio flat + hyphen variants
    assert slugify("Santa's Little Slut") == "santas-little-slut"
    cands = sweet_candidates(film)
    assert ALBUM_URL in cands, cands
    assert any("only-tarts" in c for c in cands)
    assert not any("santa-s" in c for c in cands)
    # Fake College variants too
    fc = sweet_candidates({"studio": "Fake College", "stars": ["Katy Rose"],
                           "title": "STUCK in a Desk Chair"})
    assert any("fakecollege" in c for c in fc) and any("fake-college" in c for c in fc)
    # direct hit
    st, url, imgs, _ = search_sweet(film, _Session({ALBUM_URL: (200, ALBUM_HTML)}))
    assert st == "found" and url == ALBUM_URL and len(imgs) == 3, (st, url, imgs)
    # direct variants miss -> model page link scan finds it
    model_html = f'<a href="{ALBUM_URL}">album</a><a href="/lika-lovelle/other/">x</a>'
    sess = _Session({"https://sweet-pornstars.com/lika-lovelle/": (200, model_html),
                     ALBUM_URL: (200, ALBUM_HTML)})
    # force direct miss by serving album only via model page: direct URLs 404
    sess.pages = {"https://sweet-pornstars.com/lika-lovelle/": (200, model_html)}
    orig = ALBUM_URL
    sess.pages[orig] = (200, ALBUM_HTML)
    # direct candidate equals ALBUM_URL, so simulate slug drift: album at
    # hyphenated studio URL, direct list still contains it... use title drift
    drift = "https://sweet-pornstars.com/lika-lovelle/lika-lovelle-onlytarts-santa-little-slut-x/"
    sess.pages = {"https://sweet-pornstars.com/lika-lovelle/":
                  (200, f'<a href="{drift}">album</a>'),
                  drift: (200, ALBUM_HTML)}
    st, url, imgs, note = search_sweet(film, sess)
    assert st == "found" and url == drift and "صفحه مدل" in note, (st, url, note)

def test_diag_detail():
    from cover_maker import search_sweet, search_generic, diag_text
    film = {"studio": "Only Tarts", "stars": ["Lika Lovelle"], "title": "Santa's Little Slut"}
    # everything 404 except search 200 challenge page: evidence in note
    sess = _Session({"https://sweet-pornstars.com/?s=Lika+Lovelle":
                     (200, "<title>Just a moment...</title>cf-challenge")})
    st, url, imgs, note = search_sweet(film, sess)
    assert st == "notfound"
    assert "مستقیم /lika-lovelle/lika-lovelle-onlytarts-santas-little-slut/ → 404" in note, note
    assert "صفحه مدل /lika-lovelle/ → 404" in note, note
    assert "جستجو ?s=Lika+Lovelle → 200" in note and "چالش" in note, note
    # generic: exact URLs tried logged
    st, url, imgs, note = search_generic(
        "babesandgirls.com",
        ["https://www.babesandgirls.com/search?q=Lika+Lovelle"], film, _Session({}))
    assert "/search?q=Lika+Lovelle → 404" in note, note
    # diag_text renders detail lines + engine
    results = {s: ("notfound", "", [], "پیدا نشد\nمستقیم /x/ → 404")
               for s in ["sweet-pornstars.com", "Google Lens", "auntmia.com",
                         "babesandgirls.com", "pornpics.com"]}
    d = diag_text(results)
    assert "موتور fetch" in d and "• مستقیم /x/ → 404" in d, d
    # strict album, hashed CDN imgs filtered out -> raw fallback
    html = ("<title>Lika Lovelle OnlyTarts Santas Little Slut</title>"
            '<img src="https://a.cdn/h1.jpg"><img src="https://b.cdn/h2.jpg">'
            '<img src="https://c.cdn/h3.jpg">')
    st, url, imgs, note = search_sweet(film, _Session({ALBUM_URL: (200, html)}))
    assert st == "found" and len(imgs) == 3, (st, imgs, note)
    # srcset extraction
    imgs = extract_images('<img srcset="https://x/1.jpg 800w, https://x/2.jpg 400w">',
                          "https://x/")
    assert "https://x/1.jpg" in imgs

def test_lens():
    from cover_maker import search_lens, og_image
    from urllib.parse import quote
    film = {"studio": "Only Tarts", "stars": ["Lika Lovelle"], "title": "Santa's Little Slut"}
    assert og_image('<meta property="og:image" content="https://nb/x.jpg">') == "https://nb/x.jpg"
    img = "https://naughtyblog.st/wp-content/lika.jpg"
    lens_url = "https://lens.google.com/uploadbyurl?url=" + quote(img, safe="")
    results_html = (f'<a href="{ALBUM_URL}">album</a>'
                    '<a href="https://example.com/other">x</a>'
                    '<a href="/url?q=https://www.pornpics.com/galleries/lika-lovelle-1/&sa=U">p</a>')
    sess = _Session({lens_url: (200, results_html), ALBUM_URL: (200, ALBUM_HTML)})
    st, url, imgs, note = search_lens(film, img, sess)
    assert st == "found" and url == ALBUM_URL and len(imgs) == 3, (st, url, note)
    assert "2 لینک از ۴ سایت گالری" in note, note
    # captcha honest
    sess = _Session({lens_url: (200, "<title>Sorry</title>unusual traffic captcha")})
    st, url, imgs, note = search_lens(film, img, sess)
    assert st == "blocked" and "کپچا" in note, (st, note)
    # no image
    st, *_ , note = search_lens(film, "", _Session({}))
    assert st == "notfound"


if __name__ == "__main__":
    test_parse(); test_extract(); test_compose(); test_pick_and_diag(); test_strict_and_parse2(); test_sweet_lika(); test_diag_detail(); test_lens()
    print("cover_maker tests OK")
