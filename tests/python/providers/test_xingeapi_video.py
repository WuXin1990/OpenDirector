"""XinGeAPI /videos wire contracts; all HTTP is mocked, no gateway calls."""
import json
from uuid import uuid4

import httpx
import pytest

from opendirector.domain.generation import GenerationError
from opendirector.domain.projects import ProjectError
from opendirector.domain.providers import xingeapi
from opendirector.infrastructure.model_configs import ModelConfigs
from opendirector.integrations.model_capabilities import read_service_models
from opendirector.integrations.xingeapi_video import XinGeApiVideoGeneration

pytestmark = pytest.mark.cpu

SECRET = 'sk-xinge-test-secret'
URL = 'https://cdn.test/video.mp4?signature=private-result'
CONFIG = dict(kind='video', modelId='seedance-2.0', protocol='xingeapi_video',
              url='https://xingeapi.traesite.cn/v1', apiKey=SECRET, authMode='bearer', connectionType='api')


@pytest.fixture
def anyio_backend():
    return 'asyncio'


@pytest.fixture(autouse=True)
def cdn(public_cdn):
    pass


def task(**changes):
    return {**dict(id=str(uuid4()), kind='video', projectId=str(uuid4()), prompt='A moving blue sphere',
                   referenceIds=[], videoMode='first_frame',
                   parameters={'size': '1280x720', 'duration': 5, 'generate_audio': True}), **changes}


def test_model_configuration_and_capabilities(tmp_path):
    configs = ModelConfigs(tmp_path)
    model = configs.save('video', CONFIG['url'], CONFIG['modelId'], SECRET, protocol='xingeapi_video')
    assert 'apiKey' not in model
    rules = model['inputRules']
    assert rules['profile'] == 'xingeapi-video'
    assert rules['videoModes'] == ['first_frame', 'reference']
    assert rules['frameRoles'] == ['first_frame', 'last_frame']
    assert rules['outputResolutions'] == [size.upper() for size in xingeapi.SIZES]
    with pytest.raises(ProjectError):
        configs.save('video', CONFIG['url'], 'seedance-2.0', SECRET, protocol='xingeapi_video',
                     video_capabilities={'outputs': [{'resolution': '8K', 'durations': [5]}],
                                         'defaultResolution': '8K'})


def test_parameters_freeze_size_and_duration():
    value = xingeapi.parameters(CONFIG, dict(resolution='720X1280', durationSeconds=10, generateAudio=False))
    assert value == {'size': '720x1280', 'resolution': '720X1280', 'duration': 10, 'generate_audio': False}
    assert xingeapi.parameters(CONFIG, {})['size'] == '1280x720'
    for intent in [dict(durationSeconds=3), dict(durationSeconds=4), dict(durationSeconds=16), dict(resolution='720P'),
                   dict(aspectRatio='16:9')]:
        with pytest.raises(ProjectError):
            xingeapi.parameters(CONFIG, intent)


@pytest.mark.anyio
async def test_discovery_uses_models_and_attaches_capabilities():
    seen = []
    def handle(request):
        seen.append(request)
        assert request.url.path == '/v1/models'
        assert request.headers['authorization'] == 'Bearer ' + SECRET
        return httpx.Response(200, json={'data': [{'id': 'seedance-2.0'}, {'id': 'gpt-image-2'}]})
    models = await read_service_models(CONFIG, httpx.MockTransport(handle))
    assert [m['id'] for m in models] == ['seedance-2.0', 'gpt-image-2']
    assert models[0]['videoCapabilities']['defaultResolution'] == '1280X720'
    assert len(seen) == 1


