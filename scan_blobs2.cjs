// Report mtime + feature flags for engine-like blobs found in the snapshot repo.
const { execFileSync, spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const gd = process.argv[2];

const check = execFileSync(
  'git',
  ['--git-dir', gd, 'cat-file', '--batch-all-objects', '--batch-check=%(objecttype) %(objectname) %(objectsize)'],
  { maxBuffer: 512 * 1024 * 1024 }
).toString();

const blobs = [];
for (const l of lines0(check)) {
  const parts = l.split(' ');
  if (parts[0] === 'blob' && +parts[2] >= 12000 && +parts[2] <= 400000) blobs.push(parts[1]);
}
function lines0(s) { return s.split('\n').filter(Boolean); }

const p = spawn('git', ['--git-dir', gd, 'cat-file', '--batch']);
const chunks = [];
p.stdout.on('data', (d) => chunks.push(d));
p.stdout.on('end', () => {
  const buf = Buffer.concat(chunks);
  const rows = [];
  let pos = 0;
  while (pos < buf.length) {
    const nl = buf.indexOf(0x0a, pos);
    if (nl === -1) break;
    const hp = buf.toString('utf8', pos, nl).split(' ');
    if (hp.length < 3) break;
    const sha = hp[0], type = hp[1], size = +hp[2];
    const start = nl + 1;
    const body = buf.toString('utf8', start, start + size);
    pos = start + size + 1;
    if (type !== 'blob') continue;
    if (!body.includes('PaperExecutionEngine') || !body.includes('evaluateVwapAdd')) continue;
    const objPath = require('path').join(gd, 'objects', sha.slice(0, 2), sha.slice(2));
    let mtime = null, loose = false;
    try { mtime = require('fs').statSync(objPath).mtime.toISOString(); loose = true; } catch {}
    rows.push({
      sha, size, mtime, loose,
      lines: body.split('\n').length,
      quoteStale: body.includes('QUOTE_STALE'),
      staleConst: body.includes('STALE_QUOTE_MS'),
      receivedAt: body.includes('receivedAtMs'),
      lastQuote: body.includes('lastQuoteReceivedAtMs'),
      fragText: body.includes('Advances the simulation to a new observed price'),
      dupGuard: body.includes('duplicate') || body.includes('DUPLICATE') || body.includes('alreadyOpen'),
      crlf: body.includes('\r\n'),
    });
  }
  rows.sort((a, b) => String(b.mtime).localeCompare(String(a.mtime)));
  const hdr = ['mtime', 'loose', 'sha', 'size', 'lines', 'staleConst', 'quoteStale', 'receivedAt', 'lastQuote', 'fragText', 'dupGuard', 'crlf'];
  console.log(hdr.join('\t'));
  for (const r of rows) {
    console.log([r.mtime, r.loose, r.sha, r.size, r.lines, r.staleConst, r.quoteStale, r.receivedAt, r.lastQuote, r.fragText, r.dupGuard, r.crlf].join('\t'));
  }
  console.log('rows=' + rows.length);
});
p.stdin.write(blobs.map((b) => b + '\n').join(''));
p.stdin.end();
