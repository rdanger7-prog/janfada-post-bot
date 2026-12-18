# 😈 Janfada Post-Maker Bot

Telegram bot **@Janfadapostxxxbot** that builds bilingual (Persian/English) film-introduction posts for Carter's private main Janfada channel: cover (optional Telegram spoiler censor + tiny auto Janfada watermark in a chosen corner, default top-left), new-release toggle (default on; date first line as YYYY/MM/DD), studio, optional sub-series, title, date, stars, single/multi-quality dual download buttons (Telegram file link + direct link per quality), optional note, skip button on every stage (skip cover = text-only post), preview, then one-tap publish.

Architecture (free tiers only): Cloudflare Worker webhook + KV sessions (`worker.js`), GitHub Actions cover processing with PIL (`process_cover.py`), dispatched via `repository_dispatch` event `janfada_post_job`.

📖 راهنمای کامل و راه‌اندازی مرحله‌به‌مرحله: [README.fa.md](README.fa.md)
