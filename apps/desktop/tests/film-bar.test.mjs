import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const html = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'film-bar.html'), 'utf8');

// Regression: `onclick = () => console.log(...); window.filmBar.back();`
// runs back() at page load and leaves the button dead. The handler body
// must be a braced block containing the call.
test('film bar back/return handlers contain their call inside braces', () => {
  for (const [id, call] of [['back', 'window.filmBar.back()'], ['ret', 'window.filmBar.returnFilm()']]) {
    const handler = new RegExp(
      `getElementById\\('${id}'\\)\\.onclick = \\(\\) => \\{[^}]*${call.replace(/[()]/g, '\\$&')}[^}]*\\};`);
    assert.match(html, handler, `${id} handler must call ${call} inside a braced body`);
  }
});

// The bar must explain every return outcome (no film, no project open,
// returning) instead of silently doing nothing, and the return button
// must go inert while a return is being prepared.
test('film bar shows return notes and disables return while returning', () => {
  for (const note of ['starting', 'noFilm', 'openFirst', 'returning', 'unavailable']) {
    assert.match(html, new RegExp(`${note}:`), `note ${note} has a label`);
  }
  assert.match(html, /getElementById\('ret'\)\.disabled = note === 'returning'/);
});

// Regression (run 22): smokeFilmStudio's until() called check().catch(),
// but the view-attached/URL/back checks are synchronous and return
// boolean/undefined, so the first sync check threw TypeError and killed
// the smoke. until must await inside try/catch, and the return-import
// fetch must join host.url (no trailing slash) with /api/...
test('smoke until tolerates synchronous checks and host.url joins with a slash', () => {
  const main = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'main.mjs'), 'utf8');
  assert.doesNotMatch(main, /await check\(\)\.catch/);
  assert.match(main, /try \{ value = await check\(\); \} catch/);
  assert.doesNotMatch(main, /\$\{host\.url\}api\//);
  assert.match(main, /\$\{host\.url\}\/api\/creation\/projects/);
});

// Regression (run24): the film-returned listener only exists inside the
// canvas, so returning from the home screen queued the film forever with
// rendererReady=false and no user feedback; and canvas unmount never
// revoked readiness, so a later return was sent to a dead listener.
// Unsubscribe must send unready, main must handle it, queueing must tell
// the user, and smoke must open a project before returning.
test('film return handshake revokes readiness and smoke opens a project first', () => {
  const src = join(dirname(fileURLToPath(import.meta.url)), '..', 'src');
  const preload = readFileSync(join(src, 'preload.cjs'), 'utf8');
  const main = readFileSync(join(src, 'main.mjs'), 'utf8');
  assert.match(preload, /desktop:film-returned-unready/);
  assert.match(main, /ipcMain\.on\('desktop:film-returned-unready'/);
  assert.match(main, /filmReturnQueued/);
  const smoke = main.slice(main.indexOf('prepareFilmReturn(landed.path)'));
  assert.ok(smoke.indexOf('od-home-project') < smoke.indexOf('queueReturnedFilm(link)'),
    'smoke opens a project before queueing the return');
  assert.match(smoke, /filmReturnRendererReady && state\.topbar/);
});

// Regression (run25): smoke clicked the first combined-selector match
// once — possibly a disabled card or the already-current sidebar
// project — then waited blind for a canvas that never became ready,
// and the mount-only listener effect could not re-register after a
// project switch. The effect must re-register on doc/ready changes,
// smoke must click only enabled non-current targets (retrying a
// swallowed click), judge readiness by aria-busy, and report page
// state + last click target on timeout.
test('film return smoke clicks enabled non-current project and reports state', () => {
  const src = join(dirname(fileURLToPath(import.meta.url)), '..', 'src');
  const main = readFileSync(join(src, 'main.mjs'), 'utf8');
  const transfer = readFileSync(join(src, '..', '..', 'web', 'src', 'features',
    'canvas', 'workspace', 'useWorkspaceTransfer.ts'), 'utf8');
  assert.match(transfer, /onFilmReturned\?\.\(film => \{[\s\S]*?\}\), \[doc\.id, ready\]\)/);
  const smoke = main.slice(main.indexOf('prepareFilmReturn(landed.path)'));
  assert.match(smoke, /\.od-home-project:not\(:disabled\)/);
  assert.match(smoke, /od-sidebar-project-select:not\(:disabled\):not\(\[aria-current="page"\]\)/);
  assert.match(smoke, /state\.ariaBusy === 'false'/);
  assert.match(smoke, /clickAttempts=\$\{clickAttempts\} lastTarget=/);
  assert.match(main, /Film return renderer ready/);
});
