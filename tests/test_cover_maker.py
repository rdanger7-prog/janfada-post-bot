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
               for s in ["sweet-pornstars.com", "auntmia.com",
                         "babesandgirls.com", "pornpics.com"]}
    d = diag_text(results)
    assert "موتور fetch" in d and "• مستقیم /x/ → 404" in d, d
    # strict album, hashed CDN imgs filtered out -> raw fallback
    html = ("<title>Lika Lovelle OnlyTarts Santas Little Slut</title>"
            '<img src="https://a.cdn/alb/h1.jpg"><img src="https://a.cdn/alb/h2.jpg">'
            '<img src="https://a.cdn/alb/h3.jpg">')
    st, url, imgs, note = search_sweet(film, _Session({ALBUM_URL: (200, html)}))
    assert st == "found" and len(imgs) == 3, (st, imgs, note)
    # srcset extraction
    imgs = extract_images('<img srcset="https://x/1.jpg 800w, https://x/2.jpg 400w">',
                          "https://x/")
    assert "https://x/1.jpg" in imgs

def test_caption_and_chunks():
    from cover_maker import cover_caption, chunk_text, CAPTION_LIMIT, MESSAGE_LIMIT
    # short caption, no diagnostics, under Telegram 1024 cap even for long titles
    c = cover_caption(1, 4, "Only Tarts", "Santa's Little Slut", "sweet-pornstars.com")
    assert "گزارش" not in c and len(c) < CAPTION_LIMIT and "Only Tarts" in c
    assert len(cover_caption(1, 4, "S"*500, "T"*1500, "x.com")) < CAPTION_LIMIT
    # diagnostics chunked under 4096, nothing lost
    diag = "\n".join(f"line {i} " + "x"*120 for i in range(200))
    chunks = chunk_text(diag)
    assert len(chunks) > 1 and all(len(x) < MESSAGE_LIMIT for x in chunks)
    assert "\n".join(chunks) == diag
    assert chunk_text("y"*9000)[0].__len__() < MESSAGE_LIMIT



