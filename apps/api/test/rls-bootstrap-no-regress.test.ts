// Re-applying rls.sql (every test file, every deploy) must never swap bootstrap_user_workspace back to its
// pre-onboarding definition, even for a moment: a registration in that window got no "Getting started" page
// (staging gate 2026-11-26, "5 !== 6" in the v1 cursor test).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const sql = readFileSync(new URL('../prisma/rls.sql', import.meta.url), 'utf8');

test('only the onboarding definition of bootstrap_user_workspace may use CREATE OR REPLACE', () => {
  const re = /CREATE OR REPLACE FUNCTION public\.bootstrap_user_workspace[\s\S]*?\$\$;|CREATE FUNCTION public\.bootstrap_user_workspace[\s\S]*?\$fn\$;/g;
  const defs = sql.match(re) ?? [];
  assert.equal(defs.length, 2, 'exactly two definitions: guarded create-only, then the onboarding replace');
  const replacing = defs.filter((d) => d.startsWith('CREATE OR REPLACE'));
  assert.equal(replacing.length, 1);
  assert.match(replacing[0], /Getting started/, 'the only OR REPLACE definition seeds the onboarding page');
  const early = defs.find((d) => d.startsWith('CREATE FUNCTION'))!;
  assert.doesNotMatch(early, /Getting started/);
  const idx = sql.indexOf(early);
  assert.match(sql.slice(Math.max(0, idx - 400), idx), /IF NOT EXISTS \(SELECT 1 FROM pg_proc WHERE proname = 'bootstrap_user_workspace'/);
});
