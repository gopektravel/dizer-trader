const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(process.argv[2], { readOnly: true });
const q = (sql, ...a) => db.prepare(sql).all(...a);

// instruction_blob is small (150 rows): pull and search in JS, no SQL LIKE.
const blobs = q("SELECT hash, value FROM instruction_blob");
console.log('instruction_blob rows=' + blobs.length);
const sizes = blobs.map((b) => ({ hash: b.hash, len: (b.value && b.value.length) || 0, t: typeof b.value }));
sizes.sort((a, b) => b.len - a.len);
console.log('top sizes: ' + JSON.stringify(sizes.slice(0, 8)));
const eng = blobs.filter((b) => typeof b.value === 'string' && (b.value.includes('PaperExecutionEngine') || b.value.includes('STALE_QUOTE_MS')));
console.log('instruction_blob containing engine markers=' + eng.length);
for (const b of eng) console.log(JSON.stringify({ hash: b.hash, len: b.value.length }));

// session_message: only for the Paper Party project's sessions, bounded.
const sids = q("SELECT id FROM session WHERE project_id='de6876416cb60cd44537a1e87be1a948e4abda3b'").map((r) => r.id);
console.log('paper party sessions=' + sids.length);
const placeholders = sids.map(() => '?').join(',');
const n = q(`SELECT COUNT(*) n FROM session_message WHERE session_id IN (${placeholders})`, ...sids)[0].n;
console.log('session_message rows for those sessions=' + n);
const n2 = q(`SELECT COUNT(*) n FROM part WHERE session_id IN (${placeholders})`, ...sids)[0].n;
console.log('part rows for those sessions=' + n2);

db.close();
