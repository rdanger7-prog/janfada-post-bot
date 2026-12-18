#!/usr/bin/env python3
"""Janfada cover-maker (GitHub Actions runner, kind=cover_maker).

Carter sends a NaughtyBlog link in the bot; the Worker dispatches here.
We parse studio/models/title (page title first, slug fallback), search FOUR
gallery sites for the film album, take the earliest album photos (usually
clothed), compose up to 4 covers 1280x720 (fill-crop, studio+title bottom
bar, tiny Janfada watermark top-left; NO bottom-right text) and send them with pick
buttons. Per-site diagnostic is always reported honestly:
found / not found / blocked(HTTP x) / error. No guessing.

If nothing is found and this is not a watch re-check, Carter gets a
«زیر نظر بگیر» button; watch re-checks stay silent until found.

Env: BOT_TOKEN, RUNNER_KEY. Payload: repository_dispatch client_payload.
Local test: python3 cover_maker.py --compose in.jpg --studio X --title Y --out out.jpg
"""
import argparse
import io
import json
import os
import re
import sys
import traceback
from html import unescape
from urllib.parse import quote_plus, urljoin

import requests
from PIL import Image, ImageDraw, ImageFont

from process_cover import load_watermark, save_jpeg, tg_api

UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/124.0 Safari/537.36")
HEADERS = {"User-Agent": UA, "Accept-Language": "en-US,en;q=0.9",
           "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
           "Upgrade-Insecure-Requests": "1", "Sec-Fetch-Dest": "document",
           "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": "none",
           "Sec-Fetch-User": "?1", "Cache-Control": "no-cache"}
TIMEOUT = 25
COVER_W, COVER_H = 1280, 720
MAX_OPTIONS = 4
# Order (Carter 2026-12-19): sweet direct first, then EVERY reverse image
# engine, then the other galleries.
SITES = ["sweet-pornstars.com", "Google Lens", "Yandex Images",
         "Bing Visual", "TinEye", "auntmia.com",
         "babesandgirls.com", "pornpics.com"]
GALLERY_HOSTS = ("sweet-pornstars.com", "auntmia.com",
                 "babesandgirls.com", "pornpics.com")


def slugify(s):
    # Apostrophes vanish, not hyphenate: "Santa's" -> "santas" (album slug),
    # NOT "santa-s" (the live bug that hid the Lika Lovelle album).
    s = re.sub(r"['’`]", "", str(s).lower())
    return re.sub(r"-+", "-", re.sub(r"[^a-z0-9]+", "-", s)).strip("-")


ENGINE = "requests"
_WARMED = set()
WORKER_BASE = ""  # set from payload in run_cover_maker; gallery pages are
# fetched via the Worker first (Cloudflare edge IP is not bot-challenged
# like the GitHub runner IP: sweet 1KB challenge, auntmia 403, pornpics
# connection reset, 2026-12-19), direct curl_cffi is the fallback.


def is_challenge(html):
    low = (html or "").lower()
    return any(k in low for k in ("just a moment", "cf-challenge",
                                  "challenge-platform", "captcha",
                                  "attention required", "enable javascript"))


def _is_gallery(url):
    from urllib.parse import urlparse
    host = urlparse(url).netloc.lower().split(":")[0]
    return any(host == h or host.endswith("." + h) for h in GALLERY_HOSTS)


def worker_fetch(url):
    """POST /runner/fetch on our Worker (RUNNER_KEY auth). Returns
    fetch2-shaped dict with path='worker', or None if not configured."""
    if not WORKER_BASE or not os.environ.get("RUNNER_KEY"):
        return None
    try:
        r = requests.post(WORKER_BASE.rstrip("/") + "/runner/fetch",
                          json={"url": url},
                          headers={"X-Runner-Key": os.environ["RUNNER_KEY"]},
                          timeout=40)
        d = r.json()
        return {"status": int(d.get("status") or 0), "text": d.get("html") or "",
                "final": d.get("final") or url, "err": d.get("error") or "",
                "path": "worker"}
    except Exception as e:
        return {"status": 0, "text": "", "final": url,
                "err": f"worker-fetch {type(e).__name__}: {str(e)[:160]}",
                "path": "worker"}


def _attempt_note(r):
    if r["status"]:
        return (f"{r.get('path','direct')}→{r['status']}"
                f"({len(r['text'])//1024}KB"
                + (",چالش" if is_challenge(r["text"]) else "") + ")")
    return f"{r.get('path','direct')}→خطا({r['err'][:80]})"


def make_session():
    """curl_cffi with Chrome TLS impersonation when available (runner
    workflow installs it); plain requests fallback. ENGINE is reported
    in diagnostics so Carter can see which path actually ran."""
    global ENGINE
    try:
        from curl_cffi import requests as cffi_requests
        ENGINE = "curl_cffi/chrome"
        return cffi_requests.Session(impersonate="chrome124")
    except Exception:
        ENGINE = "requests"
        return requests.Session()


def _warm(session, url):
    """Session warm-up: GET homepage first so cookies/consent are set
    before the album request, like a real browser visit."""
    from urllib.parse import urlparse
    origin = f"{urlparse(url).scheme}://{urlparse(url).netloc}/"
    if origin in _WARMED or url == origin:
        return
    _WARMED.add(origin)
    try:
        session.get(origin, headers=HEADERS, timeout=TIMEOUT, allow_redirects=True)
    except Exception:
        pass


def _is_http2_error(err):
    e = str(err).lower()
    return ("curl: (92)" in e or "http/2" in e or "http2" in e
            or "stream" in e and "reset" in e)


def fetch2(url, session=None, referer=None):
    """Returns dict(status, text, final, err). status 0 = network error,
    err = FULL exception (curl code visible, never truncated to 'HTTP 0').
    Retries: 403 -> Google referer; curl(92)/HTTP2 reset or network error
    -> forced HTTP/1.1 (curl_cffi http_version='v1'), which fixes
    pornpics/sweet stream resets from the runner."""
    from urllib.parse import urlparse
    attempts = []
    if _is_gallery(url):
        w = worker_fetch(url)
        if w is not None:
            attempts.append(_attempt_note(w))
            if w["status"] == 200 and not is_challenge(w["text"]):
                return {**w, "attempts": attempts}
            if w["status"] == 404:
                return {**w, "attempts": attempts}
            # challenged/blocked/error via worker too -> direct fallback
    origin = f"{urlparse(url).scheme}://{urlparse(url).netloc}/"
    headers = {**HEADERS, "Referer": referer or origin}
    sess = session or requests
    if session is not None:
        _warm(session, url)
    last = {"status": 0, "text": "", "final": url, "err": ""}
    http1 = False
    for attempt in range(3):
        try:
            kw = {"headers": headers, "timeout": TIMEOUT, "allow_redirects": True}
            if http1:
                kw["http_version"] = "v1"  # curl_cffi: force HTTP/1.1
            try:
                r = sess.get(url, **kw)
            except TypeError:
                kw.pop("http_version", None)  # plain requests/mock session
                r = sess.get(url, **kw)
            if r.status_code == 403 and attempt == 0:
                headers = {**headers, "Referer": "https://www.google.com/"}
                continue
            out = {"status": r.status_code, "text": r.text or "",
                   "final": r.url, "err": "", "http1": http1, "path": "direct"}
            attempts.append(_attempt_note(out))
            return {**out, "attempts": attempts}
        except Exception as e:
            last = {"status": 0, "text": "", "final": url,
                    "err": f"{type(e).__name__}: {str(e)[:220]}"}
            if not http1 and (_is_http2_error(e) or attempt == 0):
                http1 = True  # one HTTP/1.1 retry on any network failure
                continue
            break
    attempts.append(_attempt_note({**last, "path": "direct"}))
    return {**last, "path": "direct", "attempts": attempts}


def fetch(url, session=None, referer=None):
    r = fetch2(url, session, referer)
    return r["status"], r["text"] or r["err"], r["final"]


def _short(url):
    from urllib.parse import urlparse
    p = urlparse(url)
    s = p.path + (("?" + p.query) if p.query else "")
    return s if len(s) <= 90 else "…" + s[-89:]


def _page_note(r):
    """Evidence for a 200 that yielded nothing: size, title, challenge?"""
    html = r["text"]
    att = (" [" + "، ".join(r["attempts"]) + "]") if r.get("attempts") else ""
    return (f"{len(html) // 1024}KB"
            + (", صفحه چالش/کپچا" if is_challenge(html) else "")
            + f", تیتر: {page_title(html)[:60] or '—'}{att}")


