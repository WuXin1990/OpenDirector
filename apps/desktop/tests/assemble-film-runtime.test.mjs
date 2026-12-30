import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'scripts', 'assemble-film-runtime.mjs');

function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
}

// Minimal XinGeFilm checkout whose only dependency is ESM-only, shaped like
// @shiguredo/rnnoise-wasm: exports carries only "types"/"import", so
// require.resolve throws ERR_PACKAGE_PATH_NOT_EXPORTED while the runtime's
// dynamic import works. The assemble self-check must not flag it.
function fixture(entryExists = true, workbenches = ['screening', 'cut', 'canvas']) {
  const root = mkdtempSync(join(tmpdir(), 'xinge-assemble-'));
  const pkg = join(root, 'source', 'packages', 'openfilm');
  writeJson(join(pkg, 'package.json'), {
    name: 'openfilm', version: '0.0.0',
    dependencies: { '@shiguredo/rnnoise-wasm': '2025.1.5', protobufjs: '7.6.6' },
  });
  mkdirSync(join(pkg, 'studio', 'server'), { recursive: true });
  writeFileSync(join(pkg, 'studio', 'server', 'main.mjs'), '');
  mkdirSync(join(pkg, 'studio', 'ui', 'dist', 'assets'), { recursive: true });
  const imports = {};
  for (const workbench of workbenches) {
    imports[`openfilm/workbench/${workbench}`] = `/assets/workbench-${workbench}.js`;
    writeFileSync(join(pkg, 'studio', 'ui', 'dist', 'assets', `workbench-${workbench}.js`), 'export {};');
  }
  writeFileSync(join(pkg, 'studio', 'ui', 'dist', 'index.html'),
    `<script type="importmap">${JSON.stringify({ imports })}</script>`);
  const dep = join(pkg, 'node_modules', '@shiguredo', 'rnnoise-wasm');
  writeJson(join(dep, 'package.json'), {
    name: '@shiguredo/rnnoise-wasm', version: '2025.1.5', type: 'module',
    main: 'dist/rnnoise.js', module: 'dist/rnnoise.js',
    exports: { '.': { types: './dist/rnnoise.d.ts', import: './dist/rnnoise.js' } },
  });
  if (entryExists) {
    mkdirSync(join(dep, 'dist'), { recursive: true });
    writeFileSync(join(dep, 'dist', 'rnnoise.js'), 'export const Rnnoise = {};');
  }
  // Shaped like the real tree: protobufjs lists @types/node as a plain
  // dependency and @types/node depends on undici-types. Both are type-only
  // (declarations, no runtime entry), so they must be neither copied nor
  // resolve-checked, while protobufjs itself is bundled.
  const protobuf = join(pkg, 'node_modules', 'protobufjs');
  writeJson(join(protobuf, 'package.json'), {
    name: 'protobufjs', version: '7.6.6', main: 'index.js', types: 'index.d.ts',
    dependencies: { '@types/node': '22.20.5' },
  });
  writeFileSync(join(protobuf, 'index.js'), 'module.exports = {};');
  const typesNode = join(protobuf, 'node_modules', '@types', 'node');
  writeJson(join(typesNode, 'package.json'), {
    name: '@types/node', version: '22.20.5', main: '', types: 'index.d.ts',
    dependencies: { 'undici-types': '6.21.0' },
  });
  writeFileSync(join(typesNode, 'index.d.ts'), 'export {};');
  const undiciTypes = join(typesNode, 'node_modules', 'undici-types');
  writeJson(join(undiciTypes, 'package.json'), {
    name: 'undici-types', version: '6.21.0', types: 'index.d.ts',
  });
  writeFileSync(join(undiciTypes, 'index.d.ts'), 'export {};');
  return { root, source: join(root, 'source'), out: join(root, 'film-runtime') };
}

test('assemble accepts an ESM-only dependency and copies it', t => {
  const { root, source, out } = fixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync(process.execPath, [script, '--source', source, '--out', out], { encoding: 'utf8' });
  assert.equal(existsSync(join(out, 'node_modules', 'openfilm', 'node_modules', '@shiguredo', 'rnnoise-wasm', 'dist', 'rnnoise.js')), true);
  assert.equal(existsSync(join(out, 'manifest.json')), true);
});

test('assemble skips type-only dependencies instead of failing the resolve check', t => {
  const { root, source, out } = fixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync(process.execPath, [script, '--source', source, '--out', out], { encoding: 'utf8' });
  const modules = join(out, 'node_modules', 'openfilm', 'node_modules');
  assert.equal(existsSync(join(modules, 'protobufjs', 'index.js')), true);
  assert.equal(existsSync(join(modules, '@types')), false);
  assert.equal(existsSync(join(modules, 'undici-types')), false);
  assert.equal(existsSync(join(modules, 'protobufjs', 'node_modules')), false);
});

test('assemble still fails when the dependency entry file is missing', t => {
  const { root, source, out } = fixture(false);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.throws(
    () => execFileSync(process.execPath, [script, '--source', source, '--out', out], { encoding: 'utf8', stdio: 'pipe' }),
    /does not resolve/,
  );
});

test('assemble fails when an editor workbench chunk is missing from the UI build', t => {
  const { root, source, out } = fixture(true, ['cut', 'canvas']);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.throws(
    () => execFileSync(process.execPath, [script, '--source', source, '--out', out], { encoding: 'utf8', stdio: 'pipe' }),
    /missing the screening workbench/,
  );
});
