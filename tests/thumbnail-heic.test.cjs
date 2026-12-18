const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { createHeicDecoder } = require('../services/thumbnails/thumbnail-heic');
const fixture = name => fs.readFileSync(path.join(__dirname, 'fixtures/thumbnails', name + '.heic'));

function corners(image) {
  return [[0.15, 0.3], [0.8, 0.3], [0.15, 0.8], [0.8, 0.8]].map(([x, y]) => {
    const index = (Math.floor(y * image.height) * image.width + Math.floor(x * image.width)) * 4;
    return Array.from(image.data.subarray(index, index + 3));
  });
}
function assertQuadrants(image) {
  const [red, green, blue, yellow] = corners(image);
  assert.ok(red[0] > 170 && red[1] < 100 && red[2] < 100);
  assert.ok(green[0] < 100 && green[1] > 170 && green[2] < 100);
  assert.ok(blue[0] < 100 && blue[1] < 100 && blue[2] > 170);
  assert.ok(yellow[0] > 170 && yellow[1] > 150 && yellow[2] < 100);
}

test('real WASM decodes embedded pixels with owned memory and correct dimensions', async () => {
  const decoder = createHeicDecoder();
  const image = await decoder.decodeEmbedded(fixture('embedded'));
  assert.deepEqual([image.width, image.height], [192, 256]);
  assertQuadrants(image);
  const saved = Buffer.from(image.data);
  await decoder.decodeFull(fixture('second-primary'));
  assert.deepEqual(image.data, saved, 'pixels must remain valid after context release and later decoding');
});

test('rotation and mirroring are applied once, with parity between primary and preview', async () => {
  assert.ok(fixture('orientation-5').includes(Buffer.from('irot')));
  assert.ok(fixture('orientation-5').includes(Buffer.from('imir')));
  const decoder = createHeicDecoder();
  for (const decode of ['decodeEmbedded', 'decodeFull']) {
    const plain = await decoder[decode](fixture('embedded'));
    const transformed = await decoder[decode](fixture('orientation-5'));
    assert.deepEqual([transformed.width, transformed.height], [plain.width, plain.height]);
    assertQuadrants(transformed);
    let difference = 0;
    for (let index = 0; index < plain.data.length; index++) difference += Math.abs(plain.data[index] - transformed.data[index]);
    assert.ok(difference / plain.data.length < 5, 'orientation-5 pixels should visually match the upright synthetic original');
  }
});

test('rejects a preview with a different associated colour profile', async () => {
  const lib = require('libheif-js/wasm-bundle');
  await lib.ready;
  let primaryId;
  const decoder = createHeicDecoder({ loadLibrary: () => new Proxy(lib, { get(target, key) {
    if (key === '_heif_context_get_primary_image_handle') return (...args) => {
      target[key](...args);
      primaryId = target._heif_image_handle_get_item_id(target.HEAPU32[args[2] / 4]);
    };
    if (key === '_heif_item_get_properties_of_type') return (...args) => {
      const count = target[key](...args);
      if (args[1] !== primaryId && args[2] === Buffer.from('colr').readUInt32BE()) {
        if (args[3]) target.HEAPU32[args[3] / 4] = 9999;
        return 1;
      }
      return count;
    };
    return target[key];
  } }) });
  await assert.rejects(decoder.decodeEmbedded(fixture('embedded')), { code: 'heic-no-preview' });
});

test('corrupt thumbnail pixels do not prevent full primary decoding', async () => {
  const lib = require('libheif-js/wasm-bundle');
  await lib.ready;
  let primary;
  const decoder = createHeicDecoder({ loadLibrary: () => new Proxy(lib, { get(target, key) {
    if (key === '_heif_context_get_primary_image_handle') return (...args) => { target[key](...args); primary = target.HEAPU32[args[2] / 4]; };
    if (key === '_heif_decode_image') return (...args) => {
      if (args[1] !== primary) { target.HEAP32[args[0] / 4] = 2; return; }
      target[key](...args);
    };
    return target[key];
  } }) });
  await assert.rejects(decoder.decodeEmbedded(fixture('embedded')), { code: 'heic-no-preview' });
  assertQuadrants(await decoder.decodeFull(fixture('embedded')));
});

test('matching aspect ratio does not bypass incompatible crop metadata', async () => {
  const lib = require('libheif-js/wasm-bundle');
  await lib.ready;
  let primaryId;
  const cropId = 9998;
  const decoder = createHeicDecoder({ loadLibrary: () => new Proxy(lib, { get(target, key) {
    if (key === '_heif_context_get_primary_image_handle') return (...args) => {
      target[key](...args);
      primaryId = target._heif_image_handle_get_item_id(target.HEAPU32[args[2] / 4]);
    };
    if (key === '_heif_item_get_transformation_properties') return (context, id, pointer) => {
      if (pointer) target.HEAPU32[pointer / 4] = cropId;
      return 1;
    };
    if (key === '_heif_item_get_property_type') return () => Buffer.from('clap').readUInt32BE();
    if (key === '_heif_item_get_property_transform_crop_borders') return (context, id, property, width, height, left, top, right, bottom) => {
      for (const pointer of [left, top, right, bottom]) target.HEAP32[pointer / 4] = 0;
      if (id !== primaryId) target.HEAP32[left / 4] = 20;
    };
    return target[key];
  } }) });
  await assert.rejects(decoder.decodeEmbedded(fixture('embedded')), { code: 'heic-no-preview' });
});

