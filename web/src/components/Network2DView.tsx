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

interface ContPlacement extends LayoutNode {
  rowBand: number;
  bandTop: number;
  bandBottom: number;
  colInBand: number;
  rowInStack: number;
  stackName?: string;
}

interface StackBox {
  stackName: string;
  x: number;
  y: number;
  w: number;
  h: number;
  count: number;
  rowBand: number;
  headerH: number;
}

/** Builds a rounded-corner SVG path from orthogonal waypoints and returns a collision-clear label anchor on its longest horizontal span. */
function buildRoundedOrthogonalPath(
  rawPoints: Array<[number, number]>,
  radius = 8
): { d: string; labelX: number; labelY: number } {
  const pts: Array<[number, number]> = [];
  for (const [px, py] of rawPoints) {
    const x = Math.round(px * 10) / 10;
    const y = Math.round(py * 10) / 10;
    const prev = pts[pts.length - 1];
    if (prev && Math.abs(prev[0] - x) < 0.5 && Math.abs(prev[1] - y) < 0.5) continue;
    const prev2 = pts[pts.length - 2];
    if (
      prev &&
      prev2 &&
      ((Math.abs(prev2[0] - prev[0]) < 0.5 && Math.abs(prev[0] - x) < 0.5) ||
        (Math.abs(prev2[1] - prev[1]) < 0.5 && Math.abs(prev[1] - y) < 0.5))
    ) {
      pts[pts.length - 1] = [x, y];
    } else {
      pts.push([x, y]);
    }
  }

  if (pts.length === 0) return { d: '', labelX: 0, labelY: 0 };
  if (pts.length === 1) return { d: `M ${pts[0][0]} ${pts[0][1]}`, labelX: pts[0][0], labelY: pts[0][1] };

  let d = `M ${pts[0][0]} ${pts[0][1]}`;
  for (let i = 1; i < pts.length - 1; i++) {
    const [x0, y0] = pts[i - 1];
    const [x1, y1] = pts[i];
    const [x2, y2] = pts[i + 1];
    const dx1 = x1 - x0;
    const dy1 = y1 - y0;
    const dx2 = x2 - x1;
    const dy2 = y2 - y1;
    const len1 = Math.hypot(dx1, dy1);
    const len2 = Math.hypot(dx2, dy2);
    const r = Math.min(radius, len1 * 0.45, len2 * 0.45);
    if (r < 0.5) {
      d += ` L ${x1} ${y1}`;
      continue;
    }
    const sx = x1 - (dx1 / len1) * r;
    const sy = y1 - (dy1 / len1) * r;
    const ex = x1 + (dx2 / len2) * r;
    const ey = y1 + (dy2 / len2) * r;
    d += ` L ${sx} ${sy} Q ${x1} ${y1} ${ex} ${ey}`;
  }
  const last = pts[pts.length - 1];
  d += ` L ${last[0]} ${last[1]}`;

  // Place label on the longest horizontal segment so it sits cleanly inside a corridor rather than vertical drops
  let bestHoriz = -1;
  let bestLen = -1;
  let fallbackMid: [number, number] = [
    (pts[0][0] + last[0]) / 2,
    (pts[0][1] + last[1]) / 2,
  ];
  for (let i = 0; i < pts.length - 1; i++) {
    const [ax, ay] = pts[i];
    const [bx, by] = pts[i + 1];
    const segLen = Math.hypot(bx - ax, by - ay);
    if (Math.abs(ay - by) < 1 && segLen > bestHoriz) {
      bestHoriz = segLen;
      fallbackMid = [(ax + bx) / 2, ay];
    } else if (bestHoriz < 0 && segLen > bestLen) {
      bestLen = segLen;
      fallbackMid = [(ax + bx) / 2, (ay + by) / 2];
    }
  }

  return { d, labelX: fallbackMid[0], labelY: fallbackMid[1] };
}

