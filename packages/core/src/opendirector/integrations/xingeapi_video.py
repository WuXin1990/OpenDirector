"""XinGeAPI asynchronous video jobs over the OpenAI-compatible /videos API.

Submit is JSON (model/prompt/size plus both ``seconds`` and ``duration``,
because the gateway documentation uses each name in different places), then
poll GET /videos/{task_id}. Status and result shapes are parsed tolerantly:
the gateway aggregates upstream providers whose envelopes differ. A completed
job may carry no result URL (verified against the live gateway); then the film
is fetched from GET /videos/{task_id}/content with the Bearer key, same origin
only. Result URLs returned by the gateway are downloaded without the key.
"""
import asyncio
from io import BytesIO
import json
import re
from urllib.parse import quote, urlsplit

import httpx
from PIL import Image, UnidentifiedImageError

from opendirector.domain.projects import ProjectError
from opendirector.domain.providers import xingeapi
from opendirector.domain.references import project_content
from opendirector.integrations.downloads import PendingDownload, download_client
from opendirector.integrations.generation_errors import checked, protocol_failure, provider_failure, transport_failure
from opendirector.integrations.http_settings import MODEL_HTTP_HOOKS, auth_headers, trust_environment
from opendirector.integrations.reference_inputs import data_uri, image_type, references, reference_text, request_size
from opendirector.integrations.volcengine import VolcengineGeneration, bounded, endpoint
from opendirector.media.probe import require_ffprobe
from opendirector.ports.execution import report_generation_activity

PENDING_STATUSES = {'pending', 'queued', 'processing', 'running', 'in_progress', 'in-progress', 'created', 'submitted'}
COMPLETED_STATUSES = {'completed', 'succeeded', 'success', 'done', 'finished'}
FAILED_STATUSES = {'failed', 'error', 'cancelled', 'canceled', 'expired', 'rejected'}
IMAGE_TYPES = {'image/png', 'image/jpeg', 'image/webp', 'image/gif'}
VIDEO_TYPES = {'video/mp4', 'video/quicktime', 'video/webm'}
AUDIO_TYPES = {'audio/mpeg', 'audio/wav', 'audio/x-wav', 'audio/mp4', 'audio/ogg', 'audio/flac'}


def _envelope(value):
    """Unwrap one ``data`` layer when the gateway nests the job object."""
    data = value.get('data') if isinstance(value, dict) else None
    if isinstance(data, dict) and any(key in data for key in ('id', 'task_id', 'status', 'url', 'video_url', 'urls')):
        return {**value, **data}
    return value


def _task_id_of(value):
    for key in ('id', 'task_id', 'taskId'):
        candidate = value.get(key)
        if isinstance(candidate, str) and candidate.strip():
            return candidate.strip()
    return None


def _result_url_of(value):
    for key in ('video_url', 'url', 'output_url', 'result_url', 'download_url'):
        candidate = value.get(key)
        if isinstance(candidate, str) and candidate.strip():
            return candidate.strip()
    for key in ('urls', 'unsigned_urls', 'video_urls', 'output', 'outputs', 'results'):
        items = value.get(key)
        if isinstance(items, list):
            for item in items:
                if isinstance(item, str) and item.strip():
                    return item.strip()
                if isinstance(item, dict):
                    nested = _result_url_of(item)
                    if nested:
                        return nested
    return None