def test_principled_fix():
    from cover_maker import (parse_slug, fetch_naughtyblog, nb_image,
                             is_listing_url, try_album, search_generic,
                             fetch2, pick_photos)
    # 1) exact live slug: only-tarts was missing -> studio '—', title=slug
    assert parse_slug("only-tarts-lika-lovelle") == ("Only Tarts", ["Lika Lovelle"], "")
    assert parse_slug("fake-college-katy-rose-daruma-rai") == (
        "Fake College", ["Katy Rose", "Daruma Rai"], "")
    assert parse_slug("unknownstudio-jane-doe") == ("", [], "")  # never guess
    # NB page variants: .st fails, .me works; h1 title; twitter:image
    nb_html = ("<html><head><title>NaughtyBlog</title>"
               '<meta name="twitter:image" content="https://nb.me/up/lika.jpg">'
               "</head><body><h1>Only Tarts with Lika Lovelle in "
               "Santa's Little Slut</h1></body></html>")
    sess = _Session({"https://www.naughtyblog.me/only-tarts-lika-lovelle/": (200, nb_html)})
    film, img, lines = fetch_naughtyblog(
        "https://www.naughtyblog.st/only-tarts-lika-lovelle/",
        "only-tarts-lika-lovelle", sess)
    assert film == {"studio": "Only Tarts", "stars": ["Lika Lovelle"],
                    "title": "Santa's Little Slut"}, film
    assert img == "https://nb.me/up/lika.jpg" and any(".me → 200" in l for l in lines)
    # NB totally unreachable: slug fallback, title '' (never slug rest),
    # diag lines carry fetch status for reverse-engine note
    film, img, lines = fetch_naughtyblog(
        "https://www.naughtyblog.st/only-tarts-lika-lovelle/",
        "only-tarts-lika-lovelle", _Session({}))
    assert film["studio"] == "Only Tarts" and film["title"] == "" and img == ""
    assert len(lines) >= 4 and all("404" in l for l in lines)
    # image fallbacks: JSON-LD, then largest article img
    assert nb_image('<script type="application/ld+json">{"image":"https://x/a.jpg"}</script>',
                    "https://nb/") == "https://x/a.jpg"
    assert nb_image('<img src="/logo.png"><img src="/wp-content/uploads/s-300x200.jpg">'
                    '<img src="/wp-content/uploads/big-1200x800.jpg">',
                    "https://nb/") == "https://nb/wp-content/uploads/big-1200x800.jpg"
    # 2) exact live bug: babesandgirls SEARCH page accepted as album
    film = {"studio": "Only Tarts", "stars": ["Lika Lovelle"],
            "title": "Santa's Little Slut"}
    assert is_listing_url("https://www.babesandgirls.com/search/only-tarts-lika-lovelle")
    assert is_listing_url("https://www.pornpics.com/?q=lika")
    assert is_listing_url("https://x.com/models/lika-lovelle/")
    assert not is_listing_url(ALBUM_URL)
    search_html = ("<title>Only tarts lika lovelle pictures</title>" +
                   "".join(f'<img src="https://ads{i}.x/girl{i}.jpg">' for i in range(10)))
    st, imgs, note = try_album(
        "https://www.babesandgirls.com/search/only-tarts-lika-lovelle",
        _Session({"https://www.babesandgirls.com/search/only-tarts-lika-lovelle":
                  (200, search_html)}), film)
    assert imgs == [] and "آلبوم نیست" in note
    # search results: only real gallery links followed, search page skipped
    gal = "https://www.babesandgirls.com/lika-lovelle-only-tarts-santas-little-slut/"
    gal_html = ("<title>Lika Lovelle Only Tarts Santas Little Slut</title>"
                '<img src="https://cdn.b/lika-lovelle-1.jpg">'
                '<img src="https://cdn.b/lika-lovelle-2.jpg">')
    sess = _Session({
        "https://www.babesandgirls.com/search?q=Lika+Lovelle": (200,
            '<a href="/search/only-tarts-lika-lovelle">s</a>'
            f'<a href="{gal}">g</a>'),
        gal: (200, gal_html)})
    st, url, imgs, note = search_generic(
        "babesandgirls.com",
        ["https://www.babesandgirls.com/search?q=Lika+Lovelle"], film, sess)
    assert st == "found" and url == gal and len(imgs) == 2, (st, url, note)
    # 4) unverified album (strict page, scattered ad-like photos) -> no cover
    bad_html = ("<title>Lika Lovelle Only Tarts Santas Little Slut</title>"
                '<img src="https://a.x/1.jpg"><img src="https://b.y/2.jpg">'
                '<img src="https://c.z/3.jpg"><img src="https://d.w/4.jpg">')
    st, imgs, note = try_album(ALBUM_URL, _Session({ALBUM_URL: (200, bad_html)}), film)
    assert imgs == [] and "تأیید نشد" in note, (imgs, note)
    assert pick_photos({"sweet-pornstars.com": ("found", ALBUM_URL, imgs, "")})[1] == []
    # same-directory CDN cluster on strict album = verified
    ok_html = ("<title>Lika Lovelle Only Tarts</title>"
               '<img src="https://cdn.s/alb9/h1.jpg">'
               '<img src="https://cdn.s/alb9/h2.jpg">'
               '<img src="https://cdn.s/alb9/h3.jpg">')
    st, imgs, note = try_album(ALBUM_URL, _Session({ALBUM_URL: (200, ok_html)}), film)
    assert len(imgs) == 3, (imgs, note)
    # 3) curl(92) HTTP/2 reset -> HTTP/1.1 retry; full error if it still fails
    class Flaky:
        def __init__(self): self.calls = []
        def get(self, url, headers=None, timeout=None, allow_redirects=True,
                http_version=None):
            self.calls.append(http_version)
            if http_version != "v1":
                raise Exception("Failed to perform, curl: (92) HTTP/2 stream "
                                "5 reset by server (error 0x1 PROTOCOL_ERROR)")
            return _Resp(200, "<title>ok</title>", url)
    flaky = Flaky()
    r = fetch2("https://www.pornpics.com/?q=x", flaky)
    assert r["status"] == 200 and flaky.calls[-2:] == [None, "v1"], flaky.calls
    class Dead:
        def get(self, url, headers=None, timeout=None, allow_redirects=True,
                http_version=None):
            raise Exception("Failed to perform, curl: (92) HTTP/2 stream reset")
    r = fetch2("https://sweet-pornstars.com/x/", Dead())
    assert r["status"] == 0 and "curl: (92)" in r["err"], r

