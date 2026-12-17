import { AnimatePresence, motion } from 'framer-motion';
import {
  Activity,
  Box,
  Compass,
  Eye,
  EyeOff,
  Maximize2,
  Network,
  ScrollText,
  SlidersHorizontal,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  ContainerSummary,
  DockerNetworkInfo,
  NetworkMapGraph,
} from '../../../shared/types';
import { formatBps, formatBytes } from '../api/client';

interface Network2DViewProps {
  graph: NetworkMapGraph | null;
  viewMode: '2d' | '3d';
  onSwitchMode: (mode: '2d' | '3d') => void;
  onOpenLogs: (containerId: string) => void;
  onInspect: (containerId: string) => void;
}

const PALETTE = ['#9de7e2', '#d7a9ec', '#c3ee79', '#ecbeea', '#f9f378'];

type SelectedEntity =
  | { kind: 'network'; network: DockerNetworkInfo }
  | { kind: 'container'; container: ContainerSummary }
  | null;

interface LayoutNode {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface StackBox {
  stackName: string;
  x: number;
  y: number;
  w: number;
  h: number;
  count: number;
}

export function Network2DView({
  graph,
  viewMode,
  onSwitchMode,
  onOpenLogs,
  onInspect,
}: Network2DViewProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [selectedNetworkFilter, setSelectedNetworkFilter] = useState<string>('all');
  const [showEmptyNets, setShowEmptyNets] = useState(false);
  const [showPeerLabels, setShowPeerLabels] = useState(false);
  const [selected, setSelected] = useState<SelectedEntity>(null);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [pan, setPan] = useState({ x: 24, y: 18 });
  const [zoom, setZoom] = useState(0.85);
  const draggingRef = useRef({
    active: false,
    startX: 0,
    startY: 0,
    origX: 0,
    origY: 0,
  });

  const filteredGraph = useMemo(() => {
    if (!graph) return null;
    if (selectedNetworkFilter === 'all') {
      const visibleNets = showEmptyNets
        ? graph.networks
        : graph.networks.filter((n) => graph.edges.some((e) => e.networkId === n.id));
      return { ...graph, networks: visibleNets.length > 0 ? visibleNets : graph.networks };
    }
    const networks = graph.networks.filter((n) => n.id === selectedNetworkFilter);
    const edges = graph.edges.filter((e) => e.networkId === selectedNetworkFilter);
    const allowedIds = new Set(edges.map((e) => e.target));
    const containers = graph.containers.filter((c) => allowedIds.has(c.id));
    const peerLinks = (graph.peerLinks ?? []).filter(
      (p) => allowedIds.has(p.sourceId) && allowedIds.has(p.targetId)
    );
    return { ...graph, networks, edges, containers, peerLinks };
  }, [graph, selectedNetworkFilter, showEmptyNets]);

  // Clean layered layout:
  // 1) Network Bus Bars across the top
  // 2) Bound Compose Stacks (ordered by peer connectivity, spaced with clear routing corridors)
  // 3) Standalone containers in a balanced grid, putting peer-referenced targets (e.g. waha) on the top row
  const layout = useMemo(() => {
    const netPos = new Map<string, LayoutNode>();
    const contPos = new Map<string, LayoutNode>();
    const stackBoxes: StackBox[] = [];
    if (!filteredGraph) {
      return { netPos, contPos, stackBoxes, width: 1120, height: 740 };
    }

    const peerLinks = filteredGraph.peerLinks ?? [];
    const peerDegree = new Map<string, number>();
    for (const p of peerLinks) {
      peerDegree.set(p.sourceId, (peerDegree.get(p.sourceId) ?? 0) + 1);
      peerDegree.set(p.targetId, (peerDegree.get(p.targetId) ?? 0) + 1);
    }

    // Group containers into multi-container stacks vs standalone
    const groups = new Map<string, ContainerSummary[]>();
    for (const c of filteredGraph.containers) {
      const key = c.stack ? `stack:${c.stack}` : `solo:${c.id}`;
      const list = groups.get(key) ?? [];
      list.push(c);
      groups.set(key, list);
    }

    const multiStacks: Array<[string, ContainerSummary[]]> = [];
    const singles: ContainerSummary[] = [];
    for (const [, members] of groups.entries()) {
      if (members.length > 1 && members[0].stack) {
        // Put anchor (loadbalancer / web / highest degree) first
        const sortedMembers = [...members].sort(
          (a, b) => (peerDegree.get(b.id) ?? 0) - (peerDegree.get(a.id) ?? 0)
        );
        multiStacks.push([members[0].stack, sortedMembers]);
      } else {
        singles.push(...members);
      }
    }

    // Prioritize peer-connected standalone nodes (e.g., waha) at the top of standalone grid
    singles.sort((a, b) => (peerDegree.get(b.id) ?? 0) - (peerDegree.get(a.id) ?? 0));

    const nodeW = 216;
    const nodeH = 66;
    const innerGapX = 22;
    const innerGapY = 20;
    const clusterPadX = 20;
    const clusterPadBottom = 20;
    const clusterHeaderH = 44;

    const stackStartY = 206;
    const stackGapX = 36;
    const stackGapY = 48;
    const canvasInnerW = 1040;

    // Place bound stack clusters in clean side-by-side rows when they fit, or stacked cleanly with corridors
    let curX = 48;
    let curY = stackStartY;
    let maxRowH = 0;

    for (const [stackName, members] of multiStacks) {
      const cols = members.length <= 3 ? members.length : 3;
      const rowsCount = Math.ceil(members.length / cols);
      const boxW = clusterPadX * 2 + cols * nodeW + (cols - 1) * innerGapX;
      const boxH =
        clusterHeaderH + clusterPadBottom + rowsCount * nodeH + (rowsCount - 1) * innerGapY;

      if (curX > 48 && curX + boxW > 48 + canvasInnerW) {
        curX = 48;
        curY += maxRowH + stackGapY;
        maxRowH = 0;
      }

      stackBoxes.push({
        stackName,
        x: curX,
        y: curY,
        w: boxW,
        h: boxH,
        count: members.length,
      });

      members.forEach((c, idx) => {
        const col = idx % cols;
        const row = Math.floor(idx / cols);
        contPos.set(c.id, {
          x: curX + clusterPadX + col * (nodeW + innerGapX),
          y: curY + clusterHeaderH + row * (nodeH + innerGapY),
          w: nodeW,
          h: nodeH,
        });
      });

      curX += boxW + stackGapX;
      maxRowH = Math.max(maxRowH, boxH);
    }

    const singleStartY = multiStacks.length > 0 ? curY + maxRowH + 54 : stackStartY;
    const singleCols = 4;
    const singleGapX = 28;
    const singleGapY = 26;

    singles.forEach((c, idx) => {
      const col = idx % singleCols;
      const row = Math.floor(idx / singleCols);
      contPos.set(c.id, {
        x: 48 + col * (nodeW + singleGapX),
        y: singleStartY + row * (nodeH + singleGapY),
        w: nodeW,
        h: nodeH,
      });
    });

    // Compute total width from placed nodes so Network Bus Bars span cleanly above
    let maxRight = 1040;
    for (const box of stackBoxes) maxRight = Math.max(maxRight, box.x + box.w);
    for (const pos of contPos.values()) maxRight = Math.max(maxRight, pos.x + pos.w);
    const totalW = maxRight + 48;

    // Network Bus Bars at top
    const nets = filteredGraph.networks;
    const netGap = 16;
    const usableNetW = totalW - 96;
    const busW =
      nets.length === 1
        ? usableNetW
        : Math.max(240, (usableNetW - (nets.length - 1) * netGap) / nets.length);

    nets.forEach((n, idx) => {
      netPos.set(n.id, {
        x: 48 + idx * (busW + netGap),
        y: 112,
        w: busW,
        h: 54,
      });
    });

    const singleRows = Math.ceil(singles.length / singleCols);
    const totalH = singleStartY + Math.max(1, singleRows) * (nodeH + singleGapY) + 72;

    return { netPos, contPos, stackBoxes, width: totalW, height: totalH };
  }, [filteredGraph]);

  const fitToViewport = useCallback(() => {
    const el = containerRef.current;
    if (!el) return;
    const vw = el.clientWidth || 1000;
    const vh = el.clientHeight || 700;
    const padX = 28;
    const padTop = 96;
    const padBottom = 52;
    const scaleX = (vw - padX * 2) / Math.max(1, layout.width);
    const scaleY = (vh - padTop - padBottom) / Math.max(1, layout.height);
    const nextZoom = Math.max(0.42, Math.min(1.02, Number(Math.min(scaleX, scaleY).toFixed(2))));
    const offsetX = Math.max(14, (vw - layout.width * nextZoom) / 2);
    setZoom(nextZoom);
    setPan({ x: offsetX, y: 14 });
  }, [layout.width, layout.height]);

  useEffect(() => {
    fitToViewport();
  }, [fitToViewport]);

  const totalTraffic = useMemo(
    () => (filteredGraph?.edges ?? []).reduce((sum, e) => sum + e.trafficBps, 0),
    [filteredGraph]
  );

  const focusedIds = useMemo(() => {
    const active =
      hoveredId ??
      (selected?.kind === 'container'
        ? selected.container.id
        : selected?.kind === 'network'
          ? selected.network.id
          : null);
    if (!active || !filteredGraph) return null;
    const set = new Set<string>([active]);
    for (const e of filteredGraph.edges) {
      if (e.networkId === active || e.target === active) {
        set.add(e.networkId);
        set.add(e.target);
      }
    }
    for (const p of filteredGraph.peerLinks ?? []) {
      if (p.sourceId === active || p.targetId === active) {
        set.add(p.sourceId);
        set.add(p.targetId);
      }
    }
    return set;
  }, [hoveredId, selected, filteredGraph]);

  const containerStackMap = useMemo(() => {
    const m = new Map<string, string | undefined>();
    for (const c of filteredGraph?.containers ?? []) {
      m.set(c.id, c.stack);
    }
    return m;
  }, [filteredGraph]);

  const hiddenEmptyCount = useMemo(() => {
    if (!graph) return 0;
    return graph.networks.filter((n) => !graph.edges.some((e) => e.networkId === n.id)).length;
  }, [graph]);

  return (
    <div
      ref={containerRef}
      className="liquid-glass"
      style={{
        position: 'relative',
        height: '100%',
        borderRadius: 24,
        overflow: 'hidden',
        userSelect: 'none',
      }}
      onWheel={(e) => {
        e.preventDefault();
        const delta = e.deltaY < 0 ? 0.08 : -0.08;
        setZoom((z) => Math.max(0.38, Math.min(1.85, Number((z + delta).toFixed(2)))));
      }}
      onPointerDown={(e) => {
        if ((e.target as HTMLElement).closest('button')) return;
        draggingRef.current = {
          active: true,
          startX: e.clientX,
          startY: e.clientY,
          origX: pan.x,
          origY: pan.y,
        };
      }}
      onPointerMove={(e) => {
        if (!draggingRef.current.active) return;
        setPan({
          x: draggingRef.current.origX + (e.clientX - draggingRef.current.startX),
          y: draggingRef.current.origY + (e.clientY - draggingRef.current.startY),
        });
      }}
      onPointerUp={() => {
        draggingRef.current.active = false;
      }}
      onPointerLeave={() => {
        draggingRef.current.active = false;
      }}
    >
      {/* Subtle 2D Blueprint Grid */}
      <div
        aria-hidden="true"
        style={{
          position: 'absolute',
          inset: 0,
          backgroundImage: 'radial-gradient(rgba(145, 125, 180, 0.24) 1px, transparent 1px)',
          backgroundSize: '24px 24px',
          pointerEvents: 'none',
        }}
      />

      {/* Interactive Pan/Zoom Canvas */}
      <div
        style={{
          position: 'absolute',
          inset: 0,
          transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
          transformOrigin: '0 0',
          cursor: draggingRef.current.active ? 'grabbing' : 'grab',
        }}
      >
        {/* SVG Orthogonal Bus & Peer Routing Layer */}
        <svg
          width={layout.width}
          height={layout.height}
          style={{ position: 'absolute', top: 0, left: 0, overflow: 'visible', pointerEvents: 'none' }}
        >
          {/* Network Bus -> Stack/Standalone orthogonal rail drops */}
          {(filteredGraph?.edges ?? []).map((edge, idx) => {
            const bus = layout.netPos.get(edge.networkId);
            const dst = layout.contPos.get(edge.target);
            if (!bus || !dst) return null;

            const dstX = dst.x + dst.w / 2;
            const busBottom = bus.y + bus.h;
            // Drop cleanly from directly above the target along the bus span (clamped to bus width)
            const busAnchorX = Math.max(bus.x + 24, Math.min(bus.x + bus.w - 24, dstX));
            const railY = busBottom + 18 + (idx % 3) * 4;
            const d = `M ${busAnchorX} ${busBottom} L ${busAnchorX} ${railY} L ${dstX} ${railY} L ${dstX} ${dst.y}`;

            const netIdx = (filteredGraph?.networks ?? []).findIndex((n) => n.id === edge.networkId);
            const color = PALETTE[(netIdx >= 0 ? netIdx : idx) % PALETTE.length];
            const isFocus = focusedIds && focusedIds.has(edge.networkId) && focusedIds.has(edge.target);
            const dimmed = Boolean(focusedIds && !isFocus);

            return (
              <path
                key={edge.id}
                d={d}
                fill="none"
                stroke={color}
                strokeWidth={isFocus ? 2.6 : 1.5}
                strokeOpacity={dimmed ? 0.1 : isFocus ? 0.92 : edge.active ? 0.34 : 0.15}
                strokeLinejoin="round"
              />
            );
          })}

          {/* Bound Peer Links (Intra-Stack + Cross-Stack Service References) */}
          {(filteredGraph?.peerLinks ?? []).map((peer, idx) => {
            const src = layout.contPos.get(peer.sourceId);
            const dst = layout.contPos.get(peer.targetId);
            if (!src || !dst) return null;

            const sameStack =
              Boolean(containerStackMap.get(peer.sourceId)) &&
              containerStackMap.get(peer.sourceId) === containerStackMap.get(peer.targetId);

            const x1 = src.x + src.w / 2;
            const y1 = src.y + src.h;
            const x2 = dst.x + dst.w / 2;
            const y2 = dst.y + dst.h;

            let d: string;
            let labelX: number;
            let labelY: number;

            if (sameStack && Math.abs(src.y - dst.y) < 12) {
              // Sibling cards side-by-side: crisp under-arc within stack padding
              const arcDrop = 16 + (idx % 2) * 8;
              const cx = (x1 + x2) / 2;
              const cy = Math.max(y1, y2) + arcDrop;
              d = `M ${x1} ${y1} Q ${cx} ${cy} ${x2} ${y2}`;
              labelX = cx;
              labelY = cy - 4;
            } else {
              // Cross-stack or vertical link: route gracefully between bottom of source and top of target
              const startY = src.y < dst.y ? src.y + src.h : src.y;
              const endY = src.y < dst.y ? dst.y : dst.y + dst.h;
              const midY = (startY + endY) / 2;
              const laneShift = ((idx % 3) - 1) * 26;
              d = `M ${x1} ${startY} C ${x1 + laneShift} ${midY}, ${x2 - laneShift} ${midY}, ${x2} ${endY}`;
              labelX = (x1 + x2) / 2;
              labelY = midY;
            }

            const color = peer.kind === 'env_ref' ? '#ecbeea' : '#f9f378';
            const isFocus =
              focusedIds && focusedIds.has(peer.sourceId) && focusedIds.has(peer.targetId);
            const dimmed = Boolean(focusedIds && !isFocus);

            return (
              <g key={peer.id} opacity={dimmed ? 0.14 : isFocus ? 1 : 0.86}>
                <path
                  d={d}
                  fill="none"
                  stroke={color}
                  strokeWidth={isFocus ? 3.2 : 2.3}
                  strokeDasharray={peer.kind === 'env_ref' ? '6 4' : undefined}
                />
                {peer.active && !dimmed && (
                  <circle r={isFocus ? 4.5 : 3.5} fill={color}>
                    <animateMotion dur="2.5s" repeatCount="indefinite" path={d} />
                  </circle>
                )}
                {(showPeerLabels || isFocus) && (
                  <g transform={`translate(${labelX}, ${labelY})`}>
                    <rect
                      x={-48}
                      y={-10}
                      width={96}
                      height={18}
                      rx={9}
                      fill="rgba(22, 18, 38, 0.82)"
                      stroke={color}
                      strokeWidth={1}
                    />
                    <text
                      textAnchor="middle"
                      dominantBaseline="central"
                      fill="#f8f6ff"
                      fontSize={9.5}
                      fontFamily="JetBrains Mono, monospace"
                    >
                      {peer.label.slice(0, 14)}
                    </text>
                  </g>
                )}
              </g>
            );
          })}
        </svg>

        {/* Bound Stack Cluster Boundaries */}
        {layout.stackBoxes.map((box) => (
          <div
            key={box.stackName}
            className="liquid-glass-subtle"
            style={{
              position: 'absolute',
              left: box.x,
              top: box.y,
              width: box.w,
              height: box.h,
              borderRadius: 20,
              border: '1.5px dashed rgba(249, 243, 120, 0.78)',
              pointerEvents: 'none',
            }}
          >
            <div
              className="mono"
              style={{
                padding: '10px 16px',
                fontSize: 11.2,
                fontWeight: 750,
                color: 'var(--ink-secondary)',
                display: 'flex',
                justifyContent: 'space-between',
              }}
            >
              <span>stack: {box.stackName}</span>
              <span>{box.count} bound services</span>
            </div>
          </div>
        ))}

        {/* Docker Network Bus Bars */}
        {(filteredGraph?.networks ?? []).map((net, i) => {
          const pos = layout.netPos.get(net.id);
          if (!pos) return null;
          const color = PALETTE[i % PALETTE.length];
          const dimmed = focusedIds && !focusedIds.has(net.id);
          const isSelected = selected?.kind === 'network' && selected.network.id === net.id;
          const attachedCount = (filteredGraph?.edges ?? []).filter((e) => e.networkId === net.id).length;

          return (
            <button
              key={net.id}
              type="button"
              onMouseEnter={() => setHoveredId(net.id)}
              onMouseLeave={() => setHoveredId(null)}
              onClick={() => setSelected({ kind: 'network', network: net })}
              className="liquid-glass-elevated"
              style={{
                position: 'absolute',
                left: pos.x,
                top: pos.y,
                width: pos.w,
                height: pos.h,
                borderRadius: 16,
                padding: '8px 16px',
                borderColor: isSelected ? color : undefined,
                opacity: dimmed ? 0.35 : 1,
                cursor: 'pointer',
                textAlign: 'left',
                color: 'var(--ink-primary)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 12,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
                <span
                  style={{
                    width: 12,
                    height: 12,
                    borderRadius: '50%',
                    background: color,
                    flexShrink: 0,
                    boxShadow: `0 0 12px ${color}`,
                  }}
                />
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontWeight: 800, fontSize: 13.5, whiteSpace: 'nowrap' }}>
                    {net.name}
                  </div>
                  <div className="mono" style={{ fontSize: 10.8, color: 'var(--ink-muted)' }}>
                    {net.driver} · {net.subnet} · gw {net.gateway}
                  </div>
                </div>
              </div>
              <span
                className="mono"
                style={{
                  fontSize: 11,
                  fontWeight: 700,
                  padding: '3px 9px',
                  borderRadius: 999,
                  background: 'var(--code-bg)',
                  flexShrink: 0,
                }}
              >
                {attachedCount} nodes
              </span>
            </button>
          );
        })}

        {/* Container Cards */}
        {(filteredGraph?.containers ?? []).map((c) => {
          const pos = layout.contPos.get(c.id);
          if (!pos) return null;
          const isRunning = c.state === 'running';
          const isMultiNet = c.networks.length > 1;
          const isBoundPeer = (filteredGraph?.peerLinks ?? []).some(
            (p) => p.sourceId === c.id || p.targetId === c.id
          );
          const dimmed = focusedIds && !focusedIds.has(c.id);
          const isSelected = selected?.kind === 'container' && selected.container.id === c.id;
          const edge = filteredGraph?.edges.find((e) => e.target === c.id);
          const accent = !isRunning
            ? '#9890ad'
            : isMultiNet
              ? '#ecbeea'
              : isBoundPeer
                ? '#f9f378'
                : '#c3ee79';

          return (
            <button
              key={c.id}
              type="button"
              onMouseEnter={() => setHoveredId(c.id)}
              onMouseLeave={() => setHoveredId(null)}
              onClick={() => setSelected({ kind: 'container', container: c })}
              className="liquid-glass-elevated specular-card"
              style={{
                position: 'absolute',
                left: pos.x,
                top: pos.y,
                width: pos.w,
                height: pos.h,
                borderRadius: 15,
                padding: '9px 12px',
                borderColor: isSelected ? accent : undefined,
                opacity: dimmed ? 0.28 : 1,
                cursor: 'pointer',
                textAlign: 'left',
                color: 'var(--ink-primary)',
                display: 'flex',
                flexDirection: 'column',
                justifyContent: 'space-between',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
                <span
                  style={{
                    width: 8,
                    height: 8,
                    borderRadius: '50%',
                    background: accent,
                    flexShrink: 0,
                  }}
                />
                <span
                  style={{
                    fontWeight: 750,
                    fontSize: 12.5,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {c.name}
                </span>
              </div>
              <div
                className="mono"
                style={{
                  fontSize: 10.5,
                  color: 'var(--ink-muted)',
                  display: 'flex',
                  justifyContent: 'space-between',
                  gap: 6,
                }}
              >
                <span>{edge?.ipAddress || c.state}</span>
                <span>{c.stats.cpuPercent.toFixed(1)}% CPU</span>
              </div>
            </button>
          );
        })}
      </div>

      {/* Top Glass Controls Bar */}
      <div
        style={{
          position: 'absolute',
          top: 12,
          left: 12,
          right: 12,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          flexWrap: 'wrap',
          pointerEvents: 'none',
        }}
      >
        <div
          className="liquid-glass-elevated"
          style={{
            borderRadius: 15,
            padding: '6px 9px',
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            flexWrap: 'wrap',
            pointerEvents: 'auto',
          }}
        >
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, fontWeight: 750, padding: '0 4px' }}>
            <Compass size={14} /> Network Map
          </span>

          <div
            style={{
              display: 'inline-flex',
              padding: 2,
              borderRadius: 10,
              background: 'var(--glass-bg-subtle)',
              border: '1px solid var(--glass-border)',
            }}
          >
            {(['2d', '3d'] as const).map((m) => (
              <button
                key={m}
                type="button"
                onClick={() => onSwitchMode(m)}
                className={`glass-btn ${viewMode === m ? 'active' : ''}`}
                style={{
                  padding: '3px 9px',
                  fontSize: 11,
                  borderRadius: 8,
                  borderColor: viewMode === m ? undefined : 'transparent',
                  background: viewMode === m ? undefined : 'transparent',
                  boxShadow: viewMode === m ? undefined : 'none',
                  textTransform: 'uppercase',
                }}
              >
                {m}
              </button>
            ))}
          </div>

          <button
            type="button"
            className={`glass-btn ${selectedNetworkFilter === 'all' ? 'active' : ''}`}
            style={{ padding: '4px 10px', fontSize: 11.2, borderRadius: 999 }}
            onClick={() => setSelectedNetworkFilter('all')}
          >
            Active Nets ({filteredGraph?.networks.length ?? 0})
          </button>

          {(filteredGraph?.networks ?? []).map((n, i) => (
            <button
              key={n.id}
              type="button"
              className={`glass-btn ${selectedNetworkFilter === n.id ? 'active' : ''}`}
              style={{ padding: '4px 10px', fontSize: 11.2, borderRadius: 999 }}
              onClick={() => setSelectedNetworkFilter(n.id)}
            >
              <span style={{ width: 7, height: 7, borderRadius: '50%', background: PALETTE[i % PALETTE.length] }} />
              {n.name}
            </button>
          ))}

          {hiddenEmptyCount > 0 && selectedNetworkFilter === 'all' && (
            <button
              type="button"
              className={`glass-btn ${showEmptyNets ? 'active' : ''}`}
              style={{ padding: '4px 9px', fontSize: 11, borderRadius: 999 }}
              onClick={() => setShowEmptyNets((v) => !v)}
              title="Show or hide Docker networks with 0 attached containers"
            >
              {showEmptyNets ? <Eye size={11} /> : <EyeOff size={11} />}
              +{hiddenEmptyCount} empty
            </button>
          )}
        </div>

        <div
          className="liquid-glass-elevated"
          style={{
            borderRadius: 15,
            padding: '5px 9px',
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            pointerEvents: 'auto',
          }}
        >
          <span className="mono" style={{ fontSize: 11, color: 'var(--ink-secondary)', paddingRight: 4 }}>
            {filteredGraph?.edges.length ?? 0} bridges · {filteredGraph?.peerLinks?.length ?? 0} peer links ·{' '}
            {formatBps(totalTraffic)}
          </span>
          <button
            type="button"
            className={`glass-btn ${showPeerLabels ? 'active' : ''}`}
            style={{ padding: '4px 8px', fontSize: 11 }}
            onClick={() => setShowPeerLabels((v) => !v)}
            title="Show all peer binding labels"
          >
            Labels
          </button>
          <button
            type="button"
            className="glass-btn"
            style={{ padding: 5 }}
            onClick={() => setZoom((z) => Math.min(1.85, z + 0.12))}
            title="Zoom in"
          >
            <ZoomIn size={13} />
          </button>
          <button
            type="button"
            className="glass-btn"
            style={{ padding: 5 }}
            onClick={() => setZoom((z) => Math.max(0.38, z - 0.12))}
            title="Zoom out"
          >
            <ZoomOut size={13} />
          </button>
          <button
            type="button"
            className="glass-btn"
            style={{ padding: '4px 9px', fontSize: 11.2 }}
            onClick={fitToViewport}
            title="Auto-fit topology to viewport"
          >
            <Maximize2 size={12} /> Fit
          </button>
        </div>
      </div>

      {/* Bottom Legend */}
      <div
        className="liquid-glass-elevated"
        style={{
          position: 'absolute',
          left: 12,
          bottom: 12,
          borderRadius: 13,
          padding: '7px 12px',
          display: 'flex',
          alignItems: 'center',
          gap: 14,
          fontSize: 11.2,
          color: 'var(--ink-secondary)',
          flexWrap: 'wrap',
        }}
      >
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <Network size={13} /> Top Bus = Docker Network
        </span>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <Box size={13} /> Dashed Cluster = Bound Compose Stack
        </span>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <Activity size={13} /> Yellow/Pink Arcs = Bound Dependencies &amp; Env Refs (hover card to highlight)
        </span>
      </div>

      {/* Selected Node Floating Card */}
      <AnimatePresence>
        {selected && (
          <motion.div
            initial={{ opacity: 0, x: 24, scale: 0.96 }}
            animate={{ opacity: 1, x: 0, scale: 1 }}
            exit={{ opacity: 0, x: 24, scale: 0.96 }}
            transition={{ type: 'spring', stiffness: 320, damping: 30 }}
            className="liquid-glass-elevated"
            style={{
              position: 'absolute',
              right: 12,
              bottom: 12,
              width: 340,
              maxWidth: 'calc(100% - 24px)',
              borderRadius: 20,
              padding: 15,
              zIndex: 12,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 8 }}>
              <div>
                <div style={{ fontSize: 10.5, fontWeight: 750, color: 'var(--ink-muted)', textTransform: 'uppercase' }}>
                  {selected.kind === 'network' ? 'Docker Network' : 'Container Node'}
                </div>
                <div style={{ fontSize: 16, fontWeight: 800, marginTop: 2 }}>
                  {selected.kind === 'network' ? selected.network.name : selected.container.name}
                </div>
              </div>
              <button type="button" className="glass-btn" style={{ padding: 5 }} onClick={() => setSelected(null)}>
                <X size={14} />
              </button>
            </div>

            {selected.kind === 'network' ? (
              <div style={{ marginTop: 10, display: 'flex', flexDirection: 'column', gap: 8 }}>
                <div className="mono" style={{ fontSize: 11.5, display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
                  <div className="liquid-glass-subtle" style={{ padding: 8, borderRadius: 10 }}>
                    <div style={{ color: 'var(--ink-muted)', fontSize: 10 }}>DRIVER</div>
                    <strong>{selected.network.driver}</strong>
                  </div>
                  <div className="liquid-glass-subtle" style={{ padding: 8, borderRadius: 10 }}>
                    <div style={{ color: 'var(--ink-muted)', fontSize: 10 }}>SUBNET</div>
                    <strong>{selected.network.subnet}</strong>
                  </div>
                </div>
                <div style={{ fontSize: 11.5, fontWeight: 700 }}>
                  Attached Containers ({graph?.edges.filter((e) => e.networkId === selected.network.id).length ?? 0})
                </div>
                <div style={{ maxHeight: 150, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 4 }}>
                  {(graph?.edges ?? [])
                    .filter((e) => e.networkId === selected.network.id)
                    .map((edge) => {
                      const cont = graph?.containers.find((c) => c.id === edge.target);
                      return (
                        <button
                          key={edge.id}
                          type="button"
                          onClick={() => cont && setSelected({ kind: 'container', container: cont })}
                          className="glass-btn mono"
                          style={{ justifyContent: 'space-between', padding: '6px 9px', fontSize: 11 }}
                        >
                          <span>{cont?.name ?? edge.target}</span>
                          <span style={{ color: 'var(--ink-muted)' }}>{edge.ipAddress}</span>
                        </button>
                      );
                    })}
                </div>
              </div>
            ) : (
              <div style={{ marginTop: 10, display: 'flex', flexDirection: 'column', gap: 9 }}>
                <div className="mono" style={{ fontSize: 11, color: 'var(--ink-muted)' }}>
                  {selected.container.image}
                </div>
                <div className="mono" style={{ fontSize: 11.5, display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 6 }}>
                  <div className="liquid-glass-subtle" style={{ padding: 7, borderRadius: 10 }}>
                    <div style={{ color: 'var(--ink-muted)', fontSize: 10 }}>CPU</div>
                    <strong>{selected.container.stats.cpuPercent.toFixed(1)}%</strong>
                  </div>
                  <div className="liquid-glass-subtle" style={{ padding: 7, borderRadius: 10 }}>
                    <div style={{ color: 'var(--ink-muted)', fontSize: 10 }}>MEM</div>
                    <strong>{formatBytes(selected.container.stats.memoryUsageBytes)}</strong>
                  </div>
                  <div className="liquid-glass-subtle" style={{ padding: 7, borderRadius: 10 }}>
                    <div style={{ color: 'var(--ink-muted)', fontSize: 10 }}>STATE</div>
                    <strong>{selected.container.state}</strong>
                  </div>
                </div>

                {(graph?.peerLinks ?? []).some(
                  (p) => p.sourceId === selected.container.id || p.targetId === selected.container.id
                ) && (
                  <>
                    <div style={{ fontSize: 11.5, fontWeight: 700 }}>Bound Peer Containers</div>
                    <div style={{ maxHeight: 110, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 4 }}>
                      {(graph?.peerLinks ?? [])
                        .filter((p) => p.sourceId === selected.container.id || p.targetId === selected.container.id)
                        .map((p) => {
                          const otherId = p.sourceId === selected.container.id ? p.targetId : p.sourceId;
                          const other = graph?.containers.find((c) => c.id === otherId);
                          return (
                            <button
                              key={p.id}
                              type="button"
                              className="glass-btn mono"
                              style={{ justifyContent: 'space-between', padding: '5px 8px', fontSize: 10.8 }}
                              onClick={() => other && setSelected({ kind: 'container', container: other })}
                            >
                              <span>{other?.name ?? otherId}</span>
                              <span style={{ color: 'var(--ink-muted)' }}>{p.label}</span>
                            </button>
                          );
                        })}
                    </div>
                  </>
                )}

                <div style={{ display: 'flex', gap: 8, marginTop: 4 }}>
                  <button
                    type="button"
                    className="glass-btn active"
                    style={{ flex: 1 }}
                    onClick={() => onOpenLogs(selected.container.id)}
                  >
                    <ScrollText size={13} /> Stream Logs
                  </button>
                  <button type="button" className="glass-btn" onClick={() => onInspect(selected.container.id)}>
                    <SlidersHorizontal size={13} /> Inspect
                  </button>
                </div>
              </div>
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
