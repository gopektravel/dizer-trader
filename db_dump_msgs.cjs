const { DatabaseSync } = require('node:sqlite');
const fs = require('fs');
const path = require('path');
const db = new DatabaseSync(process.argv[2]);
const out = process.argv[3];
fs.mkdirSync(out, { recursive: true });

const ids = ['msg_13d742006001cLHVf7szgua705', 'msg_13c9a179d0010aZGS3H0eBZgVh', 'msg_10c0403f5001klDITlywbrv2fs', 'msg_13d74e84b001S57XqIp5CgS3nt'];
for (const id of ids) {
  const row = db.prepare('SELECT id, session_id, type, time_created, data FROM session_message WHERE id=?').get(id);
  if (!row) { console.log(id + ': NOT FOUND'); continue; }
  fs.writeFileSync(path.join(out, id + '.json'), row.data);
  const d = row.data;
  const endMarker = d.includes('export { PaperExecutionEngine as PaperEngine }');
  const staleBody = d.includes('isQuoteStale');
  const quoteStaleEvt = d.includes('QUOTE_STALE');
  const lastQuoteField = d.includes('lastQuoteReceivedAtMs');
  const onPriceSig = d.includes('receivedAtMs?: number');
  const classCount = (d.match(/export class PaperExecutionEngine/g) || []).length;
  console.log(`${id}\ttype=${row.type}\tlen=${d.length}\tendMarker=${endMarker}\tclassDefs=${classCount}\tisQuoteStale=${staleBody}\tQUOTE_STALE=${quoteStaleEvt}\tlastQuoteField=${lastQuoteField}\tonPriceSig=${onPriceSig}`);
}
db.close();
