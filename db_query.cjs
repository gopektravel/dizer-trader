// Read-only inspection of the OpenCode SQLite database. Never writes.
const { DatabaseSync } = require('node:sqlite');
const dbPath = process.argv[2];
const db = new DatabaseSync(dbPath, { readOnly: true });

const schema = db.prepare("SELECT name, type FROM sqlite_master WHERE type IN ('table','view') ORDER BY name").all();
console.log('TABLES/VIEWS: ' + schema.map((r) => r.name).join(', '));

for (const t of schema.filter((r) => r.type === 'table')) {
  let cols = [];
  try { cols = db.prepare(`PRAGMA table_info(${t.name})`).all().map((c) => c.name); } catch (e) { continue; }
  let count = 0;
  try { count = db.prepare(`SELECT COUNT(*) AS n FROM ${t.name}`).get().n; } catch (e) {}
  console.log(`\nTABLE ${t.name}  rows=${count}`);
  console.log('  cols: ' + cols.join(', '));
}
db.close();
