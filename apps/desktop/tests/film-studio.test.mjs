import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { spawn } from 'node:child_process';
import {
  createFilmStudio, filmRuntimeDiagnosis, filmRuntimeLayout, findLatestRenderedFilm, prepareFilmReturn,
} from '../src/film-studio.mjs';

// A fake Studio server speaking the verified contract: run.json in
// OPENFILM_HOME, /api/health, /api/open with x-studio-key.
const FAKE_SERVER = `
import { createServer } from 'node:http';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
const key = 'test-key';
const server = createServer((req, res) => {
  const send = (code, body) => { res.writeHead(code, {'content-type':'application/json'}); res.end(JSON.stringify(body)); };
  if (req.url === '/api/health') return send(200, { product: 'openfilm-studio', version: '0.0.0' });
  if (req.url === '/api/open' && req.method === 'POST') {
    if (req.headers['x-studio-key'] !== key) return send(401, { error: 'bad key' });
    let body = ''; req.on('data', c => body += c);
    req.on('end', () => {
      const path = JSON.parse(body).path;
      // The real Studio refuses any project inside its own home.
      const home = process.env.OPENFILM_HOME;
      if (path === home || path.startsWith(home + '/') || path.startsWith(home + '\\\\')) {
        return send(400, { error: 'Studio keeps its own files there' });
      }
      send(200, { project: { id: 'smoke-id', path }, url: '/?key=' + key, pages: 1 });
    });
    return;
  }
  if (req.url === '/api/projects/smoke-id') {
    if (req.headers['x-studio-key'] !== key) return send(401, { error: 'bad key' });
    return send(200, { rev: 'rev-1', project: { id: 'smoke-id' } });
  }
  send(404, {});
});
server.listen(0, '127.0.0.1', () => {
  const origin = 'http://127.0.0.1:' + server.address().port;
  writeFileSync(join(process.env.OPENFILM_HOME, 'run.json'),
    JSON.stringify({ pid: process.pid, origin, pagesOrigin: origin, key }));
});
process.on('SIGTERM', () => process.exit(0));
`;

