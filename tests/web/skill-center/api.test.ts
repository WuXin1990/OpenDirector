import assert from "node:assert/strict";
import test from "node:test";
import {
  SKILL_CENTER_API_BASE,
  SkillCenterError,
  XINGE_API_KEYS_URL,
  errorMessageKey,
  fetchSuites,
  isSuiteUnlocked,
  runShortDrama,
} from "../../../apps/web/src/features/skill-center/api.ts";

function fakeFetch(handler: (url: string, init: RequestInit) => { status: number; body: unknown }) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const impl = (async (url: string, init: RequestInit = {}) => {
    calls.push({ url, init });
    const { status, body } = handler(url, init);
    return {
      ok: status >= 200 && status < 300,
      status,
      statusText: String(status),
      json: async () => body,
    } as Response;
  }) as typeof fetch;
  return { impl, calls };
}

test("skill center points at the management backend and fixed keys page", () => {
  assert.equal(SKILL_CENTER_API_BASE, "https://xinge-admin.wuxin860960.workers.dev");
  assert.equal(XINGE_API_KEYS_URL, "https://xingeapi.traesite.cn/dashboard.html#keys");
});

test("catalog loads without login and unlock state resolves free/single/all", async () => {
  const { impl, calls } = fakeFetch(() => ({
    status: 200,
    body: {
      suites: [
        { id: "base", name: "通用基础套", priceYuan: 0, free: true },
        { id: "kdrama", name: "韩剧爽感整套", priceYuan: 99, free: false },
      ],
      allPriceYuan: 399,
    },
  }));
  const catalog = await fetchSuites(impl);
  assert.equal(calls[0].url, "/api/skill-center/suites");
  assert.equal(catalog.allPriceYuan, 399);
  const [base, paid] = catalog.suites;
  assert.equal(isSuiteUnlocked(base, [], false), true);
  assert.equal(isSuiteUnlocked(paid, [], false), false);
  assert.equal(isSuiteUnlocked(paid, ["kdrama"], false), true);
  assert.equal(isSuiteUnlocked(paid, [], true), true);
});

test("run sends token and the user's own api key, returns step outputs", async () => {
  const { impl, calls } = fakeFetch(() => ({
    status: 201,
    body: {
      run: {
        id: "run_1",
        status: "succeeded",
        output: { suiteId: "base", stepOutputs: { script: "剧本", storyboard: "分镜" } },
        steps: [{ name: "script", status: "succeeded" }],
      },
    },
  }));
  const run = await runShortDrama("tok", { text: "灵感", suiteId: "base", apiKey: "sk-test" }, impl);
  assert.equal(run.output?.stepOutputs?.script, "剧本");
  assert.equal(calls[0].url, "/api/skill-center/run");
  const body = JSON.parse(String(calls[0].init.body));
  assert.deepEqual(body, { token: "tok", text: "灵感", suiteId: "base", apiKey: "sk-test" });
});

test("locked suite and missing key map to guided error keys", async () => {
  const locked = fakeFetch(() => ({
    status: 403,
    body: { error: { code: "suite_locked", message: "未解锁" } },
  }));
  await assert.rejects(
    runShortDrama("tok", { text: "x", suiteId: "kdrama", apiKey: "sk" }, locked.impl),
    (error: unknown) => error instanceof SkillCenterError && error.code === "suite_locked",
  );
  assert.equal(errorMessageKey("suite_locked"), "skillCenter.error.suiteLocked");
  assert.equal(errorMessageKey("api_key_required"), "skillCenter.error.apiKeyRequired");
  assert.equal(errorMessageKey("api_balance_insufficient"), "skillCenter.error.balance");
  assert.equal(errorMessageKey("code_not_redeemable"), "skillCenter.error.codeInvalid");
});

import { filterSuites, runShortDramaLocal, suiteCategory } from "../../../apps/web/src/features/skill-center/api.ts";

test("suite categories and search filter the catalog", () => {
  const suites = [
    { id: "base", name: "通用基础套", priceYuan: 0, free: true },
    { id: "kdrama", name: "韩剧爽感整套", priceYuan: 99, free: false },
    { id: "q", name: "喜剧夸张Q版整套", priceYuan: 99, free: false },
    { id: "light", name: "质感光影整套", priceYuan: 99, free: false },
  ];
  assert.equal(suiteCategory(suites[1]), "real");
  assert.equal(suiteCategory(suites[2]), "q");
  assert.equal(suiteCategory(suites[3]), "light");
  assert.deepEqual(filterSuites(suites, "free", "", [], false).map((s) => s.id), ["base"]);
  assert.deepEqual(filterSuites(suites, "unlocked", "", ["kdrama"], false).map((s) => s.id), ["base", "kdrama"]);
  assert.deepEqual(filterSuites(suites, "all", "光影", [], false).map((s) => s.id), ["light"]);
});

test("local run bridge omits api key when reusing saved settings key", async () => {
  const { impl, calls } = fakeFetch(() => ({
    status: 201,
    body: { run: { id: "run_2", status: "succeeded", output: { stepOutputs: {} }, steps: [] } },
  }));
  await runShortDramaLocal("tok", { text: "灵感", suiteId: "base" }, impl);
  assert.equal(calls[0].url, "/api/skill-center/run");
  const body = JSON.parse(String(calls[0].init.body));
  assert.equal(body.apiKey, undefined);
  assert.equal(body.token, "tok");
});

import { filterChatModels } from "../../../apps/web/src/features/skill-center/api.ts";

test("model picker keeps chat models only, default pinned first", () => {
  const catalog = [
    "sd-2.5-flash-480p", "gpt-6-astra", "dr-2.5-m-720p", "mj-2.6-m",
    "claude-sonnet-5", "claude-sonnet-4-6", "gpt-image-2-特价",
    "seedance-2.0", "xinyao-2.0-720p-TI", "j-2.5-720", "deepseek-v4",
    "claude-sonnet-4-6",
  ];
  assert.deepEqual(filterChatModels(catalog), [
    "claude-sonnet-4-6", "claude-sonnet-5", "deepseek-v4", "gpt-6-astra",
  ]);
  // Unknown catalog: media-filtered fallback, never empty.
  assert.deepEqual(filterChatModels(["foo-1", "bar-video"]), ["foo-1"]);
});
