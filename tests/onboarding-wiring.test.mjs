import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { boot } from './fixtures/local-orbit.mjs';
import http from 'node:http';
import { createOrbitSetup, OPENAI_COMPAT_PROVIDER } from '../server/onboarding-wiring.mjs';
import { buildMinimalConfig } from '../server/orbit-config.mjs';
import { isGatewayProvider, providerLabel } from '../server/agent-providers.mjs';

const SENTINEL = 'sk-orbit-wiring-SENTINEL-4c1d9e';

test('fresh boot: first run, owner-only setup routes, minimal install end to end, no key leaks, no router', { timeout: 60000 }, async t => {
  const app = await boot(t);

  const state = await app.call('GET', '/api/onboarding/state');
  assert.equal(state.status, 200);
  assert.equal(state.data.firstRun, true);
  assert.equal(state.data.config.router.enabled, false);
  assert.equal(state.data.mode, 'custom');

  // Owner token required; a cross-origin request is refused even with it.
  assert.equal((await fetch(`${app.base}/api/onboarding/state`)).status, 401);
  assert.equal((await app.call('GET', '/api/onboarding/state', undefined, { Origin: 'http://evil.example' })).status, 403);

  // Minimal install: one provider, one key, one model for every role.
  const added = await app.call('POST', '/api/onboarding/providers', { provider: { id: 'local', kind: 'openai-compatible', label: 'Local models', baseUrl: 'http://127.0.0.1:9/v1' } });
  assert.equal(added.status, 200, JSON.stringify(added.data));
  const keyed = await app.call('POST', '/api/onboarding/providers/local/key', { key: SENTINEL });
  assert.equal(keyed.status, 200, JSON.stringify(keyed.data));
  const minimal = buildMinimalConfig({ provider: { id: 'local', kind: 'openai-compatible', label: 'Local models', baseUrl: 'http://127.0.0.1:9/v1' }, model: 'small-model' });
  const applied = await app.call('POST', '/api/onboarding/apply', { mode: 'minimal', defaultModel: minimal.defaultModel, components: minimal.components });
  assert.equal(applied.status, 200, JSON.stringify(applied.data));

  const after = await app.call('GET', '/api/onboarding/state');
  assert.equal(after.data.firstRun, false);
  assert.equal(after.data.mode, 'minimal');
  for (const role of ['setup', 'chat', 'workers', 'summarize']) assert.deepEqual(after.data.roles[role], { provider: 'local', model: 'small-model' }, role);
  assert.equal(after.data.setupAgent, true);
  const setup = await app.call('GET', '/api/onboarding/setup-agent');
  assert.equal(setup.data.request.agent.model, 'small-model');
  assert.ok(Array.isArray(setup.data.request.checklist));

  // Settings is the same document, and hosts answer for the owner.
  const settings = await app.call('GET', '/api/settings/roles');
  assert.equal(settings.status, 200);
  const hosts = await app.call('POST', '/api/hosts', { action: 'list' });
  assert.equal(hosts.status, 200);
  assert.deepEqual(hosts.data.hosts, []);

  // The key never appears in responses, logs, the config file or the setup request.
  for (const text of app.bodies) assert.equal(text.includes(SENTINEL), false);
  assert.equal(app.logs().includes(SENTINEL), false);
  assert.equal(fs.readFileSync(path.join(app.runtime, 'orbit-config.json'), 'utf8').includes(SENTINEL), false);
  assert.equal(fs.readFileSync(path.join(app.runtime, 'setup-agent', 'request.json'), 'utf8').includes(SENTINEL), false);
  assert.equal(fs.statSync(path.join(app.runtime, 'keys', 'local.key')).mode & 0o777, 0o600);
  // Router off: docker was never invoked.
  assert.equal(fs.existsSync(app.marker), false);
});

