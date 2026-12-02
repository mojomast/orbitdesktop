import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createGithubConnection } from '../server/onboarding-github.mjs';

const TOKEN = 'ghp_SENTINELsentinelSENTINEL0123456789'; // gitleaks:allow (fake test token)
const DEVICE_TOKEN = 'gho_DEVICEsentinelDEVICE0123456789abc'; // gitleaks:allow (fake test token)

function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-github-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function reply(status, body, headers = {}) {
  return { ok: status >= 200 && status < 300, status, headers: { get: name => headers[name.toLowerCase()] ?? null }, json: async () => body, text: async () => JSON.stringify(body) };
}

/** A fake GitHub. Records every call with the authorization it carried. */
function fakeGithub({ validToken = TOKEN, repos = [{ full_name: 'octo/one', private: false }, { full_name: 'octo/two', private: true }], device = true } = {}) {
  const calls = [];
  let polls = 0;
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const auth = init.headers?.Authorization ?? init.headers?.authorization ?? '';
    calls.push({ url: u.href, method: init.method ?? 'GET', auth: auth ? 'set' : '', body: init.body ?? '' });
    if (u.pathname === '/user') {
      if (auth === `Bearer ${validToken}` || auth === `Bearer ${DEVICE_TOKEN}`) return reply(200, { login: 'octocat' }, { 'x-oauth-scopes': 'repo, read:org' });
      return reply(401, { message: `Bad credentials for ${auth}` });
    }
    if (u.pathname === '/user/repos') {
      if (!auth) return reply(401, {});
      return reply(200, repos);
    }
    if (u.pathname === '/login/device/code' && device) return reply(200, { device_code: 'DEVICE-CODE-SECRET', user_code: 'ABCD-1234', verification_uri: 'https://github.com/login/device', interval: 0, expires_in: 900 });
    if (u.pathname === '/login/oauth/access_token') {
      polls += 1;
      if (polls < 2) return reply(200, { error: 'authorization_pending' });
      return reply(200, { access_token: DEVICE_TOKEN, token_type: 'bearer', scope: 'repo' });
    }
    return reply(404, {});
  };
  return { fetchImpl, calls };
}

function noLeak(value, ...secrets) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  for (const secret of secrets) assert.equal(text.includes(secret), false, `leaked ${secret.slice(0, 6)}…`);
}

test('starts disconnected and skipping makes no network call', async t => {
  const gh = fakeGithub();
  const conn = createGithubConnection({ runtimeDir: tmp(t), fetchImpl: gh.fetchImpl, env: {} });
  assert.deepEqual(await conn.status(), { ok: true, connected: false, deviceFlow: false });
  assert.equal(gh.calls.length, 0);
});

test('a pasted token is verified, stored 0600 and never echoed or logged', async t => {
  const runtimeDir = tmp(t);
  const logs = [];
  const gh = fakeGithub();
  const conn = createGithubConnection({ runtimeDir, fetchImpl: gh.fetchImpl, env: {}, log: line => logs.push(line) });
  const connected = await conn.connectToken(TOKEN);
  assert.equal(connected.connected, true);
  assert.deepEqual(Object.keys(connected).sort(), ['connected','deviceFlow','ok']);
  const tokenFile = path.join(runtimeDir, 'github', 'token');
  assert.equal(fs.readFileSync(tokenFile, 'utf8'), TOKEN);
  assert.equal(fs.statSync(tokenFile).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.join(runtimeDir, 'github')).mode & 0o777, 0o700);
  assert.deepEqual(fs.readdirSync(path.join(runtimeDir, 'github')), ['token']);
  noLeak(connected, TOKEN);
  noLeak(await conn.status(), TOKEN);
  noLeak(logs.join('\n'), TOKEN);
});

test('a rejected token is not stored and the error does not echo it', async t => {
  const runtimeDir = tmp(t);
  const conn = createGithubConnection({ runtimeDir, fetchImpl: fakeGithub({ validToken: 'something-else-entirely-000' }).fetchImpl, env: {} });
  await assert.rejects(conn.connectToken(TOKEN), error => {
    assert.equal(error.status, 400);
    noLeak(error.message, TOKEN);
    return /GitHub did not accept/.test(error.message);
  });
  assert.equal(fs.existsSync(path.join(runtimeDir, 'github', 'token')), false);
  assert.equal((await conn.status()).connected, false);
});

