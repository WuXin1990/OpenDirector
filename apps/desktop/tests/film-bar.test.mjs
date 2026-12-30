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