def test_gallery_links_and_jina():
    from cover_maker import (gallery_links, is_junk_link, search_generic,
                             search_sweet, extract_images, page_title)
    film = {"studio": "Only Tarts", "stars": ["Lika Lovelle"],
            "title": "Santa's Little Slut"}
    # 1) auntmia live: only 'related' link was /u/auth.php junk
    assert is_junk_link("https://www.auntmia.com/u/auth.php?do=google&r=%2Fsearch%2Flika-lovelle%2F")
    assert is_junk_link("https://www.auntmia.com/login/")
    aunt_search = (
        "<title>Lika Lovelle Porn Pics</title>"
        '<a href="/u/auth.php?do=google&r=%2Fsearch%2Flika-lovelle%2F">Login</a>'
        '<a href="/search/lika-lovelle/">more</a>'
        '<a href="/galleries/48291/"><img alt="Lika Lovelle Only Tarts Santas Little Slut"></a>'
        '<a href="/galleries/11111/">Other Model Gallery</a>')
    links = gallery_links(aunt_search, "https://www.auntmia.com/search/?q=Lika+Lovelle", film)
    assert links == ["https://www.auntmia.com/galleries/48291/"], links
    gal_html = ("<title>Lika Lovelle Only Tarts Santas Little Slut</title>"
                '<img src="https://cdn.a/lika-lovelle-1.jpg">'
                '<img src="https://cdn.a/lika-lovelle-2.jpg">')
    sess = _Session({
        "https://www.auntmia.com/search/?q=Lika+Lovelle": (200, aunt_search),
        "https://www.auntmia.com/galleries/48291/": (200, gal_html)})
    st, url, imgs, note = search_generic(
        "auntmia.com", ["https://www.auntmia.com/search/?q=Lika+Lovelle"], film, sess)
    assert st == "found" and len(imgs) == 2 and "auth.php" not in note, (st, note)
    # auntmia model page entry point also yields galleries
    sess = _Session({
        "https://www.auntmia.com/models/lika-lovelle/": (200, aunt_search),
        "https://www.auntmia.com/galleries/48291/": (200, gal_html)})
    st, url, imgs, note = search_generic(
        "auntmia.com", ["https://www.auntmia.com/models/lika-lovelle/"], film, sess)
    assert st == "found", (st, note)
    # 2) pornpics channel page: gallery href w/o model slug, anchor has it;
    # other-model galleries on same channel are NOT followed
    channel = ("<title>Only Tarts Porn Pics</title>"
               '<a href="/galleries/santas-little-slut-99123/" title="Lika Lovelle - Santas Little Slut">x</a>'
               '<a href="/galleries/hot-day-555/">Jane Doe - Hot Day</a>'
               '<a href="/pornstars/lika-lovelle/">Lika Lovelle</a>')
    links = gallery_links(channel, "https://www.pornpics.com/channels/only-tarts/", film)
    assert links == ["https://www.pornpics.com/galleries/santas-little-slut-99123/"], links
    sess = _Session({
        "https://www.pornpics.com/channels/only-tarts/": (200, channel),
        "https://www.pornpics.com/galleries/santas-little-slut-99123/": (200, gal_html)})
    st, url, imgs, note = search_generic(
        "pornpics.com", ["https://www.pornpics.com/channels/only-tarts/"], film, sess)
    assert st == "found" and len(imgs) == 2, (st, note)
    # 4) babesandgirls: href has no slug, anchor text carries model name
    babes = ("<title>Lika lovelle pictures</title>"
             '<a href="/set-77341/">Lika Lovelle in Santa\'s Little Slut</a>'
             '<a href="/set-10000/">Someone Else</a>')
    links = gallery_links(babes, "https://www.babesandgirls.com/search?q=Lika+Lovelle", film)
    assert links == ["https://www.babesandgirls.com/set-77341/"], links
    # blocked first URL no longer aborts the site
    sess = _Session({
        "https://www.babesandgirls.com/search?q=Lika+Lovelle": (403, ""),
        "https://www.babesandgirls.com/?q=Lika+Lovelle": (200, babes),
        "https://www.babesandgirls.com/set-77341/": (200, gal_html)})
    st, url, imgs, note = search_generic(
        "babesandgirls.com",
        ["https://www.babesandgirls.com/search?q=Lika+Lovelle",
         "https://www.babesandgirls.com/?q=Lika+Lovelle"], film, sess)
    assert st == "found", (st, note)
    # 3) sweet challenged on direct -> jina markdown album
    challenge = "<title>Just a moment...</title>cf-challenge captcha"
    jina_md = ("Title: Lika Lovelle OnlyTarts Santas Little Slut\n\n"
               "![Image 1](https://cdn.sweet/lika-lovelle-1.jpg)\n"
               "![Image 2](https://cdn.sweet/lika-lovelle-2.jpg)\n"
               "![Image 3](https://cdn.sweet/lika-lovelle-3.jpg)\n")
    assert page_title(jina_md).startswith("Lika Lovelle")
    assert len(extract_images(jina_md, ALBUM_URL)) == 3
    pages = {ALBUM_URL: (200, challenge),
             "https://r.jina.ai/" + ALBUM_URL: (200, jina_md)}
    st, url, imgs, note = search_sweet(film, _Session(pages))
    assert st == "found" and url == ALBUM_URL and len(imgs) == 3, (st, note)
    assert "jina" in note and "jina-direct→200" in note, note
    # jina model-page markdown link scan when direct album slug drifted
    drift = "https://sweet-pornstars.com/lika-lovelle/lika-lovelle-onlytarts-santas-little-slut-2/"
    pages = {ALBUM_URL: (200, challenge),
             "https://r.jina.ai/https://sweet-pornstars.com/lika-lovelle/":
                 (200, f"Title: Lika Lovelle\n[album]({drift})\n"),
             "https://r.jina.ai/" + drift: (200, jina_md)}
    st, url, imgs, note = search_sweet(film, _Session(pages))
    assert st == "found" and url == drift, (st, url, note)
    # jina also challenged -> honest notfound, jina attempts in note
    pages = {ALBUM_URL: (200, challenge)}
    st, url, imgs, note = search_sweet(film, _Session(pages))
    assert st == "notfound" and "jina" in note, (st, note)


