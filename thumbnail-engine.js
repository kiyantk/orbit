const fs = require('node:fs/promises');
const path = require('node:path');
const sharp = require('sharp');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { createHeicDecoder, MAX_INPUT_BYTES } = require('./thumbnail-heic');
const { PythonThumbnailer } = require('./thumbnail-python');

const IMAGE_EXTENSIONS = Object.freeze(['.jpg', '.jpeg', '.png', '.gif', '.bmp', '.tiff', '.tif', '.webp']);
const VIDEO_EXTENSIONS = Object.freeze(['.mp4', '.mov', '.avi', '.mkv', '.webm', '.wmv', '.3gp', '.flv']);
const RAW_EXTENSIONS = Object.freeze(['.dng', '.cr2', '.nef', '.arw', '.orf', '.rw2', '.raw', '.raf', '.pef', '.srw', '.x3f', '.kdc', '.dcr', '.mrw', '.erf', '.3fr', '.mef', '.rwl', '.iiq']);
const HEIC_EXTENSIONS = Object.freeze(['.heic', '.heif']);
const BASE_SIZE = 200;
const OVERVIEW_SIZE = 64;

function getThumbnailType(filePath) {
  const extension = path.extname(filePath).toLowerCase();
  if (IMAGE_EXTENSIONS.includes(extension)) return 'image';
  if (VIDEO_EXTENSIONS.includes(extension)) return 'video';
  if (RAW_EXTENSIONS.includes(extension)) return 'raw';
  if (HEIC_EXTENSIONS.includes(extension)) return 'heic';
  return null;
}

function summarizeThumbnailError(error) {
  const message = String(error?.message || error || 'Unknown error');
  return (message.split(/\r?\n/).find(line => /moov atom not found|invalid data found|permission denied|no such file/i.test(line)) || message.split(/\r?\n/)[0]).trim();
}

async function createOverview(basePath, overviewPath, size = OVERVIEW_SIZE) {
  await sharp(await fs.readFile(basePath)).resize(size, size, { fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 70 }).toFile(overviewPath);
}

async function captureVideo({ filePath, outputPath, ffmpegPath, signal, timeoutMs = 60_000 }) {
  const started = Date.now();
  // Probe explicitly so a hung ffprobe is covered by the same deadline and
  // shutdown signal. Passing fixed seconds avoids the recipe's unbounded probe.
  const { stdout } = await promisify(execFile)(process.env.FFPROBE_PATH || 'ffprobe',
    ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', filePath],
    { shell: false, windowsHide: true, signal, timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 });
  const metadata = JSON.parse(stdout);
  const stream = (metadata.streams || []).filter(item => item.codec_type === 'video')
    .sort((a, b) => b.width * b.height - a.width * a.height)[0];
  if (!stream) throw new Error('No video stream in input');
  const duration = Number.isFinite(Number(stream.duration)) ? Number(stream.duration) : Number(metadata.format?.duration);
  if (!Number.isFinite(duration) || duration <= 0) throw new Error('Could not get video duration');
  if (signal?.aborted || Date.now() - started >= timeoutMs) throw new Error('Video thumbnail cancelled or timed out');
  return new Promise((resolve, reject) => {
    const command = require('fluent-ffmpeg')(filePath);
    const executable = ffmpegPath ?? require('ffmpeg-static');
    if (executable) command.setFfmpegPath(executable.replace(/([\\/])app\.asar([\\/])/i, '$1app.asar.unpacked$2'));
    let finished = false;
    const finish = error => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (error) { command.kill('SIGKILL'); reject(error); }
      else resolve();
    };
    const abort = () => finish(new Error('Video thumbnail cancelled'));
    const timer = setTimeout(() => finish(Object.assign(new Error('Video thumbnail timed out'), { code: 'thumbnail-timeout' })), timeoutMs - (Date.now() - started));
    signal?.addEventListener('abort', abort, { once: true });
    command.on('start', () => { if (finished) command.kill('SIGKILL'); })
      .on('end', () => finish()).on('error', finish)
      .screenshots({ timestamps: [duration * 0.1], filename: path.basename(outputPath), folder: path.dirname(outputPath), size: '200x?' });
  });
}

