// Read-only targeted queries against the OpenCode database.
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(process.argv[2], { readOnly: true });
const q = (sql, ...a) => db.prepare(sql).all(...a);

console.log('=== Paper Party project(s) ===');
for (const p of q("SELECT id, worktree, name, time_created, time_updated FROM project WHERE worktree LIKE '%Paper Party%'")) {
  console.log(JSON.stringify(p));
}

console.log('\n=== sessions for Paper Party projects ===');
for (const s of q("SELECT id, project_id, title, directory, time_created, time_updated, revert, length(metadata) AS meta_len FROM session WHERE project_id IN (SELECT id FROM project WHERE worktree LIKE '%Paper Party%') ORDER BY time_created")) {
  console.log(JSON.stringify(s));
}

console.log('\n=== part rows mentioning engine.ts / PaperExecutionEngine ===');
const hits = q("SELECT id, session_id, message_id, time_created, length(data) AS len FROM part WHERE data LIKE '%PaperExecutionEngine%' ORDER BY time_created");
console.log('count=' + hits.length);
for (const h of hits.slice(0, 60)) console.log(JSON.stringify(h));

console.log('\n=== part rows mentioning STALE_QUOTE_MS ===');
const stale = q("SELECT id, session_id, time_created, length(data) AS len FROM part WHERE data LIKE '%STALE_QUOTE_MS%' ORDER BY time_created");
console.log('count=' + stale.length);
for (const h of stale.slice(0, 40)) console.log(JSON.stringify(h));

db.close();
