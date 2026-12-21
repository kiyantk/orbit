const { parentPort, workerData } = require('node:worker_threads');
const fs = require('node:fs/promises');
const path = require('node:path');
const sharp = require('sharp');
const { pipeline } = require('node:stream/promises');
const { createWriteStream } = require('node:fs');
const { exiftool } = require('exiftool-vendored');
const { dimensions, MAX_PIXELS, MAX_BYTES } = require('./editor-contract');
sharp.cache(false);
sharp.concurrency(2);
let cancelled = false;
parentPort.on('message', message => { if (message === 'cancel') cancelled = true; });
function checkCancelled() { if (cancelled) throw new Error('Export cancelled.'); }

async function prepare({ source, directory }) {
  const stat = await fs.stat(source);
  checkCancelled();
  if (!stat.isFile() || stat.size > MAX_BYTES) throw new Error('Unsupported or oversized source file (256 MB maximum).');
  const ext = path.extname(source).toLowerCase();
  const inputTags = await exiftool.read(source);
  checkCancelled();
  const taggedWidth = Number(inputTags.ImageWidth || inputTags.ExifImageWidth);
  const taggedHeight = Number(inputTags.ImageHeight || inputTags.ExifImageHeight);
  if (taggedWidth && taggedHeight) dimensions(taggedWidth, taggedHeight);
  const tags = {};
  for (const key of ['Make', 'Model', 'Artist', 'Copyright', 'DateTimeOriginal', 'CreateDate', 'GPSLatitude', 'GPSLongitude', 'GPSLatitudeRef', 'GPSLongitudeRef']) {
    const value = inputTags[key];
    if (value != null) tags[key] = typeof value?.toExifString === 'function' ? value.toExifString() : value;
  }
  let image;
  if (ext === '.heic' || ext === '.heif') {
    // Reuse the full-resolution viewer response when already available. Direct
    // service callers use the identical shared converter, never a thumbnail.
    const viewer = path.join(directory, 'viewer.jpg');
    try { await fs.access(viewer); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      const { createHeicViewerJpeg } = require('../shared/heic-viewer-conversion');
      const bytes = await createHeicViewerJpeg(source, { maxPixels: MAX_PIXELS, maxBytes: MAX_BYTES });
      checkCancelled();
      await fs.writeFile(viewer, bytes, { flag: 'wx' });
    }
    image = sharp(viewer, { limitInputPixels: MAX_PIXELS });
  } else {
    const { RAW_EXTENSIONS } = require('../thumbnails/thumbnail-engine');
    let input = source;
    if (RAW_EXTENSIONS.includes(ext)) {
      // Full conversion, never dcraw's embedded-thumbnail option.
      input = Buffer.from(require('dcraw')(await fs.readFile(source), {
        // dcraw defaults to sRGB. Numeric options trigger dcraw.js 1.0.3's
        // const-args reassignment bug; keep its boolean TIFF/WB options only.
        exportAsTiff: true, useCameraWhiteBalance: true,
      }));
    }
    image = sharp(input, { limitInputPixels: MAX_PIXELS, animated: false });
    const metadata = await image.metadata();
    if ((metadata.pages || 1) > 1) throw new Error('Animated or multipage images are not supported by the editor.');
    image = image.rotate();
  }
  const master = path.join(directory, 'master.png');
  const info = await image.toColourspace('srgb').withIccProfile('srgb').png().toFile(master);
  image=null; // Release the original decoded input before preparing derivatives.
  checkCancelled();
  dimensions(info.width, info.height);
  const preview=await sharp(master).resize(2048, 2048, { fit: 'inside', withoutEnlargement: true }).png().toFile(path.join(directory, 'preview.png'));
  checkCancelled();
  // Disk-backed source pixels allow bounded random region reads during export.
  await pipeline(sharp(master).ensureAlpha().raw(), createWriteStream(path.join(directory,'master.rgba'), { flags:'wx' }));
  checkCancelled();
  // Only descriptive metadata is copied; geometry/profile tags are regenerated.
  await fs.writeFile(path.join(directory, 'metadata.json'), JSON.stringify(tags), { flag: 'wx' });
  return { width: info.width, height: info.height, alpha: info.channels === 4, viewerSource: ['.heic', '.heif'].includes(ext), previewWidth:preview.width, previewHeight:preview.height };
}

async function encode({ directory, width, height, format, quality, tiled }) {
  const incoming = path.join(directory, tiled ? 'assembly.tiff' : 'render.png');
  const image = sharp(incoming, { limitInputPixels: MAX_PIXELS });
  const meta = await image.metadata();
  if (meta.format !== (tiled?'tiff':'png') || meta.width !== width || meta.height !== height) throw new Error('Rendered image dimensions do not match the export.');
  const output = path.join(directory, 'encoded');
  const pipeline = image.withIccProfile('srgb');
  if (format === 'jpeg') pipeline.flatten({ background: '#ffffff' }).jpeg({ quality, chromaSubsampling: '4:4:4' });
  else pipeline.png();
  await pipeline.toFile(output);
  checkCancelled();
  const tags = JSON.parse(await fs.readFile(path.join(directory, 'metadata.json'), 'utf8'));
  await exiftool.write(output, { ...tags, 'Orientation#': 1, ExifImageWidth: width, ExifImageHeight: height }, { writeArgs: ['-overwrite_original'] });
  checkCancelled();
  return {};
}

(async () => {
  try {
    const data = await (workerData.operation === 'prepare' ? prepare(workerData) : encode(workerData));
    await exiftool.end();
    parentPort.postMessage({ success: true, data });
  }
  catch (error) { await exiftool.end().catch(() => {}); parentPort.postMessage({ success: false, error: error.message }); }
  finally { parentPort.close(); }
})();
