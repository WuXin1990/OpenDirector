/**
 * XinGe Skill Center client. In the desktop app, account/catalog/run
 * calls go through the Electron main process proxy (Chromium network
 * stack, follows the machine's proxy setup like the browser). The
 * local Python bridge remains for key-status/test-key and as the
 * non-desktop fallback.
 *
 * The account token and the user's own XinGeAPI key live only in this
 * computer's local storage. The API key is sent per run so the server can
 * call the model on the user's balance; the server never stores it.
 * Template instructions never reach the client — only suite names/prices.
 */

export const SKILL_CENTER_API_BASE = "https://xinge-admin.wuxin860960.workers.dev";
export const XINGE_API_KEYS_URL = "https://xingeapi.traesite.cn/dashboard.html#keys";

const TOKEN_STORAGE_KEY = "xinge.skillCenter.token.v1";
const API_KEY_STORAGE_KEY = "xinge.skillCenter.apiKey.v1";

export type Suite = { id: string; name: string; priceYuan: number; free: boolean };
export type SkillUser = { id: string; email: string; memberLevel: string; balanceCredits: number };
export type RunStep = { name: string; status: string; durationMs?: number; error?: string };
export type RunResult = {
  id: string;
  status: string;
  output?: { suiteId?: string; model?: string; stepOutputs?: Record<string, string> } | null;
  steps?: RunStep[];
  error?: string | null;
};

export const PIPELINE_STEP_NAMES = ["script", "storyboard", "assets", "styles", "videoPrompts"] as const;

