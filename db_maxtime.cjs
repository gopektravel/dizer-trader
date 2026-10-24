const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(process.argv[2], { readOnly: true });
const iso = (n) => (n ? new Date(Number(n)).toISOString() : null);
const r = db.prepare('SELECT COUNT(*) AS n, MIN(time_created) AS mn, MAX(time_created) AS mx FROM session').get();
console.log('sessions: n=' + r.n + ' min=' + iso(r.mn) + ' max=' + iso(r.mx));
console.log('newest 8 sessions:');
for (const s of db.prepare('SELECT id, title, time_created FROM session ORDER BY time_created DESC LIMIT 8').all()) {
  console.log('  ' + iso(s.time_created) + '\t' + s.id + '\t' + s.title);
}
const p = db.prepare('SELECT COUNT(*) AS n, MAX(time_created) AS mx FROM part').get();
console.log('parts: n=' + p.n + ' max_created=' + iso(p.mx));
console.log('journal_mode=' + JSON.stringify(db.prepare('PRAGMA journal_mode').get()));
db.close();