def test_worker_fetch_first():
    import os, cover_maker as cm
    film = {"studio": "Only Tarts", "stars": ["Lika Lovelle"], "title": "Santa's Little Slut"}
    album = "https://sweet-pornstars.com/lika-lovelle/lika-lovelle-onlytarts-santas-little-slut/"
    html = "<title>Lika</title>" + "".join(
        f'<img src="https://cdn.x/lika-lovelle-{i}.jpg">' for i in range(5))
    calls = []
    class FakePost:
        def __init__(self, payload): self._p = payload
        def json(self): return self._p
    orig_post, orig_base = cm.requests.post, cm.WORKER_BASE
    os.environ["RUNNER_KEY"] = "test-key"
    try:
        cm.WORKER_BASE = "https://worker.example"
        cm.requests.post = lambda url, json=None, headers=None, timeout=None: (
            calls.append((url, json, headers)),
            FakePost({"status": 200, "html": html, "final": album}))[1]
        st, imgs, note = cm.try_album(album, _Session({}), film)  # direct would 404
        assert st == 200 and len(imgs) >= 2, (st, imgs, note)
        assert "worker→200" in note, note
        assert calls and calls[0][1] == {"url": album}
        assert calls[0][2]["X-Runner-Key"] == "test-key"
        # worker challenged -> direct fallback, both attempts in note
        cm.requests.post = lambda url, json=None, headers=None, timeout=None: FakePost(
            {"status": 200, "html": "Just a moment... captcha", "final": album})
        st, imgs, note = cm.try_album(album, _Session({album: (200, html)}), film)
        assert st == 200 and len(imgs) >= 2 and "worker→200" in note and "direct→200" in note, note
        # non-gallery host never uses worker
        calls.clear()
        cm.requests.post = lambda *a, **k: calls.append(a) or FakePost({"status": 200, "html": "", "final": ""})
        cm.fetch2("https://www.naughtyblog.st/x/", _Session({}))
        assert not calls
    finally:
        cm.requests.post, cm.WORKER_BASE = orig_post, orig_base



