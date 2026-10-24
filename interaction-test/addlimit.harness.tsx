import React from 'react';
import { createRoot } from 'react-dom/client';
import { AddLimitLabPanel } from '../src/components/panels/AddLimitLabPanel';
import '../src/styles/terminal.css';
import '../src/styles/polish.css';

const root = createRoot(document.getElementById('root')!);
root.render(<AddLimitLabPanel />);