test('malformed tokens are refused before any network call', async t => {
  const gh = fakeGithub();
  const conn = createGithubConnection({ runtimeDir: tmp(t), fetchImpl: gh.fetchImpl, env: {} });
  for (const bad of ['', 'short', 'has space in the middle of it xx', `${TOKEN}\n`, 'x'.repeat(256), 42, null]) {
    await assert.rejects(conn.connectToken(bad), error => error.status === 400);
  }
  assert.equal(gh.calls.length, 0);
});

test('disconnect removes the token and account files', async t => {
  const runtimeDir = tmp(t);
  const conn = createGithubConnection({ runtimeDir, fetchImpl: fakeGithub().fetchImpl, env: {} });
  await conn.connectToken(TOKEN);
  const result = await conn.disconnect();
  assert.equal(result.connected, false);
  assert.equal(fs.existsSync(path.join(runtimeDir, 'github', 'token')), false);
  assert.equal(fs.existsSync(path.join(runtimeDir, 'github', 'account.json')), false);
  assert.equal((await conn.status()).connected, false);
  assert.equal((await conn.disconnect()).connected, false, 'disconnect is idempotent');
});

test('device flow is unavailable without a client id and says what to do instead', async t => {
  const gh = fakeGithub();
  const conn = createGithubConnection({ runtimeDir: tmp(t), fetchImpl: gh.fetchImpl, env: {} });
  await assert.rejects(conn.deviceStart(), error => error.status === 409 && /ORBIT_GITHUB_CLIENT_ID/.test(error.message) && /token/.test(error.message));
  assert.equal(gh.calls.length, 0);
});

test('device flow keeps the device code server-side and stores the token on success', async t => {
  const runtimeDir = tmp(t);
  const gh = fakeGithub();
  const conn = createGithubConnection({ runtimeDir, fetchImpl: gh.fetchImpl, env: { ORBIT_GITHUB_CLIENT_ID: 'Iv1.testclient' } });
  assert.equal((await conn.status()).deviceFlow, true);
  const started = await conn.deviceStart();
  assert.equal(started.userCode, 'ABCD-1234');
  assert.equal(started.verificationUri, 'https://github.com/login/device');
  assert.equal(typeof started.flowId, 'string');
  noLeak(started, 'DEVICE-CODE-SECRET');
  const pending = await conn.devicePoll(started.flowId);
  assert.equal(pending.pending, true);
  const done = await conn.devicePoll(started.flowId);
  assert.equal(done.connected, true);
  assert.equal(JSON.parse(gh.calls[0].body).scope, '');
  noLeak(done, DEVICE_TOKEN, 'DEVICE-CODE-SECRET');
  assert.equal(fs.readFileSync(path.join(runtimeDir, 'github', 'token'), 'utf8'), DEVICE_TOKEN);
  await assert.rejects(conn.devicePoll(started.flowId), error => error.status === 404, 'a finished flow cannot be replayed');
  await assert.rejects(conn.devicePoll('unknown'), error => error.status === 404);
});

test('repositories are listed by name only, and only when connected', async t => {
  const conn = createGithubConnection({ runtimeDir: tmp(t), fetchImpl: fakeGithub().fetchImpl, env: {} });
  await assert.rejects(conn.listRepos(), error => error.status === 409);
  await conn.connectToken(TOKEN);
  const listed = await conn.listRepos();
  assert.deepEqual(listed.repos, [{ fullName: 'octo/one' }, { fullName: 'octo/two' }]);
  noLeak(listed, TOKEN);
});