def page_title(html):
    m = re.search(r'<meta[^>]+property=["\']og:title["\'][^>]+content=["\']([^"\']+)', html, re.I)
    if not m:
        m = re.search(r"<title[^>]*>([^<]+)</title>", html, re.I)
    if not m:  # r.jina.ai reader markdown: "Title: ..." header line
        m = re.search(r"^Title:\s*(.+)$", html or "", re.I | re.M)
    return unescape(m.group(1)).strip() if m else ""


def parse_film_title(raw):
    """'Fake College - Katy Rose & Daruma Rai - STUCK in a Desk Chair' ->
    studio, [stars], title. Separators: ' - ', ' – ', ' | '."""
    raw = re.sub(r"\s+", " ", unescape(raw or "")).strip()
    raw = re.sub(r"\s*[-|]\s*(nablog|naughty\s*blog.*|free.*|watch.*)$", "", raw, flags=re.I)
    raw = re.sub(r"\s*\bNABLOG\b\s*$", "", raw, flags=re.I).strip(" -|")
    # 'Only Tarts with Lika Lovelle in Santa\'s Little Slut'
    m = re.match(r"^(.+?)\s+with\s+(.+?)\s+in\s+(.+)$", raw, re.I)
    if m:
        stars = [x.strip() for x in re.split(r"\s*(?:&|,| and )\s*", m.group(2)) if x.strip()]
        return m.group(1).strip(), stars, m.group(3).strip()
    parts = [p.strip() for p in re.split(r"\s+[-–—|]\s+", raw) if p.strip()]
    if len(parts) >= 3:
        studio, stars_raw, title = parts[0], parts[1], " - ".join(parts[2:])
    elif len(parts) == 2:
        studio, stars_raw, title = parts[0], "", parts[1]
    else:
        return "", [], raw
    stars = [s.strip() for s in re.split(r"\s*(?:&|,| and )\s*", stars_raw) if s.strip()]
    # If middle part looks like a title (many words, no name shape), keep as title.
    if stars and len(stars_raw.split()) > 6:
        title = (stars_raw + " - " + title).strip(" -")
        stars = []
    return studio, stars, title


def extract_images(html, base_url):
    """Album photo URLs in page order, deduped, junk filtered."""
    urls = []
    cands = [m.group(1) for m in re.finditer(
        r'<img[^>]+(?:data-src|data-lazy-src|data-original|src)=["\']([^"\']+)["\']', html, re.I)]
    for m in re.finditer(r'srcset=["\']([^"\']+)["\']', html, re.I):
        entries = []
        for part in m.group(1).split(","):
            bits = part.strip().split()
            if not bits:
                continue
            w = 0
            if len(bits) > 1:
                wm = re.match(r"(\d+)w", bits[1])
                xm = re.match(r"([\d.]+)x", bits[1])
                w = int(wm.group(1)) if wm else int(float(xm.group(1)) * 1000) if xm else 0
            entries.append((w, bits[0]))
        if entries:  # largest srcset variant only, never the thumb
            cands.append(max(entries)[1])
    cands += [m.group(1) for m in re.finditer(
        r'<a[^>]+href=["\']([^"\']+\.(?:jpe?g|webp|png)(?:\?[^"\']*)?)["\']', html, re.I)]
    # r.jina.ai reader markdown: ![alt](url) and bare image URLs
    cands += [m.group(1) for m in re.finditer(
        r'!\[[^\]]*\]\((https?://[^)\s]+)\)', html)]
    cands += [m.group(1) for m in re.finditer(
        r'(?<![\w"\'(])(https?://[^\s"\'<>]+\.(?:jpe?g|webp|png)(?:\?[^\s"\'<>]*)?)', html, re.I)]
    for raw_u in cands:
        u = urljoin(base_url, unescape(raw_u))
        low = u.lower()
        if not re.search(r"\.(jpe?g|webp|png)(\?|$)", low):
            continue
        if any(k in low for k in ("logo", "icon", "avatar", "banner", "sprite",
                                  "placeholder", "loading", "favicon", "button")):
            continue
        if u not in urls:
            urls.append(u)
    # Prefer full-size over thumbs when both exist (same stem, bigger marker).
    def score(u):
        low = u.lower()
        s = 0
        if re.search(r"(thumb|small|preview|_t\.|/t_|150x|200x|300x)", low):
            s -= 2
        if re.search(r"(full|large|original|1200|1600|1920|2048)", low):
            s += 2
        return s
    # Keep album order (early = clothed heuristic) but drop thumb duplicates
    # when a larger twin of the same stem is present.
    stems = {}
    for u in urls:
        stem = re.sub(r"(_thumb|_small|thumb|small|preview|-\d+x\d+)", "", u.lower())
        if stem not in stems or score(u) > score(stems[stem]):
            stems[stem] = u
    keep = set(stems.values())
    return [u for u in urls if u in keep]


_JUNK_SEGMENTS = {"u", "auth", "login", "logout", "signup", "sign-up",
                  "register", "join", "account", "profile", "settings",
                  "privacy", "terms", "dmca", "contact", "about", "faq",
                  "premium", "subscribe", "cart", "checkout"}


def is_junk_link(url):
    """Auth/login/account links are NEVER galleries (auntmia live bug:
    the one 'related' link was /u/auth.php?do=google&r=/search/...)."""
    from urllib.parse import urlparse
    p = urlparse(str(url))
    if p.scheme not in ("http", "https"):
        return True
    segs = [x.lower() for x in p.path.split("/") if x]
    if any(seg in _JUNK_SEGMENTS for seg in segs):
        return True
    low = (p.path + "?" + p.query).lower()
    return any(k in low for k in ("auth.php", "login", "signup", "sign-up",
                                  "register", "do=google", "oauth"))


def album_links(html, base_url, needles):
    """Links on a search page whose href contains a needle slug.
    Junk (auth/login) and listing links are excluded."""
    out = []
    for m in re.finditer(r'href=["\']([^"\']+)["\']', html, re.I):
        u = urljoin(base_url, unescape(m.group(1)))
        low = u.lower()
        if is_junk_link(u) or is_listing_url(u):
            continue
        if any(n and n in low for n in needles) and u not in out:
            out.append(u)
    # r.jina.ai markdown links [text](url)
    for m in re.finditer(r'(?<!!)\[[^\]]*\]\((https?://[^)\s]+)\)', html or ""):
        u = unescape(m.group(1))
        if is_junk_link(u) or is_listing_url(u):
            continue
        if any(n and n in u.lower() for n in needles) and u not in out:
            out.append(u)
    return out


def gallery_links(html, base_url, film):
    """Real gallery candidates from a search/model/channel page.

    Gallery hrefs often do NOT contain the model slug (babesandgirls
    live: search 200, 0 related links) — the model name sits in the
    anchor text / title / img alt instead. Score href+anchor together:
    model in href, model in anchor text, studio/title words, and
    gallery-ish path shapes (/galleries/, /gallery/, /set/, numeric id).
    Auth/login and listing links are rejected outright. Strict album
    verification still happens in try_album — this only widens the
    candidate pool, never the acceptance bar."""
    from urllib.parse import urlparse
    models = [_flat(s) for s in film["stars"] if _flat(s)]
    studio = _flat(film["studio"])
    title_words = [w for w in slugify(film["title"]).split("-") if len(w) > 3]
    scored = {}
    anchors = []
    for m in re.finditer(r'<a\b([^>]*)>(.*?)</a>', html or "", re.I | re.S):
        attrs, inner = m.group(1), m.group(2)
        hm = re.search(r'href=["\']([^"\']+)["\']', attrs, re.I)
        if not hm:
            continue
        text = re.sub(r"<[^>]+>", " ", inner)
        for am in re.finditer(r'(?:title|aria-label|alt)=["\']([^"\']+)["\']',
                              attrs + " " + inner, re.I):
            text += " " + am.group(1)
        anchors.append((hm.group(1), unescape(text)))
    for m in re.finditer(r'(?<!!)\[([^\]]*)\]\((https?://[^)\s]+)\)', html or ""):
        anchors.append((m.group(2), m.group(1)))  # jina markdown
    for href, text in anchors:
        u = urljoin(base_url, unescape(href))
        if is_junk_link(u) or is_listing_url(u):
            continue
        p = urlparse(u)
        segs = [x for x in p.path.split("/") if x]
        if not segs:
            continue
        href_flat, text_flat = _flat(u), _flat(text)
        score = 0
        if any(mo in href_flat for mo in models):
            score += 4
        if any(mo in text_flat for mo in models):
            score += 3
        if studio and (studio in href_flat or studio in text_flat):
            score += 2
        score += sum(1 for w in title_words
                     if w in href_flat or w in text_flat)
        if re.search(r"/(galleries|gallery|sets?|albums?|photos?|pics?)/",
                     p.path, re.I):
            score += 1
        if re.search(r"\d{3,}", p.path):
            score += 1
        # Need a model signal (href or anchor) — studio/title alone on a
        # channel page would follow every gallery on it.
        if not (any(mo in href_flat for mo in models)
                or any(mo in text_flat for mo in models)):
            continue
        if u not in scored or score > scored[u]:
            scored[u] = score
    return [u for u, _ in sorted(scored.items(),
                                  key=lambda kv: -kv[1])]


