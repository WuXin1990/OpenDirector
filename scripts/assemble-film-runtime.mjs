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
//   openfilm/       studio/server + studio/ui/dist + src + plugins (from the
//                   repository root, as upstream's bundle-plugins does) +
//                   library + notices; test files and node_modules left out
//   ffmpeg/         only when --ffmpeg-dir names a folder with ffmpeg/ffprobe
//                   (otherwise the shell puts its own runtime/bin on PATH)
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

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
mkdirSync(join(out, 'openfilm'), { recursive: true });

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
  copy(join(pkg, file), join(out, 'openfilm', file));
}
for (const dir of ['bin', 'src', 'licenses']) {
  copy(join(pkg, dir), join(out, 'openfilm', dir));
}
// Library media ships except the heavy/generated parts upstream excludes.
copy(join(pkg, 'library'), join(out, 'openfilm', 'library'), from =>
  skip(from) && !['voices', 'pairs', 'models', 'vectors.i8', 'vectors.json'].includes(basename(from)));
mkdirSync(join(out, 'openfilm', 'studio'), { recursive: true });
copy(join(pkg, 'studio', 'server'), join(out, 'openfilm', 'studio', 'server'));
copy(join(pkg, 'studio', 'client.mjs'), join(out, 'openfilm', 'studio', 'client.mjs'));
copy(join(pkg, 'studio', 'plugin-command.mjs'), join(out, 'openfilm', 'studio', 'plugin-command.mjs'));
mkdirSync(join(out, 'openfilm', 'studio', 'ui'), { recursive: true });
copy(join(pkg, 'studio', 'ui', 'dist'), join(out, 'openfilm', 'studio', 'ui', 'dist'));
// Plugins live at the repository root and are bundled into the package,
// exactly as upstream's scripts/bundle-plugins.mjs does for its own builds.
copy(join(source, 'plugins'), join(out, 'openfilm', 'plugins'), from =>
  skip(from) && basename(from) !== 'scripts');
copy(join(source, 'LICENSE'), join(out, 'openfilm', 'LICENSE'));

const nodeName = process.platform === 'win32' ? 'node.exe' : 'node';
cpSync(process.execPath, join(out, 'node', nodeName));
if (ffmpegDir) copy(resolve(ffmpegDir), join(out, 'ffmpeg'), () => true);

const version = JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8')).version;
writeFileSync(join(out, 'manifest.json'), JSON.stringify({
  version: 1, commit, filmVersion: version,
  node: `node/${nodeName}`, server: 'openfilm/studio/server/main.mjs',
}, null, 2) + '\n');
console.log(`Film runtime assembled at ${out} (XinGeFilm ${version}${commit ? ` @ ${commit}` : ''})`);
