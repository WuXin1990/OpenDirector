// electron-builder silently drops every node_modules directory from
// extraResources (even when a filter names it), so the assembled film
// runtime arrived in the package without node_modules/openfilm and the
// built-in 成片工坊 server entry was missing. Copy that subtree here,
// after packing, and fail the build if the server entry is not in the
// final layout.
import { cpSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const FILM_SERVER_REL = join('node_modules', 'openfilm', 'studio', 'server', 'main.mjs');

export function copyFilmNodeModules({ sourceDir, resourcesDir }) {
  const source = join(sourceDir, 'node_modules');
  const filmDir = join(resourcesDir, 'film');
  if (!existsSync(join(source, 'openfilm', 'studio', 'server', 'main.mjs'))) {
    throw new Error(`Film runtime not assembled: ${join(source, 'openfilm')} missing; run scripts/assemble-film-runtime.mjs first`);
  }
  cpSync(source, join(filmDir, 'node_modules'), { recursive: true, dereference: true });
  const server = join(filmDir, FILM_SERVER_REL);
  if (!existsSync(server)) {
    throw new Error(`Film studio server missing from packaged layout: ${server}`);
  }
  return server;
}

export default async function afterPack(context) {
  const appOutDir = context.appOutDir;
  const resourcesDir = context.electronPlatformName === 'darwin'
    ? join(appOutDir, `${context.packager.appInfo.productFilename}.app`, 'Contents', 'Resources')
    : join(appOutDir, 'resources');
  const sourceDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'film-runtime');
  copyFilmNodeModules({ sourceDir, resourcesDir });
}
