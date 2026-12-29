import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";
import {
  buildFilmOpenUrl,
  extractFilmZip,
  filmProjectDirName,
  openInXinGeFilm,
  parseFilmZip,
  sanitizeProjectTitle,
} from "../src/xingefilm-bridge.mjs";

const crcTable = Uint32Array.from({ length: 256 }, (_, index) => {
  let crc = index;
  for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  return crc >>> 0;
});
function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = crcTable[(crc ^ byte) & 255] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** Minimal zip writer mirroring the timeline exporter's store/deflate output. */
function makeZip(entries) {
  const parts = [];
  const central = [];
  let offset = 0;
  for (const { name, content, method = 0, externalAttributes = 0 } of entries) {
    const nameBytes = Buffer.from(name, "utf8");
    const raw = Buffer.isBuffer(content) ? content : Buffer.from(content ?? "", "utf8");
    const stored = method === 8 ? deflateRawSync(raw) : raw;
    const crc = crc32(raw);
    const local = Buffer.alloc(30 + nameBytes.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(stored.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    nameBytes.copy(local, 30);
    const directory = Buffer.alloc(46 + nameBytes.length);
    directory.writeUInt32LE(0x02014b50, 0);
    directory.writeUInt16LE(20, 4);
    directory.writeUInt16LE(20, 6);
    directory.writeUInt16LE(0x0800, 8);
    directory.writeUInt16LE(method, 10);
    directory.writeUInt32LE(crc, 16);
    directory.writeUInt32LE(stored.length, 20);
    directory.writeUInt32LE(raw.length, 24);
    directory.writeUInt16LE(nameBytes.length, 28);
    directory.writeUInt32LE(externalAttributes, 38);
    directory.writeUInt32LE(offset, 42);
    nameBytes.copy(directory, 46);
    parts.push(local, stored);
    central.push(directory);
    offset += local.length + stored.length;
  }
  const directorySize = central.reduce((sum, part) => sum + part.length, 0);
  const tail = Buffer.alloc(22);
  tail.writeUInt32LE(0x06054b50, 0);
  tail.writeUInt16LE(entries.length, 8);
  tail.writeUInt16LE(entries.length, 10);
  tail.writeUInt32LE(directorySize, 12);
  tail.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, ...central, tail]);
}

const filmPackage = () => makeZip([
  { name: "film.html", content: "<html>film</html>" },
  { name: "xinge-project.json", content: '{"format":"xinge-bridge"}' },
  { name: "assets/001-shot.mp4", content: Buffer.alloc(4096, 7), method: 8 },
  { name: "exchange/conversion-report.json", content: "{}" },
]);

test("openInXinGeFilm lands the project and launches with a matching token", async () => {
  const home = await mkdtemp(join(tmpdir(), "xinge-film-"));
  try {
    let launched = "";
    const result = await openInXinGeFilm(
      { title: "万妖剧场 第1集", zip: filmPackage() },
      {
        homeDir: home,
        now: new Date(2026, 11, 29, 18, 5, 9),
        uuid: () => "token-123",
        openExternal: async url => { launched = url; },
      });
    assert.equal(result.path, join(home, "XinGeFilm Projects", "万妖剧场 第1集-20261229-180509"));
    assert.equal(await readFile(join(result.path, "film.html"), "utf8"), "<html>film</html>");
    assert.equal((await stat(join(result.path, "assets", "001-shot.mp4"))).size, 4096);
    const request = JSON.parse(
      await readFile(join(result.path, "exchange", "open-request.json"), "utf8"));
    assert.deepEqual(request, {
      format: "xinge-bridge-open",
      version: 1,
      token: "token-123",
      createdAt: new Date(2026, 11, 29, 18, 5, 9).toISOString(),
      source: "心哥导演台",
    });
    const url = new URL(launched);
    assert.equal(url.protocol, "xingefilm:");
    assert.equal(url.hostname, "open");
    assert.equal(url.searchParams.get("project"), result.path);
    assert.equal(url.searchParams.get("token"), "token-123");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("launch failure keeps the unpacked project and names its path", async () => {
  const home = await mkdtemp(join(tmpdir(), "xinge-film-"));
  try {
    await assert.rejects(
      openInXinGeFilm(
        { title: "demo", zip: filmPackage() },
        { homeDir: home, openExternal: async () => { throw new Error("no handler"); } }),
      /project saved at .*XinGeFilm Projects/);
    const saved = join(home, "XinGeFilm Projects");
    assert.ok((await stat(saved)).isDirectory());
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("path traversal, absolute, duplicate and symlink entries are rejected", async () => {
  for (const entries of [
    [{ name: "../evil.txt", content: "x" }],
    [{ name: "assets/../../evil.txt", content: "x" }],
    [{ name: "/etc/passwd", content: "x" }],
    [{ name: "C:\\evil.txt", content: "x" }],
    [{ name: "film.html", content: "a" }, { name: "FILM.html", content: "b" }],
    [{ name: "link", content: "/etc/passwd", externalAttributes: (0o120777 << 16) >>> 0 }],
  ]) {
    assert.throws(() => parseFilmZip(makeZip(entries)), /Unsafe|Duplicate|Symlink/);
  }
  const home = await mkdtemp(join(tmpdir(), "xinge-film-"));
  try {
    await assert.rejects(
      extractFilmZip(makeZip([{ name: "../evil.txt", content: "x" }]), home),
      /Unsafe zip entry path/);
    await assert.rejects(stat(join(home, "..", "evil.txt")), /ENOENT/);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("deflate entries inflate and corrupt entries fail integrity", async () => {
  const home = await mkdtemp(join(tmpdir(), "xinge-film-"));
  try {
    const content = "心哥成片台".repeat(200);
    await extractFilmZip(
      makeZip([{ name: "notes/readme.txt", content, method: 8 }]), home);
    assert.equal(await readFile(join(home, "notes", "readme.txt"), "utf8"), content);

    const corrupt = makeZip([{ name: "film.html", content: "hello" }]);
    corrupt[corrupt.indexOf("hello")] = 0x58;
    await assert.rejects(extractFilmZip(corrupt, home), /integrity check/);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("title sanitizing, directory naming and launch URL encoding", () => {
  assert.equal(sanitizeProjectTitle('a/b\\c:d*e?f"g<h>i|j'), "a_b_c_d_e_f_g_h_i_j");
  assert.equal(sanitizeProjectTitle("  ..  "), "timeline");
  assert.equal(sanitizeProjectTitle(""), "timeline");
  assert.equal(
    filmProjectDirName("第1集", new Date(2026, 0, 2, 3, 4, 5)),
    "第1集-20260102-030405");
  assert.equal(
    buildFilmOpenUrl("/Users/心哥/XinGeFilm Projects/第1集-20261229-180509", "a+b"),
    "xingefilm://open?project=" +
      encodeURIComponent("/Users/心哥/XinGeFilm Projects/第1集-20261229-180509") +
      "&token=a%2Bb");
});