export class SkillCenterError extends Error {
  code: string;
  status: number;
  constructor(code: string, status: number, message: string) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

/** Map backend error codes to i18n message keys (presentation layer). */
export function errorMessageKey(code: string): string {
  switch (code) {
    case "suite_locked": return "skillCenter.error.suiteLocked";
    case "api_key_required": return "skillCenter.error.apiKeyRequired";
    case "api_key_invalid": return "skillCenter.error.apiKeyInvalid";
    case "api_balance_insufficient":
    case "insufficient_balance": return "skillCenter.error.balance";
    case "unauthorized":
    case "invalid_token":
    case "session_expired": return "skillCenter.error.loginRequired";
    case "invalid_credentials": return "skillCenter.error.invalidCredentials";
    case "email_taken": return "skillCenter.error.emailTaken";
    case "code_not_redeemable": return "skillCenter.error.codeInvalid";
    case "network": return "skillCenter.error.network";
    case "run_timeout":
    case "model_timeout": return "skillCenter.error.runTimeout";
    default: return "skillCenter.error.generic";
  }
}

export function loadStoredToken(): string {
  try { return localStorage.getItem(TOKEN_STORAGE_KEY) || ""; } catch { return ""; }
}
export function storeToken(token: string): void {
  try {
    if (token) localStorage.setItem(TOKEN_STORAGE_KEY, token);
    else localStorage.removeItem(TOKEN_STORAGE_KEY);
  } catch { /* storage unavailable: session-only login */ }
}
export function loadStoredApiKey(): string {
  try { return localStorage.getItem(API_KEY_STORAGE_KEY) || ""; } catch { return ""; }
}
export function storeApiKey(apiKey: string): void {
  try {
    if (apiKey) localStorage.setItem(API_KEY_STORAGE_KEY, apiKey);
    else localStorage.removeItem(API_KEY_STORAGE_KEY);
  } catch { /* storage unavailable */ }
}

type FetchImpl = typeof fetch;

function desktopProxy() {
  try { return globalThis.window?.opendirectorDesktop?.skillCenter; }
  catch { return undefined; }
}

async function request<T>(
  path: string,
  init: { method?: string; token?: string; body?: unknown } = {},
  fetchImpl?: FetchImpl,
): Promise<T> {
  const proxy = fetchImpl ? undefined : desktopProxy();
  if (proxy) {
    let result: { status: number; body: Record<string, unknown> };
    try {
      result = await proxy.request({
        method: init.method || "GET", path,
        ...(init.token ? { token: init.token } : {}),
        ...(init.body !== undefined ? { body: init.body } : {}),
      });
    } catch (reason) {
      throw new SkillCenterError("network", 0,
        `network (IPC ${reason instanceof Error ? reason.message : String(reason)})`);
    }
    if (result.status < 200 || result.status >= 300) {
      const error = (result.body?.error || {}) as { code?: string; message?: string };
      throw new SkillCenterError(error.code || "request_failed", result.status,
        error.message || `HTTP ${result.status}`);
    }
    return result.body as T;
  }
  const impl = fetchImpl || ((...args: Parameters<FetchImpl>) => fetch(...args));
  let response: Response;
  try {
    response = await impl(`/api/skill-center${path.replace(/^\/api/, "")}`, {
      method: init.method || "GET",
      headers: {
        "Content-Type": "application/json",
        "X-OpenDirector-Request": "1",
        ...(init.token ? { Authorization: `Bearer ${init.token}` } : {}),
      },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    });
  } catch {
    throw new SkillCenterError("network", 0, "network");
  }
  let payload: Record<string, unknown> = {};
  try { payload = await response.json() as Record<string, unknown>; } catch { /* non-JSON */ }
  if (!response.ok) {
    const error = (payload.error || {}) as { code?: string; message?: string };
    throw new SkillCenterError(error.code || "request_failed", response.status, error.message || response.statusText);
  }
  return payload as T;
}

const SUITES_CACHE_KEY = "xinge.skillCenter.suitesCache.v1";

export async function fetchSuites(fetchImpl?: FetchImpl):
  Promise<{ suites: Suite[]; allPriceYuan: number; cached?: boolean }> {
  try {
    const catalog = await request<{ suites: Suite[]; allPriceYuan: number }>("/api/suites", {}, fetchImpl);
    try { localStorage.setItem(SUITES_CACHE_KEY, JSON.stringify(catalog)); } catch { /* cache best-effort */ }
    return catalog;
  } catch (reason) {
    // Offline/blocked regions still see the last known catalog instead
    // of an empty grid; account actions still need the server.
    try {
      const cached = JSON.parse(localStorage.getItem(SUITES_CACHE_KEY) || "null");
      if (cached?.suites?.length) return { ...cached, cached: true };
    } catch { /* no cache */ }
    throw reason;
  }
}

export async function fetchAnnouncements(fetchImpl?: FetchImpl): Promise<Array<{ title?: string; body?: string }>> {
  const data = await request<{ announcements?: Array<{ title?: string; body?: string }> }>(
    "/api/announcements?app=director", {}, fetchImpl);
  return data.announcements || [];
}

export async function register(email: string, password: string, fetchImpl?: FetchImpl): Promise<{ token: string; user: SkillUser }> {
  return request("/api/auth/register", { method: "POST", body: { email, password, source: "director" } }, fetchImpl);
}

export async function login(email: string, password: string, fetchImpl?: FetchImpl): Promise<{ token: string; user: SkillUser }> {
  return request("/api/auth/login", { method: "POST", body: { email, password } }, fetchImpl);
}

export async function fetchMe(token: string, fetchImpl?: FetchImpl): Promise<SkillUser> {
  const data = await request<{ user: SkillUser }>("/api/me", { token }, fetchImpl);
  return data.user;
}

export async function fetchEntitlements(token: string, fetchImpl?: FetchImpl): Promise<{ entitlements: string[]; all: boolean }> {
  return request("/api/entitlements", { token }, fetchImpl);
}

export async function redeemCode(token: string, code: string, fetchImpl?: FetchImpl): Promise<{ unlocked?: string; suiteId?: string; entitlements?: string[] }> {
  return request("/api/redeem", { method: "POST", token, body: { code } }, fetchImpl);
}

export async function runShortDrama(
token: string,
  input: { text: string; suiteId: string; apiKey?: string; model?: string },
  fetchImpl?: FetchImpl,
): Promise<RunResult> {
  if (!fetchImpl && desktopProxy()) {
    // Main process injects the saved model-settings key when apiKey is
    // empty, so the key never reaches the renderer. The backend runs
    // the five steps asynchronously (they far exceed any proxy
    // timeout); poll until it finishes, up to 15 minutes.
    const created = await request<{ run: RunResult }>("/api/skills/short-drama/runs", {
      method: "POST", token,
      body: { input: {
        text: input.text, suiteId: input.suiteId,
        ...(input.apiKey ? { apiKey: input.apiKey } : {}),
        ...(input.model ? { model: input.model } : {}),
      } },
    });
    let run = created.run;
    const deadline = Date.now() + 15 * 60_000;
    while (run.status === "running" || run.status === "queued") {
      if (Date.now() > deadline) {
        throw new SkillCenterError("run_timeout", 0,
          "run_timeout");
      }
      await new Promise((resolve) => setTimeout(resolve, 5000));
      const polled = await request<{ run: RunResult }>(
        `/api/skill-runs/${encodeURIComponent(run.id)}`, { token });
      run = polled.run;
    }
    if (run.status === "failed") {
      throw new SkillCenterError(run.error || "execution_failed", 502,
        run.error || "execution_failed");
    }
    return run;
  }
  return runShortDramaLocal(token, input, fetchImpl);
}

export function isSuiteUnlocked(suite: Suite, entitlements: string[], all: boolean): boolean {
  return suite.free || all || entitlements.includes(suite.id);
}

/** Suite categories for browsing a growing catalog (search + filter chips). */
export type SuiteCategory = "all" | "free" | "unlocked" | "real" | "3d" | "q" | "light" | "fight" | "other";
export const SUITE_CATEGORIES: SuiteCategory[] = ["all", "free", "unlocked", "real", "3d", "q", "light", "fight", "other"];

export function suiteCategory(suite: Suite): Exclude<SuiteCategory, "all" | "free" | "unlocked"> {
  const name = suite.name;
  if (/Q\u7248|\u559c\u5267|\u96f7\u9706\u8868\u60c5/.test(name)) return "q";
  if (/\u6253\u6597|\u8d5b\u535a|\u5947\u5e7b/.test(name)) return "fight";
  if (/\u5149\u5f71|\u8d28\u611f|\u6f2b\u5f71/.test(name)) return "light";
  if (/\u771f\u4eba|\u5373\u68a6|\u97e9\u5267|\u591a\u8bed\u8a00/.test(name)) return "real";
  if (/3D|\u6a2a\u5c4f|\u5f39\u6027/.test(name)) return "3d";
  return "other";
}

export function filterSuites(
  suites: Suite[], category: SuiteCategory, query: string,
  entitlements: string[], all: boolean,
): Suite[] {
  const needle = query.trim().toLocaleLowerCase();
  return suites.filter((suite) => {
    if (needle && !suite.name.toLocaleLowerCase().includes(needle)) return false;
    if (category === "all") return true;
    if (category === "free") return suite.free;
    if (category === "unlocked") return isSuiteUnlocked(suite, entitlements, all);
    return suiteCategory(suite) === category;
  });
}

/**
 * Local-backend bridge: reuses the XinGeAPI key saved under model settings
 * (the key itself never reaches the frontend) and forwards runs so a
 * manually entered key is only sent per request.
 */
async function localRequest<T>(path: string, body?: unknown, fetchImpl?: FetchImpl): Promise<T> {
  const impl = fetchImpl || ((...args: Parameters<FetchImpl>) => fetch(...args));
  let response: Response;
  try {
    response = await impl(`/api${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { "Content-Type": "application/json", "X-OpenDirector-Request": "1" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch {
    throw new SkillCenterError("network", 0, "network");
  }
  let payload: Record<string, unknown> = {};
  try { payload = await response.json() as Record<string, unknown>; } catch { /* non-JSON */ }
  if (!response.ok) {
    const error = (payload.error || {}) as { code?: string; message?: string };
    const detail = typeof payload.detail === "string" ? payload.detail : "";
    throw new SkillCenterError(error.code || "request_failed", response.status,
      error.message || detail || response.statusText);
  }
  return payload as T;
}

/** Server-side default chat model for skill runs (executor default). */
export const DEFAULT_CHAT_MODEL = "claude-sonnet-4-6";

const MEDIA_MODEL_PATTERN =
  /(image|video|audio|speech|tts|voice|music|seedance|kling|veo|sora|runway|pika|hailuo|flux|dall|imagen|midjourney|wan\d|hunyuan-video|cogvideo|happyhorse|480p|720p|1080p|2160p|4k\b|\u751f\u56fe|\u751f\u89c6\u9891)/i;
const MEDIA_MODEL_PREFIX = /^(sd|mj|dr|j|xinyao|seedream|seedance|kling|veo|sora|flux|wan|h3|minimax-h|jimeng|\u5373\u68a6)[-_.]/i;
const CHAT_MODEL_PATTERN =
  /(claude|gpt|gemini|deepseek|qwen|glm|kimi|moonshot|grok|llama|mistral|doubao|ernie|hunyuan|minimax|mimo|step|yi-|command|nova|o[134]-)/i;

/**
 * The XinGeAPI catalog mixes chat, image and video models in one list.
 * Skill runs are text pipelines, so keep only chat models: drop anything
 * with media markers, then keep known chat families. If no known chat
 * family is present, fall back to the media-filtered list so the picker
 * is never empty. The default model is pinned first.
 */
export function filterChatModels(models: readonly string[]): string[] {
  const unique = [...new Set(models.map((m) => m.trim()).filter(Boolean))];
  const nonMedia = unique.filter(
    (m) => !MEDIA_MODEL_PATTERN.test(m) && !MEDIA_MODEL_PREFIX.test(m),
  );
  const chat = nonMedia.filter((m) => CHAT_MODEL_PATTERN.test(m));
  const kept = chat.length ? chat : nonMedia;
  return kept.sort((a, b) => {
    const rank = (m: string) => (m === DEFAULT_CHAT_MODEL ? 0 : 1);
    return rank(a) - rank(b) || a.localeCompare(b);
  });
}

export async function fetchKeyStatus(fetchImpl?: FetchImpl): Promise<{ configured: boolean; models: string[] }> {
  return localRequest("/skill-center/key-status", undefined, fetchImpl);
}

export async function testApiKey(apiKey: string, fetchImpl?: FetchImpl): Promise<{ ok: boolean; models: string[] }> {
  return localRequest("/skill-center/test-key", { apiKey: apiKey || undefined }, fetchImpl);
}

export async function runShortDramaLocal(
  token: string,
  input: { text: string; suiteId: string; apiKey?: string; model?: string },
  fetchImpl?: FetchImpl,
): Promise<RunResult> {
  const data = await localRequest<{ run: RunResult }>("/skill-center/run", {
    token, text: input.text, suiteId: input.suiteId,
    ...(input.apiKey ? { apiKey: input.apiKey } : {}),
    ...(input.model ? { model: input.model } : {}),
  }, fetchImpl);
  return data.run;
}

/** Launcher session: chosen suite/model/mode carried into the canvas. */
export type SkillMode = "review" | "auto";
export type SkillSession = {
  suiteId: string; suiteName: string; model: string; mode: SkillMode;
  projectId: string; createdAt: number;
};
const SESSION_KEY = "xinge.skillCenter.session.v1";
export function storeSkillSession(session: SkillSession): void {
  try { localStorage.setItem(SESSION_KEY, JSON.stringify(session)); } catch { /* ignore */ }
}
export function loadSkillSession(projectId: string): SkillSession | null {
  try {
    const raw = JSON.parse(localStorage.getItem(SESSION_KEY) || "null") as SkillSession | null;
    return raw && raw.projectId === projectId ? raw : null;
  } catch { return null; }
}
export function clearSkillSession(): void {
  try { localStorage.removeItem(SESSION_KEY); } catch { /* ignore */ }
}

/** Project title from the user's first content line (fallback: suite). */
export function projectTitleFromText(text: string, fallback: string): string {
  const line = text.split(/\r?\n/).map((s) => s.trim()).find(Boolean) || "";
  const clean = line.replace(/^[#>*\-\s]+/, "").slice(0, 24);
  return clean || fallback;
}

/**
 * Run ONE pipeline step (server-side template, user's own key injected by
 * the desktop main process when apiKey is empty) and poll with progress.
 * Single-step requests avoid the five-step long run that timed out.
 */
export async function runSkillStep(
  token: string,
  input: { text: string; suiteId: string; step: string; previous: string; apiKey?: string; model?: string },
  onProgress?: (run: RunResult) => void,
): Promise<string> {
  const created = await request<{ run: RunResult }>("/api/skills/short-drama/runs", {
    method: "POST", token,
    body: { input: {
      text: input.text, suiteId: input.suiteId, onlyStep: input.step, previous: input.previous,
      ...(input.apiKey ? { apiKey: input.apiKey } : {}),
      ...(input.model ? { model: input.model } : {}),
    } },
  });
  let run = created.run;
  const deadline = Date.now() + 6 * 60_000;
  while (run.status === "running" || run.status === "queued") {
    if (Date.now() > deadline) throw new SkillCenterError("run_timeout", 0, "run_timeout");
    await new Promise((resolve) => setTimeout(resolve, 3000));
    const polled = await request<{ run: RunResult }>(
      `/api/skill-runs/${encodeURIComponent(run.id)}`, { token });
    run = polled.run;
    onProgress?.(run);
  }
  if (run.status === "failed") {
    throw new SkillCenterError(run.error || "execution_failed", 502, run.error || "execution_failed");
  }
  const output = run.output?.stepOutputs?.[input.step] || "";
  if (!output) throw new SkillCenterError("model_empty_output", 502, "model_empty_output");
  return output;
}
