const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(process.argv[2], { readOnly: true });
const rows = db
  .prepare("SELECT id, length(data) AS len, substr(data,1,200) AS head FROM part WHERE session_id='ses_f34981222ffeilOy7SlpxDRfe2' ORDER BY time_created LIMIT 3")
  .all();
for (const r of rows) console.log(JSON.stringify(r));
db.close();
