const fs = require('fs');
const p = 'src/paper/engine.ts';
let c = fs.readFileSync(p, 'utf8');

// `exportState` accepts an optional instant, so a caller can stamp the payload with the
// moment the snapshot was taken rather than the engine's clock.
const oldSig = `  exportState(): PersistedPaperState {
    return {
      version: PERSISTED_VERSION,
      savedAtMs: this.now(),`;
const newSig = `  exportState(atMs?: number): PersistedPaperState {
    return {
      version: PERSISTED_VERSION,
      savedAtMs: atMs ?? this.now(),`;
if (!c.includes(oldSig)) {
  console.error('EXPORT STATE SIG NOT FOUND');
  process.exit(1);
}
c = c.replace(oldSig, newSig);

fs.writeFileSync(p, c, 'utf8');
console.log('exportState now takes an optional instant');
