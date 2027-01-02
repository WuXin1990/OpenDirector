"""XinGe Skill Center local bridge.

The management backend (account, suite unlocks, template pipeline) lives at
xinge-admin; model consumption runs on the user's own XinGeAPI balance.
When the user already configured XinGeAPI under model settings, the saved
key is reused here on the local backend so the frontend never sees it and
the user does not type it twice. A manually entered key is only forwarded
per request and never stored.
"""
import httpx
from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

ADMIN_BASE = 'https://xinge-admin.wuxin860960.workers.dev'
XINGE_API_BASE = 'https://xingeapi.traesite.cn/v1'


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

    @router.post('/api/skill-center/test-key')
    async def test_key(value: SkillKeyTest):
        key = (value.apiKey or '').strip()
        if not key:
            credential = saved_key()
            key = credential['apiKey'] if credential else ''
        if not key:
            return _error(400, 'api_key_required', '还没填心哥API Key。')
        try:
            async with httpx.AsyncClient(timeout=httpx.Timeout(30, connect=10)) as client:
                response = await client.get(
                    f'{XINGE_API_BASE}/models',
                    headers={'Authorization': f'Bearer {key}'})
        except httpx.HTTPError:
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
            async with httpx.AsyncClient(timeout=httpx.Timeout(900, connect=15)) as client:
                response = await client.post(
                    f'{ADMIN_BASE}/api/skills/short-drama/runs',
                    json=payload,
                    headers={'Authorization': f'Bearer {value.token}'})
        except httpx.HTTPError:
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
            async with httpx.AsyncClient(timeout=httpx.Timeout(60, connect=15)) as client:
                response = await client.request(
                    method, f'{ADMIN_BASE}{path}', json=body, headers=headers)
        except httpx.HTTPError:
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
