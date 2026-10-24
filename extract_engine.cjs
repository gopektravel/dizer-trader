const fs = require('fs');
const code = fs.readFileSync('C:\\Users\\jesse\\OneDrive\\Documenten\\Paper Party\\dist\\assets\\index-y66VMfj1.js', 'utf8');

const startMarker = '$h=class';
const startIdx = code.indexOf(startMarker);
if (startIdx === -1) {
    console.log('ERROR: Class not found');
    process.exit(1);
}

const afterClass = code.substring(startIdx);
let braceCount = 0;
let inString = false;
let stringChar = '';
let escaped = false;
let endIdx = -1;

const braceIdx = afterClass.indexOf('{');
if (braceIdx === -1) {
    console.log('ERROR: No opening brace found');
    process.exit(1);
}

for (let i = 0; i < afterClass.length; i++) {
    const char = afterClass[i];
    
    if (!inString) {
        if (char === '{' && !escaped) {
            braceCount++;
        } else if (char === '}' && !escaped) {
            braceCount--;
            if (braceCount === 0) {
                endIdx = i + 1;
                break;
            }
        } else if ((char === '"' || char === "'") && !escaped) {
            inString = true;
            stringChar = char;
        }
    } else {
        if (char === stringChar && !escaped) {
            inString = false;
            stringChar = '';
        }
    }
    
    if (char === '\\' && !escaped) {
        escaped = true;
    } else {
        escaped = false;
    }
}

if (endIdx === -1) {
    console.log('ERROR: Could not find end of class');
    process.exit(1);
}

const classCode = afterClass.substring(0, endIdx);
console.log('Extracted class length:', classCode.length);
require('fs').writeFileSync('C:\\Users\\jesse\\OneDrive\\Documenten\\Paper Party\\engine_class_raw.js', classCode);
console.log('Written to engine_class_raw.js');
console.log('First 500 chars:', classCode.substring(0, 500));
console.log('Last 200 chars:', classCode.slice(-200));