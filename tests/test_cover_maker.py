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

if __name__ == "__main__":
    test_parse(); test_extract(); test_compose(); test_pick_and_diag(); test_strict_and_parse2()
    print("cover_maker tests OK")
