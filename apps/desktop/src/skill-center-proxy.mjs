// XinGe Skill Center proxy in the Electron main process.
//
// Why here: the management backend (xinge-admin.workers.dev) is only
// reachable through the machine's proxy setup (PAC/TUN/system proxy).
// Chromium's network stack (net.fetch) follows that setup exactly like
// the user's browser; the local Python bridge and Node fetch do not —
// on the user's PC both failed with "network" while Chrome opened the
// same URL fine. So account/catalog/run calls go renderer -> IPC ->
// main process -> net.fetch. Only fixed allowlisted paths are proxied;
// the account token rides in Authorization and is never logged.
//
// The saved XinGeAPI key (model settings) is resolved by the main
// process from the local backend and injected into run requests here,
// so it never reaches the renderer.

export const SKILL_CENTER_ADMIN_BASE = 'https://api.xinge-studio.com';
// Extra bases (e.g. a custom domain bound to the same Worker) can be
// added here; every base is tried through both network stacks, so a
// region where workers.dev is blocked still has a working channel
// once a reachable domain is bound. Empty until such a domain exists.
export const SKILL_CENTER_FALLBACK_BASES = ['https://xinge-admin.wuxin860960.workers.dev'];

const ROUTES = [
  { method: 'GET', pattern: /^\/api\/suites$/ },
  { method: 'GET', pattern: /^\/api\/announcements$/, query: 'app=director' },
  { method: 'POST', pattern: /^\/api\/auth\/(register|login)$/ },
  { method: 'GET', pattern: /^\/api\/me$/ },
  { method: 'GET', pattern: /^\/api\/entitlements$/ },
  { method: 'POST', pattern: /^\/api\/redeem$/ },
  { method: 'POST', pattern: /^\/api\/skills\/short-drama\/runs$/, run: true },
  { method: 'GET', pattern: /^\/api\/skill-runs\/[A-Za-z0-9_-]{1,128}$/ },
];

function failure(status, code, message) {
  return { status, body: { error: { code, message } } };
}

function errorDetail(error) {
  const cause = error?.cause;
  const parts = [cause?.code, cause?.message, error?.code, error?.message]
    .filter(value => typeof value === 'string' && value.trim())
    .map(value => value.trim().slice(0, 200));
  return [...new Set(parts)].join(' · ') || 'unknown error';
}

export function createSkillCenterProxy({
  fetchImpl, channels, resolveSavedKey, log = () => {},
  preferredChannel = '', onChannelSuccess = () => {},
}) {
  const channelList = channels?.length
    ? channels
    : [{ name: 'default', fetchImpl, base: SKILL_CENTER_ADMIN_BASE }];
  let preferred = preferredChannel;

  async function attempt(channel, route, path, method, headers, body) {
    const controller = new AbortController();
    // Short per-channel budget for ordinary calls so a dead channel
    // fails over quickly; runs are patient on a single channel.
    const timer = setTimeout(() => controller.abort(), route.run ? 900_000 : 20_000);
    try {
      const response = await channel.fetchImpl(`${channel.base}${path}`, {
        method, headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: controller.signal,
      });
      let parsed;
      try { parsed = await response.json(); }
      catch {
        return { ok: false, retryable: method === 'GET',
          detail: `HTTP ${response.status} non-JSON` };
      }
      return { ok: true, status: response.status, body: parsed };
    } catch (error) {
      const timedOut = controller.signal.aborted;
      return { ok: false,
        // A timed-out POST may already have committed server-side
        // (redeem/run); never replay it on another channel.
        retryable: !(timedOut && method !== 'GET'),
        detail: timedOut ? '请求超时' : errorDetail(error) };
    } finally {
      clearTimeout(timer);
    }
  }

  async function request(payload) {
    const method = typeof payload?.method === 'string' ? payload.method.toUpperCase() : '';
    const path = typeof payload?.path === 'string' ? payload.path : '';
    const [pathname, query = ''] = path.split('?', 2);
    const route = ROUTES.find(item => item.method === method && item.pattern.test(pathname)
      && (item.query === undefined || query === item.query));
    if (!route) return failure(400, 'bad_request', `不支持的请求：${method} ${pathname}`);

    let body = payload.body;
    if (route.run) {
      const input = body?.input;
      if (!input || typeof input !== 'object') {
        return failure(400, 'bad_request', '运行参数不完整。');
      }
      if (!input.apiKey) {
        let saved = '';
        try { saved = await resolveSavedKey(); } catch { saved = ''; }
        if (!saved) return failure(400, 'api_key_required', '还没填心哥API Key，填好后才能开跑。');
        body = { ...body, input: { ...input, apiKey: saved } };
      }
    }

    const headers = { 'Content-Type': 'application/json' };
    if (typeof payload.token === 'string' && payload.token) {
      headers.Authorization = `Bearer ${payload.token}`;
    }
    const ordered = [...channelList].sort((a, b) =>
      (b.name === preferred) - (a.name === preferred));
    const failures = [];
    for (const channel of ordered) {
      const result = await attempt(channel, route, path, method, headers, body);
      if (result.ok) {
        if (preferred !== channel.name) {
          preferred = channel.name;
          try { onChannelSuccess(channel.name); } catch { /* persistence best-effort */ }
        }
        log(`SkillCenter ${method} ${pathname} via ${channel.name} -> ${result.status}`);
        return { status: result.status, body: result.body };
      }
      failures.push(`${channel.name}: ${result.detail}`);
      log(`SkillCenter ${method} ${pathname} via ${channel.name} failed: ${result.detail}`);
      if (!result.retryable) break;
    }
    return failure(502, 'network',
      `连不上服务器（${failures.join('；')}），请检查网络后重试。`);
  }
  return { request };
}
