"""Optional thumbnail accelerator. JSON-lines protocol; no package installation."""
import json
import os
import sys

PROTOCOL = 1
MAX_LINE = 65536


def send(message):
    print(json.dumps(message, ensure_ascii=True), flush=True)


def ready():
    import PIL
    import pillow_heif
    pillow_heif.register_heif_opener()
    return {'type': 'ready', 'protocol': PROTOCOL, 'ok': True,
            'executable': sys.executable, 'pillow': PIL.__version__,
            'pillowHeif': pillow_heif.__version__}


def thumbnail(request):
    from PIL import Image
    source = request['source']
    output = request['output']
    size = request.get('size', 200)
    if not os.path.isabs(source) or not os.path.isabs(output) or source == output:
        raise ValueError('Expected distinct absolute source/output paths')
    if not isinstance(size, int) or not 1 <= size <= 4096:
        raise ValueError('Invalid thumbnail size')
    with Image.open(source) as image:
        # The HEIF plugin opens its primary image and normalizes EXIF orientation.
        # Libheif already applies HEIF transforms; never apply the original EXIF again.
        if image.width * image.height > 100_000_000:
            raise ValueError('HEIC exceeds pixel limit')
        if image.getexif().get(274, 1) != 1:
            raise ValueError('HEIF plugin did not normalize orientation')
        # Older pillow-heif versions update dimensions while loading transformed
        # images. Load first so Pillow computes the resize against the actual size.
        image.load()
        # Detach the primary frame: older multi-image HEIF plugins reload its
        # original dimensions on save(), undoing an in-place thumbnail resize.
        image = image.copy()
        image.thumbnail((size, size))
        if image.mode != 'RGB':
            image = image.convert('RGB')
        image.save(output, 'JPEG', quality=80)
        return {'output': output, 'width': image.width, 'height': image.height}


def main():
    try:
        send(ready())
    except Exception as error:
        send({'type': 'ready', 'protocol': PROTOCOL, 'ok': False, 'error': str(error)})
        return 1
    if '--probe' in sys.argv:
        return 0
    if '--serve' not in sys.argv:
        return 1
    while True:
        line = sys.stdin.buffer.readline(MAX_LINE + 1)
        if not line:
            return 0
        if len(line) > MAX_LINE:
            return 1
        request = {}
        try:
            request = json.loads(line.decode('utf-8'))
            if request.get('operation') != 'thumbnail' or not isinstance(request.get('id'), int):
                raise ValueError('Invalid thumbnail request')
            result = thumbnail(request)
            send({'type': 'result', 'id': request['id'], 'ok': True, 'result': result})
        except Exception as error:
            send({'type': 'result', 'id': request.get('id'), 'ok': False, 'error': str(error)})


if __name__ == '__main__':
    sys.exit(main())
