const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const Database = require('better-sqlite3');

const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');

function fixture(t, { count = 90, seed = 0x12345678 } = {}) {
  const db = new Database(':memory:');
  t.after(() => db.close());
  for (const table of ['files', 'memories']) {
    db.exec(source.match(new RegExp(`CREATE TABLE IF NOT EXISTS ${table} \\([\\s\\S]*?\\n    \\)`))[0]);
  }
  const handlers = new Map();
  const context = vm.createContext({ db, initDatabase() {}, console, thumbnailShuffleSeed: seed,
    databaseIpc: { handle: (channel, handler) => handlers.set(channel, handler) },
  });
  // Execute the current handlers and helper against an isolated database without
  // starting Electron's lifecycle or touching an installed library.
  const normalizeStart = source.indexOf('const normalizeCountries =');
  vm.runInContext(source.slice(normalizeStart, source.indexOf('function locationDisplayNameExpression', normalizeStart)), context);
  for (const channel of ['fetch-years', 'fetch-months', 'fetch-trips', 'fetch-on-this-day', 'fetch-memories']) {
    const start = source.indexOf(`databaseIpc.handle("${channel}"`);
    vm.runInContext(source.slice(start, source.indexOf('\ndatabaseIpc.handle(', start + 1)), context);
  }
  const helperStart = source.indexOf('function thumbnailShuffleRank(');
  vm.runInContext(source.slice(helperStart, source.indexOf('function createPlaceVisitSegments(', helperStart)), context);
  db.function('thumbnail_shuffle_rank', { deterministic: true }, context.thumbnailShuffleRank);

  const today = new Date();
  const date = `${today.getFullYear() - 1}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')} 12:00:00`;
  const insert = db.prepare(`INSERT INTO files
    (id, path, filename, folder_path, file_type, thumbnail_path, create_date_local, country, width, height, megapixels)
    VALUES (?, ?, ?, 'fixtures', 'image', ?, ?, ?, 1300, 1000, 1.3)`);
  db.transaction(() => {
    // Equal quality scores expose any unstable tie breaking and cover shuffling.
    for (let id = 1; id <= count; id++) insert.run(id, `fixture-${id}.jpg`, `fixture-${id}.jpg`, `cache-${id}`, date, id <= 30 ? 'FR' : 'NL');
    db.prepare(`INSERT INTO memories (title, media_ids, created) VALUES ('Holiday', ?, 1)`)
      .run(JSON.stringify(Array.from({ length: count }, (_, index) => index + 1)));
  })();
  return { db, handlers, context };
}

for (const channel of ['fetch-years', 'fetch-months', 'fetch-trips', 'fetch-on-this-day', 'fetch-memories']) {
  test(`${channel} shuffles quality ties and preserves choices across refreshes`, async t => {
    const { db, handlers } = fixture(t);
    const fetch = () => handlers.get(channel)(null, { minTripPhotos: 10 });
    const first = await fetch();
    assert.equal(first.length, 1);
    assert.equal(first[0].thumbnails.length, 20);
    const ids = Array.from(first[0].thumbnails, thumbnail => thumbnail.id);
    assert.equal(new Set(ids).size, 20);
    assert.ok(ids.some(id => id > 20), 'covers must not be restricted to the earliest files');
    assert.notDeepEqual(ids, [...ids].sort((a, b) => a - b));
    for (let index = 0; index < 3; index++) {
      assert.equal(JSON.stringify(await fetch()), JSON.stringify(first));
    }
    // Quality takes priority over the shuffle for every memory category.
    db.prepare("UPDATE files SET camera_make = 'Fixture camera' WHERE id = 30").run();
    assert.equal((await fetch())[0].thumbnails[0].id, 30);
    // A selected thumbnail disappearing must still refresh the cover set.
    db.prepare('UPDATE files SET thumbnail_path = NULL WHERE id = 30').run();
    const refreshed = await fetch();
    assert.equal(refreshed[0].thumbnails.length, 20);
    assert.ok(refreshed[0].thumbnails.every(thumbnail => thumbnail.id !== 30));
  });
}

test('place covers preserve quality ranking and shuffle ties consistently', t => {
  const { db, context } = fixture(t);
  const ids = Array.from({ length: 60 }, (_, index) => index + 1);
  const pick = () => Array.from(context.pickThumbnails(db, ids, 4), thumbnail => thumbnail.id);
  const first = pick();
  assert.notDeepEqual(first, [1, 2, 3, 4]);
  assert.deepEqual(pick(), first);
  db.prepare("UPDATE files SET camera_make = 'Fixture camera' WHERE id = 60").run();
  const ranked = pick();
  assert.equal(ranked[0], 60);
  assert.deepEqual(pick(), ranked);
});

test('large custom memories consider all members regardless of membership order', async t => {
  const { db, handlers } = fixture(t, { count: 2400 });
  const fetch = () => handlers.get('fetch-memories')();
  const [first] = await fetch();
  const ids = Array.from(first.thumbnails, thumbnail => thumbnail.id);
  assert.equal(first.total, 2400);
  assert.equal(ids.length, 20);
  assert.ok(ids.some(id => id > 999), 'later members must participate in the shuffle');
  const reversed = Array.from({ length: 2400 }, (_, index) => 2400 - index);
  db.prepare('UPDATE memories SET media_ids = ?').run(JSON.stringify(reversed));
  assert.equal(JSON.stringify(await fetch()), JSON.stringify([first]));
  db.prepare("UPDATE files SET camera_make = 'Fixture camera' WHERE id = 2400").run();
  const [ranked] = await fetch();
  assert.equal(ranked.thumbnails[0].id, 2400, 'quality ranking must include members beyond the first batch');
  assert.equal(ranked.thumbnails.length, 20);
});

test('a different session seed can show fresh covers without reshuffling within a session', async t => {
  const firstSession = fixture(t, { seed: 1 });
  const secondSession = fixture(t, { seed: 2 });
  const first = await firstSession.handlers.get('fetch-memories')();
  const second = await secondSession.handlers.get('fetch-memories')();
  assert.notEqual(JSON.stringify(first[0].thumbnails), JSON.stringify(second[0].thumbnails));
  assert.equal(JSON.stringify(await firstSession.handlers.get('fetch-memories')()), JSON.stringify(first));
});