test('a chat role on an OpenAI-compatible provider becomes one gateway agent profile', async t => {
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-wiring-unit-'));
  t.after(() => fs.rmSync(runtimeDir, { recursive: true, force: true }));
  const started = [];
  const setup = createOrbitSetup({
    runtimeDir,
    env: {},
    startGateway: async options => { started.push(options); return { url: 'http://127.0.0.1:1', token: 'gateway-token' }; },
  });
  assert.deepEqual(await setup.agentProfiles(), [], 'nothing configured: no agents');
  setup.store.save(buildMinimalConfig({ provider: { id: 'local', kind: 'openai-compatible', label: 'Local models', baseUrl: 'http://127.0.0.1:9/v1' }, model: 'small-model' }));
  setup.store.setKey('local', SENTINEL);
  const profiles = await setup.agentProfiles();
  assert.equal(profiles.length, 1);
  assert.equal(profiles[0].provider, OPENAI_COMPAT_PROVIDER);
  assert.match(profiles[0].label, /Local models · small-model/);
  assert.equal(started[0].model, 'small-model');
  assert.equal(started[0].baseUrl, 'http://127.0.0.1:9/v1');
  assert.ok(path.isAbsolute(started[0].apiKeyFile));
  assert.equal(JSON.stringify(started).includes(SENTINEL), false, 'the key is passed by file path only');
  assert.equal(isGatewayProvider(OPENAI_COMPAT_PROVIDER), true);
  assert.equal(providerLabel(OPENAI_COMPAT_PROVIDER), 'OpenAI-compatible');
  assert.equal(isGatewayProvider('hermes'), false);
});

test('OpenCode free chat is not wrapped in the OpenAI-compatible gateway', async t => {
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-wiring-unit-'));
  t.after(() => fs.rmSync(runtimeDir, { recursive: true, force: true }));
  let calls = 0;
  const setup = createOrbitSetup({ runtimeDir, env: {}, startGateway: async () => { calls++; return { url: 'x', token: 'y' }; } });
  setup.store.save(buildMinimalConfig({ provider: { id: 'opencode', kind: 'opencode-free', label: 'OpenCode free' }, model: 'deepseek-v4.1-flash-free' }));
  assert.deepEqual(await setup.agentProfiles(), []);
  assert.equal(calls, 0);
});

test('GitHub connect and repos to watch over the real routes: optional, owner-only, token never echoed', { timeout: 60000 }, async t => {
  const GH_TOKEN = 'ghp_WIRINGsentinelWIRING0123456789abcd';
  const seen = [];
  const fake = http.createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    const ok = req.headers.authorization === `Bearer ${GH_TOKEN}`;
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/user') { res.statusCode = ok ? 200 : 401; if (ok) res.setHeader('x-oauth-scopes', 'repo'); return res.end(JSON.stringify(ok ? { login: 'octocat' } : { message: 'Bad credentials' })); }
    if (req.url.startsWith('/user/repos')) { res.statusCode = ok ? 200 : 401; return res.end(JSON.stringify(ok ? [{ full_name: 'octo/one', private: false }] : {})); }
    res.statusCode = 404; res.end('{}');
  });
  await new Promise(resolve => fake.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => fake.close(resolve)));
  const app = await boot(t, { ORBIT_GITHUB_API: `http://127.0.0.1:${fake.address().port}` });

  // Empty by default and skippable: nothing reached GitHub.
  const repos = await app.call('GET', '/api/onboarding/repos');
  assert.equal(repos.status, 200);
  assert.deepEqual(repos.data.repos, []);
  assert.equal(repos.data.githubConnected, false);
  const status = await app.call('GET', '/api/onboarding/github');
  assert.equal(status.data.connected, false);
  assert.equal(status.data.deviceFlow, false);
  assert.equal(seen.length, 0);
  assert.equal((await app.call('POST', '/api/onboarding/github/device/start', {})).status, 409);

  // Owner-only and same-origin.
  assert.equal((await fetch(`${app.base}/api/onboarding/github`)).status, 401);
  assert.equal((await fetch(`${app.base}/api/settings/repos`)).status, 401);
  assert.equal((await app.call('GET', '/api/onboarding/github', undefined, { Authorization: app.token })).status,401);
  assert.equal((await app.call('POST', '/api/onboarding/github/token', { token: GH_TOKEN }, { Origin: 'http://evil.example' })).status, 403);

  // A bad token is rejected; a good one connects. Neither is echoed.
  assert.equal((await app.call('POST', '/api/onboarding/github/token', { token: 'ghp_wrongwrongwrongwrongwrong' })).status, 400);
  const connected = await app.call('POST', '/api/onboarding/github/token', { token: GH_TOKEN });
  assert.equal(connected.status, 200, JSON.stringify(connected.data));
  assert.equal(connected.data.connected, true);
  const listed = await app.call('GET', '/api/settings/github/repos');
  assert.deepEqual(listed.data.repos, [{ fullName: 'octo/one' }]);

  // Watch list: validated, editable from Settings, persisted in the config.
  assert.equal((await app.call('PUT', '/api/onboarding/repos', { repos: ['not-a-repo'] })).status, 400);
  const saved = await app.call('PUT', '/api/settings/repos', { repos: ['octo/one', 'OCTO/one', 'octo/two'] });
  assert.deepEqual(saved.data.repos, ['octo/one', 'octo/two']);
  assert.deepEqual((await app.call('GET', '/api/onboarding/repos')).data.repos, ['octo/one', 'octo/two']);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(app.runtime, 'orbit-config.json'), 'utf8')).observability.repos, ['octo/one', 'octo/two']);
  assert.equal((await app.call('POST','/api/onboarding/apply',{})).status,200);
  const request = fs.readFileSync(path.join(app.runtime,'setup-agent','request.json'),'utf8');
  assert.doesNotMatch(request,/octo\/one|octo\/two/);
  assert.equal(request.includes(GH_TOKEN), false);
  assert.deepEqual((await app.call('PUT', '/api/settings/repos', { repos: [] })).data.repos, []);

  // Disconnect from Settings removes the token.
  const off = await app.call('POST', '/api/settings/github/disconnect', {});
  assert.equal(off.data.connected, false);
  assert.equal(fs.existsSync(path.join(app.runtime, 'github', 'token')), false);

  for (const text of app.bodies) assert.equal(text.includes(GH_TOKEN), false);
  assert.equal(app.logs().includes(GH_TOKEN), false);
  assert.equal(fs.readFileSync(path.join(app.runtime, 'orbit-config.json'), 'utf8').includes(GH_TOKEN), false);
});

