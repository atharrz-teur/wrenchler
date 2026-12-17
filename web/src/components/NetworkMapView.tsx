import { useState } from 'react';
import type { NetworkMapGraph } from '../../../shared/types';
import { Network2DView } from './Network2DView';
import { Network3DView } from './Network3DView';

interface NetworkMapViewProps {
  graph: NetworkMapGraph | null;
  theme: 'light' | 'dark';
  onOpenLogs: (containerId: string) => void;
  onInspect: (containerId: string) => void;
}

export function NetworkMapView({ graph, theme, onOpenLogs, onInspect }: NetworkMapViewProps) {
  const [viewMode, setViewMode] = useState<'2d' | '3d'>('2d');

  if (viewMode === '3d') {
    return (
      <Network3DView
        graph={graph}
        theme={theme}
        viewMode={viewMode}
        onSwitchMode={setViewMode}
        onOpenLogs={onOpenLogs}
        onInspect={onInspect}
      />
    );
  }

  return (
    <Network2DView
      graph={graph}
      viewMode={viewMode}
      onSwitchMode={setViewMode}
      onOpenLogs={onOpenLogs}
      onInspect={onInspect}
    />
  );
}
