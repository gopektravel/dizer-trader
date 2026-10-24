with open(r'C:\Users\jesse\OneDrive\Documenten\Paper Party\src\paper\engine.ts', 'r', encoding='utf-8', errors='ignore') as f:
    lines = f.read().split('\n')
results = []
for i, line in enumerate(lines):
    if (('function ' in line or 'const ' in line or 'method' in line) and len(line) < 200):
        lower = line.lower()
        if any(k in lower for k in ['size', 'entry', 'risk', 'sizing', 'position', 'quantity', 'calculate', 'lot', 'base', 'equity']):
            stripped = line.strip()
            if 'updatePaperStop' not in stripped and len(stripped) < 180 and not stripped.startswith('//'):
                results.append(f"{i+1}: {stripped}")
                if len(results) >= 40:
                    break
for r in results:
    print(r)