@pytest.mark.anyio
async def test_submit_fields_poll_statuses_and_download_without_key():
    calls, ids, checkpoints = [], [], []
    polls = iter([
        {'id': 'task-1', 'status': 'queued'},
        {'data': {'id': 'task-1', 'status': 'in_progress'}},
        {'id': 'task-1', 'status': 'succeeded', 'unsigned_urls': [URL]},
    ])
    def handle(request):
        calls.append(request)
        if request.method == 'POST':
            assert request.url.path == '/v1/videos'
            assert request.headers['authorization'] == 'Bearer ' + SECRET
            body = json.loads(request.content)
            assert body == {'model': 'seedance-2.0', 'prompt': 'A moving blue sphere', 'size': '1280x720',
                            'seconds': 5, 'duration': 5, 'generate_audio': True}
            return httpx.Response(200, json={'task_id': 'task-1', 'status': 'pending'})
        if request.headers['host'] == 'cdn.test':
            assert 'authorization' not in request.headers
            return httpx.Response(200, content=b'video-bytes')
        assert request.url.path == '/v1/videos/task-1'
        return httpx.Response(200, json=next(polls))
    async def submitted(value): ids.append(value)
    async def ready(suffix, url): checkpoints.append((suffix, url))
    adapter = XinGeApiVideoGeneration(None, httpx.MockTransport(handle), 0, (0,))
    result = await adapter.generate(CONFIG, task(), submitted, result_ready=ready)
    assert result == ('mp4', b'video-bytes')
    assert ids == ['task-1'] and checkpoints == [('mp4', URL)]
    assert sum(r.method == 'POST' for r in calls) == 1


@pytest.mark.anyio
@pytest.mark.parametrize('completed', [
    {'id': 't', 'status': 'completed', 'url': URL},
    {'id': 't', 'status': 'success', 'video_url': URL},
    {'data': {'id': 't', 'status': 'done', 'urls': [URL]}},
    {'id': 't', 'status': 'finished', 'output': [{'url': URL}]},
])
async def test_completed_result_shapes(completed):
    def handle(request):
        if request.method == 'POST':
            return httpx.Response(200, json={'id': 't', 'status': 'running'})
        if request.headers['host'] == 'cdn.test':
            return httpx.Response(200, content=b'v')
        return httpx.Response(200, json=completed)
    async def submitted(value): pass
    adapter = XinGeApiVideoGeneration(None, httpx.MockTransport(handle), 0, (0,))
    assert await adapter.generate(CONFIG, task(), submitted) == ('mp4', b'v')


@pytest.mark.anyio
@pytest.mark.parametrize('status', ['failed', 'error', 'cancelled', 'canceled'])
async def test_failed_statuses_raise_without_secret(status):
    def handle(request):
        if request.method == 'POST':
            return httpx.Response(200, json={'id': 't', 'status': 'processing'})
        return httpx.Response(200, json={'id': 't', 'status': status,
                                         'error': {'message': 'upstream rejected ' + SECRET}})
    async def submitted(value): pass
    adapter = XinGeApiVideoGeneration(None, httpx.MockTransport(handle), 0, (0,))
    with pytest.raises(GenerationError) as caught:
        await adapter.generate(CONFIG, task(), submitted)
    assert SECRET not in str(caught.value)


@pytest.mark.anyio
async def test_resume_polls_saved_id_without_reposting():
    calls = []
    def handle(request):
        calls.append(request)
        if request.headers['host'] == 'cdn.test':
            return httpx.Response(200, content=b'v')
        return httpx.Response(200, json={'id': 'saved-9', 'status': 'completed', 'url': URL})
    async def submitted(value): pytest.fail('resume must not resubmit')
    adapter = XinGeApiVideoGeneration(None, httpx.MockTransport(handle), 0, (0,))
    result = await adapter.generate(CONFIG, task(externalTaskId='saved-9'), submitted)
    assert result == ('mp4', b'v')
    assert all(r.method == 'GET' for r in calls)


def test_payload_reference_fields():
    adapter = XinGeApiVideoGeneration(None)
    prepared = {'prompt': 'p', 'frames': {'first_frame': 'data:image/png;base64,AA=='}, 'images': [], 'videos': [], 'audios': []}
    body = adapter.payload(CONFIG, task(), prepared)
    assert body['image_url'].startswith('data:image/png') and 'reference_images' not in body
    prepared = {'prompt': 'p', 'frames': {}, 'images': ['data:image/png;base64,AA=='],
                'videos': ['data:video/mp4;base64,AA=='], 'audios': ['data:audio/mpeg;base64,AA==']}
    body = adapter.payload(CONFIG, task(videoMode='reference'), prepared)
    assert body['reference_images'] and body['reference_videos'] and body['reference_audios']
    assert 'image_url' not in body
    with pytest.raises(ProjectError):
        adapter.payload(CONFIG, task(parameters={'size': '720P', 'duration': 5}), prepared)


