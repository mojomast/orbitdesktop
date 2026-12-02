import test from 'node:test';
import assert from 'node:assert/strict';
import { repoStatusRows } from '../src/watched-repos-view.ts';

test('an ok row carries the branch, CI conclusion and open PRs', () => {
  const rows = repoStatusRows([
    { repo: 'octo/one', ok: true, defaultBranch: 'main', ci: { status: 'completed', conclusion: 'success' }, openPrs: 2 },
  ]);
  assert.deepEqual(rows, [{ repo: 'octo/one', state: 'ok', detail: 'main · CI success · 2 open PRs' }]);
});

test('one open PR is singular and a missing CI run says unknown', () => {
  const rows = repoStatusRows([
    { repo: 'octo/one', ok: true, defaultBranch: 'trunk', ci: null, openPrs: 1 },
  ]);
  assert.deepEqual(rows, [{ repo: 'octo/one', state: 'ok', detail: 'trunk · CI unknown · 1 open PR' }]);
});

test('a failed row reads unavailable without throwing', () => {
  const rows = repoStatusRows([{ repo: 'octo/two', ok: false, error: 'github_unavailable' }]);
  assert.deepEqual(rows, [{ repo: 'octo/two', state: 'unavailable', detail: 'Could not refresh this repository.' }]);
});

test('a full first page of pull requests reads 100+', () => {
  const rows = repoStatusRows([
    { repo: 'octo/many', ok: true, defaultBranch: 'main', ci: { status: 'completed', conclusion: 'success' }, openPrs: 100, openPrsCapped: true },
  ]);
  assert.deepEqual(rows, [{ repo: 'octo/many', state: 'ok', detail: 'main · CI success · 100+ open PRs' }]);
});

test('empty input renders nothing', () => {
  assert.deepEqual(repoStatusRows([]), []);
});