class XinGeApiVideoGeneration(VolcengineGeneration):
    def validate(self, kind, config):
        if kind != 'video':
            raise ProjectError('心哥API视频协议仅支持视频生成。', 422, code='xingeapi_model')
        xingeapi.validate_outputs(config.get('videoCapabilities'))
        require_ffprobe()

    def _validated_image(self, blob):
        mime = image_type(blob)
        try:
            if mime not in IMAGE_TYPES or len(blob) > xingeapi.IMAGE_BYTES:
                raise ValueError('image')
            with Image.open(BytesIO(blob)) as image:
                image.verify()
            with Image.open(BytesIO(blob)) as image:
                image.load()
        except (UnidentifiedImageError, OSError, ValueError, SyntaxError, Image.DecompressionBombError):
            raise ProjectError('心哥API参考图片须为有效的 PNG、JPEG、WebP 或 GIF，单张不超过 20 MB。',
                               422, code='xingeapi_media') from None
        return mime

    def prepare_inputs(self, project_id, task, config, *, complete=True):
        self.validate(task['kind'], config)
        mode = task.get('videoMode', 'first_frame')
        if mode not in {'first_frame', 'reference'}:
            raise ProjectError('心哥API视频支持文生视频、首尾帧和参考模式。', 422, code='xingeapi_parameters')
        source = {str(meta['id']): (blob, meta, kind) for blob, meta, kind in references(self.store, project_id, task['referenceIds'])}
        bindings = task.get('referenceRoles') or [{'assetId': key, 'role': 'reference'} for key in source]
        frames, images, videos, audios, manifest, texts = {}, [], [], [], [], []
        image_count = sum(source[item['assetId']][2] == 'image' for item in bindings)
        for binding in bindings:
            key = str(binding['assetId'])
            blob, meta, kind = source[key]
            if kind == 'text':
                texts.append(reference_text(blob))
                manifest.append({'assetId': key, 'fingerprint': meta['fingerprint'], 'kind': kind, 'role': 'text', 'transmission': 'content'})
                continue
            role = binding.get('role', 'reference')
            if kind == 'image':
                uri = data_uri(blob, self._validated_image(blob))
                if mode == 'first_frame':
                    slot = 'first_frame' if role == 'reference' and image_count == 1 else role
                    if slot not in {'first_frame', 'last_frame'} or slot in frames:
                        raise ProjectError('每个首尾帧槽位只能使用一张图片，尾帧必须搭配首帧。',
                                           422, code='xingeapi_frames')
                    frames[slot] = uri
                    manifest.append({'assetId': key, 'fingerprint': meta['fingerprint'], 'kind': kind, 'role': slot, 'transmission': 'content'})
                    continue
                if role in {'first_frame', 'last_frame'}:
                    raise ProjectError('首尾帧槽位仅用于首尾帧模式；参考模式请使用普通参考。', 422, code='xingeapi_frames')
                images.append(uri)
            elif kind == 'video':
                if mode == 'first_frame':
                    raise ProjectError('首尾帧模式仅支持图片；视频和音频请切换为参考模式。', 422, code='xingeapi_frames')
                mime = meta.get('type')
                if mime not in VIDEO_TYPES or len(blob) > xingeapi.VIDEO_BYTES:
                    raise ProjectError('心哥API参考视频须为 MP4、MOV 或 WebM，单个不超过 50 MB。', 422, code='xingeapi_media')
                videos.append(data_uri(blob, mime))
            elif kind == 'audio':
                if mode == 'first_frame':
                    raise ProjectError('首尾帧模式仅支持图片；视频和音频请切换为参考模式。', 422, code='xingeapi_frames')
                mime = meta.get('type')
                if mime not in AUDIO_TYPES or len(blob) > xingeapi.AUDIO_BYTES:
                    raise ProjectError('心哥API参考音频须为 MP3、WAV、M4A、OGG 或 FLAC，单个不超过 15 MB。', 422, code='xingeapi_media')
                audios.append(data_uri(blob, mime))
            else:
                raise ProjectError('心哥API视频支持文本、图片、视频和音频参考。', 422, code='xingeapi_media')
            manifest.append({'assetId': key, 'fingerprint': meta['fingerprint'], 'kind': kind, 'role': 'reference', 'transmission': 'content'})
        if frames and 'first_frame' not in frames:
            raise ProjectError('每个首尾帧槽位只能使用一张图片，尾帧必须搭配首帧。', 422, code='xingeapi_frames')
        if len(images) > xingeapi.MAX_IMAGES or len(videos) > xingeapi.MAX_VIDEOS or len(audios) > xingeapi.MAX_AUDIOS:
            raise ProjectError('心哥API视频最多支持 9 张图片、3 段视频和 3 段音频参考。', 422, code='xingeapi_media')
        prompt = project_content(task['promptContent'])[0] if task.get('promptContent') is not None else task['prompt']
        prompt = prompt + ''.join('\n' + text for text in texts) if prompt.strip() else '\n'.join(texts)
        if len(prompt) > xingeapi.PROMPT_LIMIT or (complete and not prompt.strip() and not frames and not images):
            raise ProjectError('心哥API提示词最多 20,000 字符，且提示词与参考图片不能同时为空。',
                               422, code='xingeapi_prompt')
        request_size({'prompt': prompt, 'frames': frames, 'images': images, 'videos': videos, 'audios': audios},
                     xingeapi.REQUEST_BYTES - 4096)
        return {'profile': xingeapi.PROFILE, 'prompt': prompt, 'frames': frames,
                'images': images, 'videos': videos, 'audios': audios, 'references': manifest}

    def payload(self, config, task, prepared):
        params = task['parameters']
        size, duration = params.get('size', '1280x720'), params.get('duration', 5)
        if size not in xingeapi.SIZES or isinstance(duration, bool) or duration not in xingeapi.DURATIONS:
            raise ProjectError('请选择心哥API支持的像素尺寸和 5—15 秒时长。', 422, code='xingeapi_output')
        payload = {'model': config['modelId'], 'prompt': prepared['prompt'], 'size': size,
                   'seconds': int(duration), 'duration': int(duration),
                   'generate_audio': params.get('generate_audio', True)}
        frames = prepared['frames']
        if frames:
            payload['image_url'] = frames['first_frame']
            if 'last_frame' in frames:
                payload['reference_images'] = [frames['last_frame']]
        if prepared['images']:
            payload['reference_images'] = prepared['images']
        if prepared['videos']:
            payload['reference_videos'] = prepared['videos']
        if prepared['audios']:
            payload['reference_audios'] = prepared['audios']
        request_size(payload, xingeapi.REQUEST_BYTES)
        return payload

    async def _json(self, client, config, method, url, stage, **kwargs):
        secrets = (config.get('apiKey', ''),)
        try:
            async with client.stream(method, url, headers=auth_headers(config), **kwargs) as response:
                await checked(response, stage=stage, secrets=secrets)
                value = json.loads(await bounded(response, stage=stage, secrets=secrets, limit=1024 * 1024))
                if not isinstance(value, dict):
                    raise protocol_failure(stage)
                if value.get('error'):
                    raise provider_failure(value, stage=stage, http_status=response.status_code, secrets=secrets)
                return _envelope(value)
        except httpx.TimeoutException:
            raise transport_failure(stage, timeout=True) from None
        except httpx.HTTPError:
            raise transport_failure(stage) from None
        except (ValueError, TypeError):
            raise protocol_failure(stage) from None

    @staticmethod
    def _task_id(value, config, stage):
        if (not isinstance(value, str) or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}', value)
                or (config.get('apiKey') and config['apiKey'] in value)):
            raise protocol_failure(stage)
        return value

    @staticmethod
    def _result_url(url, config):
        if not isinstance(url, str) or len(url) > 16384 or (config.get('apiKey') and config['apiKey'] in url):
            raise protocol_failure('download')
        target, base = urlsplit(url), urlsplit(config['url'])
        same_origin = (base.scheme, base.netloc) == (target.scheme, target.netloc)
        if not target.hostname or target.username or target.password or target.fragment:
            raise protocol_failure('download')
        if target.scheme != 'https' and not (same_origin and target.scheme == 'http'):
            raise protocol_failure('download')
        target.port
        return url

    async def generate(self, config, task, submitted, *, result_ready=None, recovery_cache=None):
        stage = 'submit'
        secrets = (config.get('apiKey', ''),)
        try:
            self.validate(task['kind'], config)
            async with httpx.AsyncClient(event_hooks=MODEL_HTTP_HOOKS, transport=self.transport,
                    trust_env=trust_environment(config['url'], config=config),
                    timeout=httpx.Timeout(240, connect=15), follow_redirects=False) as client:
                external_id = task.get('externalTaskId')
                if not external_id:
                    prepared = await asyncio.to_thread(self.prepare_inputs, task['projectId'], task, config)
                    value = await self._json(client, config, 'POST', endpoint(config['url'], '/videos'), stage,
                                             json=self.payload(config, task, prepared))
                    external_id = self._task_id(_task_id_of(value), config, stage)
                    await submitted(external_id)
                    # Some gateways answer synchronously with the finished video.
                    if str(value.get('status') or '').lower() in COMPLETED_STATUSES and _result_url_of(value):
                        url = self._result_url(_result_url_of(value), config)
                        if result_ready:
                            pending = await result_ready('mp4', url)
                            if isinstance(pending, PendingDownload):
                                return 'mp4', pending
                        stage = 'download'
                        return await self.resume_result(config, 'mp4', url)
                stage = 'poll'
                self._task_id(external_id, config, stage)
                poll_url = endpoint(config['url'], '/videos') + '/' + quote(external_id, safe='')
                while True:
                    value = await self._retry_read(lambda: self._json(client, config, 'GET', poll_url, stage))
                    reported = _task_id_of(value)
                    if reported is not None and reported != external_id:
                        raise protocol_failure(stage)
                    status = str(value.get('status') or value.get('task_status') or '').lower()
                    if status in COMPLETED_STATUSES:
                        # Live gateway: completed jobs carry no URL; the film
                        # is served from the authenticated /content endpoint.
                        url = _result_url_of(value) or poll_url + '/content'
                        url = self._result_url(url, config)
                        if result_ready:
                            pending = await result_ready('mp4', url)
                            if isinstance(pending, PendingDownload):
                                return 'mp4', pending
                        stage = 'download'
                        return await self.resume_result(config, 'mp4', url)
                    if status in FAILED_STATUSES:
                        normalized = 'cancelled' if status in {'cancelled', 'canceled'} else 'failed'
                        raise provider_failure({**value, 'status': normalized}, stage=stage, http_status=200,
                                               secrets=secrets, expected_task_id=external_id)
                    if status not in PENDING_STATUSES:
                        raise protocol_failure(stage)
                    report_generation_activity(stage='queued' if status in {'pending', 'queued', 'created', 'submitted'} else 'running')
                    await asyncio.sleep(self.poll_interval)
        except (ValueError, TypeError, KeyError, IndexError, AttributeError):
            raise protocol_failure(stage) from None

    @staticmethod
    def _is_content_url(url, config):
        """True only for this gateway's own /videos/{id}/content endpoint.

        The Bearer key is sent nowhere else: gateway-returned result URLs and
        cross-origin redirects are always downloaded without credentials.
        """
        target, base = urlsplit(url), urlsplit(config['url'])
        return ((base.scheme, base.netloc) == (target.scheme, target.netloc)
                and re.search(r'/videos/[^/]+/content$', target.path) is not None)

    async def resume_result(self, config, suffix, url, *, recovery_cache=None):
        try:
            self._result_url(url, config)
        except (ValueError, TypeError):
            raise protocol_failure('download') from None
        if not self._is_content_url(url, config):
            return await super().resume_result(config, suffix, url, public_only=True)
        secrets = (config.get('apiKey', ''),)
        redirect_target = None
        try:
            async with download_client(
                    event_hooks=MODEL_HTTP_HOOKS, transport=self.transport,
                    trust_env=trust_environment(url, config=config),
                    timeout=httpx.Timeout(240, connect=15)) as client:
                async def fetch():
                    current = url
                    for _ in range(6):
                        async with client.stream('GET', current, headers=auth_headers(config),
                                                 follow_redirects=False) as response:
                            if response.is_redirect:
                                location = response.headers.get('location')
                                if not location:
                                    raise protocol_failure('download')
                                next_url = str(httpx.URL(current).join(location))
                                self._result_url(next_url, config)
                                if self._is_content_url(next_url, config) or (
                                        urlsplit(next_url).scheme, urlsplit(next_url).netloc) == (
                                        urlsplit(config['url']).scheme, urlsplit(config['url']).netloc):
                                    current = next_url
                                    continue
                                return None, next_url
                            return await bounded(response, stage='download', secrets=secrets), None
                    raise protocol_failure('download')
                data, redirect_target = await self._retry_read(fetch)
        except httpx.TimeoutException:
            raise transport_failure('download', timeout=True) from None
        except httpx.HTTPError:
            raise transport_failure('download') from None
        except (httpx.InvalidURL, ValueError, TypeError):
            raise protocol_failure('download') from None
        if redirect_target is not None:
            return await super().resume_result(config, suffix, redirect_target, public_only=True)
        return suffix, data

    async def cancel(self, config, external_id):
        raise ProjectError('心哥API暂不提供统一的视频远端取消接口；任务可能继续执行并计费。', 409, code='xingeapi_video_cancel')