def test_quality_fix():
    from cover_maker import (upgrade_image_urls, filter_album_images,
                             compose_cover, extract_images)
    # 1) URL upgrade patterns, original last
    cases = {
        "https://cdn.x/alb/photo-300x200.jpg": "https://cdn.x/alb/photo.jpg",
        "https://cdn.x/alb/photo_thumb.jpg": "https://cdn.x/alb/photo.jpg",
        "https://cdn.x/thumbs/alb/photo.jpg": "https://cdn.x/alb/photo.jpg",
        "https://cdn.x/150x150/photo.jpg": "https://cdn.x/photo.jpg",
        "https://cdn.x/photo.jpg?w=300&h=200": "https://cdn.x/photo.jpg",
        "https://cdn.x/photo_small.webp": "https://cdn.x/photo.webp",
    }
    for src, want in cases.items():
        got = upgrade_image_urls(src)
        assert want in got and got[-1] == src, (src, got)
    assert upgrade_image_urls("https://cdn.x/photo.jpg") == ["https://cdn.x/photo.jpg"]
    # srcset largest only
    imgs = extract_images('<img srcset="https://x/a-300.jpg 300w, https://x/a-1600.jpg 1600w">',
                          "https://x/")
    assert imgs == ["https://x/a-1600.jpg"], imgs
    # 2) jina album: 42 photos, only 2 URL-tagged -> dominant host set kept,
    # minority ad host excluded (live: raw 42 -> usable 2)
    film = {"studio": "Only Tarts", "stars": ["Lika Lovelle"],
            "title": "Santa's Little Slut"}
    raw = [f"https://cdn.sweet/alb42/{1000+i}.jpg" for i in range(40)]
    raw[0] = "https://cdn.sweet/alb42/lika-lovelle-1.jpg"
    raw[1] = "https://cdn.sweet/alb42/lika-lovelle-2.jpg"
    raw += ["https://ads.other/banner1.jpg", "https://promo.other/x.jpg"]
    usable = filter_album_images(raw, film)
    assert len(usable) == 40 and usable[0].endswith("lika-lovelle-1.jpg"), len(usable)
    assert not any("ads.other" in u or "promo.other" in u for u in usable)
    # small scattered unverified set still rejected
    assert filter_album_images(
        ["https://a.x/1.jpg", "https://b.y/2.jpg",
         "https://c.z/3.jpg", "https://d.w/4.jpg"], film) == []
    # 3) compose fills frame, no black half: portrait, landscape, and
    # source with baked-in black bottom half (letterbox trimmed)
    for size, color in [((600, 1200), (200, 80, 40)), ((1600, 900), (40, 120, 200)),
                        ((400, 400), (90, 200, 90))]:
        out = compose_cover(Image.new("RGB", size, color),
                            "Only Tarts", "Santa's Little Slut", watermark=None)
        assert out.size == (1280, 720)
        # pixel above title bar (y=560) is photo color, not black
        px = out.getpixel((640, 620))
        assert sum(px) > 120, (size, px)
        assert out.getpixel((60, 60)) == color, (size, out.getpixel((60, 60)))
    letter = Image.new("RGB", (800, 1000), (0, 0, 0))
    letter.paste(Image.new("RGB", (800, 500), (220, 160, 60)), (0, 0))
    out = compose_cover(letter, "Only Tarts", "Santa's Little Slut", watermark=None)
    assert out.getpixel((640, 400)) == (220, 160, 60), out.getpixel((640, 400))
    assert sum(out.getpixel((640, 620))) > 120  # no black half remains