def _flat(s):
    return re.sub(r"[^a-z0-9]", "", slugify(s))


_LISTING_SEGMENTS = {"search", "tag", "tags", "category", "categories",
                     "models", "model", "pornstars", "pornstar", "channels",
                     "channel", "studios", "studio", "galleries-index"}


def is_listing_url(url):
    """Search/listing pages are NEVER albums (babesandgirls live bug:
    /search/only-tarts-lika-lovelle was accepted with 79 ad photos)."""
    from urllib.parse import parse_qs, urlparse
    p = urlparse(str(url))
    segs = [x.lower() for x in p.path.split("/") if x]
    if any(seg in _LISTING_SEGMENTS for seg in segs):
        return True
    qs = parse_qs(p.query)
    return any(k in qs for k in ("q", "s", "search", "query"))


def album_matches(url, html, film):
    """Strict: page URL/title must contain a model AND (studio or title
    words). Prevents generic/ad galleries (babesandgirls live bug)."""
    if is_listing_url(url):
        return False
    hay = _flat(url + " " + page_title(html))
    models = [_flat(s) for s in film["stars"] if _flat(s)]
    if models and not any(m in hay for m in models):
        return False
    studio = _flat(film["studio"])
    title_words = [w for w in slugify(film["title"]).split("-") if len(w) > 3]
    if studio and studio in hay:
        return True
    hits = sum(1 for w in title_words if w in hay)
    return hits >= max(1, min(2, len(title_words)))


def filter_album_images(imgs, film):
    """Verified-album photos. The album PAGE already passed the strict
    match (model + studio/title in URL/title), so its photos ARE album
    photos — the old filter kept only the 2 URL-tagged ones out of 42
    jina-markdown photos (live 2026-12-19, covers were tiny thumbs).
    Rules: dominant same-directory cluster or dominant host (>=50% of
    >=8 photos) is the album set; URL-tagged photos join it; minority
    other-host banners/ads and junk keywords are excluded. Small
    scattered sets still need >=2 tagged or a >=60% cluster, else []
    (wrong cover worse than none)."""
    if not imgs:
        return []
    from urllib.parse import urlparse
    from collections import Counter
    tokens = set()
    for s_ in film["stars"]:
        tokens.update(w for w in slugify(s_).split("-") if len(w) > 2)
    if _flat(film["studio"]):
        tokens.add(_flat(film["studio"]))
    tokens.update(w for w in slugify(film["title"]).split("-") if len(w) > 3)
    tagged = [u for u in imgs if any(t in _flat(u) for t in tokens)]
    def directory(u):
        pp = urlparse(u)
        return pp.netloc + pp.path.rsplit("/", 1)[0]
    def host(u):
        return urlparse(u).netloc
    junk = ("banner", "advert", "/ads/", "adserver", "promo", "logo",
            "icon", "avatar", "sprite", "placeholder")
    clean = [u for u in imgs if not any(k in u.lower() for k in junk)]
    pool = clean or imgs
    top_dir, dir_count = Counter(directory(u) for u in pool).most_common(1)[0]
    cluster = [u for u in pool if directory(u) == top_dir]
    top_host, host_count = Counter(host(u) for u in pool).most_common(1)[0]
    host_set = [u for u in pool if host(u) == top_host]
    # Large verified album: dominant host = album CDN, minority = ads.
    if len(pool) >= 8 and host_count >= len(pool) * 0.5:
        keep = set(host_set) | set(tagged)
        return [u for u in imgs if u in keep]
    if dir_count >= 2 and dir_count >= len(pool) * 0.6:
        keep = set(cluster) | set(tagged)
        return [u for u in imgs if u in keep]
    if len(tagged) >= 2:
        return tagged
    return []

def try_album(url, session=None, film=None):
    """Fetch candidate album page -> (status, images, detail).
    Detail is evidence: status/exception, page size/title/challenge,
    raw vs filtered image counts, strict-match verdict."""
    if is_listing_url(url):
        return 200, [], f"{_short(url)} → صفحه جستجو/لیست است، آلبوم نیست (رد شد)"
    r = fetch2(url, session)
    status, html, final = r["status"], r["text"], r["final"]
    if status != 200:
        att = (" [" + "، ".join(r["attempts"]) + "]") if r.get("attempts") else ""
        return status, [], f"{_short(url)} → {status or r['err']}{att}"
    if film is not None and not album_matches(final, html, film):
        return status, [], (f"{_short(url)} → 200 ولی تطابق دقیق نداشت "
                            f"({_page_note(r)})")
    raw = extract_images(html, final)
    imgs = filter_album_images(raw, film) if film is not None else raw
    note = ""
    if len(imgs) < 2 <= len(raw):
        note = "، عکس‌ها الگوی آلبوم نداشتند (تأیید نشد، رد شد)"
    return status, imgs, (f"{_short(url)} → 200، عکس خام {len(raw)}"
                          f" ← قابل‌استفاده {len(imgs)}{note} ({_page_note(r)})")


def sweet_candidates(film):
    """Direct album URL variants: studio flat AND hyphenated
    (onlytarts / only-tarts, fakecollege / fake-college), title slug
    variants (santas-little-slut / santa-little-slut)."""
    studio_slug = slugify(film["studio"])
    studio_flat = studio_slug.replace("-", "")
    title_slug = slugify(film["title"])
    title_variants = [title_slug]
    # possessive fallback: santas -> santa
    alt = re.sub(r"(^|-)santas(-|$)", r"\1santa\2", title_slug)
    if alt != title_slug:
        title_variants.append(alt)
    out = []
    for star in film["stars"] or [""]:
        m = slugify(star)
        if not m:
            continue
        for studio in dict.fromkeys([studio_flat, studio_slug]):
            if not studio:
                continue
            for t in title_variants:
                if t:
                    out.append(f"https://sweet-pornstars.com/{m}/{m}-{studio}-{t}/")
        out.append(f"https://sweet-pornstars.com/{m}/{m}-{studio_flat}/")
    out = list(dict.fromkeys(out))
    if out:  # www + no-trailing-slash variants of the likeliest URL
        first = out[0]
        out += [first.replace("https://sweet", "https://www.sweet"),
                first.rstrip("/")]
    return list(dict.fromkeys(out))


def jina_fetch(url, session=None):
    """Reader-proxy fallback: https://r.jina.ai/<url> returns markdown.
    sweet-pornstars serves a 1KB challenge to BOTH the runner IP and
    the Worker edge (2026-12-19), so a third fetch path is needed.
    Worker first (its IP may pass jina limits), direct fallback.
    Returns fetch2-shaped dict; path labels the jina route taken."""
    jurl = "https://r.jina.ai/" + url
    attempts = []
    w = worker_fetch(jurl)
    if w is not None:
        w = {**w, "path": "jina-worker"}
        attempts.append(_attempt_note(w))
        if w["status"] == 200 and not is_challenge(w["text"]):
            return {**w, "attempts": attempts}
    r = fetch2(jurl, session, referer="https://www.google.com/")
    r = {**r, "path": "jina-direct"}
    attempts.append(_attempt_note(r))
    return {**r, "attempts": attempts}


