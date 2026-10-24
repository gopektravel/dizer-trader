const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(process.argv[2], { readOnly: true });
const sids = db
  .prepare("SELECT id FROM session WHERE project_id='de6876416cb60cd44537a1e87be1a948e4abda3b'")
  .all()
  .map((r) => r.id);
const ph = sids.map(() => '?').join(',');
const rows = db
  .prepare(`SELECT id, session_id, time_created, data FROM part WHERE session_id IN (${ph}) AND data LIKE '%"snapshot"%' ORDER BY time_created`)
  .all(...sids);
const seen = new Set();
console.log('rows with snapshot field=' + rows.length);
for (const r of rows) {
  let sha = null;
  try {
    const j = JSON.parse(r.data);
    sha = j.snapshot || null;
  } catch {}
  if (!sha) continue;
  const key = sha;
  const iso = new Date(Number(r.time_created)).toISOString();
  console.log([iso, sha, r.session_id, seen.has(key) ? 'dup' : 'first'].join('\t'));
  seen.add(key);
}
console.log('distinct snapshot shas=' + seen.size);
db.close();
