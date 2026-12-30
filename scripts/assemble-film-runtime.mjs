#!/usr/bin/env node
// Assemble the built-in 心哥成片台 runtime that ships inside the single
// 心哥导演台 installer/portable exe (extraResources: film-runtime -> film).
//
//   node scripts/assemble-film-runtime.mjs --source <XinGeFilm checkout>
//        --out apps/desktop/film-runtime [--commit <sha>]
//
// The source checkout's Studio UI must already be built
// (packages/openfilm/studio/ui/dist); CI does that with pnpm before calling
// this. Layout produced (the contract apps/desktop/src/film-studio.mjs reads):
//   manifest.json   { version: 1, commit, node, server }
//   node/node[.exe] the Node.js running this script, copied
//   node_modules/openfilm/
//                   studio/server + studio/ui/dist + src + plugins (from the
//                   repository root, as upstream's bundle-plugins does) +
//                   library + notices + node_modules with the package's
//                   production dependencies (dereferenced from the pnpm
//                   install; the Studio server require.resolve()s them at
//                   startup, e.g. @mediapipe/tasks-vision in
//                   src/vision-assets.mjs, so leaving them out kills the
//                   sidecar). Test files left out.
//   ffmpeg/         only when --ffmpeg-dir names a folder with ffmpeg/ffprobe
//                   (otherwise the shell puts its own runtime/bin on PATH)
import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const args = process.argv.slice(2);
const option = name => {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : undefined;
};
const source = option('--source');
const out = resolve(option('--out') ?? 'apps/desktop/film-runtime');
const commit = option('--commit') ?? null;
const ffmpegDir = option('--ffmpeg-dir');
if (!source) throw new Error('Usage: assemble-film-runtime.mjs --source <XinGeFilm checkout> [--out <dir>]');

const pkg = join(source, 'packages', 'openfilm');
for (const required of ['package.json', 'studio/server/main.mjs', 'studio/ui/dist/index.html']) {
  if (!existsSync(join(pkg, required))) {
    throw new Error(`XinGeFilm source is missing packages/openfilm/${required}; build the Studio UI first`);
  }
}

rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, 'node'), { recursive: true });
// The package must sit under node_modules/ exactly as in upstream's own
// bundle: plugins import bare specifiers like 'openfilm/plugin-server',
// which Node resolves by walking up to a node_modules/openfilm folder.
// A flat openfilm/ folder leaves those imports unresolvable, the film
// plugin's server hooks silently never load, and opening any project in
// 成片工坊 fails with "Studio did not return the project."
const pkgOut = join(out, 'node_modules', 'openfilm');
mkdirSync(pkgOut, { recursive: true });

const skip = from => {
  const name = basename(from);
  return name !== 'node_modules' && name !== 'test' && name !== '.DS_Store'
    && !/\.test\.[cm]?[jt]sx?$/.test(name) && !/^tsconfig[^/]*\.json$/.test(name);
};
const copy = (from, to, filter = skip) => {
  if (existsSync(from)) cpSync(from, to, { recursive: true, filter });
};

for (const file of ['package.json', 'product.json', 'openfilm.schema.json',
  'SYSTEM_PROMPT.md', 'THIRD_PARTY_NOTICES.md', 'TRADEMARK.md', 'README.md']) {
  copy(join(pkg, file), join(pkgOut, file));
}
for (const dir of ['bin', 'src', 'licenses']) {
  copy(join(pkg, dir), join(pkgOut, dir));
}
// Library media ships except the heavy/generated parts upstream excludes.
copy(join(pkg, 'library'), join(pkgOut, 'library'), from =>
  skip(from) && !['voices', 'pairs', 'models', 'vectors.i8', 'vectors.json'].includes(basename(from)));
mkdirSync(join(pkgOut, 'studio'), { recursive: true });
copy(join(pkg, 'studio', 'server'), join(pkgOut, 'studio', 'server'));
copy(join(pkg, 'studio', 'client.mjs'), join(pkgOut, 'studio', 'client.mjs'));
copy(join(pkg, 'studio', 'plugin-command.mjs'), join(pkgOut, 'studio', 'plugin-command.mjs'));
mkdirSync(join(pkgOut, 'studio', 'ui'), { recursive: true });
copy(join(pkg, 'studio', 'ui', 'dist'), join(pkgOut, 'studio', 'ui', 'dist'));
// The editors a project opens with (放映 Screening / 剪辑 Cut, whose
// Color board rides inside it / 画布 Canvas) are separate workbench
// chunks named in the page's import map. A UI build that dropped one
// still passes a health check and opens projects, then fails only when
// the user switches to that editor — fail the assembly instead.
{
  const dist = join(pkgOut, 'studio', 'ui', 'dist');
  const indexHtml = readFileSync(join(dist, 'index.html'), 'utf8');
  for (const workbench of ['screening', 'cut', 'canvas']) {
    const named = indexHtml.match(
      new RegExp(`"openfilm/workbench/${workbench}"\\s*:\\s*"/([^"]+)"`));
    if (!named || !existsSync(join(dist, named[1]))) {
      throw new Error(
        `Film studio UI is missing the ${workbench} workbench chunk; rebuild the Studio UI`);
    }
  }
}
// Plugins live at the repository root and are bundled into the package,
// exactly as upstream's scripts/bundle-plugins.mjs does for its own builds.
copy(join(source, 'plugins'), join(pkgOut, 'plugins'), from =>
  skip(from) && basename(from) !== 'scripts');