def try_album_jina(url, session, film):
    """Album via jina markdown: same strict match + verified-photo bar
    as try_album. Detail carries the jina path as evidence."""
    r = jina_fetch(url, session)
    att = (" [" + "، ".join(r["attempts"]) + "]") if r.get("attempts") else ""
    if r["status"] != 200:
        return r["status"], [], f"jina {_short(url)} → {r['status'] or r['err']}{att}"
    if film is not None and not album_matches(url, r["text"], film):
        return 200, [], (f"jina {_short(url)} → 200 ولی تطابق دقیق نداشت "
                         f"({_page_note(r)})")
    raw = extract_images(r["text"], url)
    imgs = filter_album_images(raw, film) if film is not None else raw
    note = ""
    if len(imgs) < 2 <= len(raw):
        note = "، عکس‌ها الگوی آلبوم نداشتند (تأیید نشد، رد شد)"
    return 200, imgs, (f"jina {_short(url)} → 200، عکس خام {len(raw)}"
                       f" ← قابل‌استفاده {len(imgs)}{note} ({_page_note(r)})")


def search_sweet_jina(film, session, detail):
    """Jina phase: likeliest direct album, then model-page and search
    link scans from jina markdown. Appends evidence to detail; returns
    found-tuple or None."""
    for url in sweet_candidates(film)[:2]:
        st, imgs, d = try_album_jina(url, session, film)
        detail.append(d)
        if st == 200 and len(imgs) >= 2:
            return ("found", url, imgs,
                    f"از jina، {len(imgs)} عکس\n" + "\n".join(detail))
    studio_flat = slugify(film["studio"]).replace("-", "")
    needles = [studio_flat, slugify(film["studio"]),
               slugify(film["title"])[:24]] + \
              [w for w in slugify(film["title"]).split("-") if len(w) > 3]
    for star in film["stars"]:
        m = slugify(star)
        if not m:
            continue
        r = jina_fetch(f"https://sweet-pornstars.com/{m}/", session)
        if r["status"] != 200:
            detail.append(f"jina صفحه مدل /{m}/ → {r['status'] or r['err']}"
                          + (f" [{'، '.join(r['attempts'])}]" if r.get("attempts") else ""))
            continue
        links = [l for l in album_links(r["text"], f"https://sweet-pornstars.com/{m}/", needles)
                 if f"/{m}/" in l.lower()
                 and l.rstrip("/").lower() != f"https://sweet-pornstars.com/{m}"]
        detail.append(f"jina صفحه مدل /{m}/ → 200 ({_page_note(r)})، "
                      f"{len(links)} لینک مرتبط")
        for link in links[:5]:
            st, imgs, d = try_album_jina(link, session, film)
            detail.append("jina از مدل " + d)
            if st == 200 and len(imgs) >= 2:
                return ("found", link, imgs,
                        f"از jina صفحه مدل، {len(imgs)} عکس\n" + "\n".join(detail))
    if film["stars"]:
        q = quote_plus(film["stars"][0])
        r = jina_fetch(f"https://sweet-pornstars.com/?s={q}", session)
        detail.append(f"jina جستجو ?s={q} → {r['status'] or r['err']}"
                      + (f" ({_page_note(r)})" if r["status"] == 200 else ""))
        if r["status"] == 200:
            links = album_links(r["text"], "https://sweet-pornstars.com/", needles)
            detail.append(f"jina جستجو {len(links)} لینک مرتبط داد")
            for link in links[:3]:
                st, imgs, d = try_album_jina(link, session, film)
                detail.append("jina از جستجو " + d)
                if st == 200 and len(imgs) >= 2:
                    return ("found", link, imgs,
                            f"از jina جستجو، {len(imgs)} عکس\n" + "\n".join(detail))
    return None


def search_sweet(film, session=None):
    """1) direct album URL variants 2) model page link scan 3) site
    search 4) r.jina.ai reader-proxy phase when challenged (both
    runner and Worker paths get the 1KB challenge). Every attempt is
    logged into the note as evidence."""
    detail = []
    last_status = 0
    challenged = False
    for url in sweet_candidates(film):
        status, imgs, d = try_album(url, session, film)
        detail.append("مستقیم " + d)
        last_status = status
        if "چالش" in d:
            challenged = True
        if status == 200 and len(imgs) >= 2:
            return ("found", url, imgs, f"HTTP 200، {len(imgs)} عکس\n" + "\n".join(detail))
    if challenged:
        found = search_sweet_jina(film, session, detail)
        if found:
            return found
    studio_flat = slugify(film["studio"]).replace("-", "")
    needles = [studio_flat, slugify(film["studio"]),
               slugify(film["title"])[:24]] + \
              [w for w in slugify(film["title"]).split("-") if len(w) > 3]
    for star in film["stars"]:
        m = slugify(star)
        if not m:
            continue
        r = fetch2(f"https://sweet-pornstars.com/{m}/", session)
        last_status = r["status"]
        if r["status"] != 200:
            detail.append(f"صفحه مدل /{m}/ → {r['status'] or r['err']}"
                          + (f" [{'، '.join(r['attempts'])}]" if r.get("attempts") else ""))
            continue
        links = [l for l in album_links(r["text"], r["final"], needles)
                 if f"/{m}/" in l.lower() and l.rstrip("/").lower() != r["final"].rstrip("/").lower()]
        detail.append(f"صفحه مدل /{m}/ → 200 ({_page_note(r)})، "
                      f"{len(links)} لینک مرتبط")
        for link in links[:5]:
            st, imgs, d = try_album(link, session, film)
            detail.append("از مدل " + d)
            if st == 200 and len(imgs) >= 2:
                return ("found", link, imgs,
                        f"از صفحه مدل، {len(imgs)} عکس\n" + "\n".join(detail))
    if film["stars"]:
        q = quote_plus(film["stars"][0])
        r = fetch2(f"https://sweet-pornstars.com/?s={q}", session)
        detail.append(f"جستجو ?s={q} → {r['status'] or r['err']}"
                      + (f" ({_page_note(r)})" if r["status"] == 200 else ""))
        if r["status"] == 200:
            links = album_links(r["text"], r["final"], needles)
            detail.append(f"جستجو {len(links)} لینک مرتبط داد")
            for link in links[:3]:
                st, imgs, d = try_album(link, session, film)
                detail.append("از جستجو " + d)
                if st == 200 and len(imgs) >= 2:
                    return ("found", link, imgs,
                            f"از جستجوی سایت، {len(imgs)} عکس\n" + "\n".join(detail))
            if not challenged:  # last resort: reader proxy
                found = search_sweet_jina(film, session, detail)
                if found:
                    return found
            return ("notfound", "", [],
                    "پیدا نشد\n" + "\n".join(detail))
        if not challenged:
            found = search_sweet_jina(film, session, detail)
            if found:
                return found
        st = r["status"]
        return ("blocked" if st in (403, 429, 503)
                else "notfound" if st == 404 else "error", "", [],
                f"HTTP {st}\n" + "\n".join(detail))
    if not challenged:
        found = search_sweet_jina(film, session, detail)
        if found:
            return found
    return ("notfound" if last_status == 404 else "blocked" if last_status in (403, 429, 503) else "error",
            "", [], f"آدرس مستقیم آلبوم HTTP {last_status}\n" + "\n".join(detail))


def search_generic(site, search_urls, film, session=None):
    """Search/model/channel pages -> gallery candidates (href OR anchor
    text carries the model; auth/login junk rejected) -> strict album
    verification per candidate. A blocked URL no longer aborts the
    site: remaining pages (channel/model) may still answer."""
    detail, last = [], "بدون نتیجه"
    blocked = 0
    seen_links = set()
    for surl in search_urls:
        r = fetch2(surl, session)
        if r["status"] != 200:
            detail.append(f"{_short(surl)} → {r['status'] or r['err']}"
                          + (f" [{'، '.join(r['attempts'])}]" if r.get("attempts") else ""))
            last = f"HTTP {r['status']}"
            if r["status"] in (403, 429, 503):
                blocked += 1
            continue
        links = [l for l in gallery_links(r["text"], r["final"], film)
                 if site.split(".")[0] in l.lower()
                 and l.rstrip("/").lower() != r["final"].rstrip("/").lower()
                 and l not in seen_links][:6]
        seen_links.update(links)
        detail.append(f"{_short(surl)} → 200 ({_page_note(r)})، "
                      f"{len(links)} لینک گالری مرتبط")
        if not links:
            last = "جستجو نتیجه‌ای نداشت"
            continue
        for link in links:
            st, imgs, d = try_album(link, session, film)
            detail.append("آلبوم " + d)
            if st == 200 and len(imgs) >= 2:
                return ("found", link, imgs,
                        f"{len(imgs)} عکس\n" + "\n".join(detail))
        last = "نتیجه‌ها با مدل/فیلم تطابق دقیق نداشتند (رد شدند)"
    if blocked and blocked == len(search_urls):
        return ("blocked", "", [], last + "\n" + "\n".join(detail))
    return ("notfound", "", [], last + "\n" + "\n".join(detail))