def test_final_fix():
    from cover_maker import SITES, diag_text, compose_cover, upgrade_image_urls
    # engines removed entirely
    assert SITES == ["sweet-pornstars.com", "auntmia.com",
                     "babesandgirls.com", "pornpics.com"], SITES
    d = diag_text({s: ("notfound", "", [], "پیدا نشد") for s in SITES})
    for name in ("Lens", "Yandex", "Bing", "TinEye"):
        assert name not in d
    # photo fills whole frame: rows above slim 84px overlay are photo,
    # overlay itself semi-transparent (bright photo shows through)
    out = compose_cover(Image.new("RGB", (1600, 900), (220, 180, 60)),
                        "Only Tarts", "Santa's Little Slut", watermark=None)
    assert out.getpixel((640, 620)) == (220, 180, 60)  # no black area
    assert out.getpixel((1200, 630)) == (220, 180, 60)
    bottom = out.getpixel((1200, 710))
    assert sum(bottom) > 60, bottom  # semi-transparent, not solid black
    # sweet/WP CDN full-size patterns
    for src, want in {
        "https://sweet-pornstars.com/wp-content/uploads/2026/01/lika-300x169.jpg":
            "https://sweet-pornstars.com/wp-content/uploads/2026/01/lika.jpg",
        "https://cdn.x/alb/lika_300x169.jpg": "https://cdn.x/alb/lika.jpg",
        "https://cdn.x/alb/lika-scaled.jpg": "https://cdn.x/alb/lika.jpg",
    }.items():
        assert want in upgrade_image_urls(src), src

def test_album_links_message():
    from cover_maker import album_links_message, SITES
    results = {
        "sweet-pornstars.com": ("found", "https://sweet-pornstars.com/lika-lovelle/lika-lovelle-onlytarts-santas-little-slut/", ["a"]*42, ""),
        "auntmia.com": ("notfound", "", [], ""),
        "babesandgirls.com": ("found", "https://www.babesandgirls.com/some-gallery", ["a"]*10, ""),
        "pornpics.com": ("blocked", "", [], ""),
    }
    text, found = album_links_message("Only Tarts", "Santa's Little Slut", ["Lika Lovelle"], results)
    assert found == 2
    assert "✅ sweet-pornstars.com: عکس هست (42 عکس)" in text
    assert 'href="https://sweet-pornstars.com/lika-lovelle/lika-lovelle-onlytarts-santas-little-slut/"' in text
    assert "➖ auntmia.com: پیدا نشد" in text
    assert "⛔ pornpics.com: مسدود" in text
    assert "در 2 از 4 سایت" in text
    text2, found2 = album_links_message("Fake College", "", [], {s: ("notfound", "", [], "") for s in SITES})
    assert found2 == 0 and "زیر نظرش بگیرم" in text2


