import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { IMPORT_MARKER, importLegacyWorkspace, exeDataDir, isolatedHostEnv, legacyWorkspace, portableExeDir, resolveUserData } from '../src/workspace-isolation.mjs';

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'xinge-isolation-'));
  const legacy = join(root, 'legacy');
  mkdirSync(join(legacy, 'projects', 'ep01'), { recursive: true });
  writeFileSync(join(legacy, 'projects', 'ep01', 'project.json'), '{"title":"EP01"}');
  mkdirSync(join(legacy, '.opendirector', 'local-inference'), { recursive: true });
  writeFileSync(join(legacy, '.opendirector', 'models.json'), '{"models":[]}');
  writeFileSync(join(legacy, '.opendirector', 'catalog.sqlite3'), 'db');
  writeFileSync(join(legacy, '.opendirector', 'catalog.lock'), '');
  writeFileSync(join(legacy, '.opendirector', 'local-inference', 'weights.bin'), 'big');
  return { root, legacy, workspace: join(root, 'data', 'workspace') };
}

test('first run copies projects and model settings, skips catalog/locks/weights, keeps legacy', async () => {
  const { legacy, workspace } = fixture();
  const report = await importLegacyWorkspace({ workspace, legacy });
  assert.equal(report.imported, true);
  assert.equal(readFileSync(join(workspace, 'projects', 'ep01', 'project.json'), 'utf8'), '{"title":"EP01"}');
  assert.equal(existsSync(join(workspace, '.opendirector', 'models.json')), true);
  assert.equal(existsSync(join(workspace, '.opendirector', 'catalog.sqlite3')), false);
  assert.equal(existsSync(join(workspace, '.opendirector', 'catalog.lock')), false);
  assert.equal(existsSync(join(workspace, '.opendirector', 'local-inference')), false);
  assert.equal(existsSync(join(legacy, 'projects', 'ep01', 'project.json')), true);
  assert.equal(existsSync(join(workspace, IMPORT_MARKER)), true);
  // Second run is a no-op even if legacy gains new projects.
  mkdirSync(join(legacy, 'projects', 'ep02'), { recursive: true });
  assert.equal((await importLegacyWorkspace({ workspace, legacy })).imported, false);
  assert.equal(existsSync(join(workspace, 'projects', 'ep02')), false);
});

test('empty legacy marks imported without copying', async () => {
  const root = mkdtempSync(join(tmpdir(), 'xinge-isolation-'));
  const workspace = join(root, 'workspace');
  const report = await importLegacyWorkspace({ workspace, legacy: join(root, 'missing') });
  assert.equal(report.imported, false);
  assert.equal(existsSync(join(workspace, IMPORT_MARKER)), true);
});

test('legacy workspace follows project-location preference, else ~/.opendirector', () => {
  const home = mkdtempSync(join(tmpdir(), 'xinge-home-'));
  assert.equal(legacyWorkspace({ platform: 'win32', env: { APPDATA: join(home, 'Roaming') }, home }),
    join(home, '.opendirector'));
  const pref = join(home, 'Roaming', 'OpenDirector');
  mkdirSync(pref, { recursive: true });
  writeFileSync(join(pref, 'project-location.json'), JSON.stringify('F:\\OpenDirector\\workspace'));
  assert.ok(legacyWorkspace({ platform: 'win32', env: { APPDATA: join(home, 'Roaming') }, home })
    .endsWith('OpenDirector\\workspace'));
});

test('host env isolates data dir and drops inherited workspace overrides', () => {
  const env = isolatedHostEnv(
    { OPENDIRECTOR_ROOT: 'F:\\OpenDirector', OPENDIRECTOR_PROJECT_HOME: 'F:\\x', PATH: 'p' },
    'C:\\data');
  assert.equal(env.OPENDIRECTOR_DESKTOP_DATA, 'C:\\data');
  assert.equal('OPENDIRECTOR_ROOT' in env, false);
  assert.equal('OPENDIRECTOR_PROJECT_HOME' in env, false);
  assert.equal(env.PATH, 'p');
  assert.ok(env.HF_HOME.endsWith('huggingface'));
  assert.ok(env.XDG_CACHE_HOME.endsWith('cache'));
});