def og_image(html):
    m = re.search(r'<meta[^>]+property=["\']og:image["\'][^>]+content=["\']([^"\']+)', html, re.I)
    if not m:
        m = re.search(r'<meta[^>]+content=["\']([^"\']+)["\'][^>]+property=["\']og:image["\']', html, re.I)
    return unescape(m.group(1)).strip() if m else ""


# ---------------------------------------------------------------- NaughtyBlog
# Known studios by slug (longest-prefix match). Extensible: add slug ->
# display name. 'only-tarts' was MISSING (only 'onlytarts' existed in the
# Worker list) -> studio parsed as nothing and the whole slug became the
# "title" (live bug 2026-12-19).
KNOWN_STUDIOS = {
    "only-tarts": "Only Tarts", "onlytarts": "Only Tarts",
    "fake-college": "Fake College", "fake-taxi": "Fake Taxi",
    "fake-hostel": "Fake Hostel", "fake-driving-school": "Fake Driving School",
    "fake-agent": "Fake Agent", "fake-hospital": "Fake Hospital",
    "brazzers": "Brazzers", "reality-kings": "Reality Kings",
    "bangbros": "BangBros", "naughty-america": "Naughty America",
    "digital-playground": "Digital Playground", "teamskeet": "TeamSkeet",
    "team-skeet": "TeamSkeet", "mofos": "Mofos", "vixen": "Vixen",
    "blacked": "Blacked", "tushy": "Tushy", "deeper": "Deeper",
    "slayed": "Slayed", "evil-angel": "Evil Angel",
    "jules-jordan": "Jules Jordan", "adult-time": "Adult Time",
    "sexart": "SexArt", "x-art": "X-Art", "nubiles": "Nubiles",
    "babes": "Babes", "twistys": "Twistys", "metart": "MetArt",
    "wowgirls": "WowGirls", "lesbea": "Lesbea",
    "girlfriends-films": "Girlfriends Films",
    "sweetheart-video": "Sweetheart Video", "pure-taboo": "Pure Taboo",
    "mommy-blows-best": "Mommy Blows Best", "property-sex": "Property Sex",
    "freeuse": "Freeuse", "family-strokes": "Family Strokes",
    "shoplyfter": "Shoplyfter", "spyfam": "SpyFam",
    "dad-crush": "Dad Crush", "sister-swap": "Sister Swap",
    "daughter-swap": "Daughter Swap", "mom-swap": "Mom Swap",
    "cum4k": "Cum4K", "public-agent": "Public Agent",
    "public-pickups": "Public Pickups", "tube8": "Tube8",
    "kink": "Kink", "wicked": "Wicked", "newsensations": "New Sensations",
    "new-sensations": "New Sensations", "girlsway": "Girlsway",
    "girls-way": "Girlsway", "sweet-sinner": "Sweet Sinner",
    "mile-high": "Mile High", "zero-tolerance": "Zero Tolerance",
    "3rd-degree": "3rd Degree", "doghouse-digital": "Doghouse Digital",
    "devils-film": "Devil's Film", "penthouse": "Penthouse",
    "hustler": "Hustler", "playboy": "Playboy", "score": "Score",
    "ftv-girls": "FTV Girls", "atk": "ATK", "joymii": "Joymii",
    "eroticax": "EroticaX", "wow-girls": "WowGirls",
}


def parse_slug(slug):
    """Slug fallback when the NB page cannot be fetched. Studio ONLY if in
    KNOWN_STUDIOS (never guess); remaining tokens: 2 = one model, even
    count = model pairs, odd >2 = first pair model + rest = title.
    Title is '' when unknown — never the slug rest (live bug)."""
    slug = slugify(slug or "")
    if not slug:
        return "", [], ""
    for st in sorted(KNOWN_STUDIOS, key=len, reverse=True):
        if slug == st or slug.startswith(st + "-"):
            rest = slug[len(st):].strip("-")
            toks = [t for t in rest.split("-") if t]
            tc = lambda ts: " ".join(t.capitalize() for t in ts)
            if len(toks) == 2:
                return KNOWN_STUDIOS[st], [tc(toks)], ""
            if len(toks) >= 4 and len(toks) % 2 == 0:
                return KNOWN_STUDIOS[st], [tc(toks[i:i+2]) for i in range(0, len(toks), 2)], ""
            if len(toks) > 2:
                return KNOWN_STUDIOS[st], [tc(toks[:2])], tc(toks[2:])
            if len(toks) == 1:
                return KNOWN_STUDIOS[st], [tc(toks)], ""
            return KNOWN_STUDIOS[st], [], ""
    return "", [], ""


def nb_title_candidates(html):
    out = []
    for pat in (r'<meta[^>]+property=["\']og:title["\'][^>]+content=["\']([^"\']+)',
                r'<meta[^>]+content=["\']([^"\']+)["\'][^>]+property=["\']og:title["\']',
                r"<title[^>]*>([^<]+)</title>",
                r"<h1[^>]*>(.*?)</h1>"):
        m = re.search(pat, html, re.I | re.S)
        if m:
            t = unescape(re.sub(r"<[^>]+>", " ", m.group(1))).strip()
            t = re.sub(r"\s+", " ", t)
            if t and t not in out:
                out.append(t)
    return out


def nb_image(html, base_url):
    """og:image -> twitter:image -> JSON-LD image -> first large article
    img. Reverse engines must run if ANY image URL exists."""
    pats = (r'<meta[^>]+property=["\']og:image(?::url)?["\'][^>]+content=["\']([^"\']+)',
            r'<meta[^>]+content=["\']([^"\']+)["\'][^>]+property=["\']og:image(?::url)?["\']',
            r'<meta[^>]+name=["\']twitter:image["\'][^>]+content=["\']([^"\']+)',
            r'<meta[^>]+content=["\']([^"\']+)["\'][^>]+name=["\']twitter:image["\']',
            r'"image"\s*:\s*"(https?://[^"]+\.(?:jpe?g|webp|png)[^"]*)"',
            r'"image"\s*:\s*\[\s*"(https?://[^"]+)"')
    for pat in pats:
        m = re.search(pat, html, re.I)
        if m:
            return urljoin(base_url, unescape(m.group(1)).replace("\\/", "/"))
    # first large img in article: wp-content/uploads, not logo/avatar,
    # prefer explicit big width or -WIDTHxHEIGHT filename
    best, best_score = "", -1
    for m in re.finditer(r'<img[^>]+>', html, re.I):
        tag = m.group(0)
        src = re.search(r'(?:data-src|data-lazy-src|src)=["\']([^"\']+)["\']', tag, re.I)
        if not src:
            continue
        u = urljoin(base_url, unescape(src.group(1)))
        low = u.lower()
        if any(k in low for k in ("logo", "avatar", "icon", "favicon", "banner", "sprite")):
            continue
        if not re.search(r"\.(jpe?g|webp|png)(\?|$)", low):
            continue
        score = 0
        wm = re.search(r'width=["\']?(\d+)', tag, re.I)
        if wm:
            score += int(wm.group(1))
        dm = re.search(r"-(\d{3,4})x(\d{3,4})\.", low)
        if dm:
            score += int(dm.group(1))
        if "wp-content/uploads" in low:
            score += 500
        if score > best_score:
            best, best_score = u, score
    return best


def nb_url_variants(url):
    """Original + .st/.me + www/non-www variants of a NaughtyBlog URL."""
    from urllib.parse import urlparse, urlunparse
    p = urlparse(str(url).strip())
    host = p.netloc.lower()
    base = re.sub(r"^www\.", "", host)
    hosts = []
    for h in (host, base, "www." + base):
        if h not in hosts:
            hosts.append(h)
    for dom in ("naughtyblog.st", "naughtyblog.me"):
        for h in (dom, "www." + dom):
            if h not in hosts:
                hosts.append(h)
    return [urlunparse((p.scheme or "https", h, p.path, "", "", ""))
            for h in hosts]