test('selects primary image rather than the first image', async () => {
  const decoder = createHeicDecoder();
  assertQuadrants(await decoder.decodeFull(fixture('second-primary')));
  assertQuadrants(await decoder.decodeEmbedded(fixture('second-primary')));
});

test('rejects missing and undersized previews but still decodes their primary', async () => {
  const decoder = createHeicDecoder();
  for (const name of ['no-preview', 'small-preview']) {
    await assert.rejects(decoder.decodeEmbedded(fixture(name)), { code: 'heic-no-preview' });
    assertQuadrants(await decoder.decodeFull(fixture(name)));
  }
});

test('checks every embedded preview rather than choosing an undersized first one', async () => {
  assertQuadrants(await createHeicDecoder().decodeEmbedded(fixture('multiple-previews')));
});

test('conservatively rejects mismatched thumbnail transformations', async () => {
  const lib = require('libheif-js/wasm-bundle');
  await lib.ready;
  let primaryId;
  const decoder = createHeicDecoder({ loadLibrary: () => new Proxy(lib, { get(target, key) {
    if (key === '_heif_context_get_primary_image_handle') return (...args) => {
      target[key](...args);
      primaryId = target._heif_image_handle_get_item_id(target.HEAPU32[args[2] / 4]);
    };
    if (key === '_heif_item_get_property_transform_mirror') return (context, id, property) => {
      const axis = target[key](context, id, property);
      return id === primaryId ? axis : 1 - axis;
    };
    return target[key];
  } }) });
  await assert.rejects(decoder.decodeEmbedded(fixture('orientation-5')), { code: 'heic-no-preview' });
});

test('invalid input, pixel limits and API incompatibility fail cleanly', async () => {
  const decoder = createHeicDecoder();
  await assert.rejects(decoder.decodeFull(Buffer.from('bad')), { code: 'heic-input' });
  await assert.rejects(decoder.decodeFull(Buffer.alloc(100)), { code: 'heic-decode' });
  await assert.rejects(createHeicDecoder({ maxPixels: 10 }).decodeFull(fixture('embedded')), { code: 'heic-size' });
  await assert.rejects(createHeicDecoder({ loadLibrary: () => ({}) }).decodeEmbedded(fixture('embedded')), { code: 'heic-api' });
});

test('a large primary can use a small preview without exceeding the decoded pixel budget', async () => {
  const decoder = createHeicDecoder({ maxPixels: 60_000 });
  assertQuadrants(await decoder.decodeEmbedded(fixture('embedded')));
  await assert.rejects(decoder.decodeFull(fixture('embedded')), { code: 'heic-size' });
});

test('releases explicit allocations, contexts, handles and images on success and failure', async () => {
  const lib = require('libheif-js/wasm-bundle');
  await lib.ready;
  const outstanding = { memory: new Set(), contexts: new Set(), handles: new Set(), images: new Set() };
  const allocate = { _malloc: 'memory', _heif_context_alloc: 'contexts' };
  const release = { _free: 'memory', _heif_context_free: 'contexts', _heif_image_handle_release: 'handles', _heif_image_release: 'images' };
  const decoder = createHeicDecoder({ loadLibrary: () => new Proxy(lib, { get(target, key) {
    if (allocate[key]) return (...args) => { const result = target[key](...args); if (result) outstanding[allocate[key]].add(result); return result; };
    if (release[key]) return pointer => { assert.ok(outstanding[release[key]].delete(pointer), `unexpected or repeated release: ${key}`); return target[key](pointer); };
    if (['_heif_context_get_primary_image_handle', '_heif_image_handle_get_thumbnail', '_heif_decode_image'].includes(key)) return (...args) => {
      target[key](...args);
      const isImage = key === '_heif_decode_image';
      const pointer = target.HEAPU32[args[isImage ? 2 : args.length - 1] / 4];
      if (pointer) outstanding[isImage ? 'images' : 'handles'].add(pointer);
    };
    return target[key];
  } }) });
  for (let index = 0; index < 10; index++) {
    await decoder.decodeEmbedded(fixture('orientation-5'));
    await decoder.decodeFull(fixture('no-preview'));
    await assert.rejects(decoder.decodeEmbedded(fixture('small-preview')));
    await assert.rejects(decoder.decodeFull(Buffer.alloc(100)));
    for (const [kind, pointers] of Object.entries(outstanding)) assert.equal(pointers.size, 0, `leaked ${kind}`);
  }
});