test('portable exe dir resolves from wrapper variables, else reports missing', () => {
  assert.deepEqual(portableExeDir({ PORTABLE_EXECUTABLE_DIR: 'F:\\app' }),
    { dir: 'F:\\app', source: 'PORTABLE_EXECUTABLE_DIR' });
  const fromFile = portableExeDir({ PORTABLE_EXECUTABLE_FILE: 'F:\\app\\XinGeDirector.exe' });
  assert.equal(fromFile.source, 'PORTABLE_EXECUTABLE_FILE');
  assert.ok(fromFile.dir.endsWith('app'));
  assert.deepEqual(portableExeDir({}), { dir: null, source: null });
});

test('folder form puts data beside the exe without wrapper variables', () => {
  assert.deepEqual(
    exeDataDir({ env: {}, platform: 'win32', tempDir: 'C:\\Users\\x\\AppData\\Local\\Temp',
      execPath: 'F:\\心哥导演台\\心哥导演台.exe' }),
    { dir: 'F:\\心哥导演台', source: 'execPath' });
  // Portable inner exe extracted to temp: no wrapper vars, no data in temp.
  assert.deepEqual(
    exeDataDir({ env: {}, platform: 'win32', tempDir: 'C:\\Users\\x\\AppData\\Local\\Temp',
      execPath: 'C:\\Users\\x\\AppData\\Local\\Temp\\abc123\\心哥导演台.exe' }),
    { dir: null, source: null });
  // Wrapper variables win over execPath.
  assert.deepEqual(
    exeDataDir({ env: { PORTABLE_EXECUTABLE_DIR: 'F:\\app' }, platform: 'win32',
      tempDir: 'C:\\Temp', execPath: 'C:\\Temp\\x\\心哥导演台.exe' }),
    { dir: 'F:\\app', source: 'PORTABLE_EXECUTABLE_DIR' });
});

test('packaged build ignores inherited OPENDIRECTOR_DESKTOP_DATA (original userdata)', () => {
  const resolved = resolveUserData({
    env: { OPENDIRECTOR_DESKTOP_DATA: 'F:\\OpenDirector\\userdata' },
    platform: 'win32', packaged: true, smoke: false,
    tempDir: 'C:\\Users\\x\\AppData\\Local\\Temp',
    execPath: 'F:\\desktop-windows\\XinGeDirector-folder\\心哥导演台.exe',
    appData: 'C:\\Users\\x\\AppData\\Roaming',
  });
  assert.equal(resolved.dir, 'F:\\desktop-windows\\XinGeDirector-folder\\data');
  assert.equal(resolved.source, 'execPath');
  assert.equal(resolved.ignoredEnv, 'F:\\OpenDirector\\userdata');
  // CI smoke may still pin an explicit temp data dir.
  const smoke = resolveUserData({
    env: { OPENDIRECTOR_DESKTOP_DATA: 'C:\\Temp\\smoke-data' },
    platform: 'win32', packaged: true, smoke: true,
    execPath: 'F:\\app\\心哥导演台.exe', appData: 'C:\\Roaming',
  });
  assert.deepEqual(smoke, { dir: 'C:\\Temp\\smoke-data', source: 'env', exeDir: null, ignoredEnv: null });
  // Portable temp extraction without wrapper vars: AppData fallback, never
  // the inherited original directory.
  const fallback = resolveUserData({
    env: { OPENDIRECTOR_DESKTOP_DATA: 'F:\\OpenDirector\\userdata' },
    platform: 'win32', packaged: true, smoke: false,
    tempDir: 'C:\\Users\\x\\AppData\\Local\\Temp',
    execPath: 'C:\\Users\\x\\AppData\\Local\\Temp\\abc\\心哥导演台.exe',
    appData: 'C:\\Users\\x\\AppData\\Roaming',
  });
  assert.equal(fallback.dir, 'C:\\Users\\x\\AppData\\Roaming\\XinGeDirector');
  assert.equal(fallback.source, 'fallback');
});
