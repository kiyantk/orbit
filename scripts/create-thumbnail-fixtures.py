"""Regenerate synthetic, project-owned HEIC test fixtures. Not needed to run tests.
Requires Pillow and pillow-heif in the development environment only.
"""
from pathlib import Path
from PIL import Image, ImageDraw
import pillow_heif

pillow_heif.register_heif_opener()
directory = Path(__file__).parent.parent / 'tests' / 'fixtures' / 'thumbnails'
directory.mkdir(parents=True, exist_ok=True)
image = Image.new('RGB', (384, 512), '#222222')
draw = ImageDraw.Draw(image)
draw.rectangle((0, 0, 191, 255), fill='#e52020')
draw.rectangle((192, 0, 383, 255), fill='#20dc30')
draw.rectangle((0, 256, 191, 511), fill='#2030e5')
draw.rectangle((192, 256, 383, 511), fill='#edcf20')
draw.rectangle((30, 45, 80, 145), fill='white')
for name, orientation, thumbnails in [
    ('embedded', 1, [256]), ('orientation-5', 5, [256]),
    ('no-preview', 1, []), ('small-preview', 1, [64]), ('multiple-previews', 1, [64, 256]),
]:
    exif = Image.Exif()
    exif[274] = orientation
    stored = image.transpose(Image.Transpose.TRANSPOSE) if orientation == 5 else image
    stored.save(directory / (name + '.heic'), quality=85, exif=exif.tobytes(), thumbnails=thumbnails)
# The second image is primary, to catch accidental first-image selection.
other = Image.new('RGB', image.size, '#bd20dd')
other.save(directory / 'second-primary.heic', quality=85, save_all=True,
           append_images=[image], primary_index=1, thumbnails=[256])
