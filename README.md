# 😈 Janfada Post-Maker Bot

Telegram bot **@Janfadapostxxxbot** that builds bilingual (Persian/English) film-introduction posts for the @Janfadaxxx channel: cover (optional blur + auto Janfada watermark), studio, optional sub-series, title, date, stars, single/multi-quality download buttons, optional note as the caption's first line, preview, then one-tap publish.

Architecture (free tiers only): Cloudflare Worker webhook + KV sessions (`worker.js`), GitHub Actions cover processing with PIL (`process_cover.py`), dispatched via `repository_dispatch` event `janfada_post_job`.

📖 راهنمای کامل و راه‌اندازی مرحله‌به‌مرحله: [README.fa.md](README.fa.md)
