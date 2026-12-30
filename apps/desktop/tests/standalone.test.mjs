import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const desktop = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = path => readFileSync(join(desktop, path), "utf8");

test("standalone form ships no film studio sidecar, view or switch", () => {
  for (const gone of ["src/film-studio.mjs", "src/film-bar.html",
    "src/film-bar-preload.cjs", "scripts/after-pack-film.mjs"]) {
    assert.equal(existsSync(join(desktop, gone)), false, `${gone} must not exist`);
  }
  const pkg = JSON.parse(read("package.json"));
  assert.equal(pkg.build.afterPack, undefined);
  assert.ok(!JSON.stringify(pkg.build.extraResources).includes("film"),
    "extraResources must not bundle a film runtime");
  const main = read("src/main.mjs");
  assert.doesNotMatch(main, /WebContentsView|from '\.\/film-studio|desktop:film-show|desktop:film-hide/);
  assert.match(main, /shell\.openExternal\(buildFilmOpenUrl/);
  assert.match(read("src/preload.cjs"), /showContact/);
  assert.doesNotMatch(read("src/preload.cjs"), /showFilmStudio/);
});

test("contact window carries 心哥 entries and the pinned WeChat QR", () => {
  const html = read("src/contact.html");
  for (const needle of ["心哥｜一个人做AI漫剧", "https://xingeapi.traesite.cn",
    "https://github.com/WuXin1990"]) {
    assert.ok(html.includes(needle), `contact.html missing ${needle}`);
  }
  const match = html.match(/data:image\/png;base64,([A-Za-z0-9+/=]+)/);
  assert.ok(match, "WeChat QR image missing");
  const digest = createHash("sha256").update(Buffer.from(match[1], "base64")).digest("hex");
  // 926x926 QR-only asset supplied by the user 2026-12-30.
  assert.equal(digest, "18618ac1e1ea65bfc7ef1ab8cdb6732509a264a2b6abd34ac4f17fffefc1fee6");
});

test("update source is 心哥's own repository", () => {
  assert.match(read("src/releases.mjs"), /WuXin1990\/OpenDirector/);
  assert.doesNotMatch(read("src/releases.mjs"), /ThinkFlowLab/);
});
