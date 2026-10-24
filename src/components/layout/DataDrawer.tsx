/**
 * Paper Party — DATA Drawer (Checkpoint E)
 *
 * A compact, dismissible drawer that hosts the EXISTING `DataSourcePanel` control
 * surface. It is pure presentation: it adds no routing state, no provider logic and
 * no capability behavior. Every control it renders is the same one that was mounted
 * inline before — manual pins stay authoritative, AUTO stays AUTO, and unsupported
 * capability/provider combinations remain unsupported.
 *
 * Closed => the terminal keeps its compact ticker bar only.
 * Open   => the provider matrix + capability routes are revealed for diagnosis
 *           (selected provider, effective supplier, LIVE/STALE/ERROR/UNAVAILABLE and
 *           freshness/age where already available).
 */

import React, { useEffect } from 'react';
import { X } from 'lucide-react';
import { DataSourcePanel } from '../panels/DataSourcePanel';
import type { DataSourceControls } from '../../hooks/useDataSourceStatus';

interface DataDrawerProps extends DataSourceControls {
  open: boolean;
  onClose: () => void;
}

export const DataDrawer: React.FC<DataDrawerProps> = ({ open, onClose, ...controls }) => {
  // Escape closes the drawer (a pure UI affordance; no data effect).
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open || !controls.data) return null;

  return (
    <div className="data-drawer" role="dialog" aria-label="Data sources and provider health">
      <div className="data-drawer-head">
        <span className="data-drawer-title">DATA · PROVIDERS &amp; ROUTES</span>
        <button
          type="button"
          className="data-drawer-close"
          onClick={onClose}
          title="Close (Esc)"
          aria-label="Close data drawer"
        >
          <X size={12} />
          CLOSE
        </button>
      </div>
      <div className="data-drawer-body">
        <DataSourcePanel {...controls} data={controls.data} />
      </div>
    </div>
  );
};
