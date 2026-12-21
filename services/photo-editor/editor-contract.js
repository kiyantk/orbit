// Privileged boundary limits. No renderer-provided filesystem paths are accepted.
// CPU decoder budget, independent of GPU texture dimensions. Includes 48MP
// phone images and larger stills; GPU work is bounded separately by tiles.
const MAX_PIXELS = 100_000_000;
const MAX_BYTES = 256 * 1024 * 1024;
const MAX_CHUNK = 4 * 1024 * 1024;
const EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.bmp', '.tif', '.tiff', '.heic', '.heif',
  '.dng', '.cr2', '.nef', '.arw', '.orf', '.rw2', '.raw', '.raf', '.pef', '.srw', '.x3f', '.kdc', '.dcr', '.mrw', '.erf', '.3fr', '.mef', '.rwl', '.iiq']);
function dimensions(width, height) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width * height > MAX_PIXELS) {
    throw new Error('Image exceeds the editor decoder budget of 100 megapixels. The original has not been changed.');
  }
}
module.exports = { MAX_PIXELS, MAX_BYTES, MAX_CHUNK, EXTENSIONS, dimensions };
