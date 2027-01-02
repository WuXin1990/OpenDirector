"""XinGe Skill Center local bridge.

The management backend (account, suite unlocks, template pipeline) lives at
xinge-admin; model consumption runs on the user's own XinGeAPI balance.
When the user already configured XinGeAPI under model settings, the saved
key is reused here on the local backend so the frontend never sees it and
the user does not type it twice. A manually entered key is only forwarded
per request and never stored.
"""
import os
from urllib.request import getproxies

import httpx
from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

ADMIN_BASE = 'https://api.xinge-studio.com'
ADMIN_FALLBACK_BASE = 'https://xinge-admin.wuxin860960.workers.dev'
XINGE_API_BASE = 'https://xingeapi.traesite.cn/v1'


def _proxy_candidates():
    """Direct first, then the OS system proxy.

    Python does not read the Windows system proxy (registry) by itself,
    while the browser does — on networks where workers.dev is only
    reachable through that proxy, direct calls fail with 'network'
    even though the same URL opens fine in Chrome. getproxies() reads
    the registry on Windows and env vars elsewhere. trust_env=False
    below also stops malformed proxy env vars from crashing httpx
    client construction (InvalidURL is not an HTTPError).
    """
    candidates = [None]
    try:
        proxies = getproxies()
    except Exception:
        proxies = {}
    for key in ('https', 'http', 'all'):
        value = proxies.get(key)
        if value and value not in candidates:
            candidates.append(value)
    for key in ('HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy'):
        value = os.environ.get(key)
        if value and value not in candidates:
            candidates.append(value)
    return candidates


async def _request(method, url, *, timeout, headers=None, json=None):
    last_error = None
    for proxy in _proxy_candidates():
        try:
            async with httpx.AsyncClient(
                    timeout=timeout, trust_env=False, proxy=proxy) as client:
                return await client.request(method, url, headers=headers, json=json)
        except Exception as error:  # HTTPError, InvalidURL, proxy errors
            last_error = error
    raise last_error


class SkillRunInput(BaseModel):
    token: str = Field(min_length=1, max_length=4096)
    text: str = Field(min_length=1, max_length=20000)
    suiteId: str = Field(min_length=1, max_length=128)
    model: str | None = Field(default=None, max_length=256)
    apiKey: str | None = Field(default=None, max_length=4096)


class SkillKeyTest(BaseModel):
    apiKey: str | None = Field(default=None, max_length=4096)


def _error(status: int, code: str, message: str) -> JSONResponse:
    return JSONResponse(status_code=status,
                        content={'error': {'code': code, 'message': message}})


def skill_center_routes(model_configs):
    router = APIRouter()

    def saved_key():
        return model_configs.xingeapi_credential()

    @router.get('/api/skill-center/key-status')
    def key_status():
        credential = saved_key()
        if not credential:
            return {'configured': False, 'models': []}
        return {'configured': True, 'models': credential['models']}

    @router.get('/api/skill-center/saved-key')
    def saved_key_internal(request: Request):
        # Main-process only: the desktop host strips this header from
        # renderer-proxied requests, so only a direct local call from the
        # Electron main process can read the saved key for run injection.
        if request.headers.get('x-opendirector-desktop-internal') != '1':
            return _error(403, 'forbidden', '仅桌面主进程可调用。')
        credential = saved_key()
        if not credential:
            return _error(404, 'api_key_required', '还没配置心哥API Key。')
        return {'apiKey': credential['apiKey']}

    @router.post('/api/skill-center/test-key')
    async def test_key(value: SkillKeyTest):
        key = (value.apiKey or '').strip()
        if not key:
            credential = saved_key()
            key = credential['apiKey'] if credential else ''
        if not key:
            return _error(400, 'api_key_required', '还没填心哥API Key。')
        try:
            response = await _request(
                'GET', f'{XINGE_API_BASE}/models',
                timeout=httpx.Timeout(30, connect=10),
                headers={'Authorization': f'Bearer {key}'})
        except Exception:
            return _error(502, 'network', '连不上心哥API，请检查网络后重试。')
        if response.status_code in (401, 403):
            return _error(401, 'api_key_invalid', 'API Key 无效，请检查后重新粘贴。')
        if not response.is_success:
            return _error(502, 'network', '心哥API 暂时不可用，请稍后重试。')
        try:
            items = response.json().get('data') or []
            models = [item['id'] for item in items
                      if isinstance(item, dict) and isinstance(item.get('id'), str)]
        except ValueError:
            models = []
        return {'ok': True, 'models': models}

    @router.post('/api/skill-center/run')
    async def run(value: SkillRunInput):
        key = (value.apiKey or '').strip()
        if not key:
            credential = saved_key()
            key = credential['apiKey'] if credential else ''
        if not key:
            return _error(400, 'api_key_required', '还没填心哥API Key，填好后才能开跑。')
        payload = {'input': {'text': value.text, 'suiteId': value.suiteId, 'apiKey': key}}
        if value.model and value.model.strip():
            payload['input']['model'] = value.model.strip()
        try:
            # Five pipeline steps with large template instructions can take
            # several minutes; keep the local bridge patient.
            response = await _request(
                'POST', f'{ADMIN_BASE}/api/skills/short-drama/runs',
                timeout=httpx.Timeout(900, connect=15), json=payload,
                headers={'Authorization': f'Bearer {value.token}'})
        except httpx.TimeoutException:
            return _error(504, 'run_timeout', '生成超时，服务器可能还在跑，请稍后重试。')
        except Exception:
            return _error(502, 'network', '连不上服务器，请检查网络后重试。')
        try:
            body = response.json()
        except ValueError:
            return _error(502, 'network', '服务器响应异常，请稍后重试。')
        return JSONResponse(status_code=response.status_code, content=body)


    # ---- Account/catalog proxy -------------------------------------------
    # The packaged frontend only talks to this local backend; forwarding
    # here avoids CSP/CORS/proxy issues with direct cross-origin calls
    # from the desktop shell. Only fixed allowlisted paths are forwarded.
    async def _forward(method, path, request, body=None):
        headers = {}
        auth = request.headers.get('authorization')
        if auth:
            headers['Authorization'] = auth
        try:
            response = await _request(
                method, f'{ADMIN_BASE}{path}',
                timeout=httpx.Timeout(60, connect=15), json=body, headers=headers)
        except Exception:
            return _error(502, 'network', '连不上服务器，请检查网络后重试。')
        try:
            payload = response.json()
        except ValueError:
            return _error(502, 'network', '服务器响应异常，请稍后重试。')
        return JSONResponse(status_code=response.status_code, content=payload)

    @router.get('/api/skill-center/suites')
    async def suites(request: Request):
        return await _forward('GET', '/api/suites', request)

    @router.get('/api/skill-center/announcements')
    async def announcements(request: Request):
        return await _forward('GET', '/api/announcements?app=director', request)

    @router.post('/api/skill-center/auth/register')
    async def register(request: Request):
        return await _forward('POST', '/api/auth/register', request,
                              await request.json())

    @router.post('/api/skill-center/auth/login')
    async def login(request: Request):
        return await _forward('POST', '/api/auth/login', request,
                              await request.json())

    @router.get('/api/skill-center/me')
    async def me(request: Request):
        return await _forward('GET', '/api/me', request)

    @router.get('/api/skill-center/entitlements')
    async def entitlements(request: Request):
        return await _forward('GET', '/api/entitlements', request)

    @router.post('/api/skill-center/redeem')
    async def redeem(request: Request):
        return await _forward('POST', '/api/redeem', request,
                              await request.json())

    return router
