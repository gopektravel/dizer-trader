import { Terminal } from './components/Terminal';
import { TradingErrorBoundary } from './components/TradingErrorBoundary';
// CSS order matters: dockview's own stylesheet first, then terminal.css (the
// base palette), then polish.css (the pass-2 hierarchy layer, which overrides
// terminal.css by design), then our dockview chrome overrides last so they win.
import 'dockview-react/dist/styles/dockview.css';
import './styles/terminal.css';
import './styles/polish.css';
import './styles/dockview.css';

export function App() {
  // The boundary sits ABOVE the whole terminal so a render crash anywhere — chart, panel,
  // workspace or footer — is caught, paper state is flushed first, and the trader gets a
  // recovery screen instead of a white screen with an unprotected position behind it.
  return (
    <TradingErrorBoundary>
      <Terminal />
    </TradingErrorBoundary>
  );
}

export default App;