copy(join(source, 'LICENSE'), join(pkgOut, 'LICENSE'));

// Production dependencies, copied dereferenced (pnpm links them into
// <root>/node_modules/.pnpm; a copied symlink would point outside the exe).
// Walk transitive dependencies too so a future upstream dep with its own
// deps does not become the next MODULE_NOT_FOUND.
const filmPkg = JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8'));
// Locate a dependency the way Node would from its parent package. Transitive
// deps under pnpm live only in the virtual store
// (node_modules/.pnpm/<pkg>/node_modules/<dep>), never at the top level, so
// searching fixed roots misses them (flatbuffers, via @mediapipe/tasks-vision,
// was the first). The parent dir must be realpath'd first: resolving through
// the node_modules symlink would search beside the link, not beside the real
// package in .pnpm where its siblings are.
const locateDep = (name, parentDir) => {
  const parentReal = realpathSync(parentDir);
  const req = createRequire(join(parentReal, 'package.json'));
  try { return dirname(req.resolve(`${name}/package.json`)); } catch { /* exports may hide it */ }
  for (const root of req.resolve.paths(name) ?? []) {
    const dir = join(root, name);
    if (existsSync(join(dir, 'package.json'))) return realpathSync(dir);
  }
  try {
    let dir = dirname(req.resolve(name));
    while (dir !== dirname(dir)) {
      const manifest = join(dir, 'package.json');
      if (existsSync(manifest) && JSON.parse(readFileSync(manifest, 'utf8')).name === name) return dir;
      dir = dirname(dir);
    }
  } catch { /* fall through to the error below */ }
  return null;
};
// Entry candidates declared by a package.json exports value, in the order
// the runtime would try them.
const entryCandidates = value => {
  if (typeof value === 'string') return [value];
  if (value && typeof value === 'object') {
    return ['import', 'node', 'default', 'require'].flatMap(key => entryCandidates(value[key]));
  }
  return [];
};
// Type-only packages ship declarations, not code: @types/* always, and
// packages like undici-types whose only entry is a .d.ts (no main/module/
// exports/bin runtime entry). They reach the production tree because some
// runtime packages list them as plain dependencies (protobufjs depends on
// @types/node, which depends on undici-types), but nothing require()s or
// import()s them, so copying them is dead weight and the resolve self-check
// below can never pass for them. Skip them and their subtrees entirely.
const isTypesOnly = (name, depPkg) => {
  if (name.startsWith('@types/')) return true;
  if (depPkg.bin) return false;
  const entries = [
    ...entryCandidates(depPkg.exports?.['.'] ?? depPkg.exports),
    depPkg.module, depPkg.main,
  ].filter(entry => typeof entry === 'string' && entry !== '');
  if (entries.some(entry => !entry.endsWith('.d.ts'))) return false;
  return Boolean(depPkg.types || depPkg.typings || entries.length);
};
// Flatten into node_modules/openfilm/node_modules; a name already present at a different
// version nests under its parent instead of silently winning/losing.
// Breadth-first so direct dependencies claim the top level before transitive
// ones are considered.
const flatDeps = new Map(); // name -> version at openfilm/node_modules/<name>
const bundled = []; // { name, parentOut } for the self-check
const queue = Object.keys(filmPkg.dependencies ?? {})
  .map(name => ({ name, parentDir: pkg, parentOut: pkgOut }));