test('device denial, expiry and rate limit have actionable errors without retries', async t => {
  for (const [status, error, expected] of [[200,'access_denied',/denied.*Start again/], [200,'expired_token',/expired.*Start again/], [200,'slow_down',/rate limit.*Wait/], [429,'',/rate limit.*Wait/]]) {
    const gh = fakeGithub(); let polls = 0;
    const conn = createGithubConnection({runtimeDir: tmp(t), env: { ORBIT_GITHUB_CLIENT_ID: 'fixture' }, fetchImpl: (url, init) => {
      if (url.endsWith('/access_token')) { polls++; return reply(status, { error }); }
      return gh.fetchImpl(url, init);
    }});
    const { flowId } = await conn.deviceStart();
    await assert.rejects(conn.devicePoll(flowId), expected);
    assert.equal(polls, 1);
    assert.equal((await conn.status()).connected, false);
  }
});

test('a late verification cannot undo a disconnect', async t => {
  let resolve;
  const pending = new Promise(done => { resolve = done; });
  const conn = createGithubConnection({runtimeDir: tmp(t), env: {}, fetchImpl: () => pending});
  const checking = conn.connectToken(TOKEN);
  await conn.disconnect(); resolve(reply(200,{login:'fixture'}));
  await assert.rejects(checking, /cancelled/i);
  assert.equal((await conn.status()).connected, false);
});

test('re-auth with a rejected token forgets the previous credential', async t => {
  const runtimeDir = tmp(t);
  const conn = createGithubConnection({runtimeDir, env:{}, fetchImpl:fakeGithub().fetchImpl});
  await conn.connectToken(TOKEN);
  await assert.rejects(conn.connectToken('invalid-replacement-token'), /did not accept/);
  assert.equal((await conn.status()).connected,false);
  assert.equal(fs.existsSync(path.join(runtimeDir,'github','token')),false);
});

test('only https or loopback http API bases are accepted', async t => {
  const runtimeDir = tmp(t);
  assert.throws(() => createGithubConnection({ runtimeDir, env: { ORBIT_GITHUB_API: 'http://evil.example' } }), /https/);
  assert.throws(() => createGithubConnection({ runtimeDir, env: { ORBIT_GITHUB_WEB: 'file:///etc' } }), /https/);
  assert.doesNotThrow(() => createGithubConnection({ runtimeDir, env: { ORBIT_GITHUB_API: 'http://127.0.0.1:9999', ORBIT_GITHUB_WEB: 'https://ghe.example.com' } }));
});

/** A fake GitHub that answers the three watched-repo endpoints. */
function fakeReposGithub({ failRepo = '', malformedRepo = '', cappedRepo = '' } = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const call = `${u.pathname}${u.search}`;
    const auth = init.headers?.Authorization ?? init.headers?.authorization;
    calls.push({ call, authOk: auth === `Bearer ${TOKEN}` });
    if (u.pathname === '/user') return reply(200, { login: 'octocat' });
    const parts = u.pathname.split('/').filter(Boolean);
    const repo = `${parts[1]}/${parts[2]}`;
    const kind = parts.slice(3).join('/');
    if (repo === failRepo) return reply(500, { message: 'boom' });
    if (kind === '') return reply(200, { full_name: repo, default_branch: 'main', pushed_at: '2026-12-01T12:00:00Z' });
    if (kind === 'actions/runs') {
      if (repo === malformedRepo) return reply(200, { workflow_runs: 'not-a-list' });
      return reply(200, { workflow_runs: [{ status: 'completed', conclusion: 'success' }] });
    }
    if (kind === 'pulls') {
      if (repo === cappedRepo) return reply(200, Array.from({ length: 100 }, (_, index) => ({ number: index + 1 })));
      return reply(200, [{ number: 1 }, { number: 2 }]);
    }
    return reply(404, {});
  };
  return { fetchImpl, calls };
}

test('watched-repo refresh: an empty list makes no GitHub call', async t => {
  const gh = fakeReposGithub();
  const conn = createGithubConnection({ runtimeDir: tmp(t), env: {}, fetchImpl: gh.fetchImpl });
  await conn.connectToken(TOKEN);
  const before = gh.calls.length;
  const out = await conn.refreshRepos([]);
  assert.deepEqual(out.rows, []);
  assert.equal(typeof out.refreshedAt, 'string');
  assert.equal(gh.calls.length, before, 'an empty list must not touch GitHub');
});

