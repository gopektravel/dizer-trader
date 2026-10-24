const fs = require('fs');

const code = fs.readFileSync('C:\\Users\\jesse\\OneDrive\\Documenten\\Paper Party\\engine_demini1.js', 'utf8');

// Second pass: improve formatting
let indent = 0;
let result = '';
let inString = false;
let stringChar = '';
let escaped = false;
let line = '';

function flushLine() {
    if (line.trim()) {
        result += '  '.repeat(indent) + line + '\n';
    }
    line = '';
}

for (let i = 0; i < code.length; i++) {
    const char = code[i];
    
    if (!inString) {
        if ((char === '"' || char === "'") && !escaped) {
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
    
    // Handle braces and semicolons for indentation
    if (!inString) {
        if (char === '{' && !escaped) {
            // Flush current line if it has content
            if (line.trim()) {
                result += '  '.repeat(indent) + line + ' {\n';
                line = '';
            } else {
                result += ' {\n';
            }
            indent++;
        } else if (char === '}' && !escaped) {
            if (line.trim()) {
                result += '  '.repeat(indent) + line + '\n';
                line = '';
            }
            indent = Math.max(0, indent - 1);
            result += '  '.repeat(indent) + '}';
        } else if (char === ';' && !escaped) {
            line += ';';
            // Check if next char starts a new statement
            const nextIdx = code.indexOf('\n', i);
            flushLine();
        } else {
            line += char;
        }
    } else {
        line += char;
    }
    
    if (char === '\\' && !escaped) {
        escaped = true;
    } else {
        escaped = false;
    }
}

if (line.trim()) {
    result += '  '.repeat(indent) + line + '\n';
}

fs.writeFileSync('C:\\Users\\jesse\\OneDrive\\Documenten\\Paper Party\\engine_demini2.js', result);
console.log('Step 2 done - indentation added');
console.log('Output length:', result.length);