const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(process.argv[2]);
const iso = (n) => new Date(Number(n)).toISOString();
const ids = db
  .prepare("SELECT id FROM session_v2 WHERE project_id='de6876416cb60cd44537a1e87be1a948e4abda3b'")
  .all()
  .map((r) => r.id);
const ph = ids.map(() => '?').join(',');

const needles = ['export class PaperExecutionEngine', 'STALE_QUOTE_MS', 'lastQuoteReceivedAtMs', 'Advances the simulation to a new observed price'];
for (const n of needles) {
  const rows = db
    .prepare(`SELECT id, session_id, type, time_created, length(data) AS len FROM session_message WHERE session_id IN (${ph}) AND data LIKE ? ORDER BY len DESC`)
    .all(...ids, `%${n}%`);
  console.log(`\n== "${n}"  count=${rows.length} ==`);
  for (const r of rows.slice(0, 12)) console.log(`  len=${r.len}\t${iso(r.time_created)}\t${r.type}\t${r.session_id}\t${r.id}`);
}

// best full-file candidate: contains the export AND resetAll AND onPrice markers
const cands = db
  .prepare(
    `SELECT id, session_id, type, time_created, length(data) AS len FROM session_message
     WHERE session_id IN (${ph})
       AND data LIKE '%export class PaperExecutionEngine%'
       AND data LIKE '%resetAll%'
       AND data LIKE '%processStops%'
     ORDER BY len DESC LIMIT 15`
  )
  .all(...ids);
console.log('\n== full-file candidates (export+resetAll+processStops) count=' + cands.length + ' ==');
for (const r of cands) console.log(`  len=${r.len}\t${iso(r.time_created)}\t${r.type}\t${r.session_id}\t${r.id}`);
db.close();