/** Orders multi-container stacks by peer-link affinity and places high-degree hubs centrally inside rows. */
function orderStacksAndMembers(
  groups: Map<string, ContainerSummary[]>,
  peerLinks: NonNullable<NetworkMapGraph['peerLinks']>,
  peerDegree: Map<string, number>
) {
  const stackOf = new Map<string, string>();
  const rawStacks = new Map<string, ContainerSummary[]>();
  const singles: ContainerSummary[] = [];

  for (const [, members] of groups.entries()) {
    if (members.length > 1 && members[0].stack) {
      const sName = members[0].stack;
      rawStacks.set(sName, members);
      for (const m of members) stackOf.set(m.id, sName);
    } else {
      singles.push(...members);
    }
  }

  const stackAffinity = new Map<string, number>();
  const pairAffinity = (a: string, b: string) =>
    stackAffinity.get(a < b ? `${a}|${b}` : `${b}|${a}`) ?? 0;

  for (const p of peerLinks) {
    const sa = stackOf.get(p.sourceId);
    const sb = stackOf.get(p.targetId);
    if (sa && sb && sa !== sb) {
      const key = sa < sb ? `${sa}|${sb}` : `${sb}|${sa}`;
      stackAffinity.set(key, (stackAffinity.get(key) ?? 0) + 1);
    }
  }

  // Greedy adjacency chain so connected stacks (e.g. mandupacapo + databases) sit side-by-side
  const remaining = new Set(rawStacks.keys());
  const orderedStackNames: string[] = [];
  while (remaining.size > 0) {
    let pick: string | null = null;
    if (orderedStackNames.length > 0) {
      const prev = orderedStackNames[orderedStackNames.length - 1];
      let bestScore = 0;
      for (const cand of remaining) {
        const score = pairAffinity(prev, cand);
        if (score > bestScore) {
          bestScore = score;
          pick = cand;
        }
      }
    }
    if (!pick) {
      pick = [...remaining].sort((a, b) => {
        const totalDeg = (name: string) =>
          (rawStacks.get(name) ?? []).reduce((s, c) => s + (peerDegree.get(c.id) ?? 0), 0);
        return totalDeg(b) - totalDeg(a) || (rawStacks.get(b)?.length ?? 0) - (rawStacks.get(a)?.length ?? 0);
      })[0];
    }
    orderedStackNames.push(pick);
    remaining.delete(pick);
  }

  const multiStacks: Array<[string, ContainerSummary[]]> = orderedStackNames.map((name) => {
    const members = rawStacks.get(name) ?? [];
    const memberIds = new Set(members.map((m) => m.id));
    const intraDeg = new Map<string, number>();
    for (const p of peerLinks) {
      if (memberIds.has(p.sourceId) && memberIds.has(p.targetId)) {
        intraDeg.set(p.sourceId, (intraDeg.get(p.sourceId) ?? 0) + 1);
        intraDeg.set(p.targetId, (intraDeg.get(p.targetId) ?? 0) + 1);
      }
    }
    const sorted = [...members].sort((a, b) => {
      const da = (intraDeg.get(a.id) ?? 0) * 3 + (peerDegree.get(a.id) ?? 0);
      const db = (intraDeg.get(b.id) ?? 0) * 3 + (peerDegree.get(b.id) ?? 0);
      return db - da || a.name.localeCompare(b.name);
    });
    // Put the central hub in column 1 when a stack forms a 3-node horizontal row
    if (sorted.length === 3) {
      return [name, [sorted[1], sorted[0], sorted[2]]];
    }
    return [name, sorted];
  });

  singles.sort((a, b) => (peerDegree.get(b.id) ?? 0) - (peerDegree.get(a.id) ?? 0));
  return { multiStacks, singles };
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

  // Clean layered PCB-schematic layout:
  // 1) Network Bus Bars across the top + left outer spine rails
  // 2) Adjacency-ordered Bound Compose Stacks with header-clear feeder corridors & center hubs
  // 3) Column-aligned Standalone containers with generous horizontal & vertical routing corridors
  const layout = useMemo(() => {
    const netPos = new Map<string, LayoutNode>();
    const contPos = new Map<string, ContPlacement>();
    const stackBoxes: StackBox[] = [];
    const bandMeta: Array<{
      rowBand: number;
      bandTop: number;
      bandBottom: number;
      cardBottom: number;
      isStackRow: boolean;
    }> = [];

    const empty = {
      netPos,
      contPos,
      stackBoxes,
      bandMeta,
      width: 1200,
      height: 760,
      leftNetSpine0: 24,
      leftPeerBase: 56,
      rightPeerBase: 1120,
      contentStartX: 112,
      contentMidX: 640,
      stackHeaderH: 30,
      singleStartY: 220,
      stackRowCount: 0,
    };
    if (!filteredGraph) return empty;

    const nets = filteredGraph.networks;
    const netCount = Math.max(1, nets.length);
    const peerLinks = filteredGraph.peerLinks ?? [];
    const peerDegree = new Map<string, number>();
    for (const p of peerLinks) {
      peerDegree.set(p.sourceId, (peerDegree.get(p.sourceId) ?? 0) + 1);
      peerDegree.set(p.targetId, (peerDegree.get(p.targetId) ?? 0) + 1);
    }

    const groups = new Map<string, ContainerSummary[]>();
    for (const c of filteredGraph.containers) {
      const key = c.stack ? `stack:${c.stack}` : `solo:${c.id}`;
      const list = groups.get(key) ?? [];
      list.push(c);
      groups.set(key, list);
    }
    const { multiStacks, singles } = orderStacksAndMembers(groups, peerLinks, peerDegree);

    const NODE_W = 216;
    const NODE_H = 66;
    const STACK_HEADER_H = 30;
    const NET_BAND_H = 14 + netCount * 8;
    const STACK_TOP_OFFSET = STACK_HEADER_H + NET_BAND_H + 8;
    const STACK_PAD_LEFT = 24 + netCount * 8;
    const STACK_PAD_RIGHT = 24;
    const STACK_COL_GAP = Math.max(96, 76 + netCount * 8);
    const STACK_ROW_INNER_GAP = 42;
    const STACK_FLOOR_PAD = 32;
    const STACK_ROW_X_GAP = 56;
    const CANVAS_INNER_W = 1660;

    const leftNetSpine0 = 24;
    const leftPeerBase = leftNetSpine0 + netCount * 10 + 22;
    const contentStartX = leftPeerBase + 56;

    // Group stacks into horizontal rows
    interface DraftStack {
      stackName: string;
      members: ContainerSummary[];
      cols: number;
      rowsCount: number;
      x: number;
      w: number;
      h: number;
      rowBand: number;
    }
    const stackRows: DraftStack[][] = [];
    let curRow: DraftStack[] = [];
    let curX = contentStartX;

    for (const [stackName, members] of multiStacks) {
      const cols = members.length <= 3 ? members.length : 3;
      const rowsCount = Math.ceil(members.length / cols);
      const boxW =
        STACK_PAD_LEFT + STACK_PAD_RIGHT + cols * NODE_W + (cols - 1) * STACK_COL_GAP;
      const boxH =
        STACK_TOP_OFFSET +
        rowsCount * NODE_H +
        (rowsCount - 1) * STACK_ROW_INNER_GAP +
        STACK_FLOOR_PAD;

      if (curRow.length > 0 && curX + boxW > contentStartX + CANVAS_INNER_W) {
        stackRows.push(curRow);
        curRow = [];
        curX = contentStartX;
      }
      curRow.push({
        stackName,
        members,
        cols,
        rowsCount,
        x: curX,
        w: boxW,
        h: boxH,
        rowBand: stackRows.length,
      });
      curX += boxW + STACK_ROW_X_GAP;
    }
    if (curRow.length > 0) stackRows.push(curRow);

    const stackRowCount = stackRows.length;
    const SINGLE_COLS = 4;
    const SINGLE_GAP_X = Math.max(84, 52 + netCount * 8);
    const singleRowCount = Math.ceil(singles.length / SINGLE_COLS);

    // Pre-map every container to its rowBand & stack so corridor heights expand dynamically
    const draftBand = new Map<string, { rowBand: number; stack?: string }>();
    stackRows.forEach((row, rIdx) => {
      row.forEach((st) => {
        st.members.forEach((m) => draftBand.set(m.id, { rowBand: rIdx, stack: st.stackName }));
      });
    });
    singles.forEach((c, idx) => {
      const rowBand = stackRowCount + Math.floor(idx / SINGLE_COLS);
      draftBand.set(c.id, { rowBand, stack: undefined });
    });

    const corridorUsage = new Map<number, number>();
    const topSingleCorridorUsage = new Map<number, number>();
    const bumpCorridor = (map: Map<number, number>, key: number) =>
      map.set(key, (map.get(key) ?? 0) + 1);

    for (const p of peerLinks) {
      const sa = draftBand.get(p.sourceId);
      const sb = draftBand.get(p.targetId);
      if (!sa || !sb) continue;
      if (sa.stack && sa.stack === sb.stack) continue;
      if (sa.rowBand === sb.rowBand) {
        bumpCorridor(corridorUsage, sa.rowBand);
      } else {
        const upper = sa.rowBand < sb.rowBand ? sa : sb;
        const lower = sa.rowBand < sb.rowBand ? sb : sa;
        bumpCorridor(corridorUsage, upper.rowBand);
        if (lower.rowBand - upper.rowBand >= 2) {
          if (lower.stack) {
            bumpCorridor(corridorUsage, lower.rowBand);
          } else {
            bumpCorridor(topSingleCorridorUsage, lower.rowBand);
          }
        } else if (lower.stack) {
          bumpCorridor(corridorUsage, lower.rowBand);
        }
      }
    }

    const BUS_Y = 20;
    const BUS_H = 54;
    const stackStartY = BUS_Y + BUS_H + 18 + netCount * 8 + 18;
    let curY = stackStartY;

    stackRows.forEach((row, rIdx) => {
      const maxRowH = Math.max(...row.map((s) => s.h));
      for (const st of row) {
        stackBoxes.push({
          stackName: st.stackName,
          x: st.x,
          y: curY,
          w: st.w,
          h: st.h,
          count: st.members.length,
          rowBand: rIdx,
          headerH: STACK_HEADER_H,
        });
        st.members.forEach((c, idx) => {
          const col = idx % st.cols;
          const rInStack = Math.floor(idx / st.cols);
          contPos.set(c.id, {
            x: st.x + STACK_PAD_LEFT + col * (NODE_W + STACK_COL_GAP),
            y: curY + STACK_TOP_OFFSET + rInStack * (NODE_H + STACK_ROW_INNER_GAP),
            w: NODE_W,
            h: NODE_H,
            rowBand: rIdx,
            bandTop: curY,
            bandBottom: curY + maxRowH,
            colInBand: col,
            rowInStack: rInStack,
            stackName: st.stackName,
          });
        });
      }

      bandMeta.push({
        rowBand: rIdx,
        bandTop: curY,
        bandBottom: curY + maxRowH,
        cardBottom: curY + maxRowH - STACK_FLOOR_PAD,
        isStackRow: true,
      });

      const usedBelow = corridorUsage.get(rIdx) ?? 0;
      const isLastStackRow = rIdx === stackRowCount - 1;
      const extraSingleFeeder = isLastStackRow ? netCount * 10 + 44 : 0;
      const gap = isLastStackRow
        ? Math.max(108, 42 + usedBelow * 12 + extraSingleFeeder)
        : Math.max(72, 34 + usedBelow * 12);
      curY += maxRowH + gap;
    });

    const singleStartY = stackRowCount > 0 ? curY : stackStartY + 14;
    let sY = singleStartY;

    for (let sr = 0; sr < singleRowCount; sr++) {
      const bandIdx = stackRowCount + sr;
      const rowItems = singles.slice(sr * SINGLE_COLS, (sr + 1) * SINGLE_COLS);
      rowItems.forEach((c, col) => {
        contPos.set(c.id, {
          x: contentStartX + col * (NODE_W + SINGLE_GAP_X),
          y: sY,
          w: NODE_W,
          h: NODE_H,
          rowBand: bandIdx,
          bandTop: sY,
          bandBottom: sY + NODE_H,
          colInBand: col,
          rowInStack: 0,
        });
      });

      bandMeta.push({
        rowBand: bandIdx,
        bandTop: sY,
        bandBottom: sY + NODE_H,
        cardBottom: sY + NODE_H,
        isStackRow: false,
      });

      const belowCount = corridorUsage.get(bandIdx) ?? 0;
      const aboveNextCount = topSingleCorridorUsage.get(bandIdx + 1) ?? 0;
      const gap = Math.max(64, 30 + (belowCount + aboveNextCount) * 12);
      sY += NODE_H + gap;
    }

    let maxContentRight = contentStartX + 1080;
    for (const box of stackBoxes) maxContentRight = Math.max(maxContentRight, box.x + box.w);
    for (const pos of contPos.values()) maxContentRight = Math.max(maxContentRight, pos.x + pos.w);

    const rightPeerBase = maxContentRight + 32;
    const bypassEstimate = Math.min(8, peerLinks.length) * 10 + 48;
    const totalW = rightPeerBase + bypassEstimate;

    // Span top Network Bus Bars across the main content width
    const netGap = 16;
    const usableNetW = maxContentRight - contentStartX;
    const busW =
      nets.length === 1
        ? usableNetW
        : Math.max(240, (usableNetW - (nets.length - 1) * netGap) / nets.length);

    nets.forEach((n, idx) => {
      netPos.set(n.id, {
        x: contentStartX + idx * (busW + netGap),
        y: BUS_Y,
        w: busW,
        h: BUS_H,
      });
    });

    const lastCorridorExtra = (corridorUsage.get(bandMeta.length - 1) ?? 0) * 12;
    const totalH =
      (singleRowCount > 0 ? sY : curY) + Math.max(48, 32 + lastCorridorExtra);

    return {
      netPos,
      contPos,
      stackBoxes,
      bandMeta,
      width: totalW,
      height: totalH,
      leftNetSpine0,
      leftPeerBase,
      rightPeerBase,
      contentStartX,
      contentMidX: (contentStartX + maxContentRight) / 2,
      stackHeaderH: STACK_HEADER_H,
      singleStartY,
      stackRowCount,
    };
  }, [filteredGraph]);

  const fitToViewport = useCallback(() => {
    const el = containerRef.current;
    if (!el) return;
    const vw = el.clientWidth || 1000;
    const vh = el.clientHeight || 700;
    const padX = 28;
    const padTop = vw < 1100 ? 112 : 92;
    const padBottom = 46;
    const scaleX = (vw - padX * 2) / Math.max(1, layout.width);
    const scaleY = (vh - padTop - padBottom) / Math.max(1, layout.height - 20);
    const nextZoom = Math.max(0.36, Math.min(1.02, Number(Math.min(scaleX, scaleY).toFixed(2))));
    const offsetX = Math.max(14, (vw - layout.width * nextZoom) / 2);
    setZoom(nextZoom);
    setPan({ x: offsetX, y: Math.round(padTop - 20 * nextZoom) });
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

  // Collision-free orthogonal SVG routes for both Network Bus skeletons and Peer Links
  const routing = useMemo(() => {
    interface BridgeSkeleton {
      networkId: string;
      color: string;
      d: string;
    }
    interface FocusedBridgePath {
      id: string;
      networkId: string;
      target: string;
      color: string;
      d: string;
      active: boolean;
    }
    interface RoutedPeer {
      id: string;
      sourceId: string;
      targetId: string;
      kind: string;
      label: string;
      active: boolean;
      color: string;
      d: string;
      labelX: number;
      labelY: number;
    }

    const bridgeSkeletons: BridgeSkeleton[] = [];
    const focusedBridges: FocusedBridgePath[] = [];
    const peerRoutes: RoutedPeer[] = [];
    if (!filteredGraph) return { bridgeSkeletons, focusedBridges, peerRoutes };

    const nets = filteredGraph.networks;
    const netCount = Math.max(1, nets.length);

    // 1. Unified non-overlapping Bridge Trunk + Column-Gutter Branches per Network
    nets.forEach((net, netIdx) => {
      const bus = layout.netPos.get(net.id);
      if (!bus) return;
      const color = PALETTE[netIdx % PALETTE.length];
      const edges = filteredGraph.edges.filter((e) => e.networkId === net.id);
      if (edges.length === 0) return;

      const spineX = layout.leftNetSpine0 + netIdx * 10;
      const busAnchorX = Math.max(
        bus.x + 18,
        Math.min(bus.x + bus.w - 18, bus.x + 28 + netIdx * 10)
      );
      const topRailY = bus.y + bus.h + 12 + netIdx * 8;
      const standaloneFeederY = layout.singleStartY - 16 - (netCount - 1 - netIdx) * 8;

      const subpaths: string[] = [];
      let maxSpineY = topRailY;

      // Stack Row feeders (below header, above cards) grouped per stackRow band -> dropX
      const stackRowCols = new Map<number, Map<number, ContPlacement[]>>();
      const singleCols = new Map<number, ContPlacement[]>();

      for (const edge of edges) {
        const dst = layout.contPos.get(edge.target);
        if (!dst) continue;
        const dropX = dst.x - 12 - netIdx * 7;
        if (dst.stackName) {
          let cols = stackRowCols.get(dst.rowBand);
          if (!cols) {
            cols = new Map();
            stackRowCols.set(dst.rowBand, cols);
          }
          const list = cols.get(dropX) ?? [];
          list.push(dst);
          cols.set(dropX, list);
        } else {
          const list = singleCols.get(dropX) ?? [];
          list.push(dst);
          singleCols.set(dropX, list);
        }
      }

      for (const [bandIdx, cols] of stackRowCols.entries()) {
        const meta = layout.bandMeta[bandIdx];
        if (!meta) continue;
        const feederY = meta.bandTop + layout.stackHeaderH + 8 + netIdx * 8;
        maxSpineY = Math.max(maxSpineY, feederY);
        const dropXs = [...cols.keys()].sort((a, b) => a - b);
        const maxDropX = dropXs[dropXs.length - 1];
        subpaths.push(`M ${spineX} ${feederY} L ${maxDropX} ${feederY}`);

        for (const dropX of dropXs) {
          const cards = cols.get(dropX) ?? [];
          const maxEntryY = Math.max(...cards.map((c) => c.y + 22));
          subpaths.push(`M ${dropX} ${feederY} L ${dropX} ${maxEntryY}`);
          for (const c of cards) {
            const entryY = c.y + 22;
            subpaths.push(`M ${dropX} ${entryY} L ${c.x} ${entryY}`);
          }
        }
      }

      if (singleCols.size > 0) {
        maxSpineY = Math.max(maxSpineY, standaloneFeederY);
        const dropXs = [...singleCols.keys()].sort((a, b) => a - b);
        const maxDropX = dropXs[dropXs.length - 1];
        subpaths.push(`M ${spineX} ${standaloneFeederY} L ${maxDropX} ${standaloneFeederY}`);

        for (const dropX of dropXs) {
          const cards = singleCols.get(dropX) ?? [];
          const maxEntryY = Math.max(...cards.map((c) => c.y + 22));
          subpaths.push(`M ${dropX} ${standaloneFeederY} L ${dropX} ${maxEntryY}`);
          for (const c of cards) {
            const entryY = c.y + 22;
            subpaths.push(`M ${dropX} ${entryY} L ${c.x} ${entryY}`);
          }
        }
      }

      // Main spine path from Bus Bar -> top rail -> spineX -> lowest feeder
      const spineHeader = buildRoundedOrthogonalPath(
        [
          [busAnchorX, bus.y + bus.h],
          [busAnchorX, topRailY],
          [spineX, topRailY],
          [spineX, maxSpineY],
        ],
        6
      );
      bridgeSkeletons.push({
        networkId: net.id,
        color,
        d: [spineHeader.d, ...subpaths].join(' '),
      });

      // Active highlighted individual paths when hovering/selecting a node or network
      if (focusedIds) {
        for (const edge of edges) {
          if (!focusedIds.has(edge.networkId) || !focusedIds.has(edge.target)) continue;
          const dst = layout.contPos.get(edge.target);
          if (!dst) continue;
          const meta = layout.bandMeta[dst.rowBand];
          const dropX = dst.x - 12 - netIdx * 7;
          const feederY = dst.stackName && meta
            ? meta.bandTop + layout.stackHeaderH + 8 + netIdx * 8
            : standaloneFeederY;
          const entryY = dst.y + 22;
          const focusedPath = buildRoundedOrthogonalPath(
            [
              [busAnchorX, bus.y + bus.h],
              [busAnchorX, topRailY],
              [spineX, topRailY],
              [spineX, feederY],
              [dropX, feederY],
              [dropX, entryY],
              [dst.x, entryY],
            ],
            6
          );
          focusedBridges.push({
            id: edge.id,
            networkId: edge.networkId,
            target: edge.target,
            color,
            d: focusedPath.d,
            active: edge.active,
          });
        }
      }
    });

    // 2. Track-Allocated Zero-Overlap Peer Links
    const allPeers = [...(filteredGraph.peerLinks ?? [])].sort((a, b) =>
      a.id.localeCompare(b.id)
    );

    type EdgeSide = 'top' | 'bottom';
    interface EndpointKey {
      linkId: string;
      sortKey: number;
    }
    const cardPorts = new Map<string, EndpointKey[]>();
    const addPort = (cardId: string, side: EdgeSide, linkId: string, partnerX: number, selfX: number) => {
      const k = `${cardId}:${side}`;
      const list = cardPorts.get(k) ?? [];
      // Nested port ordering so parallel fan-in wires never cross vertical stems
      const sortKey =
        partnerX < selfX ? -partnerX : 1_000_000 - (partnerX - selfX);
      list.push({ linkId, sortKey });
      cardPorts.set(k, list);
    };

    const peerSides = new Map<string, { srcSide: EdgeSide; dstSide: EdgeSide; isAdjHoriz: boolean }>();

    for (const peer of allPeers) {
      const src = layout.contPos.get(peer.sourceId);
      const dst = layout.contPos.get(peer.targetId);
      if (!src || !dst) continue;

      const sameStack = Boolean(src.stackName && src.stackName === dst.stackName);
      const isAdjHoriz =
        sameStack &&
        src.rowInStack === dst.rowInStack &&
        Math.abs(src.colInBand - dst.colInBand) === 1;

      if (isAdjHoriz) {
        peerSides.set(peer.id, { srcSide: 'bottom', dstSide: 'bottom', isAdjHoriz: true });
        continue;
      }

      const srcSide: EdgeSide =
        !src.stackName && dst.rowBand < src.rowBand ? 'top' : 'bottom';
      const dstSide: EdgeSide =
        !dst.stackName && src.rowBand < dst.rowBand ? 'top' : 'bottom';

      peerSides.set(peer.id, { srcSide, dstSide, isAdjHoriz: false });
      const sxCenter = src.x + src.w / 2;
      const dxCenter = dst.x + dst.w / 2;
      addPort(peer.sourceId, srcSide, peer.id, dxCenter, sxCenter);
      addPort(peer.targetId, dstSide, peer.id, sxCenter, dxCenter);
    }

    // Compute exact spread X position for each allocated card port
    const portCoordX = new Map<string, number>();
    for (const [portKey, entries] of cardPorts.entries()) {
      entries.sort((a, b) => a.sortKey - b.sortKey);
      const [cardId] = portKey.split(':');
      const card = layout.contPos.get(cardId);
      if (!card) continue;
      const count = entries.length;
      entries.forEach((entry, slotIdx) => {
        const frac = count === 1 ? 0.5 : 0.24 + (0.52 * (slotIdx + 0.5)) / count;
        portCoordX.set(`${entry.linkId}:${cardId}`, card.x + card.w * frac);
      });
    }

    // Sort routed peer links by span width ascending so U-turns nest cleanly (inner -> shallow, outer -> deep)
    const routedSorted = [...allPeers].sort((a, b) => {
      const sa = layout.contPos.get(a.sourceId);
      const da = layout.contPos.get(a.targetId);
      const sb = layout.contPos.get(b.sourceId);
      const db = layout.contPos.get(b.targetId);
      const spanA = sa && da ? Math.abs(sa.x - da.x) + Math.abs(sa.y - da.y) : 0;
      const spanB = sb && db ? Math.abs(sb.x - db.x) + Math.abs(sb.y - db.y) : 0;
      return spanA - spanB || a.id.localeCompare(b.id);
    });

    const bottomCorridorTracks = new Map<number, number>();
    const topCorridorTracks = new Map<number, number>();
    const intraFloorTracks = new Map<string, number>();
    const soloColGutterTracks = new Map<number, number>();
    let leftBypassTrack = 0;
    let rightBypassTrack = 0;

    const nextCorridorY = (bandIdx: number) => {
      const track = bottomCorridorTracks.get(bandIdx) ?? 0;
      bottomCorridorTracks.set(bandIdx, track + 1);
      const band = layout.bandMeta[bandIdx];
      return (band ? band.bandBottom : 300) + 14 + track * 11;
    };

    const nextTopSingleCorridorY = (bandIdx: number) => {
      const track = topCorridorTracks.get(bandIdx) ?? 0;
      topCorridorTracks.set(bandIdx, track + 1);
      const band = layout.bandMeta[bandIdx];
      const feederGuard = bandIdx === layout.stackRowCount ? netCount * 10 + 28 : 0;
      return (band ? band.bandTop : 300) - 16 - feederGuard - track * 11;
    };

    for (const peer of routedSorted) {
      const src = layout.contPos.get(peer.sourceId);
      const dst = layout.contPos.get(peer.targetId);
      const info = peerSides.get(peer.id);
      if (!src || !dst || !info) continue;

      const color = peer.kind === 'env_ref' ? '#ecbeea' : '#f9f378';

      // Case 1: Directly adjacent siblings inside the same Compose stack row
      if (info.isAdjHoriz) {
        const left = src.x < dst.x ? src : dst;
        const right = src.x < dst.x ? dst : src;
        const midY = left.y + 46;
        const p = buildRoundedOrthogonalPath([
          [left.x + left.w, midY],
          [right.x, midY],
        ]);
        peerRoutes.push({
          ...peer,
          color,
          d: p.d,
          labelX: p.labelX,
          labelY: midY,
        });
        continue;
      }

      const sx = portCoordX.get(`${peer.id}:${peer.sourceId}`) ?? src.x + src.w / 2;
      const dx = portCoordX.get(`${peer.id}:${peer.targetId}`) ?? dst.x + dst.w / 2;
      const sy = info.srcSide === 'top' ? src.y : src.y + src.h;
      const dy = info.dstSide === 'top' ? dst.y : dst.y + dst.h;

      let waypoints: Array<[number, number]>;

      const sameStack = Boolean(src.stackName && src.stackName === dst.stackName);
      if (sameStack && src.rowInStack === dst.rowInStack) {
        // Case 1b: Non-adjacent nodes in same stack row (route neatly along inner stack floor)
        const trackKey = `${src.stackName}:${src.rowInStack}`;
        const lane = intraFloorTracks.get(trackKey) ?? 0;
        intraFloorTracks.set(trackKey, lane + 1);
        const floorY = Math.max(src.y + src.h, dst.y + dst.h) + 10 + lane * 8;
        waypoints = [
          [sx, sy],
          [sx, floorY],
          [dx, floorY],
          [dx, dy],
        ];
      } else if (src.rowBand === dst.rowBand) {
        // Case 2: Same row band (cross-stack or same standalone row) -> bottom corridor U-route
        const laneY = nextCorridorY(src.rowBand);
        waypoints = [
          [sx, sy],
          [sx, laneY],
          [dx, laneY],
          [dx, dy],
        ];
      } else {
        const isSrcUpper = src.rowBand < dst.rowBand;
        const ux = isSrcUpper ? sx : dx;
        const uy = isSrcUpper ? sy : dy;
        const lx = isSrcUpper ? dx : sx;
        const ly = isSrcUpper ? dy : sy;
        const upper = isSrcUpper ? src : dst;
        const lower = isSrcUpper ? dst : src;
        const lowerIsTop = isSrcUpper ? info.dstSide === 'top' : info.srcSide === 'top';

        const exitY = nextCorridorY(upper.rowBand);

        if (lower.rowBand - upper.rowBand === 1 && !lower.stackName && lowerIsTop) {
          // Case 3: Upper row -> directly below Standalone Row -> crisp step through shared corridor
          waypoints = [
            [ux, uy],
            [ux, exitY],
            [lx, exitY],
            [lx, ly],
          ];
        } else if (!upper.stackName && !lower.stackName && lowerIsTop) {
          // Case 4a: Standalone Row -> lower Standalone Row skipping intermediate row(s) via empty right column gutter
          const gutterTrack = soloColGutterTracks.get(lower.colInBand) ?? 0;
          soloColGutterTracks.set(lower.colInBand, gutterTrack + 1);
          const bypassX = lower.x + lower.w + 18 + gutterTrack * 9;
          const entryY = nextTopSingleCorridorY(lower.rowBand);
          waypoints = [
            [ux, uy],
            [ux, exitY],
            [bypassX, exitY],
            [bypassX, entryY],
            [lx, entryY],
            [lx, ly],
          ];
        } else {
          // Case 4b: Cross-tier route bypassing Stack headers cleanly via Left or Right Outer Peer Highway
          const useLeft = (ux + lx) / 2 <= layout.contentMidX;
          const bypassX = useLeft
            ? layout.leftPeerBase + leftBypassTrack++ * 10
            : layout.rightPeerBase + rightBypassTrack++ * 10;
          const targetCorridorY =
            !lower.stackName && lowerIsTop
              ? nextTopSingleCorridorY(lower.rowBand)
              : nextCorridorY(lower.rowBand);
          waypoints = [
            [ux, uy],
            [ux, exitY],
            [bypassX, exitY],
            [bypassX, targetCorridorY],
            [lx, targetCorridorY],
            [lx, ly],
          ];
        }
      }

      const built = buildRoundedOrthogonalPath(waypoints, 8);
      peerRoutes.push({
        ...peer,
        color,
        d: built.d,
        labelX: built.labelX,
        labelY: built.labelY,
      });
    }

    return { bridgeSkeletons, focusedBridges, peerRoutes };
  }, [filteredGraph, layout, focusedIds]);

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
        {/* Bound Stack Cluster Boundaries (underneath SVG routes so corridors never blur) */}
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
              border: '1.5px dashed rgba(249, 243, 120, 0.72)',
              pointerEvents: 'none',
            }}
          >
            <div
              className="mono"
              style={{
                height: box.headerH,
                padding: '7px 16px 0',
                fontSize: 11.2,
                fontWeight: 750,
                color: 'var(--ink-secondary)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
              }}
            >
              <span>stack: {box.stackName}</span>
              <span>{box.count} bound services</span>
            </div>
          </div>
        ))}

        {/* SVG Orthogonal Bus & Track-Allocated Peer Routing Layer */}
        <svg
          width={layout.width}
          height={layout.height}
          style={{ position: 'absolute', top: 0, left: 0, overflow: 'visible', pointerEvents: 'none' }}
        >
          {/* Non-overlapping per-network column-gutter trunk skeletons */}
          {routing.bridgeSkeletons.map((skel) => (
            <path
              key={skel.networkId}
              d={skel.d}
              fill="none"
              stroke={skel.color}
              strokeWidth={1.6}
              strokeOpacity={focusedIds ? 0.14 : 0.48}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          ))}

          {/* Highlighted bridge edges on hover / selection */}
          {routing.focusedBridges.map((edge) => (
            <g key={edge.id}>
              <path
                d={edge.d}
                fill="none"
                stroke={edge.color}
                strokeWidth={2.7}
                strokeOpacity={0.96}
                strokeLinecap="round"
                strokeLinejoin="round"
              />
              {edge.active && (
                <circle r={3.6} fill={edge.color}>
                  <animateMotion dur="2.1s" repeatCount="indefinite" path={edge.d} />
                </circle>
              )}
            </g>
          ))}

          {/* Track-Allocated Bound Peer Links (Intra-Stack + Cross-Stack + Bypass) */}
          {routing.peerRoutes.map((peer) => {
            const isFocus =
              focusedIds && focusedIds.has(peer.sourceId) && focusedIds.has(peer.targetId);
            const dimmed = Boolean(focusedIds && !isFocus);

            return (
              <g key={peer.id} opacity={dimmed ? 0.14 : isFocus ? 1 : 0.9}>
                <path
                  d={peer.d}
                  fill="none"
                  stroke={peer.color}
                  strokeWidth={isFocus ? 3.2 : 2.2}
                  strokeDasharray={peer.kind === 'env_ref' ? '6 4' : undefined}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
                {peer.active && !dimmed && (
                  <circle r={isFocus ? 4.4 : 3.4} fill={peer.color}>
                    <animateMotion dur="2.5s" repeatCount="indefinite" path={peer.d} />
                  </circle>
                )}
                {(showPeerLabels || isFocus) && (() => {
                  const labelText = peer.label.slice(0, 14);
                  const pillW = Math.max(52, Math.min(88, Math.round(labelText.length * 5.8 + 18)));
                  return (
                    <g transform={`translate(${peer.labelX}, ${peer.labelY})`}>
                      <rect
                        x={-pillW / 2}
                        y={-9}
                        width={pillW}
                        height={18}
                        rx={9}
                        fill="rgba(22, 18, 38, 0.88)"
                        stroke={peer.color}
                        strokeWidth={1}
                      />
                      <text
                        textAnchor="middle"
                        dominantBaseline="central"
                        fill="#f8f6ff"
                        fontSize={9.2}
                        fontFamily="JetBrains Mono, monospace"
                      >
                        {labelText}
                      </text>
                    </g>
                  );
                })()}
              </g>
            );
          })}
        </svg>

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
