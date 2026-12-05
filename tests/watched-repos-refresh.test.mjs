// RED (orbit-refresh-validation; card t_fa142f9a): a malformed refresh response
// is rejected as a whole before any row renders.
//
// Today the settings dialog casts `payload.rows` to WatchedRepoRow[] after
// checking only that it is an array, and repoStatusRows tolerates bad rows one
// at a time (an ok row with no branch renders "unknown branch"). A response
// with any malformed entry now renders no rows at all and shows the generic
// failure message instead.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as view from '../src/watched-repos-view.ts';

// Called through the module so each case fails on its own until the export exists.
const refreshResponseRows = data => view.refreshResponseRows(data);

const good = { repo: 'octo/one', ok: true, defaultBranch: 'main', ci: { status: 'completed', conclusion: 'success' }, openPrs: 2 };
const failed = { repo: 'octo/two', ok: false, error: 'github_unavailable' };
const respond = rows => ({ ok: true, rows });

test('a well-formed response returns its rows unchanged', () => {
  const rows = [good, failed, { ...good, repo: 'octo/three', ci: null, openPrs: 0 }];
  assert.deepEqual(refreshResponseRows(respond(rows)), rows);
});

test('an empty row list is a valid response', () => {
  assert.deepEqual(refreshResponseRows(respond([])), []);
});

test('a response that is not an ok envelope with a row array is rejected', () => {
  for (const data of [null, undefined, 'rows', [], {}, { ok: false, rows: [] }, { ok: 'true', rows: [] }, { ok: true }, { ok: true, rows: {} }]) {
    assert.equal(refreshResponseRows(data), null, JSON.stringify(data));
  }
});

test('any entry that is not a plain object rejects the whole response', () => {
  for (const bad of [null, 'octo/one', 7, [good], true]) {
    assert.equal(refreshResponseRows(respond([good, bad])), null, JSON.stringify(bad));
  }
});

test('an entry without a non-empty repo string or a boolean ok rejects the whole response', () => {
  for (const bad of [{ ...good, repo: '' }, { ...good, repo: 7 }, { ok: true, defaultBranch: 'main', openPrs: 1 }, { ...good, ok: 'yes' }, { repo: 'octo/x' }]) {
    assert.equal(refreshResponseRows(respond([good, bad])), null, JSON.stringify(bad));
  }
});

test('an ok row without a non-empty string default branch rejects the whole response', () => {
  const { defaultBranch, ...noBranch } = good;
  assert.equal(typeof defaultBranch, 'string');
  for (const bad of [noBranch, { ...good, defaultBranch: '' }, { ...good, defaultBranch: null }, { ...good, defaultBranch: 3 }]) {
    assert.equal(refreshResponseRows(respond([bad, failed])), null, JSON.stringify(bad));
  }
});

test('an ok row without an integer open count from 0 to 100 rejects the whole response', () => {
  const { openPrs, ...noCount } = good;
  assert.equal(openPrs, 2);
  for (const bad of [noCount, { ...good, openPrs: 1.5 }, { ...good, openPrs: -1 }, { ...good, openPrs: 101 }, { ...good, openPrs: '2' }, { ...good, openPrs: null }]) {
    assert.equal(refreshResponseRows(respond([bad])), null, JSON.stringify(bad));
  }
});

test('an ok row whose ci is not null, absent or an object with a string or null conclusion rejects the whole response', () => {
  for (const bad of [{ ...good, ci: 'success' }, { ...good, ci: [] }, { ...good, ci: { status: 'completed', conclusion: 1 } }]) {
    assert.equal(refreshResponseRows(respond([bad])), null, JSON.stringify(bad));
  }
  const { ci, ...noCi } = good;
  assert.ok(ci);
  assert.deepEqual(refreshResponseRows(respond([noCi])), [noCi]);
  const pending = { ...good, ci: { status: 'in_progress', conclusion: null } };
  assert.deepEqual(refreshResponseRows(respond([pending])), [pending]);
});

test('the settings dialog renders only what refreshResponseRows accepted', () => {
  const source = readFileSync(new URL('../src/orbit-settings.ts', import.meta.url), 'utf8');
  assert.match(source, /import\s*\{[^}]*\brefreshResponseRows\b[^}]*\}\s*from\s*'\.\/watched-repos-view'/);
  assert.match(source, /refreshResponseRows\(data\)/);
  assert.doesNotMatch(source, /payload\.rows\s+as\b/);
});
