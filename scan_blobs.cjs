// Read-only scanner: find git blobs in an OpenCode snapshot repo that look like the
// original src/paper/engine.ts (or any earlier engine version).
const { execFileSync, spawn } = require('child_process');

const gd = process.argv[2];
if (!gd) { console.error('usage: node scan_blobs.cjs <gitdir>'); process.exit(1); }

const check = execFileSync(
  'git',
  ['--git-dir', gd, 'cat-file', '--batch-all-objects', '--batch-check=%(objecttype) %(objectname) %(objectsize)'],
  { maxBuffer: 512 * 1024 * 1024 }
).toString();

const lines = check.split('\n').filter(Boolean);
let blobCount = 0;
const blobs = [];
for (const l of lines) {
  const parts = l.split(' ');
  if (parts[0] !== 'blob') continue;
  blobCount++;
  const size = parseInt(parts[2], 10);
  if (size >= 12000 && size <= 400000) blobs.push({ sha: parts[1], size });
}
console.error(`total blobs=${blobCount} scanning=${blobs.length}`);

const p = spawn('git', ['--git-dir', gd, 'cat-file', '--batch']);
const chunks = [];
p.stdout.on('data', (d) => chunks.push(d));
p.stdout.on('end', () => {
  const buf = Buffer.concat(chunks);
  const hits = [];
  let pos = 0;
  while (pos < buf.length) {
    const nl = buf.indexOf(0x0a, pos);
    if (nl === -1) break;
    const header = buf.toString('utf8', pos, nl);
    const hp = header.split(' ');
    if (hp.length < 3) break;
    const sha = hp[0];
    const type = hp[1];
    const size = parseInt(hp[2], 10);
    const start = nl + 1;
    const body = buf.toString('utf8', start, start + size);
    pos = start + size + 1; // skip trailing newline
    if (type !== 'blob') continue;
    const hasClass = body.includes('PaperExecutionEngine');
    const hasVwap = body.includes('evaluateVwapAdd');
    const hasFlatten = body.includes('flattenSymbolInternal');
    const hasHammerConst = body.includes('MAX_HAMMER_FAILED_ATTEMPTS_PER_LEVEL');
    if (hasClass && (hasVwap || hasFlatten)) {
      hits.push({ sha, size, hasClass, hasVwap, hasFlatten, hasHammerConst });
    }
  }
  hits.sort((a, b) => b.size - a.size);
  console.log('--- HITS ---');
  for (const h of hits) console.log(JSON.stringify(h));
  console.log(`total hits: ${hits.length}`);
});
p.stdin.write(blobs.map((b) => b.sha + '\n').join(''));
p.stdin.end();
