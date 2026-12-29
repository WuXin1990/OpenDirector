import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { copyFilmNodeModules } from '../scripts/after-pack-film.mjs';

test('afterPack copies film node_modules into packaged layout and asserts server entry', () => {
  const root = mkdtempSync(join(tmpdir(), 'after-pack-film-'));
  try {
    const sourceDir = join(root, 'film-runtime');
    const serverDir = join(sourceDir, 'node_modules', 'openfilm', 'studio', 'server');
    mkdirSync(serverDir, { recursive: true });
    writeFileSync(join(serverDir, 'main.mjs'), '// server');
    const depDir = join(sourceDir, 'node_modules', 'openfilm', 'node_modules', 'sax');
    mkdirSync(depDir, { recursive: true });
    writeFileSync(join(depDir, 'package.json'), '{"name":"sax"}');
    const resourcesDir = join(root, 'resources');
    mkdirSync(join(resourcesDir, 'film'), { recursive: true });

    const server = copyFilmNodeModules({ sourceDir, resourcesDir });
    assert.equal(server, join(resourcesDir, 'film', 'node_modules', 'openfilm', 'studio', 'server', 'main.mjs'));
    assert.ok(existsSync(server));
    assert.ok(existsSync(join(resourcesDir, 'film', 'node_modules', 'openfilm', 'node_modules', 'sax', 'package.json')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('afterPack fails the build when film runtime was not assembled', () => {
  const root = mkdtempSync(join(tmpdir(), 'after-pack-film-'));
  try {
    assert.throws(
      () => copyFilmNodeModules({ sourceDir: join(root, 'film-runtime'), resourcesDir: join(root, 'resources') }),
      /Film runtime not assembled/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
