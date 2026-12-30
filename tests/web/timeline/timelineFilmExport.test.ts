import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import type { TimelineData } from "../../../apps/web/src/features/providers/model.ts";
import {
  exportTimelineCaptionsVtt,
  exportTimelineFilmHtml,
  exportTimelineFilmPackage,
} from "../../../apps/web/src/features/timeline/timelineExport.ts";
import { setActiveLocale } from "../../../apps/web/src/i18n/messages.ts";

function sample(): TimelineData {
  return {
    fps: 30,
    width: 1080,
    height: 1920,
    tracks: [
      {
        id: "visual",
        kind: "visual",
        title: "画面",
        muted: false,
        clips: [
          {
            id: "shot 1",
            resource: {
              id: "v1",
              assetId: "asset-v1",
              nodeId: "node-v1",
              kind: "video",
              title: "镜头<一>.mp4",
              src: "blob:video",
              mimeType: "video/mp4",
              durationSeconds: 10,
              width: 1080,
              height: 1920,
            },
            inPoint: 1.5,
            outPoint: 5.5,
            speed: 2,
            volume: 0.5,
            muted: false,
          },
          {
            id: "still",
            resource: {
              id: "i1",
              kind: "image",
              title: "封面.png",
              src: "blob:image",
              mimeType: "image/png",
              width: 1080,
              height: 1920,
            },
            inPoint: 0,
            outPoint: 3,
            speed: 1,
            volume: 1,
            muted: false,
          },
        ],
      },
      {
        id: "music",
        kind: "audio",
        title: "音乐",
        muted: true,
        clips: [
          {
            id: "bgm",
            resource: {
              id: "a1",
              kind: "audio",
              title: "配乐.mp3",
              src: "blob:audio",
              mimeType: "audio/mpeg",
              durationSeconds: 20,
            },
            start: 0.5,
            inPoint: 2,
            outPoint: 8,
            speed: 1,
            volume: 0.8,
            muted: true,
          },
        ],
      },
    ],
    fonts: [
      { id: "font", title: "Fixture", src: "blob:font", mimeType: "font/otf" },
    ],
    overlays: [
      {
        id: "cap1",
        text: "你好 <世界> & --> 漫剧",
        start: 0.25,
        end: 1.75,
        x: 0.1,
        y: 0.82,
        maxWidth: 0.8,
        fontId: "font",
        style: {
          fontSize: 42,
          color: "#FFFFFF",
          align: "center",
          lineHeight: 1.2,
          background: { color: "#000000", opacity: 0.5, padding: 4 },
          stroke: { color: "#000000", width: 1 },
        },
      },
    ],
  };
}

/** Stored (method 0) entries only, which is what createTimelineZip writes. */
async function unzip(blob: Blob): Promise<Map<string, string>> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const entries = new Map<string, string>();
  let offset = 0;
  while (view.getUint32(offset, true) === 0x04034b50) {
    const size = view.getUint32(offset + 18, true);
    const nameLength = view.getUint16(offset + 26, true);
    const extraLength = view.getUint16(offset + 28, true);
    const name = new TextDecoder().decode(
      bytes.subarray(offset + 30, offset + 30 + nameLength),
    );
    const start = offset + 30 + nameLength + extraLength;
    entries.set(
      name,
      new TextDecoder().decode(bytes.subarray(start, start + size)),
    );
    offset = start + size;
  }
  return entries;
}

test("Timeline Film Export — film.html carries tracks, trims, speed, volume and captions", () => {
  setActiveLocale("zh-CN");
  const html = exportTimelineFilmHtml(sample(), "第<1>集");
  assert.match(html, /<meta name="viewport" content="width=1080, height=1920">/);
  assert.match(html, /<title>第&lt;1&gt;集<\/title>/);
  assert.match(html, /background:#000/);
  // Captions section first, then tracks in order; muted track keeps muted.
  assert.ok(html.indexOf('kind="captions"') < html.indexOf('title="画面"'));
  assert.match(html, /<track kind="captions" src="captions\.vtt" srclang="zh" label="字幕">/);
  assert.match(html, /<section title="音乐" muted>/);
  // Video: sequential start 0, source trim, retime, volume, provenance.
  assert.match(html, /<video id="clip-shot-1" src="assets\/001-[^"]+#t=1\.5,5\.5" at="0"/);
  assert.match(html, /title="镜头&lt;一&gt;\.mp4" speed="2" volume="0\.5"/);
  assert.match(html, /data-xinge-asset-id="asset-v1" data-xinge-node-id="node-v1"/);
  assert.match(html, /object-fit:contain/);
  // Placement is left/top/width/height alone: Studio refuses a clip
  // style carrying position (or inset/margin/transform/…) and marks
  // the whole film unreadable.
  assert.doesNotMatch(html, /<(?:video|img) [^>]*style="[^"]*\b(position|inset|right|bottom|margin|transform|translate|scale|z-index|visibility|display)\s*:/);
  assert.match(html, /style="left:0;top:0;width:1080px;height:1920px;object-fit:contain"/);
  // Image follows the 2s retimed video and holds for its 3s duration.
  assert.match(html, /<img id="clip-still" src="assets\/002-[^"]+#t=0,3" at="2"/);
  // Audio keeps its explicit start, trim, volume and clip mute.
  assert.match(html, /<audio id="clip-bgm" src="assets\/003-[^"]+#t=2,8" at="0\.5" title="配乐\.mp3" volume="0\.8" muted><\/audio>/);

  const vtt = exportTimelineCaptionsVtt(sample());
  assert.match(vtt, /^WEBVTT\n/);
  assert.match(vtt, /00:00:00\.250 --> 00:00:01\.750/);
  assert.match(vtt, /你好 &lt;世界&gt; &amp; --&gt; 漫剧/);
});

