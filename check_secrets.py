import subprocess
import re

path = r'C:\Users\jesse\OneDrive\Documenten\Paper Party\src-tauri\target\release\bundle\nsis\Dizer Trader_0.1.5_x64-setup.exe'

# Read as binary and extract printable strings
with open(path, 'rb') as f:
    data = f.read()

# Extract printable ASCII strings (length >= 4)
strings = []
current = []
for b in data:
    if 32 <= b <= 126:
        current.append(chr(b))
    else:
        if len(current) >= 4:
            strings.append(''.join(current))
        current = []
if len(current) >= 4:
    strings.append(''.join(current))

# Check for potential secrets
secret_patterns = [
    r'api[_-]?key\s*[=:]\s*[A-Za-z0-9_-]{20,}',
    r'secret\s*[=:]\s*[A-Za-z0-9_-]{20,}',
    r'token\s*[=:]\s*[A-Za-z0-9_-]{20,}',
    r'password\s*[=:]\s*[A-Za-z0-9_-]{20,}',
    r'credential\s*[=:]\s*[A-Za-z0-9_-]{20,}',
]

found = False
for s in strings:
    for pattern in secret_patterns:
        if re.search(pattern, s, re.IGNORECASE):
            print(f'POTENTIAL SECRET: {s[:200]}')
            found = True
            break
    if found:
        break

if not found:
    print('No obvious secrets found in installer strings')

# Also check for common API key patterns anywhere
for s in strings:
    if re.search(r'[A-Za-z0-9]{32,}', s):  # 32+ char alphanumeric (common for API keys)
        if 'API' in s.upper() or 'KEY' in s.upper() or 'SECRET' in s.upper():
            print(f'LONG ALPHANUMERIC: {s[:200]}')
            break