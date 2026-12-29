"""XinGeAPI gateway video contract: OpenAI-compatible /videos jobs.

The gateway (https://xingeapi.traesite.cn/v1) fronts many video models, so
capabilities stay conservative and model names come from /models discovery,
never a hard-coded catalog. Sizes are pixel dimensions because the wire
field is ``size``; the chosen size determines the aspect ratio.
"""
from opendirector.domain.projects import ProjectError

PROTOCOL = 'xingeapi_video'
PROFILE = 'xingeapi-video'
SIZES = ('854x480', '1280x720', '1920x1080', '480x854', '720x1280', '1080x1920', '1024x1024')
DURATIONS = tuple(range(4, 16))
IMAGE_BYTES = 20 * 1024 * 1024
VIDEO_BYTES = 50 * 1024 * 1024
AUDIO_BYTES = 15 * 1024 * 1024
REQUEST_BYTES = 96 * 1024 * 1024
PROMPT_LIMIT = 20000
MAX_IMAGES = 9
MAX_VIDEOS = 3
MAX_AUDIOS = 3
RATIOS = ('21:9', '16:9', '4:3', '1:1', '3:4', '9:16')


def capabilities():
    return {'outputs': [{'resolution': size.upper(), 'durations': list(DURATIONS)} for size in SIZES],
            'defaultResolution': '1280X720', 'defaultDuration': 5, 'dimensionStep': 2}


def validate_outputs(capabilities_value):
    if capabilities_value is None:
        return
    if any(item['resolution'].lower() not in SIZES
           or any(second not in DURATIONS for second in item['durations'])
           or item.get('width') is not None or item.get('height') is not None
           for item in capabilities_value['outputs']):
        raise ProjectError('请选择心哥API支持的像素尺寸和 4—15 秒时长。', 422, code='xingeapi_output')


def parameters(config, intent):
    caps = config.get('videoCapabilities') or capabilities()
    validate_outputs(caps)
    resolution = intent.get('resolution', 'auto')
    seconds = intent.get('durationSeconds')
    seconds = caps['defaultDuration'] if seconds is None else seconds
    if resolution in (None, 'auto'):
        eligible = [item['resolution'] for item in caps['outputs'] if seconds in item['durations']]
        resolution = caps['defaultResolution'] if caps['defaultResolution'] in eligible else next(iter(eligible), None)
    if (isinstance(seconds, bool) or seconds not in DURATIONS or not any(
            item['resolution'] == resolution and seconds in item['durations'] for item in caps['outputs'])
            or intent.get('aspectRatio') not in (None, 'adaptive')):
        raise ProjectError('请选择心哥API支持的像素尺寸和 4—15 秒时长；画幅由所选尺寸确定。',
                           422, code='xingeapi_output')
    return dict(size=resolution.lower(), resolution=resolution, duration=int(seconds),
                generate_audio=intent.get('generateAudio', True))
