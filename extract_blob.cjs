const { execFileSync } = require('child_process');
const fs = require('fs');
const gd = process.argv[2];
const shas = process.argv[3].split(',');
const dest = process.argv[4];
for (const sha of shas) {
  const buf = execFileSync('git', ['--git-dir', gd, 'cat-file', 'blob', sha], { maxBuffer: 512 * 1024 * 1024 });
  const out = require('path').join(dest, 'engine.' + sha + '.ts');
  fs.writeFileSync(out, buf);
  console.log(sha + '\t' + buf.length + '\t' + out);
}