def test_process_cover_phase2():
    """Native dimensions preserved (no Full HD upscale): 800x450 source
    stays 800x450, watermark top-left, JPEG q96; exact cover_url."""
    import io
    import process_cover as pc
    src = Image.new("RGB", (800, 450), (30, 60, 90))
    out = pc.process_cover(src, watermark=pc.load_watermark(), wm_pos="tl")
    assert out.width == 800 and out.height == 450, out.size
    # Watermark composited top-left: that region is no longer solid color.
    region = out.crop((0, 0, 200, 100))
    colors = region.getcolors(maxcolors=100000)
    assert colors is None or len(colors) > 20, "watermark missing top-left"
    buf = io.BytesIO(); pc.save_jpeg(out, buf)
    assert buf.getvalue()[:2] == b"\xff\xd8", "JPEG magic"
    # reply_markup: worker keyboard wins, fallback is publish keyboard
    kb = {"inline_keyboard": [[{"text": "ثبت", "callback_data": "edit_submit"}]]}
    assert pc.choose_reply_markup({"reply_markup": kb}) is kb
    assert pc.choose_reply_markup({})["inline_keyboard"][0][0]["callback_data"] == "publish"
    assert pc.choose_reply_markup({"reply_markup": None})["inline_keyboard"][0][0]["callback_data"] == "publish"
    # cover_url direct download with browser headers (mocked requests)
    png = io.BytesIO(); Image.new("RGB", (800, 450), (10, 20, 30)).save(png, "PNG")
    seen = {}
    class _R:
        content = png.getvalue()
        def raise_for_status(self): pass
    orig_get = pc.requests.get
    pc.requests.get = lambda url, headers=None, timeout=None: (
        seen.update(url=url, headers=headers), _R())[1]
    try:
        img, size, _diag = pc.download_cover_url(
            {"cover_url": "https://www.naughtyblog.st/wp-content/uploads/c.jpg",
             "base": "https://example.workers.dev"})
    finally:
        pc.requests.get = orig_get
    assert size == "800x450", size
    assert seen["url"] == "https://www.naughtyblog.st/wp-content/uploads/c.jpg", seen
    assert "Mozilla" in seen["headers"]["User-Agent"]
    assert seen["headers"]["Referer"].startswith("https://www.naughtyblog")

def test_process_cover_job_contract():
    """cover_job routes runner result to its draft; wm_pos carries spoiler."""
    import os
    import process_cover as pc
    sent = {}
    orig_load = pc.load_cover
    orig_tg = pc.tg_api
    orig_post = pc.requests.post
    os.environ["BOT_TOKEN"] = "test"
    os.environ["RUNNER_KEY"] = "rk"
    pc.load_cover = lambda payload, token: (Image.new("RGB", (800, 450)), "800x450", "")
    def fake_tg(token, method, **kw):
        sent[method] = kw
        if method == "sendPhoto":
            return {"message_id": 55, "photo": [{"file_id": "PHOTO1"}]}
        return {}
    class _Resp:
        status_code = 200
    pc.tg_api = fake_tg
    pc.requests.post = lambda url, json=None, headers=None, timeout=None: (
        sent.update(done_url=url, done=json), _Resp())[1]
    try:
        pc.run_job({
            "chat_id": "1", "user_id": "2", "caption": "cap",
            "cover_job": "draft123.job456", "wm_pos": "br:1",
            "base": "https://example.workers.dev", "reply_markup": None,
        })
    finally:
        pc.load_cover = orig_load
        pc.tg_api = orig_tg
        pc.requests.post = orig_post
    assert sent["sendPhoto"]["data"]["has_spoiler"] == "true"
    assert sent["done"]["cover_job"] == "draft123.job456"
    assert sent["done"]["file_id"] == "PHOTO1"
    # store_only: silent temp photo -> file_id reported -> temp deleted,
    # no caption/preview keyboard.
    sent.clear()
    pc.load_cover = lambda payload, token: (Image.new("RGB", (800, 450)), "800x450", "")
    pc.tg_api = fake_tg
    pc.requests.post = lambda url, json=None, headers=None, timeout=None: (
        sent.update(done_url=url, done=json), _Resp())[1]
    try:
        pc.run_job({
            "chat_id": "1", "user_id": "2", "mode": "store_only",
            "cover_job": "draft123.job789", "wm_pos": "tl",
            "base": "https://example.workers.dev",
        })
    finally:
        pc.load_cover = orig_load
        pc.tg_api = orig_tg
        pc.requests.post = orig_post
    assert "caption" not in sent["sendPhoto"]["data"]
    assert sent["done"]["file_id"] == "PHOTO1"
    assert sent["deleteMessage"]["data"]["message_id"] == 55

if __name__ == "__main__":
    test_parse(); test_extract(); test_compose(); test_pick_and_diag(); test_strict_and_parse2(); test_sweet_lika(); test_diag_detail(); test_final_fix(); test_caption_and_chunks(); test_principled_fix(); test_gallery_links_and_jina(); test_worker_fetch_first(); test_quality_fix(); test_album_links_message(); test_process_cover_phase2(); test_process_cover_job_contract()
    print("cover_maker tests OK")


