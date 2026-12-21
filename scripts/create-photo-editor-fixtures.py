"""Synthetic, project-owned colour ramps. Pillow-heif is only needed to regenerate.
PQ/HLG ramps deliberately include highlights beyond SDR white. No personal media.
"""
from array import array
from pathlib import Path
import sys
import pillow_heif

target = Path(__file__).parent.parent / 'tests' / 'fixtures' / 'photo-editor'
target.mkdir(parents=True, exist_ok=True)
for name, transfer in [('pq10', 16), ('hlg10', 18)]:
    samples = array('H')
    for y in range(32):
        for x in range(64):
            samples.extend([round(x / 63 * 65535)] * 3)
    image = pillow_heif.from_bytes('RGB;16', (64, 32), samples.tobytes())
    image.save(target / (name + '.heic'), quality=100, chroma='444', save_nclx_profile=True,
               color_primaries=9, transfer_characteristics=transfer, matrix_coefficients=9,
               full_range_flag=1)
samples = bytearray()
for y in range(32):
    for x in range(64):
        samples.extend(([160, 80, 30] if y < 16 else [round(x / 63 * 255)] * 3))
image = pillow_heif.from_bytes('RGB', (64, 32), bytes(samples))
image.save(target / 'p3-sdr.heic', quality=100, chroma='444', save_nclx_profile=True,
           color_primaries=12, transfer_characteristics=13, matrix_coefficients=1,
           full_range_flag=1)
if '--48mp' in sys.argv:
    # Uniform P3 patch keeps this large-resolution regression fixture small.
    large = pillow_heif.from_bytes('RGB', (8064, 6048), bytes([160, 80, 30]) * (8064 * 6048))
    large.save(target / 'p3-48mp.heic', quality=90, save_nclx_profile=True,
               color_primaries=12, transfer_characteristics=13, matrix_coefficients=1,
               full_range_flag=1)
if '--24mp' in sys.argv:
    # Same dimensions as the reported iPhone export regression. Keep the
    # compressed fixture tiny; decoded memory/work is still a full 24.5MP.
    large = pillow_heif.from_bytes('RGB', (5712, 4284), bytes([160, 80, 30]) * (5712 * 4284))
    large.save(target / 'p3-24mp.heic', quality=90, save_nclx_profile=True,
               color_primaries=12, transfer_characteristics=13, matrix_coefficients=1,
               full_range_flag=1)
