import React from 'react';
import { createRoot } from 'react-dom/client';
import { ScenarioLabPanel } from '../src/components/panels/ScenarioLabPanel';
import '../src/styles/terminal.css';
import '../src/styles/polish.css';

const root = createRoot(document.getElementById('root')!);
root.render(<ScenarioLabPanel />);