const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(process.argv[2], { readOnly: true });
const q = (sql, ...a) => db.prepare(sql).all(...a);

console.log('=== instruction_blob sizes (top 20) ===');
for (const r of q("SELECT hash, typeof(value) AS t, length(value) AS len FROM instruction_blob ORDER BY len DESC LIMIT 20")) {
  console.log(JSON.stringify(r));
}
console.log('instruction_blob total=' + q("SELECT COUNT(*) n FROM instruction_blob")[0].n);

const hit = q("SELECT hash, length(value) AS len FROM instruction_blob WHERE value LIKE '%PaperExecutionEngine%'");
console.log('instruction_blob with PaperExecutionEngine=' + hit.length);
for (const r of hit) console.log(JSON.stringify(r));

console.log('\n=== session_message matches ===');
const sm = q("SELECT COUNT(*) n FROM session_message WHERE data LIKE '%PaperExecutionEngine%'")[0].n;
console.log('session_message with PaperExecutionEngine=' + sm);
const sm2 = q("SELECT COUNT(*) n FROM session_message WHERE data LIKE '%export class PaperExecutionEngine%'")[0].n;
console.log('session_message with "export class PaperExecutionEngine"=' + sm2);
const sm3 = q("SELECT COUNT(*) n FROM session_message WHERE data LIKE '%STALE_QUOTE_MS%'")[0].n;
console.log('session_message with STALE_QUOTE_MS=' + sm3);

console.log('\n=== part typeof(data) ===');
for (const r of q("SELECT DISTINCT typeof(data) AS t FROM part")) console.log(JSON.stringify(r));
console.log('part total=' + q("SELECT COUNT(*) n FROM part")[0].n);
const p1 = q("SELECT COUNT(*) n FROM part WHERE data LIKE '%engine%'")[0].n;
console.log('part with "engine"=' + p1);

db.close();
