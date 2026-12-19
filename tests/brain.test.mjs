// Phase 4 brain: seed list, candidate filtering (VR/UPDATED/dedupe),
// panel toggle button, waiting-magnet preview button.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  BRAIN_SEED, BRAIN_CAPS, filterBrainCandidates, brainIsVr,
  panelKeyboard, editPreviewKeyboard,
} from '../worker.js';

test('brain seed: 23 companies, 146 names, no VR', () => {
  assert.equal(BRAIN_SEED.length, 23);
  assert.equal(BRAIN_SEED.reduce((n, c) => n + c.names.length, 0), 146);
  for (const c of BRAIN_SEED) {
    assert.match(c.url, /^https:\/\/www\.naughtyblog\.st\/site\//);
    for (const n of c.names) assert.equal(brainIsVr(n), false, n);
  }
});

test('brain cap default accepts all (0 first = unlimited)', () => {
  assert.equal(BRAIN_CAPS[0], 0);
});

const companies = [
  { name: 'Brazzers', url: 'x', enabled: true, names: ['Brazzers Exxtra', 'ZZ Series'] },
  { name: 'Off Co', url: 'y', enabled: false, names: ['Off Series'] },
];

test('filter: matches spaced sub-series, maps parent company', () => {
  const { accepted } = filterBrainCandidates([
    { slug: 'zz-series-a-b', title: 'ZZ Series - A B', headline: 'A B - Film', released: 'December 19, 2026' },
  ], companies, []);
  assert.equal(accepted.length, 1);
  assert.equal(accepted[0].company, 'Brazzers');
  assert.equal(accepted[0].nbUrl, 'https://www.naughtyblog.st/zz-series-a-b/');
});

test('filter: UPDATED, siterip, compilation, VR, seen, disabled, unmatched dropped', () => {
  const entries = [
    { slug: 'a', title: 'ZZ Series - A', headline: 'UPDATED A - Film' },
    { slug: 'b', title: 'Brazzers Exxtra - SITERIP', headline: 'Full Siterip' },
    { slug: 'c', title: 'ZZ Series VR - A', headline: 'A - Film' },
    { slug: 'd', title: 'ZZ Series - A', headline: 'A - Film' },
    { slug: 'e', title: 'Off Series - A', headline: 'A - Film' },
    { slug: 'f', title: 'Unknown Series - A', headline: 'A - Film' },
    { slug: 'g', title: 'Brazzers Exxtra - A', headline: 'Cum Compilation December' },
  ];
  const { accepted, skipped } = filterBrainCandidates(entries, companies, ['d']);
  assert.equal(accepted.length, 0);
  assert.equal(skipped.updated, 3);
  assert.equal(skipped.vr, 1);
  assert.equal(skipped.seen, 1);
  assert.equal(skipped.unmatched, 2);
});

test('filter: 8 films in one check all accepted (Carter rule)', () => {
  const entries = Array.from({ length: 8 }, (_, i) => ({
    slug: `zz-series-film-${i}`, title: `ZZ Series - Star ${i}`,
    headline: `Star ${i} - Film ${i}`, released: 'December 19, 2026',
  }));
  const { accepted } = filterBrainCandidates(entries, companies, []);
  assert.equal(accepted.length, 8);
});

test('panel has brain toggle; waiting preview has magnet button not submit', () => {
  const panel = JSON.stringify(panelKeyboard(3, true));
  assert.match(panel, /مغز خودکار: روشن/);
  assert.match(panel, /brain_menu/);
  const kb = JSON.stringify(editPreviewKeyboard({}, false,
    { waitingMagnet: true, draftJobId: 'brainabc' }));
  assert.match(kb, /دادن مگنت/);
  assert.match(kb, /brain_magnet:brainabc/);
  assert.ok(!kb.includes('edit_submit'));
  const ready = JSON.stringify(editPreviewKeyboard({}, true, {}));
  assert.match(ready, /edit_submit/);
});
