const Database = require("better-sqlite3");
process.once("message", ({ dbPath }) => {
  const db = new Database(dbPath, { fileMustExist: true });
  db.pragma("journal_mode = WAL");
  db.pragma("wal_autocheckpoint = 0");
  db.exec(`CREATE TABLE tags(id INTEGER PRIMARY KEY, name TEXT, media_ids TEXT);
    CREATE TABLE memories(id INTEGER PRIMARY KEY, title TEXT, media_ids TEXT);
    CREATE TABLE manual_people(id INTEGER PRIMARY KEY, name TEXT);
    CREATE TABLE manual_person_items(person_id INTEGER, file_id INTEGER);`);
  db.transaction(() => {
    db.prepare("INSERT INTO tags VALUES (7, 'Committed tag', '[1001]')").run();
    db.prepare("INSERT INTO memories VALUES (8, 'Committed memory', '[1001]')").run();
    db.prepare("INSERT INTO manual_people VALUES (9, 'Manual person')").run();
    db.prepare("INSERT INTO manual_person_items VALUES (9, 1)").run();
    db.prepare("UPDATE files SET rev = 17 WHERE id = 1").run();
    db.prepare("INSERT INTO embeddings VALUES (1, zeroblob(131072))").run();
  })();
  process.send({ committed: true });
  setInterval(() => {}, 1000); // Parent kills the process without SQLite close.
});
