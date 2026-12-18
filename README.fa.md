# 😈 ربات پست‌ساز جانفدا | Janfada Post

ربات تلگرامی **@Janfadapostxxxbot** (Janfada Post | جانفدا پست) برای ساخت پست معرفی فیلم توی کانال **@Janfadaxxx**.

## چطور کار می‌کنه؟
ادمین `/start` می‌زنه و مرحله‌به‌مرحله جلو می‌ره:
🖼 کاور ← 💧 بلور اختیاری (پیش‌فرض خاموش) ← 🏢 شرکت ← 📂 زیرمجموعه (اختیاری) ← 🎬 عنوان ← 📅 تاریخ ← ⭐ بازیگرها ← 🎞 تک‌کیفیت/چندکیفیت ← 🔗 لینک اسکرین‌شات، تیزر و دانلود ← 📌 پی‌نوشت (اختیاری) ← 👀 پیش‌نمایش ← 📢 انتشار در کانال

- کپشن دوزبانه فارسی/انگلیسی با ایموجی؛ مقدارها با قالب `کد` هستن و با یه ضربه کپی می‌شن.
- پی‌نوشت اگه باشه خط اول کپشن میاد.
- واترمارک جانفدا خودکار روی کاور می‌چسبه؛ بلور هم اختیاریه.
- دکمه‌های شیشه‌ای رنگی: 🔵 اصلی، 🟢 دانلود/انتشار، 🔴 لغو.
- فقط ادمین‌ها (`ADMIN_IDS`) به ربات دسترسی دارن.

## معماری (همه‌چیز رایگان)
- **Cloudflare Worker** (`worker.js`): وب‌هوک تلگرام + سشن توی KV (`POSTBOT_KV`).
- **GitHub Actions** (`process_cover.py`): پردازش عکس کاور (بلور + واترمارک با PIL) و ارسال پیش‌نمایش؛ ورکر با `repository_dispatch` (ایونت `janfada_post_job`) صداش می‌زنه — همون الگوی tg-dl-bot.
- انتشار: ورکر همون عکس پیش‌نمایش رو با کپشن و دکمه‌های لینک توی کانال می‌فرسته.

---

# 🛠 راه‌اندازی مرحله‌به‌مرحله

> ⚠️ توکن ربات رو **هیچ‌وقت توی چت نفرست**؛ فقط مستقیم توی بخش Secretهای گیت‌هاب و کلودفلر واردش کن.

## مرحله ۰: ساخت ریپو (فقط یک بار)
با اکانت `rdanger7-prog` توی گیت‌هاب یه ریپوی **Private** به اسم `janfada-post-bot` بساز (بدون README و بدون .gitignore). بعد به میوز بگو «ساختم» تا کد رو پوش کنه؛ اگه پوش نشد، از تنظیمات نصب Muse GitHub App دسترسی این ریپو رو هم اضافه کن.

## مرحله ۱: فایل workflow توی گیت‌هاب
توی ریپوی `rdanger7-prog/janfada-post-bot`:
1. **Add file ← Create new file**
2. اسم فایل دقیقاً: `.github/workflows/runner.yml`
3. محتوای فایل `runner.yml` (همین ریپو / فایلی که میوز برات فرستاده) رو پیست کن.
4. **Commit changes**

## مرحله ۲: سکرت‌های گیت‌هاب
ریپو ← **Settings ← Secrets and variables ← Actions ← New repository secret** — دو تا سکرت بساز:
- `BOT_TOKEN` — توکن @Janfadapostxxxbot از BotFather
- `RUNNER_KEY` — یه رشته تصادفی طولانی (حرف و عدد، مثلاً ۴۰ کاراکتر) که خودت می‌سازی؛ نگهش دار، توی مرحله ۳ دقیقاً همین رو لازم داریم. اینجا نفرستش.

## مرحله ۳: سکرت‌های کلودفلر
کلودفلر ← **Workers & Pages ← janfada-post-bot ← Settings ← Variables and Secrets** — این چهار تا رو به‌صورت **Secret** اضافه کن:
- `BOT_TOKEN` — همون توکن ربات
- `RUNNER_KEY` — دقیقاً همون مقدار مرحله ۲
- `WEBHOOK_SECRET` — یه رشته تصادفی طولانی دیگه که خودت می‌سازی؛ نگهش دار برای مرحله ۵.
- `GH_TOKEN` — توکن گیت‌هاب: گیت‌هاب ← Settings ← Developer settings ← Fine-grained tokens ← Generate؛ دسترسی فقط به ریپوی `janfada-post-bot` با مجوز **Actions: Read and write** و **Contents: Read and write**.

متغیرهای معمولی (`ADMIN_IDS`، `CHANNEL_ID`، `GH_REPO`، `BOT_USERNAME`) از قبل روی ورکر ست شدن؛ دستشون نزن.

## مرحله ۴: ادمین کردن ربات توی کانال ✅ انجام شده
کارتر در 2026-12-18 ربات @Janfadapostxxxbot رو ادمین کانال @Janfadaxxx کرده. (اگه بعداً عوض شد: ربات باید ادمین کانال باشه و اجازه ارسال پست داشته باشه.)

## مرحله ۵: فعال‌سازی وب‌هوک
این آدرس رو توی مرورگر باز کن (به‌جای `WEBHOOK_SECRET` همون رشته مرحله ۳ رو بذار):

```
https://janfada-post-bot.nick-pope1236.workers.dev/setup?key=WEBHOOK_SECRET
```

اگه نوشت `✅ webhook + commands set` یعنی ربات زنده‌ست. بعد توی تلگرام به @Janfadapostxxxbot دستور `/start` رو بزن و یه پست آزمایشی بساز 🎉

---

## تست محلی
```bash
node --test tests/worker.test.mjs
python3 process_cover.py --input cover.jpg --output out.jpg --blur
```