@pytest.mark.anyio
async def test_completed_without_url_downloads_content_with_key():
    # Live gateway shape: queued -> in_progress -> completed, no URL fields.
    calls, checkpoints = [], []
    polls = iter([
        {'id': 'task-9', 'status': 'queued'},
        {'id': 'task-9', 'status': 'in_progress'},
        {'id': 'task-9', 'status': 'completed'},
    ])
    def handle(request):
        calls.append(request)
        if request.method == 'POST':
            return httpx.Response(200, json={'id': 'task-9', 'status': 'queued'})
        if request.url.path == '/v1/videos/task-9/content':
            assert request.headers['authorization'] == 'Bearer ' + SECRET
            return httpx.Response(200, content=b'content-video-bytes',
                                  headers={'content-type': 'video/mp4'})
        assert request.url.path == '/v1/videos/task-9'
        return httpx.Response(200, json=next(polls))
    async def submitted(value): pass
    async def ready(suffix, url): checkpoints.append((suffix, url))
    adapter = XinGeApiVideoGeneration(None, httpx.MockTransport(handle), 0, (0,))
    result = await adapter.generate(CONFIG, task(), submitted, result_ready=ready)
    assert result == ('mp4', b'content-video-bytes')
    assert checkpoints == [('mp4', 'https://xingeapi.traesite.cn/v1/videos/task-9/content')]


@pytest.mark.anyio
async def test_content_redirect_cross_origin_drops_key():
    def handle(request):
        if request.method == 'POST':
            return httpx.Response(200, json={'id': 't', 'status': 'queued'})
        if request.headers['host'] == 'cdn.test':
            assert 'authorization' not in request.headers
            return httpx.Response(200, content=b'v')
        if request.url.path == '/v1/videos/t/content':
            assert request.headers['authorization'] == 'Bearer ' + SECRET
            return httpx.Response(302, headers={'location': URL})
        return httpx.Response(200, json={'id': 't', 'status': 'completed'})
    async def submitted(value): pass
    adapter = XinGeApiVideoGeneration(None, httpx.MockTransport(handle), 0, (0,))
    assert await adapter.generate(CONFIG, task(), submitted) == ('mp4', b'v')


@pytest.mark.anyio
async def test_content_failure_raises_without_secret():
    def handle(request):
        if request.method == 'POST':
            return httpx.Response(200, json={'id': 't', 'status': 'queued'})
        if request.url.path == '/v1/videos/t/content':
            return httpx.Response(403, json={'error': {'message': 'denied ' + SECRET}})
        return httpx.Response(200, json={'id': 't', 'status': 'completed'})
    async def submitted(value): pass
    adapter = XinGeApiVideoGeneration(None, httpx.MockTransport(handle), 0, (0,))
    with pytest.raises(GenerationError) as caught:
        await adapter.generate(CONFIG, task(), submitted)
    assert SECRET not in str(caught.value)


@pytest.mark.anyio
async def test_result_url_takes_priority_over_content():
    paths = []
    def handle(request):
        paths.append(request.url.path)
        if request.method == 'POST':
            return httpx.Response(200, json={'id': 't', 'status': 'queued'})
        if request.headers['host'] == 'cdn.test':
            assert 'authorization' not in request.headers
            return httpx.Response(200, content=b'v')
        return httpx.Response(200, json={'id': 't', 'status': 'completed', 'url': URL})
    async def submitted(value): pass
    adapter = XinGeApiVideoGeneration(None, httpx.MockTransport(handle), 0, (0,))
    assert await adapter.generate(CONFIG, task(), submitted) == ('mp4', b'v')
    assert not any(path.endswith('/content') for path in paths)


def test_duration_floor_is_five_seconds():
    assert xingeapi.DURATIONS == tuple(range(5, 16))
    assert all(item['durations'][0] == 5 for item in xingeapi.capabilities()['outputs'])
    adapter = XinGeApiVideoGeneration(None)
    prepared = {'prompt': 'p', 'frames': {}, 'images': [], 'videos': [], 'audios': []}
    with pytest.raises(ProjectError):
        adapter.payload(CONFIG, task(parameters={'size': '1280x720', 'duration': 4}), prepared)
