/**
 * Paper Party — Dockview group header actions (Checkpoint A)
 *
 * A single always-visible MAXIMIZE / RESTORE control on every group header, so
 * "focus a chart temporarily, then put it back" is one click and needs no
 * right-click discovery. Maximizing is a pure layout operation inside the
 * Dockview container: it re-parents nothing in React above the dock, touches no
 * store, and therefore cannot affect subscriptions.
 *
 * State tracking subscribes to `containerApi.onDidMaximizedGroupChange`, so the
 * label is correct even when the maximize/restore action is triggered from the
 * tab context menu rather than from this button.
 */

import React, { useEffect, useState } from 'react';
import type { IDockviewHeaderActionsProps } from 'dockview-react';
import { Maximize2, Minimize2 } from 'lucide-react';

export const GroupHeaderActions: React.FC<IDockviewHeaderActionsProps> = ({ api, containerApi }) => {
  const [maximized, setMaximized] = useState(() => api.isMaximized());

  useEffect(() => {
    const update = (event: { group: { api?: unknown }; isMaximized: boolean }) => {
      // `isMaximized` is per-group; ignore other groups' transitions. The event
      // carries the GROUP PANEL, while `api` here is the group's API object.
      if (event.group?.api === api) setMaximized(event.isMaximized);
    };
    const disposable = containerApi.onDidMaximizedGroupChange(update);
    return () => disposable.dispose();
  }, [api, containerApi]);

  const toggle = () => {
    if (api.isMaximized()) {
      api.exitMaximized();
    } else {
      api.maximize();
    }
  };

  return (
    <button
      className={`dvp-header-action${maximized ? ' active' : ''}`}
      onClick={toggle}
      title={maximized ? 'RESTORE GROUP' : 'MAXIMIZE GROUP'}
      aria-label={maximized ? 'Restore group' : 'Maximize group'}
    >
      {maximized ? <Minimize2 size={11} /> : <Maximize2 size={11} />}
    </button>
  );
};
