const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(process.argv[2]);
const iso = (n) => (n ? new Date(Number(n)).toISOString() : null);

const sids = db
  .prepare("SELECT id, title, time_created FROM session_v2 WHERE project_id='de6876416cb60cd44537a1e87be1a948e4abda3b' ORDER BY time_created")
  .all();
console.log('paper party v2 sessions=' + sids.length);
for (const s of sids) console.log('  ' + iso(s.time_created) + '\t' + s.id + '\t' + s.title);

const ids = sids.map((s) => s.id);
if (!ids.length) { db.close(); process.exit(0); }
const ph = ids.map(() => '?').join(',');

for (const needle of ['PaperExecutionEngine', 'STALE_QUOTE_MS', 'lastQuoteReceivedAtMs', 'Advances the simulation to a new observed price']) {
  const rows = db
    .prepare(`SELECT id, session_id, type, time_created, length(data) AS len FROM session_message WHERE session_id IN (${ph}) AND data LIKE ? ORDER BY time_created`)
    .all(...ids, `%${needle}%`);
  console.log(`\n[${needle}] count=${rows.length}`);
  for (const r of rows.slice(0, 50)) console.log('  ' + iso(r.time_created) + '\tlen=' + r.len + '\t' + r.type + '\t' + r.id);
}
db.close();
