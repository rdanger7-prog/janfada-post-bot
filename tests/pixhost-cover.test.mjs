import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseNaughtyBlogPage, pixhostShowUrl, coverSourceKey } from '../worker.js';

const ARTICLE = `<!doctype html><html><head>
<meta property="og:title" content="Sex Mex - Estela Osorio">
<meta property="og:image" content="https://t3.pixhost.cc/thumbs/8102/832141948_poster_01.webp">
</head><body><article>
<h1>Sex Mex - Estela Osorio</h1>
<a href="https://pixhost.cc/show/8102/832141948_poster_01.webp"><img src="https://t3.pixhost.cc/thumbs/8102/832141948_poster_01.webp" alt="Estela Osorio"></a>
<strong>Estela Osorio - Yoga positions for three</strong>
Released: December 22, 2026
Site: Sex Mex
Cast: Estela Osorio
</article></body></html>`;

test('pixhost: article cover href captured as show URL, thumb kept as fallback', () => {
  const m = parseNaughtyBlogPage(ARTICLE, 'https://www.naughtyblog.st/sex-mex-estela-osorio-19/');
  assert.equal(m.coverUrl, 'https://t3.pixhost.cc/thumbs/8102/832141948_poster_01.webp');
  assert.equal(m.coverPixhostUrl, 'https://pixhost.cc/show/8102/832141948_poster_01.webp');
});

test('pixhost: show URL derived from thumbnail when no href (jina markdown)', () => {
  const md = [
    'Title: Sex Mex - Estela Osorio',
    '# Sex Mex - Estela Osorio',
    '![Estela Osorio](https://t3.pixhost.cc/thumbs/8102/832141948_poster_01.webp)',
    '**Estela Osorio - Yoga positions for three**',
    'Released: December 22, 2026',
    'Site: Sex Mex',
    'Cast: Estela Osorio',
  ].join('\n');
  const m = parseNaughtyBlogPage(md, 'https://www.naughtyblog.st/sex-mex-estela-osorio-19/');
  assert.equal(m.coverPixhostUrl, 'https://pixhost.cc/show/8102/832141948_poster_01.webp');
});

test('pixhost: linked markdown image href wins; non-pixhost cover unchanged', () => {
  const md = [
    'Title: FakeHub - A One',
    '# FakeHub - A One',
    '[![A One](https://cdn.example.com/cover.jpg)](https://example.com/big.jpg)',
    '**A One - Some Title**',
    'Released: December 22, 2026',
    'Site: FakeHub',
    'Cast: A One',
  ].join('\n');
  const m = parseNaughtyBlogPage(md, 'https://www.naughtyblog.st/fakehub-a-one/');
  assert.equal(m.coverUrl, 'https://cdn.example.com/cover.jpg');
  assert.equal(m.coverPixhostUrl, '');
});

test('pixhostShowUrl: show/thumb normalized, others rejected', () => {
  assert.equal(pixhostShowUrl('https://pixhost.cc/show/8102/x.webp'),
    'https://pixhost.cc/show/8102/x.webp');
  assert.equal(pixhostShowUrl('https://t3.pixhost.cc/thumbs/8102/x.webp'),
    'https://pixhost.cc/show/8102/x.webp');
  assert.equal(pixhostShowUrl('https://img3.pixhost.cc/images/8102/x.webp'), '');
  assert.equal(pixhostShowUrl('https://evil.example/show/1/x.webp'), '');
  assert.equal(pixhostShowUrl(''), '');
});

test('coverSourceKey: pixhost URL part of identity, manual photo wins', () => {
  const a = coverSourceKey({ coverUrl: 'https://t3.pixhost.cc/thumbs/1/x.webp', coverPixhostUrl: 'https://pixhost.cc/show/1/x.webp', wmPos: 'tl' });
  const b = coverSourceKey({ coverUrl: 'https://t3.pixhost.cc/thumbs/1/x.webp', coverPixhostUrl: '', wmPos: 'tl' });
  assert.notEqual(a, b);
  const manual = coverSourceKey({ coverFileId: 'F1', coverUrl: '', coverPixhostUrl: 'https://pixhost.cc/show/1/x.webp', wmPos: 'tl' });
  assert.ok(!manual.includes('pixhost'));
});