function fakeReq(method, body) {
  const text = body === undefined ? '' : JSON.stringify(body);
  return { method, headers: {}, async *[Symbol.asyncIterator]() { if (text) yield text; } };
}
function fakeRes() {
  return { status: 0, body: '', writeHead(status) { this.status = status; }, end(text) { this.body = String(text ?? ''); } };
}
async function hostCall(setup, body) {
  const res = fakeRes();
  await setup.handle(fakeReq('POST', body), res, new URL('http://127.0.0.1/api/hosts'));
  return { status: res.status, data: JSON.parse(res.body || '{}') };
}

test('host permissions: every agent starts at none, deploy needs explicit confirmation, every change is audited', async t => {
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-wiring-perm-'));
  t.after(() => fs.rmSync(runtimeDir, { recursive: true, force: true }));
  // A host record as the SSH host module stores it (no network is touched here).
  fs.writeFileSync(path.join(runtimeDir, 'orbit-hosts.json'), JSON.stringify({ hosts: [{ id: 'build-01', label: 'Build', address: 'build.example.test', port: 22, user: 'orbit' }] }), { mode: 0o600 });
  const setup = createOrbitSetup({ runtimeDir, env: {}, startGateway: async () => ({ url: 'x', token: 'y' }) });

  const refused = await hostCall(setup, { action: 'permissions', hostId: 'build-01', permissions: { setup: 'deploy' } });
  assert.equal(refused.status, 409, JSON.stringify(refused.data));
  const read = await hostCall(setup, { action: 'permissions', hostId: 'build-01', permissions: { 'my-agent-2': 'read' } });
  assert.equal(read.status, 200, JSON.stringify(read.data));
  const granted = await hostCall(setup, { action: 'permissions', hostId: 'build-01', permissions: { 'my-agent-2': 'read', setup: 'deploy' }, confirm: true });
  assert.equal(granted.status, 200, JSON.stringify(granted.data));
  assert.equal((await hostCall(setup, { action: 'permissions', hostId: 'build-01', permissions: { 'Bad Agent': 'read' } })).status, 400);

  const audit = await hostCall(setup, { action: 'audit', hostId: 'build-01' });
  const changes = (audit.data.records ?? audit.data.entries ?? []).filter(entry => entry.status === 'permission').map(entry => entry.argv.slice(1).join(' '));
  assert.deepEqual(changes, ['my-agent-2 none read', 'setup none deploy']);
});