while (queue.length) {
  const { name, parentDir, parentOut } = queue.shift();
  if (name.startsWith('@types/')) {
    console.log(`Film runtime dependency ${name} is type-only; not bundled`);
    continue;
  }
  const from = locateDep(name, parentDir);
  if (!from) {
    throw new Error(`Film runtime dependency ${name} not resolvable from ${parentDir}; run pnpm install in the XinGeFilm checkout first`);
  }
  const depPkg = JSON.parse(readFileSync(join(from, 'package.json'), 'utf8'));
  if (isTypesOnly(name, depPkg)) {
    console.log(`Film runtime dependency ${name}@${depPkg.version} is type-only; not bundled`);
    continue;
  }
  const flatVersion = flatDeps.get(name);
  let dest;
  if (flatVersion === undefined) {
    dest = join(pkgOut, 'node_modules', name);
    flatDeps.set(name, depPkg.version);
  } else if (flatVersion === depPkg.version) {
    bundled.push({ name, parentOut });
    continue; // same version already flattened; its subtree is queued/copied
  } else {
    dest = join(parentOut, 'node_modules', name);
    if (existsSync(join(dest, 'package.json'))) { bundled.push({ name, parentOut }); continue; }
    console.log(`Film runtime dependency ${name}@${depPkg.version} conflicts with flattened ${flatVersion}; nesting under ${parentOut}`);
  }
  // Nested node_modules are not copied with the package: this walk places
  // every dependency itself (flattened, or nested on version conflict), and
  // copying the source tree's would smuggle in type-only or duplicate copies.
  cpSync(from, dest, {
    recursive: true, dereference: true,
    filter: path => basename(path) !== 'node_modules',
  });
  bundled.push({ name, parentOut });
  for (const child of Object.keys(depPkg.dependencies ?? {})) {
    queue.push({ name: child, parentDir: from, parentOut: dest });
  }
}

// Self-check: every production dependency must resolve from the assembled
// package exactly as the Studio server will resolve it. Fail here, in the
// assemble step, instead of shipping a sidecar that dies on first open.
// ESM-only packages (exports with only an "import" condition, e.g.
// @shiguredo/rnnoise-wasm, loaded at runtime via dynamic import) make
// require.resolve throw ERR_PACKAGE_PATH_NOT_EXPORTED even though they are
// copied correctly, so resolution is checked the way the runtime loads
// them: require, then ESM import resolution from the parent package, then
// the copied package's declared entry file on disk.
const resolvesFrom = (name, parentOut) => {
  try { createRequire(join(parentOut, 'package.json')).resolve(name); return true; } catch { /* try ESM */ }
  try {
    const url = import.meta.resolve(name, pathToFileURL(join(parentOut, 'package.json')).href);
    if (url.startsWith('file:') && existsSync(fileURLToPath(url))) return true;
  } catch { /* fall through to the on-disk check */ }
  for (let dir = parentOut; ; dir = dirname(dir)) {
    const pkgDir = join(dir, 'node_modules', name);
    const manifest = join(pkgDir, 'package.json');
    if (existsSync(manifest)) {
      const depPkg = JSON.parse(readFileSync(manifest, 'utf8'));
      const entries = [
        ...entryCandidates(depPkg.exports?.['.'] ?? depPkg.exports),
        depPkg.module, depPkg.main, 'index.js',
      ].filter(entry => typeof entry === 'string' && !entry.endsWith('.d.ts'));
      return entries.some(entry => existsSync(join(pkgDir, entry)));
    }
    if (dir === dirname(dir)) return false;
  }
};
for (const { name, parentOut } of bundled) {
  if (!resolvesFrom(name, parentOut)) {
    throw new Error(`Film runtime dependency ${name} does not resolve from ${parentOut}`);
  }
}
// Self-check the plugin bare imports too: 'openfilm/plugin-server' must
// resolve from a bundled plugin folder, or project opening breaks silently.
const pluginProbe = join(pkgOut, 'plugins', 'film', 'package.json');
if (existsSync(pluginProbe)) {
  try {
    createRequire(pluginProbe).resolve('openfilm/plugin-server');
  } catch {
    throw new Error('openfilm/plugin-server does not resolve from the bundled film plugin; assembly layout is wrong');
  }
}
console.log(`Film runtime dependencies bundled: ${[...flatDeps.keys()].sort().join(', ')}`);

const nodeName = process.platform === 'win32' ? 'node.exe' : 'node';
cpSync(process.execPath, join(out, 'node', nodeName));
if (ffmpegDir) copy(resolve(ffmpegDir), join(out, 'ffmpeg'), () => true);

const version = JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8')).version;
writeFileSync(join(out, 'manifest.json'), JSON.stringify({
  version: 1, commit, filmVersion: version,
  node: `node/${nodeName}`, server: 'node_modules/openfilm/studio/server/main.mjs',
}, null, 2) + '\n');
console.log(`Film runtime assembled at ${out} (XinGeFilm ${version}${commit ? ` @ ${commit}` : ''})`);
