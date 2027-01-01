/**
 * XinGe Skill Center client for the management backend
 * (https://xinge-admin.wuxin860960.workers.dev).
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

async function request<T>(
  path: string,
  init: { method?: string; token?: string; body?: unknown } = {},
  fetchImpl: FetchImpl = (...args) => fetch(...args),
): Promise<T> {
  let response: Response;
  try {
    response = await fetchImpl(`${SKILL_CENTER_API_BASE}${path}`, {
      method: init.method || "GET",
      headers: {
        "Content-Type": "application/json",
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

export async function fetchSuites(fetchImpl?: FetchImpl): Promise<{ suites: Suite[]; allPriceYuan: number }> {
  return request("/api/suites", {}, fetchImpl);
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
  input: { text: string; suiteId: string; apiKey: string; model?: string },
  fetchImpl?: FetchImpl,
): Promise<RunResult> {
  const data = await request<{ run: RunResult }>("/api/skills/short-drama/runs", {
    method: "POST",
    token,
    body: { input: { text: input.text, suiteId: input.suiteId, apiKey: input.apiKey, ...(input.model ? { model: input.model } : {}) } },
  }, fetchImpl);
  return data.run;
}

export function isSuiteUnlocked(suite: Suite, entitlements: string[], all: boolean): boolean {
  return suite.free || all || entitlements.includes(suite.id);
}
