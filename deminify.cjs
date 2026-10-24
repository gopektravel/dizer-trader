const fs = require('fs');

const minified = fs.readFileSync('C:\\Users\\jesse\\OneDrive\\Documenten\\Paper Party\\extracted_engine.js', 'utf8');

let inString = false;
let stringChar = '';
let escaped = false;
let result = '';

for (let i = 0; i < minified.length; i++) {
    const char = minified[i];
    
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
    
    result += char;
    
    if (!inString && char === ';' && i + 1 < minified.length) {
        const nextChar = minified[i + 1];
        if (nextChar !== ' ' && nextChar !== '\n' && nextChar !== '\r' && nextChar !== '\t') {
            result += '\n';
        }
    }
    
    if (!inString && char === '{' && !escaped) {
        result += '\n';
    }
    
    if (!inString && char === '}' && !escaped) {
        if (i + 1 < minified.length) {
            const nextChar = minified[i + 1];
            if (nextChar !== ';' && nextChar !== ',' && nextChar !== ' ') {
                result = result.slice(0, -1) + '\n' + '}';
            }
        }
    }
}

fs.writeFileSync('C:\\Users\\jesse\\OneDrive\\Documenten\\Paper Party\\engine_demini1.js', result);
console.log('Step 1 done - basic line breaks added');
console.log('Output length:', result.length);