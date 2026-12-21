const fs = require('node:fs/promises');
const heicDecode = require('heic-decode');
const sharp = require('sharp');

// The full-resolution conversion used by PreviewPanel. The editor deliberately
// starts from these same JPEG bytes, without a second HDR/ICC interpretation.
async function createHeicViewerJpeg(filePath, { maxPixels = 100_000_000, maxBytes = 256 * 1024 * 1024 } = {}) {
  const stat = await fs.stat(filePath);
  if (!stat.isFile() || stat.size > maxBytes) throw new Error('Unsupported or oversized HEIC source.');
  const images = await heicDecode.all({ buffer: await fs.readFile(filePath) });
  try {
    const image = images[0]; // Same image selection as heic-decode's single-image API.
    if (!image || image.width < 1 || image.height < 1 || image.width * image.height > maxPixels) throw new Error('HEIC exceeds the decoder pixel budget.');
    const decoded = await image.decode();
    return await sharp(decoded.data, { raw: { width: decoded.width, height: decoded.height, channels: 4 } })
      .jpeg({ quality: 80 }).toBuffer();
  } finally { images.dispose(); }
}
module.exports = { createHeicViewerJpeg };