function wiringReply(status, body) {
  return { ok: status >= 200 && status < 300, status, headers: { get: () => null }, json: async () => body, text: async () => JSON.stringify(body) };
}

test('watched repos: refresh is POST-only, explicit and never fetched by a read or save', async t => {
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-wiring-repos-'));
  t.after(() => fs.rmSync(runtimeDir, { recursive: true, force: true }));
  const GH = 'ghp_' + 'x'.repeat(24);
  const calls = [];
  const githubFetch = async url => {
    const u = new URL(url);
    calls.push(`${u.pathname}${u.search}`);
    if (u.pathname === '/user') return wiringReply(200, { login: 'octocat' });
    const parts = u.pathname.split('/').filter(Boolean);
    const repo = `${parts[1]}/${parts[2]}`;
    const kind = parts.slice(3).join('/');
    if (kind === '') return wiringReply(200, { full_name: repo, default_branch: 'main', pushed_at: '2026-12-01T12:00:00Z' });
    if (kind === 'actions/runs') return wiringReply(200, { workflow_runs: [{ status: 'completed', conclusion: 'success' }] });
    if (kind === 'pulls') return wiringReply(200, [{ number: 1 }]);
    return wiringReply(404, {});
  };
  const setup = createOrbitSetup({ runtimeDir, env: {}, githubFetch });
  const call = async (method, pathname, body, bearer = 'Bearer owner') => {
    const res = fakeRes();
    const req = fakeReq(method, body);
    if (bearer) req.headers = { authorization: bearer };
    await setup.handle(req, res, new URL(`http://127.0.0.1${pathname}`));
    return { status: res.status, data: JSON.parse(res.body || '{}') };
  };

  const beforeConnect = calls.length;
  assert.equal((await call('POST', '/api/onboarding/github/token', { token: GH })).status, 200);
  assert.equal(calls.length, beforeConnect + 1, 'only the connect verification touched GitHub');

  const beforeSave = calls.length;
  assert.equal((await call('PUT', '/api/settings/repos', { repos: ['octo/one', 'octo/two'] })).status, 200);
  assert.equal(calls.length, beforeSave, 'saving the list must not fetch');
  assert.equal((await call('GET', '/api/settings/repos')).status, 200);
  assert.equal(calls.length, beforeSave, 'reading the list must not fetch');

  assert.equal((await call('GET', '/api/settings/repos/refresh')).status, 405);
  assert.equal(calls.length, beforeSave, 'a GET on the refresh path must not fetch');

  const refreshed = await call('POST', '/api/settings/repos/refresh', {});
  assert.equal(refreshed.status, 200, JSON.stringify(refreshed.data));
  assert.equal(refreshed.data.rows.length, 2);
  assert.deepEqual(refreshed.data.rows.map(row => row.repo), ['octo/one', 'octo/two']);
  assert.equal(refreshed.data.rows[0].ok, true);
  assert.ok(calls.length > beforeSave, 'an explicit refresh does fetch');
  assert.equal(JSON.stringify(refreshed.data).includes(GH), false);

  const afterRefresh = calls.length;
  const aliased = await call('POST', '/api/onboarding/repos/refresh', {});
  assert.equal(aliased.status, 200, 'the onboarding alias is the same route');
  assert.deepEqual(aliased.data.rows.map(row => row.repo), ['octo/one', 'octo/two']);
  assert.ok(calls.length > afterRefresh, 'the alias also fetches');

  const beforeAnon = calls.length;
  for (const path of ['/api/settings/repos/refresh', '/api/onboarding/repos/refresh']) {
    assert.equal((await call('POST', path, {}, '')).status, 401, path);
    assert.equal(calls.length, beforeAnon, `an unauthorised caller must not fetch (${path})`);
  }
  const beforeGetAlias = calls.length;
  assert.equal((await call('GET', '/api/onboarding/repos/refresh')).status, 405);
  assert.equal(calls.length, beforeGetAlias, 'a GET on the onboarding refresh path must not fetch');

  const afterAlias = calls.length;
  assert.equal((await call('GET', '/api/settings/repos')).status, 200);
  assert.equal(calls.length, afterAlias, 'the list stays inert after a refresh');
});
