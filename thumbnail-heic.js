// libheif 1.19.8's WASM32 C ABI. Keep all raw pointers and struct layout here.
// These routines are CPU-bound: the engine belongs in a decoder worker.
const MAX_PIXELS = 100_000_000;
const MAX_INPUT_BYTES = 256 * 1024 * 1024;
const fourcc = value => Buffer.from(value).readUInt32BE(0);
const ROTATION = fourcc('irot');
const MIRROR = fourcc('imir');
const CROP = fourcc('clap');
const COLOUR = fourcc('colr');

function heicError(code, message) {
  return Object.assign(new Error(message), { code });
}

function createHeicDecoder({ loadLibrary = () => require('libheif-js/wasm-bundle'), maxPixels = MAX_PIXELS } = {}) {
  let library;
  const getLibrary = () => library ??= Promise.resolve().then(loadLibrary).then(async lib => {
    await lib.ready;
    for (const name of ['_malloc', '_free', '_heif_context_alloc', '_heif_context_read_from_memory_without_copy',
      '_heif_context_get_primary_image_handle', '_heif_decode_image', '_heif_image_get_plane_readonly']) {
      if (typeof lib[name] !== 'function') throw heicError('heic-api', `Missing libheif export: ${name}`);
    }
    return lib;
  });

  async function session(input, operation) {
    if (!(input instanceof Uint8Array) || input.length < 12 || input.length > MAX_INPUT_BYTES) {
      throw heicError('heic-input', 'Invalid or oversized HEIC input');
    }
    const lib = await getLibrary();
    const allocations = [];
    const handles = [];
    let context = 0;
    const allocate = bytes => {
      const pointer = lib._malloc(bytes);
      if (!pointer) throw heicError('heic-memory', 'Could not allocate HEIC decoder memory');
      allocations.push(pointer);
      return pointer;
    };
    try {
      const error = allocate(12); // struct heif_error: int code, int subcode, char* message
      const out = allocate(4);
      const call = (name, ...args) => {
        lib.HEAPU8.fill(0, error, error + 12);
        lib[name](error, ...args);
        const code = lib.HEAP32[error / 4];
        if (code) {
          const text = lib.HEAPU32[error / 4 + 2];
          let end = text;
          while (text && end < Math.min(text + 2048, lib.HEAPU8.length) && lib.HEAPU8[end]) end++;
          const message = text ? Buffer.from(lib.HEAPU8.subarray(text, end)).toString('utf8') : `Error ${code}`;
          throw heicError('heic-decode', message);
        }
      };
      const readHandle = (name, ...args) => {
        lib.HEAPU32[out / 4] = 0;
        call(name, ...args, out);
        const handle = lib.HEAPU32[out / 4];
        if (!handle) throw heicError('heic-decode', 'No HEIC image handle returned');
        handles.push(handle);
        return handle;
      };
      context = lib._heif_context_alloc();
      if (!context) throw heicError('heic-memory', 'Could not allocate HEIC context');
      const encoded = allocate(input.length);
      lib.HEAPU8.set(input, encoded);
      call('_heif_context_read_from_memory_without_copy', context, encoded, input.length, 0);
      const primary = readHandle('_heif_context_get_primary_image_handle', context);
      const dimensions = handle => {
        const width = lib._heif_image_handle_get_width(handle);
        const height = lib._heif_image_handle_get_height(handle);
        if (width <= 0 || height <= 0 || !Number.isSafeInteger(width * height)) throw heicError('heic-size', 'Invalid HEIC image dimensions');
        return { width, height };
      };
      const list = (count, fill) => {
        if (!Number.isInteger(count) || count < 0 || count > 256) throw heicError('heic-metadata', 'Invalid HEIC property/thumbnail count');
        if (!count) return [];
        const pointer = allocate(count * 4);
        const actual = fill(pointer, count);
        if (actual < 0 || actual > count) throw heicError('heic-metadata', 'Invalid HEIC property list');
        return Array.from(lib.HEAPU32.subarray(pointer / 4, pointer / 4 + actual));
      };
      const properties = (id, type) => list(
        lib._heif_item_get_properties_of_type(context, id, type, 0, 0),
        (pointer, count) => lib._heif_item_get_properties_of_type(context, id, type, pointer, count),
      );
      const transforms = handle => {
        const id = lib._heif_image_handle_get_item_id(handle);
        let width = lib._heif_image_handle_get_ispe_width(handle);
        let height = lib._heif_image_handle_get_ispe_height(handle);
        if (width <= 0 || height <= 0) throw heicError('heic-metadata', 'Missing HEIC image size');
        const ids = list(lib._heif_item_get_transformation_properties(context, id, 0, 0),
          (pointer, count) => lib._heif_item_get_transformation_properties(context, id, pointer, count));
        return ids.map(property => {
          const type = lib._heif_item_get_property_type(context, id, property);
          if (type === ROTATION) {
            const angle = lib._heif_item_get_property_transform_rotation_ccw(context, id, property);
            if (![0, 90, 180, 270].includes(angle)) throw heicError('heic-metadata', 'Invalid HEIC rotation');
            if (angle % 180) [width, height] = [height, width];
            return { type, values: [angle], tolerance: 0 };
          }
          if (type === MIRROR) {
            const axis = lib._heif_item_get_property_transform_mirror(context, id, property);
            if (axis !== 0 && axis !== 1) throw heicError('heic-metadata', 'Invalid HEIC mirroring');
            return { type, values: [axis], tolerance: 0 };
          }
          if (type !== CROP) throw heicError('heic-metadata', 'Unknown HEIC transformation');
          const borders = allocate(16);
          lib._heif_item_get_property_transform_crop_borders(context, id, property, width, height, borders, borders + 4, borders + 8, borders + 12);
          const [left, top, right, bottom] = Array.from(lib.HEAP32.subarray(borders / 4, borders / 4 + 4));
          if ([left, top, right, bottom].some(value => value < 0) || left + right >= width || top + bottom >= height) {
            throw heicError('heic-metadata', 'Invalid HEIC crop');
          }
          const result = { type, values: [left / width, top / height, right / width, bottom / height], tolerance: 1 / Math.min(width, height) };
          width -= left + right;
          height -= top + bottom;
          return result;
        });
      };
      const pixels = handle => {
        const expected = dimensions(handle);
        if (expected.width * expected.height > maxPixels) throw heicError('heic-size', 'HEIC image exceeds decoded pixel limit');
        let image = 0;
        try {
          lib.HEAPU32[out / 4] = 0;
          call('_heif_decode_image', handle, out, 1, 11, 0); // RGB, interleaved RGBA, apply HEIF transforms
          image = lib.HEAPU32[out / 4];
          if (!image) throw heicError('heic-decode', 'No decoded HEIC image');
          const width = lib._heif_image_get_width(image, 10);
          const height = lib._heif_image_get_height(image, 10);
          if (width <= 0 || height <= 0 || width * height > maxPixels) throw heicError('heic-size', 'Invalid decoded HEIC dimensions');
          const pointer = lib._heif_image_get_plane_readonly(image, 10, out);
          const stride = lib.HEAP32[out / 4];
          if (!pointer || stride < width * 4 || pointer + stride * height > lib.HEAPU8.length) throw heicError('heic-decode', 'Invalid HEIC pixel plane');
          const data = Buffer.allocUnsafe(width * height * 4);
          for (let row = 0; row < height; row++) data.set(lib.HEAPU8.subarray(pointer + row * stride, pointer + row * stride + width * 4), row * width * 4);
          return { width, height, data };
        } finally {
          if (image) lib._heif_image_release(image);
        }
      };
      return operation({ lib, context, primary, readHandle, dimensions, list, properties, transforms, pixels });
    } finally {
      for (const handle of handles.reverse()) lib._heif_image_handle_release(handle);
      if (context) lib._heif_context_free(context);
      for (const pointer of allocations.reverse()) lib._free(pointer);
    }
  }

  return {
    decodeFull: input => session(input, ({ primary, pixels }) => pixels(primary)),
    decodeEmbedded: (input, { size = 200 } = {}) => session(input, api => {
      const { lib, context, primary, dimensions, readHandle, list, properties, transforms, pixels } = api;
      const main = dimensions(primary);
      const mainId = lib._heif_image_handle_get_item_id(primary);
      const orientation = transforms(primary);
      const colour = properties(mainId, COLOUR);
      const factor = Math.min(1, size / main.width, size / main.height);
      const target = { width: Math.round(main.width * factor), height: Math.round(main.height * factor) };
      const candidates = [];
      const ids = list(lib._heif_image_handle_get_number_of_thumbnails(primary),
        (pointer, count) => lib._heif_image_handle_get_list_of_thumbnail_IDs(primary, pointer, count));
      for (const id of ids) {
        try {
          const handle = readHandle('_heif_image_handle_get_thumbnail', primary, id);
          const candidate = dimensions(handle);
          if (candidate.width < target.width || candidate.height < target.height) continue;
          if (Math.abs(candidate.width / candidate.height - main.width / main.height) > 1 / candidate.height) continue;
          if (lib._heif_image_handle_has_alpha_channel(handle) !== lib._heif_image_handle_has_alpha_channel(primary)) continue;
          const candidateColour = properties(id, COLOUR);
          // Same associated profile (or both untagged) guarantees equal interpretation.
          // Distinct profiles are conservatively rejected even if their bytes might match.
          if (JSON.stringify(candidateColour) !== JSON.stringify(colour)) continue;
          const candidateTransforms = transforms(handle);
          if (candidateTransforms.length !== orientation.length || candidateTransforms.some((item, index) => {
            const other = orientation[index];
            return item.type !== other.type || item.values.some((value, part) => Math.abs(value - other.values[part]) > item.tolerance + other.tolerance);
          })) continue;
          candidates.push({ handle, ...candidate });
        } catch { /* Try another embedded image before leaving the fast path. */ }
      }
      candidates.sort((a, b) => a.width * a.height - b.width * b.height);
      for (const candidate of candidates) {
        try { return { ...pixels(candidate.handle), primaryWidth: main.width, primaryHeight: main.height }; }
        catch { /* A corrupt preview must not prevent full-image fallback. */ }
      }
      throw heicError('heic-no-preview', 'No suitable embedded HEIC thumbnail');
    }),
  };
}

module.exports = { createHeicDecoder, MAX_PIXELS, MAX_INPUT_BYTES };
