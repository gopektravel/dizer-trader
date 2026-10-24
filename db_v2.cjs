const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(process.argv[2]);
const iso = (n) => (n ? new Date(Number(n)).toISOString() : null);

for (const t of ['session_v2', 'session_message', 'workspace', 'project']) {
  const cols = db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name);
  const n = db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n;
  console.log(`\n${t}: rows=${n}\n  cols: ${cols.join(', ')}`);
}

console.log('\n=== session_v2 columns: time bounds + recent ===');
try {
  const tcol = db.prepare("SELECT name FROM pragma_table_info('session_v2') WHERE name LIKE '%time%' OR name LIKE '%title%' OR name LIKE '%project%' OR name LIKE '%direct%'").all().map((r) => r.name);
  console.log('time/title/project cols: ' + tcol.join(', '));
} catch (e) { console.log(String(e)); }
for (const s of db.prepare('SELECT * FROM session_v2 ORDER BY rowid DESC LIMIT 5').all()) {
  console.log(JSON.stringify(s).slice(0, 400));
}
console.log('\n=== session_message: count + recent time ===');
const sm = db.prepare('SELECT COUNT(*) AS n, MIN(time_created) AS mn, MAX(time_created) AS mx FROM session_message').get();
console.log(`n=${sm.n} min=${iso(sm.mn)} max=${iso(sm.mx)}`);
for (const s of db.prepare('SELECT id, session_id, type, seq, time_created FROM session_message ORDER BY time_created DESC LIMIT 8').all()) {
  console.log('  ' + iso(s.time_created) + '\t' + s.session_id + '\t' + s.type);
}
db.close();
