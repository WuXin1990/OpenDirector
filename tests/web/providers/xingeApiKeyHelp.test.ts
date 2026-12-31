import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  isXinGeApiConnection,
  XINGE_API_KEYS_URL,
} from "../../../apps/web/src/features/providers/xingeApi.ts";
import { PROVIDER_PRESETS } from "../../../apps/web/src/features/providers/providerPresets.ts";

test("register/get-key entry points at the fixed XinGe API keys page", () => {
  assert.equal(
    XINGE_API_KEYS_URL,
    "https://xingeapi.traesite.cn/dashboard.html#keys",
  );
  const preset = PROVIDER_PRESETS.find((item) => item.id === "xingeapi");
  assert.ok(preset, "心哥API preset exists");
  assert.deepEqual(preset.kinds, ["agent", "image", "video"]);
  assert.equal(isXinGeApiConnection(preset.url, preset.authMode), true);
});

test("entry shows only for the XinGe API connection, never third-party or no-key", () => {
  assert.equal(isXinGeApiConnection("https://xingeapi.traesite.cn/v1", "bearer"), true);
  assert.equal(isXinGeApiConnection("https://xingeapi.traesite.cn/v1", "none"), false);
  assert.equal(isXinGeApiConnection("https://api.openai.com/v1", "bearer"), false);
  assert.equal(isXinGeApiConnection("https://xingeapi.traesite.cn.evil.example/v1"), false);
  assert.equal(isXinGeApiConnection("http://xingeapi.traesite.cn/v1"), false);
  assert.equal(isXinGeApiConnection("http://127.0.0.1:11434/v1", "none"), false);
  assert.equal(isXinGeApiConnection(""), false);
  assert.equal(isXinGeApiConnection(undefined), false);
  assert.equal(isXinGeApiConnection("not a url"), false);
});

test("every API-key form renders the shared entry next to the key input", async () => {
  const read = (path: string) =>
    readFile(new URL(`../../../${path}`, import.meta.url), "utf8");
  const [connectionFields, connectionForm, help, welcome] = await Promise.all([
    read("apps/web/src/features/providers/ConnectionFields.tsx"),
    read("apps/web/src/features/canvas/ModelConnectionForm.tsx"),
    read("apps/web/src/features/providers/XinGeApiKeyHelp.tsx"),
    read("apps/web/src/features/canvas/WelcomeScreen.tsx"),
  ]);
  // Editor mode covers first-run setup + model service settings; inline
  // mode covers chat/image/video tool service rows.
  assert.equal(connectionFields.match(/<XinGeApiKeyHelp/g)?.length, 2);
  assert.match(connectionForm, /<XinGeApiKeyHelp url=\{currentUrl\}/);
  // First-run 配置语言模型 goes through ModelServiceForm -> ConnectionFields.
  assert.match(welcome, /<ModelServiceForm[\s\S]*?mode="setup"/);
  // Fixed link only, opened externally, no key ever appended.
  assert.match(help, /href=\{XINGE_API_KEYS_URL\}/);
  assert.match(help, /target="_blank"/);
  assert.match(help, /rel="noopener noreferrer"/);
  assert.doesNotMatch(help, /apiKey/);
});
