const fs = require('fs');

let content = fs.readFileSync('src/paper/engine.ts', 'utf8');

// Fix the formatEt function - the corrupted return statement
content = content.replace(
  /return \\\\-\\\\-\\\\ \\\\:\\\\;/g,
  'return `\${wall.year}-\${pad(wall.month)}-\${pad(wall.day)} \${pad(wall.hour)}:\${pad(wall.minute)}`;'
);

// Fix the pad function
content = content.replace(
  /function pad\(value: number\): string \{\s*return String\(value\)\.padStart\(2, '0'\);\s*\}/,
  "function pad(value: number): string {\n  return String(value).padStart(2, '0');\n}"
);

fs.writeFileSync('src/paper/engine.ts', content, 'utf8');
console.log('Fixed encoding issues');