def fetch_naughtyblog(url, slug="", session=None):
    """Try every NB domain variant; parse studio/stars/title + image.
    Returns (film, image_url, diag_lines). Slug fallback fills gaps;
    title NEVER falls back to slug rest text."""
    from urllib.parse import urlparse
    if not slug:
        slug = [x for x in urlparse(str(url)).path.split("/") if x]
        slug = slug[-1] if slug else ""
    s_studio, s_stars, s_title = parse_slug(slug)
    film = {"studio": s_studio, "stars": s_stars, "title": s_title}
    image_url, lines = "", []
    for variant in nb_url_variants(url):
        r = fetch2(variant, session, referer="https://www.google.com/")
        host = urlparse(variant).netloc
        if r["status"] != 200:
            lines.append(f"ناتی‌بلاگ {host} → {r['status'] or r['err']}")
            continue
        html = r["text"]
        parsed = ("", [], "")
        for cand in nb_title_candidates(html):
            parsed = parse_film_title(cand)
            if parsed[0] or parsed[1]:
                break
        if parsed[0]:
            film["studio"] = parsed[0]
        if parsed[1]:
            film["stars"] = parsed[1]
        if parsed[2] and parsed[2].lower() not in (
                " ".join(film["stars"]).lower(),):
            film["title"] = parsed[2]
        image_url = nb_image(html, r["final"])
        lines.append(f"ناتی‌بلاگ {host} → 200 ({_page_note(r)})، "
                     f"عکس: {'دارد' if image_url else 'ندارد'}")
        if image_url and (film["studio"] or film["stars"]):
            break
    if not film["title"] and s_title:
        film["title"] = s_title
    return film, image_url, lines



REVERSE_ENGINES = [
    ("Google Lens", "lens",
     "https://lens.google.com/uploadbyurl?url={q}", "https://www.google.com/"),
    ("Yandex Images", "yandex",
     "https://yandex.com/images/search?rpt=imageview&url={q}",
     "https://yandex.com/images/"),
    ("Bing Visual", "bing",
     "https://www.bing.com/images/search?q=imgurl:{q}&view=detailv2&iss=sbi",
     "https://www.bing.com/images/"),
    ("TinEye", "tineye",
     "https://tineye.com/search?url={q}", "https://tineye.com/"),
]
_ENGINE_HOSTS = ("google.", "lens.google.", "yandex.", "ya.ru", "bing.com",
                 "microsoft.com", "tineye.com", "gstatic.com", "ytimg.com")
_CAPTCHA = ("captcha", "unusual traffic", "/sorry/", "detected unusual",
            "are you a robot", "showcaptcha", "verify you are human",
            "cf-challenge", "just a moment", "attention required",
            "enable javascript and cookies")


def _result_links(html, film):
    """Result links from a reverse-engine page: unwrap redirect params,
    keep the 4 gallery hosts + any album-like page (URL carries model
    slug or studio+title words). Engine/self links dropped."""
    from urllib.parse import parse_qs, unquote, urlparse
    needles = [slugify(x) for x in film["stars"]] + [_flat(film["studio"])]
    title_words = [w for w in slugify(film["title"]).split("-") if len(w) > 3]
    links = []
    raw = re.findall(r'href=["\']([^"\']+)["\']', html, re.I)
    raw += re.findall(r'"(?:url|link|href|source_url|page_url)"\s*:\s*"(https?://[^"]+)"', html)
    for u in raw:
        u = unescape(u).replace("\\/", "/")
        qs = parse_qs(urlparse(u).query)
        for k in ("q", "url", "u", "imgurl", "rurl", "target"):
            v = qs.get(k, [""])[0]
            if v.startswith("http"):
                u = unquote(v); break
        host = urlparse(u).netloc.lower()
        if not host or any(h in host for h in _ENGINE_HOSTS):
            continue
        flat = _flat(u)
        gallery = any(host == h or host.endswith("." + h) for h in GALLERY_HOSTS)
        album_like = (any(n and _flat(n) in flat for n in needles)
                      or sum(1 for w in title_words if w in flat) >= 2)
        if (gallery or album_like) and not is_listing_url(u) \
                and not is_junk_link(u) and u not in links:
            links.append(u)
    # gallery hosts first
    links.sort(key=lambda u: 0 if any(
        urlparse(u).netloc.lower() == h or urlparse(u).netloc.lower().endswith("." + h)
        for h in GALLERY_HOSTS) else 1)
    return links


def search_reverse(name, tag, url_tpl, referer, film, image_url, session=None,
                   image_note=""):
    """Reverse-search the NaughtyBlog photo on one engine. Honest
    found/blocked(captcha)/notfound/error reporting - engines often
    block datacenter IPs and we say so instead of faking."""
    from urllib.parse import quote
    if not image_url:
        return ("notfound", "", [],
                "عکس ناتی‌بلاگ پیدا نشد" + (f" ({image_note})" if image_note else ""))
    detail = [f"عکس منبع: {_short(image_url)}"]
    url = url_tpl.format(q=quote(image_url, safe=""))
    r = fetch2(url, session, referer=referer)
    low = r["text"].lower()
    if r["status"] != 200:
        detail.append(f"{tag} → {r['status'] or r['err']}")
        st = "blocked" if r["status"] in (401, 403, 429, 503) else "error"
        return (st, "", [], f"HTTP {r['status']}\n" + "\n".join(detail))
    if any(k in low for k in _CAPTCHA):
        detail.append(f"{tag} → 200 ولی کپچا/مسدود ({_page_note(r)})")
        return ("blocked", "", [], "کپچا/مسدود\n" + "\n".join(detail))
    links = _result_links(r["text"], film)
    detail.append(f"{tag} → 200 ({_page_note(r)})، {len(links)} لینک گالری/آلبوم‌مانند")
    for link in links[:5]:
        st, imgs, d = try_album(link, session, film)
        from urllib.parse import urlparse
        detail.append("آلبوم " + urlparse(link).netloc + d)
        if st == 200 and len(imgs) >= 2:
            return ("found", link, imgs, f"{len(imgs)} عکس\n" + "\n".join(detail))
    return ("notfound", "", [],
            "نتیجه‌ای به آلبوم این فیلم نرسید\n" + "\n".join(detail))


def search_lens(film, image_url, session=None):
    name, tag, tpl, ref = REVERSE_ENGINES[0]
    return search_reverse(name, tag, tpl, ref, film, image_url, session)


def search_all(film, session=None, image_url="", image_note=""):
    q_model = quote_plus(film["stars"][0]) if film["stars"] else quote_plus(film["title"])
    q_full = quote_plus((film["studio"] + " " + " ".join(film["stars"]) + " " + film["title"]).strip())
    results = {}
    results["sweet-pornstars.com"] = search_sweet(film, session)
    for name, tag, tpl, ref in REVERSE_ENGINES:
        results[name] = search_reverse(name, tag, tpl, ref, film, image_url,
                                       session, image_note=image_note)
    # auntmia: search answered via worker but its only 'related' link
    # was /u/auth.php junk (now rejected); model pages are the other
    # entry point — gallery links parsed from both.
    model_slug = slugify(film["stars"][0]) if film["stars"] else ""
    results["auntmia.com"] = search_generic("auntmia.com", [
        f"https://www.auntmia.com/search/?q={q_model}",
        f"https://www.auntmia.com/models/{model_slug}/" if model_slug else "https://www.auntmia.com/",
        f"https://www.auntmia.com/pornstars/{model_slug}/" if model_slug else "https://www.auntmia.com/",
        f"https://www.auntmia.com/?q={q_full}",
    ], film, session)
    # babesandgirls: canonical host is www; galleries live at root slugs,
    # /models index exists. Search patterns are best-effort; 404s are
    # reported honestly in the diagnostic.
    results["babesandgirls.com"] = search_generic("babesandgirls.com", [
        f"https://www.babesandgirls.com/search?q={q_model}",
        f"https://www.babesandgirls.com/?q={q_model}",
        f"https://www.babesandgirls.com/models/{slugify(film['stars'][0])}" if film["stars"] else "https://www.babesandgirls.com/models",
    ], film, session)
    # pornpics: /?q= search 404s live; /channels/<studio>/ answered
    # 200 real page. Channel + pornstar pages first, gallery links
    # parsed from them; search kept as last resort.
    results["pornpics.com"] = search_generic("pornpics.com", [
        f"https://www.pornpics.com/channels/{slugify(film['studio'])}/",
        f"https://www.pornpics.com/pornstars/{model_slug}/" if model_slug else "https://www.pornpics.com/",
        f"https://www.pornpics.com/?q={q_model}",
    ], film, session)
    return results