// Transitional adapter for the existing indexer. Step C replaces this owner.
// HEIC is deliberately excluded here so no new synchronous WASM work reaches main.
function createLegacyThumbnailGenerator({ dataDirectory, ffmpegPath, engine = createThumbnailEngine({ ffmpegPath }) }) {
  return async (filePath, id) => {
    const type = getThumbnailType(filePath);
    if (!type || type === 'heic') return null;
    const result = await engine.generate({ filePath,
      stagingDirectory: path.join(dataDirectory, 'thumbnail-staging'), includeOverview: false });
    if (!result.ok) {
      console.warn(`Thumbnail skipped for ${filePath}: ${result.error}`);
      return null;
    }
    try {
      const directory = path.join(dataDirectory, 'thumbnails');
      await fs.mkdir(directory, { recursive: true });
      const destination = path.join(directory, `${id}_thumb.jpg`);
      await fs.rename(result.basePath, destination);
      return destination;
    } catch (error) {
      console.warn(`Thumbnail skipped for ${filePath}: ${summarizeThumbnailError(error)}`);
      return null;
    } finally {
      await fs.unlink(result.basePath).catch(() => {});
      await fs.rmdir(result.jobDirectory).catch(() => {});
    }
  };
}

function createThumbnailEngine({ heicDecoder = createHeicDecoder(), python,
  extractRaw = buffer => require('dcraw')(buffer, { extractThumbnail: true }),
  captureVideoFrame = captureVideo, ffmpegPath,
} = {}) {
  let pythonThumbnailer = python;
  let closed = false;
  const lifetime = new AbortController();
  const getPython = () => pythonThumbnailer ??= new PythonThumbnailer();
  const encodePixels = (image, destination) => sharp(image.data, {
    raw: { width: image.width, height: image.height, channels: 4 },
  }).resize(BASE_SIZE, BASE_SIZE, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 80 }).toFile(destination);

  async function generate({ filePath, stagingDirectory, existingBasePath, overviewOnly = false, includeOverview = true } = {}) {
    const attempts = [];
    if (closed) return { ok: false, code: 'engine-closed', error: 'Thumbnail engine is closed', attempts };
    if (typeof filePath !== 'string' || !path.isAbsolute(filePath) || typeof stagingDirectory !== 'string' || !path.isAbsolute(stagingDirectory)) {
      return { ok: false, code: 'invalid-job', error: 'Expected absolute source and staging paths', attempts };
    }
    const type = getThumbnailType(filePath);
    if (!type && !overviewOnly) return { ok: false, code: 'unsupported', error: 'Unsupported thumbnail file type', attempts };
    let jobDirectory;
    let basePath;
    let overviewPath;
    try {
      await fs.mkdir(stagingDirectory, { recursive: true });
      jobDirectory = await fs.mkdtemp(path.join(stagingDirectory, 'thumbnail-'));
      basePath = path.join(jobDirectory, 'base.jpg');
      overviewPath = path.join(jobDirectory, 'overview.jpg');
      let method = type;
      if (overviewOnly) {
        if (typeof existingBasePath !== 'string' || !path.isAbsolute(existingBasePath)) throw new Error('Overview repair needs an absolute base thumbnail path');
        await createOverview(existingBasePath, overviewPath);
        return { ok: true, method: 'overview-only', jobDirectory, basePath: null, overviewPath, attempts };
      }
      if (type === 'image' || type === 'raw') {
        const input = type === 'raw' ? await extractRaw(await fs.readFile(filePath)) : filePath;
        await sharp(input, { failOnError: false }).rotate()
          .resize(BASE_SIZE, BASE_SIZE, { fit: 'inside', withoutEnlargement: true })
          .jpeg({ quality: 80 }).toFile(basePath);
      } else if (type === 'video') {
        // Keep the existing 10%-of-duration frame and 200px-width sizing.
        await captureVideoFrame({ filePath, outputPath: basePath, ffmpegPath, signal: lifetime.signal });
      } else {
        const stat = await fs.stat(filePath);
        if (stat.size > MAX_INPUT_BYTES) throw Object.assign(new Error('HEIC input exceeds size limit'), { code: 'heic-input' });
        const input = await fs.readFile(filePath);
        let complete = false;
        try {
          await encodePixels(await heicDecoder.decodeEmbedded(input, { size: BASE_SIZE }), basePath);
          method = 'heic-embedded';
          complete = true;
        } catch (error) { attempts.push({ method: 'heic-embedded', code: error.code, error: summarizeThumbnailError(error) }); }
        if (!complete) {
          if (closed) throw Object.assign(new Error('Thumbnail engine is closed'), { code: 'engine-closed' });
          try {
            const helper = getPython();
            if (await helper.isAvailable()) {
              if (closed) throw Object.assign(new Error('Thumbnail engine is closed'), { code: 'engine-closed' });
              const result = await helper.convert(filePath, basePath, BASE_SIZE);
              const metadata = await sharp(await fs.readFile(basePath)).metadata();
              if (!result || result.output !== basePath || metadata.format !== 'jpeg' || !metadata.width || !metadata.height ||
                  metadata.width > BASE_SIZE || metadata.height > BASE_SIZE || metadata.width !== result.width || metadata.height !== result.height ||
                  (metadata.orientation && metadata.orientation !== 1)) throw new Error('Invalid Python thumbnail result');
              await sharp(await fs.readFile(basePath)).stats(); // Also reject truncated/undecodable JPEG pixels.
              method = 'heic-python';
              complete = true;
            }
          } catch (error) {
            attempts.push({ method: 'heic-python', code: error.code, error: summarizeThumbnailError(error) });
            await fs.unlink(basePath).catch(() => {});
          }
        }
        if (!complete) {
          if (closed) throw Object.assign(new Error('Thumbnail engine is closed'), { code: 'engine-closed' });
          await encodePixels(await heicDecoder.decodeFull(input), basePath);
          method = 'heic-full';
        }
      }
      const { width, height } = await sharp(await fs.readFile(basePath)).metadata();
      if (!includeOverview) return { ok: true, method, jobDirectory, basePath, overviewPath: null, width, height, attempts };
      try {
        await createOverview(basePath, overviewPath);
        return { ok: true, method, jobDirectory, basePath, overviewPath, width, height, attempts };
      } catch (error) {
        // Preserve the valid base so the service can retry only its derivative.
        return { ok: true, method, jobDirectory, basePath, overviewPath: null, width, height, attempts,
          overviewError: summarizeThumbnailError(error) };
      }
    } catch (error) {
      // Only remove this job's known outputs. Never recursively delete caller paths.
      if (jobDirectory) {
        await Promise.all([basePath, overviewPath].filter(Boolean).map(filename => fs.unlink(filename).catch(() => {})));
        await fs.rmdir(jobDirectory).catch(() => {});
      }
      return { ok: false, code: ['ENOENT', 'ENODEV', 'ENOTCONN', 'EHOSTUNREACH'].includes(error.code) ? 'source-unavailable' : (error.code || 'decode-failed'),
        error: summarizeThumbnailError(error), attempts };
    }
  }

  return { generate, async close() { closed = true; lifetime.abort(); await pythonThumbnailer?.close(); } };
}

module.exports = { createThumbnailEngine, createLegacyThumbnailGenerator, createOverview, getThumbnailType, summarizeThumbnailError,
  IMAGE_EXTENSIONS, VIDEO_EXTENSIONS, RAW_EXTENSIONS, HEIC_EXTENSIONS, BASE_SIZE, OVERVIEW_SIZE };