test("Timeline Film Export — a still carries no speed or sound attributes", () => {
  setActiveLocale("zh-CN");
  const timeline = sample();
  const still = timeline.tracks[0]!.clips[1]!;
  still.volume = 0.5;
  still.muted = true;
  const html = exportTimelineFilmHtml(timeline, "静帧");
  const img = html.match(/<img [^>]*>/)?.[0] ?? "";
  assert.ok(img, "img clip present");
  assert.doesNotMatch(img, /\b(speed|volume|muted)\b/);
});

test("Timeline Film Export — package zip holds project, assets, manifest and report", async () => {
  setActiveLocale("zh-CN");
  const contents: Record<string, string> = {
    v1: "fake-video-bytes",
    i1: "fake-image-bytes",
    a1: "fake-audio-bytes",
  };
  const progress: number[] = [];
  const zip = await exportTimelineFilmPackage(
    sample(),
    "第1集",
    new AbortController().signal,
    (value) => progress.push(value),
    async (resource) => new Blob([contents[resource.id]!]),
  );
  assert.equal(progress.at(-1), 1);
  const entries = await unzip(zip);
  const names = [...entries.keys()];
  assert.ok(names.includes("film.html"));
  assert.ok(names.includes("captions.vtt"));
  assert.ok(names.includes("xinge-project.json"));
  assert.ok(names.includes("exchange/conversion-report.json"));
  assert.ok(names.includes("README.txt"));
  assert.equal(names.filter((name) => name.startsWith("assets/")).length, 3);

  const manifest = JSON.parse(entries.get("xinge-project.json")!);
  assert.equal(manifest.format, "xinge-bridge");
  assert.equal(manifest.version, 1);
  assert.equal(manifest.source, "心哥导演台");
  assert.equal(manifest.target, "心哥成片台");
  assert.equal(manifest.title, "第1集");
  assert.equal(manifest.fps, 30);
  assert.equal(manifest.width, 1080);
  assert.equal(manifest.height, 1920);
  assert.equal(manifest.duration, 6.5);
  assert.ok(manifest.exportedAt);
  assert.equal(manifest.assets.length, 3);
  const video = manifest.assets.find(
    (asset: { kind: string }) => asset.kind === "video",
  );
  assert.equal(video.assetId, "asset-v1");
  assert.equal(video.nodeId, "node-v1");
  assert.equal(
    video.sha256,
    createHash("sha256").update("fake-video-bytes").digest("hex"),
  );
  assert.equal(video.byteSize, "fake-video-bytes".length);
  assert.ok(entries.has(video.path));
  const clip = manifest.clips.find(
    (item: { clipId: string }) => item.clipId === "shot 1",
  );
  assert.deepEqual(
    {
      trackId: clip.trackId,
      kind: clip.kind,
      at: clip.at,
      duration: clip.duration,
      inPoint: clip.inPoint,
      outPoint: clip.outPoint,
      speed: clip.speed,
      volume: clip.volume,
      muted: clip.muted,
    },
    {
      trackId: "visual",
      kind: "video",
      at: 0,
      duration: 2,
      inPoint: 1.5,
      outPoint: 5.5,
      speed: 2,
      volume: 0.5,
      muted: false,
    },
  );

  const report = JSON.parse(entries.get("exchange/conversion-report.json")!);
  assert.ok(report.preserved.includes("source-trim-in-out"));
  assert.ok(report.preserved.includes("caption-text-and-timing"));
  assert.ok(
    report.downgraded.some((item: string) =>
      item.startsWith("text-overlay-style"),
    ),
  );
  assert.match(entries.get("README.txt")!, /心哥成片台/);
  assert.match(entries.get("film.html")!, /kind="captions"/);
});