def diag_text(results, nb_lines=None):
    icon = {"found": "✅", "notfound": "➖", "blocked": "⛔", "error": "⚠️"}
    label = {"found": "پیدا شد", "notfound": "پیدا نشد", "blocked": "مسدود", "error": "خطا"}
    lines = [f"🔧 موتور fetch: {ENGINE} + worker-first برای گالری‌ها"]
    for l in (nb_lines or []):
        lines.append(f"   • {l}")
    for site in SITES:
        if site not in results:
            continue
        st, _url, _imgs, note = results[site]
        head, _, detail = note.partition("\n")
        lines.append(f"{icon[st]} {site}: {label[st]} ({head})")
        for d in detail.split("\n")[:14]:
            if d.strip():
                lines.append(f"   • {d.strip()}")
    return "\n".join(lines)[:3500]


def pick_photos(results):
    """Earliest album photos first (usually clothed). Prefer the site with
    the most photos; spread picks across the first third of the album."""
    best = None
    for site in SITES:  # SITES order = priority; sweet-pornstars first
        if site not in results:
            continue
        st, url, imgs, _ = results[site]
        if st == "found" and len(imgs) >= 2:
            best = (site, url, imgs)
            break
    if not best:
        return None, []
    site, url, imgs = best
    early = imgs[:max(MAX_OPTIONS, len(imgs) // 3)]
    picks = []
    for i in range(min(MAX_OPTIONS, len(early))):
        idx = round(i * (len(early) - 1) / max(1, min(MAX_OPTIONS, len(early)) - 1)) if len(early) > 1 else 0
        if early[idx] not in picks:
            picks.append(early[idx])
    return (site, url), picks


def _font(size):
    for path in ("/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
                 "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf"):
        if os.path.exists(path):
            return ImageFont.truetype(path, size)
    return ImageFont.load_default()


def _trim_black_borders(img, thresh=18):
    """Crop uniform near-black letterbox bars baked into source thumbs
    (live cover: bottom half black). Only trims when a bar is a large
    uniform strip; real photos keep their content."""
    gray = img.convert("L")
    px = gray.load()
    w, h = gray.size
    step = max(1, w // 160)
    dark_row = [sum(1 for x in range(0, w, step) if px[x, y] < thresh)
                >= 0.98 * len(range(0, w, step)) for y in range(h)]
    step_y = max(1, h // 160)
    dark_col = [sum(1 for y in range(0, h, step_y) if px[x, y] < thresh)
                >= 0.98 * len(range(0, h, step_y)) for x in range(w)]
    def span(mask):
        idx = [i for i, v in enumerate(mask) if not v]
        return (idx[0], idx[-1] + 1) if idx else (0, len(mask))
    y0, y1 = span(dark_row)
    x0, x1 = span(dark_col)
    if (y1 - y0) >= img.height * 0.35 and (x1 - x0) >= img.width * 0.35 \
            and (y0 or x0 or y1 < img.height or x1 < img.width):
        return img.crop((x0, y0, x1, y1))
    return img


def compose_cover(img, studio, title, watermark=None):
    """1280x720 fill-crop (top-biased so faces stay), bottom bar, watermark.
    Photo fills the WHOLE frame — no black half, any aspect ratio."""
    img = img.convert("RGB")
    try:
        img = _trim_black_borders(img)
    except Exception:
        pass
    scale = max(COVER_W / img.width, COVER_H / img.height)
    img = img.resize((max(COVER_W, round(img.width * scale)),
                      max(COVER_H, round(img.height * scale))), Image.LANCZOS)
    x = (img.width - COVER_W) // 2
    y = int((img.height - COVER_H) * 0.12)
    canvas = img.crop((x, y, x + COVER_W, y + COVER_H)).convert("RGBA")
    assert canvas.size == (COVER_W, COVER_H)
    d = ImageDraw.Draw(canvas, "RGBA")
    d.rectangle([0, COVER_H - 128, COVER_W, COVER_H], fill=(0, 0, 0, 195))
    d.rectangle([0, COVER_H - 128, COVER_W, COVER_H - 122], fill=(255, 60, 80, 255))
    if studio:
        d.text((32, COVER_H - 112), studio.upper()[:42], font=_font(36), fill=(255, 210, 60))
    if title and title.strip().lower() != studio.strip().lower():
        size = 44
        while size > 24 and d.textlength(title, font=_font(size)) > COVER_W - 64:
            size -= 4
        d.text((32, COVER_H - 64), title, font=_font(size), fill=(255, 255, 255))
    if watermark is not None:
        wm_w = 190
        wm_h = int(watermark.height * wm_w / watermark.width)
        wm = watermark.resize((wm_w, wm_h), Image.LANCZOS)
        canvas.alpha_composite(wm, (18, 14))
    return canvas.convert("RGB")

def upgrade_image_urls(url):
    """Full-size variants of a thumbnail URL, likeliest-largest first.
    Patterns: WP -300x200 suffix, _thumb/-thumb/thumb dirs, /thumbs/,
    size path segments /150x150/, _t/_s/_small/_preview markers,
    w/h/width/height query params, =s200 googleusercontent sizing."""
    from urllib.parse import urlparse, urlunparse, parse_qsl, urlencode
    out = []
    def add(u):
        if u and u not in out:
            out.append(u)
    p = urlparse(url)
    path = p.path
    variants = []
    v = re.sub(r"-\d{2,4}x\d{2,4}(?=\.[a-z]+$)", "", path, flags=re.I)
    variants.append(v)
    v2 = re.sub(r"(_thumb|-thumb|_thumbnail|-thumbnail|_small|-small|"
                r"_preview|-preview|_t|_s)(?=\.[a-z]+$)", "", v, flags=re.I)
    variants.append(v2)
    for base in list(variants):
        variants.append(re.sub(r"/(thumbs?|thumbnails|small|preview)/", "/", base, flags=re.I))
        variants.append(re.sub(r"/\d{2,4}x\d{2,4}/", "/", base))
        variants.append(re.sub(r"=(s|w|h)\d{2,4}(-[a-z]+)?$", "", base))
    qs = [(k, val) for k, val in parse_qsl(p.query)
          if k.lower() not in ("w", "h", "width", "height", "size",
                               "resize", "fit", "crop", "quality", "q")]
    for base in variants:
        if base != path:
            add(urlunparse((p.scheme, p.netloc, base, "", urlencode(qs), "")))
    if qs != parse_qsl(p.query):
        add(urlunparse((p.scheme, p.netloc, path, "", urlencode(qs), "")))
    add(url)  # original last: upgraded variants tried first
    return out


def worker_fetch_image(url):
    """Binary image via Worker /runner/fetch {binary:true} -> base64.
    CDN may block the runner IP like gallery pages did."""
    if not WORKER_BASE or not os.environ.get("RUNNER_KEY"):
        return None
    try:
        import base64 as _b64
        r = requests.post(WORKER_BASE.rstrip("/") + "/runner/fetch",
                          json={"url": url, "binary": True},
                          headers={"X-Runner-Key": os.environ["RUNNER_KEY"]},
                          timeout=40)
        d = r.json()
        if d.get("status") == 200 and d.get("base64"):
            return Image.open(io.BytesIO(_b64.b64decode(d["base64"])))
    except Exception:
        pass
    return None


def _fetch_image_bytes(url, session):
    r = (session or requests).get(
        url, headers={**HEADERS, "Referer": "https://www.google.com/"},
        timeout=TIMEOUT)
    r.raise_for_status()
    return Image.open(io.BytesIO(r.content))


def download_image_best(url, session=None):
    """Try upgraded variants first, verify real dimensions, keep the
    largest; stop early at >=800px wide. Worker binary fallback when
    the CDN blocks the runner. Returns (image, used_url)."""
    best, best_url = None, url
    for cand in upgrade_image_urls(url):
        img = None
        try:
            img = _fetch_image_bytes(cand, session)
            img.load()
        except Exception:
            img = worker_fetch_image(cand)
        if img is None or img.width < 50 or img.height < 50:
            continue  # ad/logo/tiny junk
        if best is None or img.width * img.height > best.width * best.height:
            best, best_url = img, cand
        if best.width >= 800:
            break
    if best is None:
        raise RuntimeError(f"عکس دانلود نشد: {_short(url)}")
    return best, best_url


def download_image(url, session=None):
    return download_image_best(url, session)[0]

def report_worker(payload, body):
    try:
        r = requests.post(payload["base"].rstrip("/") + "/runner/done", json=body,
                          headers={"X-Runner-Key": os.environ.get("RUNNER_KEY", "")}, timeout=30)
        print(f"worker report {body.get('kind')} HTTP {r.status_code}")
    except Exception as e:
        print(f"worker report failed: {e}")


CAPTION_LIMIT = 1024
MESSAGE_LIMIT = 4096

def esc_html(x):
    return str(x).replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")

def chunk_text(text, limit=3900):
    """Split long text into Telegram-safe chunks (<4096), line-aware."""
    chunks, cur = [], ""
    for line in str(text).split("\n"):
        while len(line) > limit:
            if cur:
                chunks.append(cur); cur = ""
            chunks.append(line[:limit]); line = line[limit:]
        add = line if not cur else cur + "\n" + line
        if len(add) > limit:
            chunks.append(cur); cur = line
        else:
            cur = add
    if cur or not chunks:
        chunks.append(cur)
    return chunks

def send_text_chunks(token, chat_id, text, reply_markup=None):
    """Send full diagnostics as separate text message(s), never in a photo
    caption (1024 cap — the live 'caption is too long' bug)."""
    chunks = chunk_text(text)
    for i, chunk in enumerate(chunks):
        data = {"chat_id": chat_id, "parse_mode": "HTML", "text": chunk}
        if reply_markup and i == len(chunks) - 1:
            data["reply_markup"] = reply_markup
        tg_api(token, "sendMessage", data=data)
    return len(chunks)

def cover_caption(n, total, studio, title, site):
    """Short caption only: studio/title/source. Hard-capped under 1024."""
    caption = (f"🎨 کاور {n} از {total}\n"
               f"🏢 {studio} • 🎬 {title}\n"
               f"📸 منبع: {site}")
    if len(caption) > CAPTION_LIMIT - 1:
        caption = caption[:CAPTION_LIMIT - 2].rstrip() + "…"
    return caption


def run_cover_maker(payload):
    token = os.environ["BOT_TOKEN"]
    chat_id = payload["chat_id"]
    job_id = payload["job_id"]
    watch = payload.get("watch") == "1"
    global WORKER_BASE
    WORKER_BASE = payload.get("base") or ""
    session = make_session()
    try:
        # 1) Film info: every NaughtyBlog domain variant, title from
        # og:title/<title>/h1, image og/twitter/JSON-LD/article img;
        # known-studio slug fallback. Title never = slug rest.
        film, image_url, nb_lines = fetch_naughtyblog(
            payload["url"], payload.get("slug") or "", session)
        if not film["studio"] and payload.get("studio"):
            film["studio"] = payload["studio"]
        studio, stars, title = film["studio"], film["stars"], film["title"]
        print(f"film: {film} image={bool(image_url)}")
        for l in nb_lines:
            print(l)
        report_worker(payload, {"kind": "cover_meta", "job_id": job_id,
                                "studio": studio, "title": title, "stars": stars})

        # 2) Search the four gallery sites.
        image_note = "; ".join(nb_lines) if not image_url else ""
        results = search_all(film, session, image_url, image_note=image_note)
        diag = diag_text(results, nb_lines)
        print(diag)
        source, picks = pick_photos(results)
        # Wider early-album candidate pool: quality selection below
        # downloads, verifies dimensions and keeps the best 4 (>=800px
        # preferred) instead of blindly taking the first thumbs.
        if source:
            _st, _u, _imgs, _n = results[source[0]]
            picks = _imgs[:12]

        if not picks:
            if watch:
                print("watch: album still not found, staying silent")
                return
            send_text_chunks(token, chat_id,
                ("🎨 <b>کاورساز</b>\n"
                 f"🏢 <code>{esc_html(studio or '—')}</code> • 🎬 <code>{esc_html(title)}</code>\n\n"
                 "آلبوم این فیلم هنوز توی هیچ‌کدوم از منابع نیومده:\n"
                 f"<code>{esc_html(diag)}</code>\n\n"
                 "احتمالاً فیلم تازه منتشر شده و آلبومش با تأخیر میاد. "
                 "اگه خواستی زیر نظرش بگیرم تا به محض اومدن کاورها رو بفرستم 👇"),
                reply_markup=json.dumps({"inline_keyboard": [
                    [{"text": "👀 زیر نظر بگیر؛ آلبوم اومد خبرم کن",
                      "callback_data": f"cover_watch_{job_id}", "style": "primary"}],
                    [{"text": "🏠 پنل", "callback_data": "panel"}],
                ]}))
            return

        # 3) Compose + send options.
        site, album_url = source
        watermark = load_watermark()
        downloaded = []
        for img_url in picks:
            try:
                im, used = download_image_best(img_url, session)
                print(f"candidate {im.width}x{im.height} {used}")
                downloaded.append((im, used))
            except Exception as e:
                print(f"candidate failed {img_url}: {e}")
            if len([d for d in downloaded if d[0].width >= 800]) >= MAX_OPTIONS:
                break
        # Best resolution first among early (clothed) photos; keep
        # album order for equal quality. Tiny thumbs only if nothing else.
        order = {u: i for i, u in enumerate(picks)}
        downloaded.sort(key=lambda d: (-(d[0].width >= 800),
                                       -d[0].width * d[0].height))
        chosen = sorted(downloaded[:MAX_OPTIONS],
                        key=lambda d: order.get(d[1], 99))
        picks = [u for _im, u in chosen]
        sent = 0
        for i, (src_img, img_url) in enumerate(chosen):
            try:
                cover = compose_cover(src_img, studio, title, watermark)
            except Exception as e:
                print(f"option {i + 1} failed: {e}")
                continue
            buf = io.BytesIO()
            save_jpeg(cover, buf)
            buf.seek(0)
            if sent == 0:
                # Full diagnostics first, as chunked text — photo captions
                # cap at 1024 and the 8-source report blows past it.
                send_text_chunks(token, chat_id,
                    "🔎 <b>گزارش منابع کاورساز</b>\n"
                    f"🏢 <code>{esc_html(studio or '—')}</code> • 🎬 <code>{esc_html(title)}</code>\n\n"
                    f"<code>{esc_html(diag)}</code>")
            caption = cover_caption(sent + 1, len(picks), studio, title, site)
            tg_api(token, "sendPhoto", data={
                "chat_id": chat_id, "caption": caption,
                "reply_markup": json.dumps({"inline_keyboard": [
                    [{"text": "✅ همین کاور، ساخت پست",
                      "callback_data": f"cover_pick_{job_id}_{sent}", "style": "success"}],
                    [{"text": "📁 ارسال به‌صورت فایل",
                      "callback_data": f"cover_file_{job_id}_{sent}", "style": "primary"}],
                ]}),
            }, files={"photo": (f"cover-{sent + 1}.jpg", buf, "image/jpeg")})
            sent += 1
        if sent == 0:
            raise RuntimeError("عکس‌های آلبوم دانلود نشدند")
        if watch:
            report_worker(payload, {"kind": "cover_found", "job_id": job_id})
            tg_api(token, "sendMessage", data={
                "chat_id": chat_id, "parse_mode": "HTML",
                "text": "👀 آلبومی که زیر نظر بود پیدا شد و کاورها بالا اومدن 🎨",
            })
        print(f"sent {sent} cover options from {site}")
    except Exception as e:
        traceback.print_exc()
        if watch:
            return  # silent on watch errors; next cycle retries
        try:
            tg_api(token, "sendMessage", data={
                "chat_id": chat_id, "parse_mode": "HTML",
                "text": ("❌ کاورساز ناموفق بود.\n🔍 خطا: <code>"
                         + str(e).replace("&", "&amp;").replace("<", "&lt;")[:300] + "</code>"),
                "reply_markup": json.dumps({"inline_keyboard": [
                    [{"text": "🏠 پنل", "callback_data": "panel", "style": "primary"}],
                ]}),
            })
        except Exception:
            traceback.print_exc()
        sys.exit(1)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--compose")
    ap.add_argument("--studio", default="")
    ap.add_argument("--title", default="")
    ap.add_argument("--out", default="cover-test.jpg")
    args = ap.parse_args()
    if args.compose:
        out = compose_cover(Image.open(args.compose), args.studio, args.title, load_watermark())
        save_jpeg(out, args.out)
        print(f"saved {args.out} {out.size}")
        return
    print("cover_maker is invoked via process_cover.py dispatch (kind=cover_maker)")


if __name__ == "__main__":
    main()
