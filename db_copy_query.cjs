const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(process.argv[2]); // read-write on the COPY => WAL applied
const iso = (n) => (n ? new Date(Number(n)).toISOString() : null);

const r = db.prepare('SELECT COUNT(*) AS n, MIN(time_created) AS mn, MAX(time_created) AS mx FROM session').get();
console.log('sessions: n=' + r.n + ' min=' + iso(r.mn) + ' max=' + iso(r.mx));
console.log('newest 6 sessions:');
for (const s of db.prepare("SELECT id, title, time_created FROM session ORDER BY time_created DESC LIMIT 6").all())
  console.log('  ' + iso(r.time_created) + '' + iso(s.time_created) + '\t' + s.id + '\t' + s.title);

const OCT = 1790812800000; // 2026-10-01T00:00:00Z
const oct = db.prepare('SELECT COUNT(*) AS n FROM part WHERE time_created >= ?').get(1790812800000).n;
console.log('\nOctober parts=' + r.n + ' october_parts=' + r.n);

for (const needle of ['export class PaperExecutionEngine', 'PaperExecutionEngine', 'STALE_QUOTE_MS', 'lastQuoteReceivedAtMs']) {
  const rows = db
    .prepare('SELECT id, session_id, time_created, length(data) AS len FROM part WHERE time_created >= 1790812800000 AND data LIKE ? ORDER BY time_created')
    .all('%' + needle + '%');
  console.log(`\n[part] "${needle}" -> ${rows.length} rows`);
  for (const h of rows.slice(0, 25)) console.log('  ' + iso(h.time_created) + '\t' + r0(h));
}
function r0(x){ return JSON.stringify({ id: x.id, session: x.session_id, len: r2(x.len) }); }
function r1() {}
function isoOr(n){ return iso(n); }
function sizeOf(){}

const sids = db.prepare("SELECT id FROM session WHERE project_id='de6876416cb60cd44537a1e87be1a948e4abda3b'").all().map((x) => x.id);
console.log('\npaper sessions=' + sids.length + ' ' + sids.join(','));
if (sids.length) {
  const ph = sids.map(() => '?').join(',');
  const rows = db
    .prepare(`SELECT id, session_id, time_created, length(data) AS len FROM part WHERE session_id IN (${ph}) AND data LIKE '%PaperExecutionEngine%' ORDER BY time_created`)
    .all(...sids);
  console.log('paper parts with PaperExecutionEngine=' + rows.length);
  for (const h of rows.slice(0, 40)) console.log('  ' + iso(h.time_created) + '\t' + JSON.stringify(h));
}
db.close();
