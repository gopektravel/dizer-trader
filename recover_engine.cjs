// Recover candidate engine.ts versions from the OpenCode snapshot git dir, choosing the
// newest complete ones by loose-object mtime. Read-only on the repo; writes only to dest.
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const gd = process.argv[2];
const dest = process.argv[3] || '.';
fs.mkdirSync(dest, { recursive: true });

const p = spawn('git', ['--git-dir', gd, 'cat-file', '--batch-all-objects', '--batch']);
const chunks = [];
p.stdout.on('data', (d) => chunks.push(d));
p.stderr.on('data', (d) => process.stderr.write(d));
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
    if (type !== 'blob' || size < 12000) continue;
    if (!body.includes('PaperExecutionEngine') || !body.includes('evaluateVwapAdd')) continue;
    const objPath = path.join(gd, 'objects', sha.slice(0, 2), sha.slice(2));
    let mtime = null, loose = false;
    try { mtime = fs.statSync(objPath).mtime.toISOString(); loose = true; } catch {}
    rows.push({ sha, size, mtime, loose, body });
  }
  rows.sort((a, b) => String(b.mtime).localeCompare(String(a.mtime)));
  const lines = ['mtime\tloose\tsha\tsize\tlines\tcrlf'];
  let written = 0;
  for (const r of rows) {
    const line = [r.mtime, r.loose, r.sha, r.size, r.body.split('\n').length, r.body.includes('\r\n')].join('\t');
    lines.push(line);
    if (r.mtime && written < 8) {
      fs.writeFileSync(path.join(dest, 'engine.' + r.sha + '.ts'), Buffer.from(r.body, 'utf8'));
      written++;
    }
  }
  lines.push('total candidates=' + rows.length + ' written=' + written);
  console.log(lines.join('\n'));
});