function fakeRuntime(t) {
  const root = mkdtempSync(join(tmpdir(), 'film-studio-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const runtimeDir = join(root, 'film');
  const serverDir = join(runtimeDir, 'openfilm', 'studio', 'server');
  mkdirSync(serverDir, { recursive: true });
  writeFileSync(join(serverDir, 'main.mjs'), FAKE_SERVER);
  writeFileSync(join(runtimeDir, 'manifest.json'), JSON.stringify({
    version: 1, commit: 'abc123', node: process.execPath,
    server: 'openfilm/studio/server/main.mjs',
  }));
  return { root, runtimeDir, dataDir: join(root, 'data') };
}

test('missing runtime reports unavailable instead of crashing', async t => {
  const root = mkdtempSync(join(tmpdir(), 'film-studio-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.equal(filmRuntimeLayout(join(root, 'nope')), null);
  const studio = createFilmStudio({ runtimeDir: join(root, 'nope'), dataDir: join(root, 'data') });
  assert.deepEqual(await studio.ensureStarted(),
    { available: false, running: false, origin: null, commit: null });
  await assert.rejects(studio.openProject(root), /not installed/);
  await studio.stop();
});

test('sidecar starts, answers health, opens a project, stops cleanly', async t => {
  const { root, runtimeDir, dataDir } = fakeRuntime(t);
  const studio = createFilmStudio({ runtimeDir, dataDir });
  t.after(() => studio.stop());
  const ready = await studio.ensureStarted();
  assert.equal(ready.available, true);
  assert.equal(ready.running, true);
  assert.equal(ready.commit, 'abc123');
  assert.match(studio.studioUrl(), /^http:\/\/127\.0\.0\.1:\d+\/\?key=test-key$/);
  const opened = await studio.openProject(join(root, 'project'));
  assert.equal(opened.project.path, join(root, 'project'));
  assert.match(opened.url, /key=test-key/);
  // Second start is a no-op while running.
  assert.equal((await studio.ensureStarted()).origin, ready.origin);
  await studio.stop();
  assert.equal(studio.status().running, false);
});

test('missing bundled node falls back to the Electron runtime instead of unavailable', async t => {
  const { runtimeDir, dataDir } = fakeRuntime(t);
  // Simulate portable extraction losing node.exe (e.g. antivirus quarantine):
  // manifest points at a node that is not there, server entry is present.
  writeFileSync(join(runtimeDir, 'manifest.json'), JSON.stringify({
    version: 1, commit: 'abc123', node: 'node/node.exe',
    server: 'openfilm/studio/server/main.mjs',
  }));
  const layout = filmRuntimeLayout(runtimeDir, 'win32');
  assert.equal(layout.node, null);
  assert.match(layout.server, /main\.mjs$/);
  const diagnosis = filmRuntimeDiagnosis(runtimeDir, 'win32');
  assert.deepEqual(
    { manifest: diagnosis.manifest, node: diagnosis.node, server: diagnosis.server },
    { manifest: true, node: false, server: true });
  const studio = createFilmStudio({ runtimeDir, dataDir, fallbackNode: process.execPath });
  t.after(() => studio.stop());
  const ready = await studio.ensureStarted();
  assert.equal(ready.available, true);
  assert.equal(ready.running, true);
  await studio.stop();
});

test('latest rendered film and return request preparation', async t => {
  const root = mkdtempSync(join(tmpdir(), 'film-return-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.equal(findLatestRenderedFilm(root), null);
  assert.equal(await prepareFilmReturn(root), null);
  mkdirSync(join(root, 'exports'), { recursive: true });
  mkdirSync(join(root, 'assets'), { recursive: true });
  writeFileSync(join(root, 'assets', 'source.mp4'), 'source');
  writeFileSync(join(root, 'exports', 'film.mp4'), 'rendered');
  writeFileSync(join(root, 'xinge-project.json'),
    JSON.stringify({ format: 'xinge-bridge', title: '测试片' }));
  const film = findLatestRenderedFilm(root);
  assert.equal(film.relative, 'exports/film.mp4');
  const link = await prepareFilmReturn(root, { uuid: () => '11111111-1111-4111-8111-111111111111' });
  assert.match(link, /^xingedirector:\/\/return\?project=.+&token=11111111-/);
  const request = JSON.parse(readFileSync(join(root, 'exchange', 'return-request.json'), 'utf8'));
  assert.equal(request.format, 'xinge-bridge-return');
  assert.equal(request.file, 'exports/film.mp4');
  assert.equal(request.title, '测试片');
  assert.match(request.sha256, /^[0-9a-f]{64}$/);
});

test('sidecar env is isolated from an installed original OpenFilm', async t => {
  const { runtimeDir, dataDir } = fakeRuntime(t);
  let seen;
  const studio = createFilmStudio({
    runtimeDir, dataDir,
    env: { ...process.env, OPENFILM_HOME: 'C:\\Users\\x\\.openfilm',
      OPENFILM_LIBRARY: 'C:\\Users\\x\\Videos\\OpenFilm\\Projects',
      OPENFILM_API_KEY: 'original-key' },
    spawnImpl: (cmd, args, options) => { seen = options.env; return spawn(cmd, args, options); },
  });
  t.after(() => studio.stop());
  await studio.ensureStarted();
  assert.equal(seen.OPENFILM_HOME, dataDir);
  assert.equal(seen.OPENFILM_SHARED_HOME, dataDir);
  // Beside the Studio home, never inside it: Studio refuses projects
  // under OPENFILM_HOME, so the library cannot live in dataDir.
  assert.equal(seen.OPENFILM_LIBRARY, join(dataDir, '..', 'film-library', 'Projects'));
  assert.equal(seen.OPENFILM_SAVED, join(dataDir, 'Saved'));
  assert.equal(seen.OPENFILM_EXPORTS, join(dataDir, 'exports'));
  assert.equal('OPENFILM_API_KEY' in seen, false);
  await studio.stop();
});

test('verifyProjectOpen opens a real project beside the Studio home and reads its rev', async t => {
  const { root, runtimeDir, dataDir } = fakeRuntime(t);
  const studio = createFilmStudio({ runtimeDir, dataDir });
  t.after(() => studio.stop());
  // The fake Studio rejects projects inside OPENFILM_HOME like the real
  // one, so this only passes when the smoke project lands outside it.
  assert.equal(await studio.verifyProjectOpen(), true);
  assert.equal(
    readFileSync(join(root, 'film-projects', 'smoke-project', 'film.html'), 'utf8'),
    '<!doctype html><title>smoke</title>');
  await studio.stop();
});