test('watched-repo refresh: disconnected refuses without a call', async t => {
  const gh = fakeReposGithub();
  const conn = createGithubConnection({ runtimeDir: tmp(t), env: {}, fetchImpl: gh.fetchImpl });
  await assert.rejects(conn.refreshRepos(['octo/one']), /Connect GitHub/);
  assert.equal(gh.calls.length, 0);
});

test('watched-repo refresh: one row per repo, fail-soft, token never echoed', async t => {
  const gh = fakeReposGithub({ failRepo: 'octo/two' });
  const conn = createGithubConnection({ runtimeDir: tmp(t), env: {}, fetchImpl: gh.fetchImpl });
  await conn.connectToken(TOKEN);
  const before = gh.calls.length;
  const out = await conn.refreshRepos(['octo/one', 'octo/two']);
  assert.equal(out.ok, true);
  assert.equal(out.rows.length, 2);
  assert.deepEqual(out.rows[0], {
    repo: 'octo/one', ok: true, defaultBranch: 'main', pushedAt: '2026-12-01T12:00:00Z',
    ci: { status: 'completed', conclusion: 'success' }, openPrs: 2, openPrsCapped: false,
  });
  assert.deepEqual(out.rows[1], { repo: 'octo/two', ok: false, error: 'github_unavailable' });
  const made = gh.calls.slice(before);
  for (const call of made) assert.equal(call.authOk, true, 'every refresh call carries the stored token');
  assert.deepEqual(
    made.filter(call => call.call.startsWith('/repos/octo/one')).map(call => call.call).sort(),
    [
      '/repos/octo/one',
      '/repos/octo/one/actions/runs?branch=main&per_page=1',
      '/repos/octo/one/pulls?state=open&per_page=100',
    ],
    'exactly three reads for the healthy repository',
  );
  assert.ok(made.some(call => call.call.startsWith('/repos/octo/two')), 'the failing repository was attempted');
  assert.ok(made.some(call => call.call.startsWith('/repos/octo/one/actions/runs?branch=main')));
  assert.ok(made.some(call => call.call === '/repos/octo/one/actions/runs?branch=main&per_page=1'));
  assert.ok(made.some(call => call.call === '/repos/octo/one/pulls?state=open&per_page=100'));
  noLeak(out, TOKEN);
});

test('watched-repo refresh: a malformed successful payload fails only that row', async t => {
  const gh = fakeReposGithub({ malformedRepo: 'octo/bad' });
  const conn = createGithubConnection({ runtimeDir: tmp(t), env: {}, fetchImpl: gh.fetchImpl });
  await conn.connectToken(TOKEN);
  const out = await conn.refreshRepos(['octo/one', 'octo/bad']);
  assert.equal(out.rows[0].ok, true);
  assert.deepEqual(out.rows[1], { repo: 'octo/bad', ok: false, error: 'github_unavailable' });
});

test('watched-repo refresh: a full first page of pull requests is a capped count', async t => {
  const gh = fakeReposGithub({ cappedRepo: 'octo/many' });
  const conn = createGithubConnection({ runtimeDir: tmp(t), env: {}, fetchImpl: gh.fetchImpl });
  await conn.connectToken(TOKEN);
  const out = await conn.refreshRepos(['octo/many']);
  assert.equal(out.rows[0].ok, true);
  assert.equal(out.rows[0].openPrs, 100);
  assert.equal(out.rows[0].openPrsCapped, true);
});

test('watched-repo refresh: more than 50 repos refuses', async t => {
  const gh = fakeReposGithub();
  const conn = createGithubConnection({ runtimeDir: tmp(t), env: {}, fetchImpl: gh.fetchImpl });
  await conn.connectToken(TOKEN);
  const repos = Array.from({ length: 51 }, (_, index) => `octo/r${index}`);
  await assert.rejects(conn.refreshRepos(repos), /50/);
  assert.equal(gh.calls.length, 1, 'only the connect call happened');
});
