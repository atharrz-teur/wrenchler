import { AnimatePresence, motion } from 'framer-motion';
import {
  Activity,
  Box,
  Compass,
  Eye,
  EyeOff,
  Network,
  Pause,
  Play,
  RotateCcw,
  ScrollText,
  SlidersHorizontal,
  Tag,
  X,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import type {
  ContainerSummary,
  DockerNetworkInfo,
  NetworkMapEdge,
  NetworkMapGraph,
} from '../../../shared/types';
import { formatBps, formatBytes } from '../api/client';

interface Network3DViewProps {
  graph: NetworkMapGraph | null;
  theme: 'light' | 'dark';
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

interface EdgePulse {
  mesh: THREE.Mesh;
  curve: THREE.Curve<THREE.Vector3>;
  progress: number;
  edge: NetworkMapEdge;
}

interface LineOpacityRef {
  idA: string;
  idB: string;
  mat: THREE.LineBasicMaterial;
  baseOpacity: number;
}

interface NodeRef {
  kind: 'network' | 'container';
  id: string;
  label: string;
  sublabel: string;
  mesh: THREE.Mesh;
  ring?: THREE.Mesh;
  sprite: THREE.Sprite;
  position: THREE.Vector3;
}

function makeLabelSprite(title: string, subtitle: string, accentHex: string, theme: 'light' | 'dark') {
  const canvas = document.createElement('canvas');
  canvas.width = 460;
  canvas.height = 104;
  const ctx = canvas.getContext('2d');
  if (!ctx) return new THREE.Sprite();

  const isDark = theme === 'dark';
  ctx.clearRect(0, 0, canvas.width, canvas.height);

  ctx.fillStyle = isDark ? 'rgba(16, 14, 30, 0.88)' : 'rgba(255, 255, 255, 0.9)';
  ctx.strokeStyle = accentHex;
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.roundRect(8, 10, canvas.width - 16, canvas.height - 20, 22);
  ctx.fill();
  ctx.stroke();

  ctx.fillStyle = accentHex;
  ctx.beginPath();
  ctx.arc(36, canvas.height / 2, 7.5, 0, Math.PI * 2);
  ctx.fill();

  ctx.fillStyle = isDark ? '#f6f2ff' : '#1b162c';
  ctx.font = '700 22px "Plus Jakarta Sans", system-ui, sans-serif';
  ctx.textBaseline = 'middle';
  ctx.fillText(title.slice(0, 24), 56, 40);

  ctx.fillStyle = isDark ? '#b4abc9' : '#5b5375';
  ctx.font = '500 15px "JetBrains Mono", monospace';
  ctx.fillText(subtitle.slice(0, 34), 56, 68);

  const texture = new THREE.CanvasTexture(canvas);
  texture.needsUpdate = true;
  const material = new THREE.SpriteMaterial({
    map: texture,
    transparent: true,
    depthWrite: false,
  });
  const sprite = new THREE.Sprite(material);
  sprite.scale.set(4.1, 0.94, 1);
  return sprite;
}

export function Network3DView({
  graph,
  theme,
  viewMode,
  onSwitchMode,
  onOpenLogs,
  onInspect,
}: Network3DViewProps) {
  const mountRef = useRef<HTMLDivElement>(null);
  const [selectedNetworkFilter, setSelectedNetworkFilter] = useState<string>('all');
  const [showEmptyNets, setShowEmptyNets] = useState(false);
  const [showLabels, setShowLabels] = useState(true);
  const [autoRotate, setAutoRotate] = useState(false);
  const [selected, setSelected] = useState<SelectedEntity>(null);
  const [hovered, setHovered] = useState<{ label: string; sublabel: string; x: number; y: number } | null>(null);
  const [resetTick, setResetTick] = useState(0);

  const autoRotateRef = useRef(autoRotate);
  autoRotateRef.current = autoRotate;
  const showLabelsRef = useRef(showLabels);
  showLabelsRef.current = showLabels;
  const selectedRef = useRef<SelectedEntity>(selected);
  selectedRef.current = selected;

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
    const allowedContainerIds = new Set(edges.map((e) => e.target));
    const containers = graph.containers.filter((c) => allowedContainerIds.has(c.id));
    const peerLinks = (graph.peerLinks ?? []).filter(
      (p) => allowedContainerIds.has(p.sourceId) && allowedContainerIds.has(p.targetId)
    );
    return { ...graph, networks, edges, containers, peerLinks };
  }, [graph, selectedNetworkFilter, showEmptyNets]);

  const hiddenEmptyCount = useMemo(() => {
    if (!graph) return 0;
    return graph.networks.filter((n) => !graph.edges.some((e) => e.networkId === n.id)).length;
  }, [graph]);

  useEffect(() => {
    if (!graph || !selected) return;
    if (selected.kind === 'network') {
      const updated = graph.networks.find((n) => n.id === selected.network.id);
      if (updated) setSelected({ kind: 'network', network: updated });
    } else {
      const updated = graph.containers.find((c) => c.id === selected.container.id);
      if (updated) setSelected({ kind: 'container', container: updated });
    }
  }, [graph]);

  const topologyKey = useMemo(() => {
    if (!filteredGraph) return 'empty';
    const nets = filteredGraph.networks.map((n) => n.id).sort().join(',');
    const conts = filteredGraph.containers.map((c) => `${c.id}:${c.state}`).sort().join(',');
    const edges = filteredGraph.edges.map((e) => `${e.id}:${e.active}`).sort().join(',');
    const peers = (filteredGraph.peerLinks ?? []).map((p) => `${p.id}:${p.active}`).sort().join(',');
    return `${theme}|${resetTick}|${nets}|${conts}|${edges}|${peers}`;
  }, [filteredGraph, theme, resetTick]);

  const trafficMapRef = useRef<Map<string, number>>(new Map());
  useEffect(() => {
    const m = new Map<string, number>();
    for (const e of filteredGraph?.edges ?? []) {
      m.set(e.id, e.trafficBps);
    }
    trafficMapRef.current = m;
  }, [filteredGraph]);

  useEffect(() => {
    const containerEl = mountRef.current;
    if (!containerEl || !filteredGraph) return;

    const width = containerEl.clientWidth || 900;
    const height = containerEl.clientHeight || 600;

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(44, width / height, 0.1, 260);
    const aspect = width / Math.max(1, height);
    const camDist = aspect < 1 ? 54 : 47;
    camera.position.set(0, camDist * 0.68, camDist * 0.96);

    const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    renderer.setSize(width, height);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.setClearColor(0x000000, 0);
    containerEl.innerHTML = '';
    containerEl.appendChild(renderer.domElement);

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.06;
    controls.minDistance = 10;
    controls.maxDistance = 96;
    controls.target.set(0, -1.0, 0);
    controls.autoRotate = autoRotateRef.current;
    controls.autoRotateSpeed = 0.45;

    const ambient = new THREE.AmbientLight(0xffffff, theme === 'dark' ? 0.9 : 1.15);
    scene.add(ambient);

    const keyLight = new THREE.DirectionalLight(0xecbeea, 1.4);
    keyLight.position.set(18, 28, 16);
    scene.add(keyLight);

    const fillLight = new THREE.DirectionalLight(0x9de7e2, 1.25);
    fillLight.position.set(-20, -6, -16);
    scene.add(fillLight);

    const rimLight = new THREE.PointLight(0xf9f378, 1.0, 70);
    rimLight.position.set(0, 18, -14);
    scene.add(rimLight);

    const gridHelper = new THREE.GridHelper(
      48,
      24,
      theme === 'dark' ? 0xd7a9ec : 0xb388c9,
      theme === 'dark' ? 0x2c2544 : 0xded4ec
    );
    gridHelper.position.y = -5.8;
    (gridHelper.material as THREE.Material).transparent = true;
    (gridHelper.material as THREE.Material).opacity = theme === 'dark' ? 0.22 : 0.34;
    scene.add(gridHelper);

    const disposables: Array<{ dispose: () => void }> = [];
    const nodeRefs: NodeRef[] = [];
    const netPosMap = new Map<string, THREE.Vector3>();
    const netColorMap = new Map<string, string>();

    // Tier 1 (Top Y=+6.0): Active Network Hubs
    const nets = filteredGraph.networks;
    const netCount = Math.max(1, nets.length);
    const activeNets = nets.filter((n) => filteredGraph.edges.some((e) => e.networkId === n.id));
    const singlePrimary = activeNets.length === 1 && nets.length === 1;

    nets.forEach((net, i) => {
      let pos: THREE.Vector3;
      if (singlePrimary || (activeNets.length === 1 && net.id === activeNets[0].id)) {
        pos = new THREE.Vector3(0, 8.4, 0);
      } else {
        const angle = (i / netCount) * Math.PI * 2 + 0.4;
        pos = new THREE.Vector3(Math.cos(angle) * 11.5, 8.2 + (i % 2) * 1.2, Math.sin(angle) * 11.5);
      }
      netPosMap.set(net.id, pos);

      const hex = PALETTE[i % PALETTE.length];
      netColorMap.set(net.id, hex);
      const color = new THREE.Color(hex);

      const coreGeo = new THREE.IcosahedronGeometry(1.15, 1);
      const coreMat = new THREE.MeshPhysicalMaterial({
        color,
        roughness: 0.16,
        metalness: 0.1,
        transmission: 0.42,
        transparent: true,
        opacity: 0.92,
        emissive: color,
        emissiveIntensity: theme === 'dark' ? 0.35 : 0.14,
      });
      const coreMesh = new THREE.Mesh(coreGeo, coreMat);
      coreMesh.position.copy(pos);
      coreMesh.userData = { kind: 'network', id: net.id };
      scene.add(coreMesh);

      const ringGeo = new THREE.TorusGeometry(1.78, 0.065, 16, 48);
      const ringMat = new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.72 });
      const ringMesh = new THREE.Mesh(ringGeo, ringMat);
      ringMesh.position.copy(pos);
      ringMesh.rotation.x = Math.PI / 2.6;
      ringMesh.rotation.y = i * 0.6;
      scene.add(ringMesh);

      const sprite = makeLabelSprite(net.name, `${net.driver} · ${net.subnet}`, hex, theme);
      sprite.position.set(pos.x, pos.y + 2.1, pos.z);
      sprite.scale.set(4.8, 1.1, 1);
      scene.add(sprite);

      disposables.push(coreGeo, coreMat, ringGeo, ringMat, sprite.material);
      if (sprite.material.map) disposables.push(sprite.material.map);

      nodeRefs.push({
        kind: 'network',
        id: net.id,
        label: net.name,
        sublabel: `${net.driver} · ${net.subnet}`,
        mesh: coreMesh,
        ring: ringMesh,
        sprite,
        position: pos.clone(),
      });
    });

    // Tier 2 (Middle Y=+0.8): Bound Compose Stacks + Tier 3 (Bottom Y=-3.2): Standalone Containers
    const containerPositions = new Map<string, THREE.Vector3>();
    const groups = new Map<string, ContainerSummary[]>();
    for (const c of filteredGraph.containers) {
      const key = c.stack ? `stack:${c.stack}` : `solo:${c.id}`;
      const list = groups.get(key) ?? [];
      list.push(c);
      groups.set(key, list);
    }

    // Group and order bound Compose stack islands by cross-stack peer affinity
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

    const peerLinks = filteredGraph.peerLinks ?? [];
    const stackAffinity = new Map<string, number>();
    for (const p of peerLinks) {
      const sa = stackOf.get(p.sourceId);
      const sb = stackOf.get(p.targetId);
      if (sa && sb && sa !== sb) {
        const key = sa < sb ? `${sa}|${sb}` : `${sb}|${sa}`;
        stackAffinity.set(key, (stackAffinity.get(key) ?? 0) + 1);
      }
    }
    const pairAffinity = (a: string, b: string) =>
      stackAffinity.get(a < b ? `${a}|${b}` : `${b}|${a}`) ?? 0;

    const remainingStacks = new Set(rawStacks.keys());
    const orderedStackNames: string[] = [];
    while (remainingStacks.size > 0) {
      let pick: string | null = null;
      if (orderedStackNames.length > 0) {
        const prev = orderedStackNames[orderedStackNames.length - 1];
        let best = 0;
        for (const cand of remainingStacks) {
          const score = pairAffinity(prev, cand);
          if (score > best) {
            best = score;
            pick = cand;
          }
        }
      }
      if (!pick) pick = [...remainingStacks][0];
      orderedStackNames.push(pick);
      remainingStacks.delete(pick);
    }

    const multiStacks = orderedStackNames.map((stackName) => ({
      stackName,
      members: rawStacks.get(stackName) ?? [],
    }));

    // Place bound stack islands cleanly spaced around a wide middle ring (Tier 2)
    const stackRingR = multiStacks.length <= 1 ? 0 : 10.6 + Math.min(4.2, multiStacks.length * 1.15);
    const stackAnchors: Array<{ members: ContainerSummary[]; stackName: string; angle: number }> = [];
    const stackAngleByName = new Map<string, number>();

    multiStacks.forEach(({ stackName, members }, sIdx) => {
      const sAngle = (sIdx / Math.max(1, multiStacks.length)) * Math.PI * 2 + 0.7;
      stackAngleByName.set(stackName, sAngle);
      const anchor = new THREE.Vector3(
        Math.cos(sAngle) * stackRingR,
        0.5,
        Math.sin(sAngle) * stackRingR
      );
      stackAnchors.push({ members, stackName, angle: sAngle });

      members.forEach((c, mIdx) => {
        const subAngle = (mIdx / members.length) * Math.PI * 2 + sAngle + 0.35;
        const subR = 3.0 + Math.min(1.6, members.length * 0.25);
        containerPositions.set(
          c.id,
          new THREE.Vector3(
            anchor.x + Math.cos(subAngle) * subR,
            anchor.y + (mIdx === 0 ? 0.35 : -0.15),
            anchor.z + Math.sin(subAngle) * subR
          )
        );
      });
    });

    // Place standalone containers in an outer ring (Tier 3) sorted so stack-linked singles stay near their partner sector
    singles.sort((a, b) => {
      const targetAngle = (c: ContainerSummary) => {
        for (const p of peerLinks) {
          const otherId = p.sourceId === c.id ? p.targetId : p.targetId === c.id ? p.sourceId : null;
          if (!otherId) continue;
          const st = stackOf.get(otherId);
          if (st && stackAngleByName.has(st)) return stackAngleByName.get(st)!;
        }
        return 999;
      };
      return targetAngle(a) - targetAngle(b) || a.name.localeCompare(b.name);
    });

    const outerR = Math.max(15.5, 13.5 + singles.length * 0.45);
    singles.forEach((c, idx) => {
      const angle = (idx / Math.max(1, singles.length)) * Math.PI * 2 + 0.25;
      const stagger = idx % 2 === 0 ? 0 : 2.8;
      containerPositions.set(
        c.id,
        new THREE.Vector3(
          Math.cos(angle) * (outerR + stagger),
          -4.6 + (idx % 2 === 0 ? 0.35 : -0.35),
          Math.sin(angle) * (outerR + stagger)
        )
      );
    });

    // Clean horizontal-biased separation pass preventing label & island overlaps without scrambling tiers
    const containerById = new Map(filteredGraph.containers.map((c) => [c.id, c]));
    const containerIds = filteredGraph.containers.map((c) => c.id);
    for (let iter = 0; iter < 30; iter++) {
      for (let i = 0; i < containerIds.length; i++) {
        for (let j = i + 1; j < containerIds.length; j++) {
          const cA = containerById.get(containerIds[i])!;
          const cB = containerById.get(containerIds[j])!;
          const sameStack = Boolean(cA.stack && cA.stack === cB.stack);
          const minSep = sameStack ? 3.6 : 5.2;
          const pA = containerPositions.get(cA.id)!;
          const pB = containerPositions.get(cB.id)!;
          const delta = new THREE.Vector3().subVectors(pA, pB);
          const dist = delta.length();
          if (dist < minSep && dist > 0.001) {
            const push = delta.normalize().multiplyScalar((minSep - dist) * 0.25);
            push.y *= 0.25;
            pA.add(push);
            pB.sub(push);
          }
        }
      }
    }

    // Golden stack island halo platforms
    for (const { members, stackName } of stackAnchors) {
      const center = new THREE.Vector3();
      for (const m of members) center.add(containerPositions.get(m.id)!);
      center.divideScalar(members.length);
      let maxRadius = 2.6;
      for (const m of members) {
        maxRadius = Math.max(maxRadius, center.distanceTo(containerPositions.get(m.id)!) + 1.25);
      }

      const haloGeo = new THREE.RingGeometry(maxRadius - 0.14, maxRadius, 48);
      const haloMat = new THREE.MeshBasicMaterial({
        color: new THREE.Color('#f9f378'),
        side: THREE.DoubleSide,
        transparent: true,
        opacity: theme === 'dark' ? 0.35 : 0.62,
      });
      const halo = new THREE.Mesh(haloGeo, haloMat);
      halo.position.set(center.x, center.y - 0.9, center.z);
      halo.rotation.x = Math.PI / 2;
      scene.add(halo);
      disposables.push(haloGeo, haloMat);

      const stackSprite = makeLabelSprite(
        `stack: ${stackName}`,
        `${members.length} linked services`,
        '#f9f378',
        theme
      );
      stackSprite.position.set(center.x, center.y - 1.5, center.z);
      stackSprite.scale.set(3.4, 0.86, 1);
      scene.add(stackSprite);
      disposables.push(stackSprite.material);
      if (stackSprite.material.map) disposables.push(stackSprite.material.map);
    }

    // Container Nodes
    filteredGraph.containers.forEach((c) => {
      const pos = containerPositions.get(c.id) ?? new THREE.Vector3();
      const isRunning = c.state === 'running';
      const isMultiHomed = c.networks.length > 1;
      const isPeerBound = (filteredGraph.peerLinks ?? []).some(
        (p) => p.sourceId === c.id || p.targetId === c.id
      );
      const hex = !isRunning
        ? '#9890ad'
        : isMultiHomed
          ? '#ecbeea'
          : isPeerBound
            ? '#f9f378'
            : '#c3ee79';
      const color = new THREE.Color(hex);

      const geo = new THREE.DodecahedronGeometry(0.76, 0);
      const mat = new THREE.MeshPhysicalMaterial({
        color,
        roughness: 0.2,
        metalness: 0.08,
        transparent: true,
        opacity: isRunning ? 0.92 : 0.45,
        emissive: color,
        emissiveIntensity: isRunning ? (theme === 'dark' ? 0.32 : 0.16) : 0.03,
      });
      const mesh = new THREE.Mesh(geo, mat);
      mesh.position.copy(pos);
      mesh.userData = { kind: 'container', id: c.id };
      scene.add(mesh);

      const wireGeo = new THREE.DodecahedronGeometry(0.88, 0);
      const wireMat = new THREE.MeshBasicMaterial({
        color,
        wireframe: true,
        transparent: true,
        opacity: isRunning ? 0.34 : 0.14,
      });
      mesh.add(new THREE.Mesh(wireGeo, wireMat));

      const sprite = makeLabelSprite(
        c.name,
        `${c.state} · ${c.stats.cpuPercent.toFixed(1)}% CPU`,
        hex,
        theme
      );
      sprite.position.set(pos.x, pos.y + 1.32, pos.z);
      sprite.scale.set(3.45, 0.82, 1);
      scene.add(sprite);

      disposables.push(geo, mat, wireGeo, wireMat, sprite.material);
      if (sprite.material.map) disposables.push(sprite.material.map);

      nodeRefs.push({
        kind: 'container',
        id: c.id,
        label: c.name,
        sublabel: `${c.image} · ${c.state}`,
        mesh,
        sprite,
        position: pos.clone(),
      });
    });

    // Network Edges (high-arch umbrella curves dropping from above so mid-tier islands remain unobstructed)
    const lineRefs: LineOpacityRef[] = [];
    const pulses: EdgePulse[] = [];
    const pulseGeo = new THREE.SphereGeometry(0.13, 12, 12);
    disposables.push(pulseGeo);

    filteredGraph.edges.forEach((edge, idx) => {
      const start = netPosMap.get(edge.networkId);
      const end = containerPositions.get(edge.target);
      if (!start || !end) return;

      const radial = new THREE.Vector3(end.x - start.x, 0, end.z - start.z);
      const xzDist = radial.length();
      if (xzDist > 0.001) radial.divideScalar(xzDist);
      else radial.set(1, 0, 0);

      const cp1 = start
        .clone()
        .addScaledVector(radial, Math.max(2.2, xzDist * 0.42))
        .add(new THREE.Vector3(0, 1.4, 0));
      const cp2 = end.clone().add(new THREE.Vector3(0, Math.max(3.6, (start.y - end.y) * 0.48), 0));
      const curve = new THREE.CubicBezierCurve3(start.clone(), cp1, cp2, end.clone());
      const lineGeo = new THREE.BufferGeometry().setFromPoints(curve.getPoints(32));
      const hex = netColorMap.get(edge.networkId) ?? '#9de7e2';
      const baseOpacity = edge.active ? (theme === 'dark' ? 0.28 : 0.36) : 0.12;
      const lineMat = new THREE.LineBasicMaterial({
        color: new THREE.Color(hex),
        transparent: true,
        opacity: baseOpacity,
      });
      scene.add(new THREE.Line(lineGeo, lineMat));
      disposables.push(lineGeo, lineMat);
      lineRefs.push({ idA: edge.networkId, idB: edge.target, mat: lineMat, baseOpacity });

      if (edge.active) {
        const pulseMat = new THREE.MeshBasicMaterial({
          color: new THREE.Color(hex),
          transparent: true,
          opacity: 0.85,
        });
        const pulseMesh = new THREE.Mesh(pulseGeo, pulseMat);
        scene.add(pulseMesh);
        disposables.push(pulseMat);
        pulses.push({ mesh: pulseMesh, curve, progress: (idx * 0.21) % 1, edge });
      }
    });

    // Bound Peer Arcs (laterally + vertically lane-separated ribbons so curves never bundle or overlap)
    const peerPulses: Array<{ mesh: THREE.Mesh; curve: THREE.Curve<THREE.Vector3>; progress: number }> = [];
    const targetLaneCounter = new Map<string, number>();

    (filteredGraph.peerLinks ?? []).forEach((peer, idx) => {
      const start = containerPositions.get(peer.sourceId);
      const end = containerPositions.get(peer.targetId);
      if (!start || !end) return;

      const cSrc = containerById.get(peer.sourceId);
      const cDst = containerById.get(peer.targetId);
      const sameStack = Boolean(cSrc?.stack && cSrc.stack === cDst?.stack);

      // Assign deterministic distinct lateral + elevation slot per shared corridor/endpoint
      const corridorKey = sameStack
        ? `stack:${cSrc?.stack}`
        : `target:${peer.targetId}`;
      const laneIdx = targetLaneCounter.get(corridorKey) ?? 0;
      targetLaneCounter.set(corridorKey, laneIdx + 1);

      const chordXZ = new THREE.Vector3(end.x - start.x, 0, end.z - start.z);
      if (chordXZ.lengthSq() < 0.001) chordXZ.set(1, 0, 0);
      chordXZ.normalize();

      // Lateral normal pointing outward from scene center so cross-stack ribbons fan cleanly outward
      const perp = new THREE.Vector3(-chordXZ.z, 0, chordXZ.x);
      const midXZ = new THREE.Vector3((start.x + end.x) * 0.5, 0, (start.z + end.z) * 0.5);
      if (perp.dot(midXZ) < 0) perp.negate();

      const lateralBow = sameStack
        ? 0.55 + laneIdx * 0.75
        : 1.35 + laneIdx * 1.45;
      const archLift = sameStack
        ? 1.55 + (laneIdx % 3) * 0.85
        : (peer.kind === 'env_ref' ? 3.1 : 2.3) + (laneIdx % 4) * 1.15;

      const cp1 = start
        .clone()
        .lerp(end, 0.28)
        .addScaledVector(perp, lateralBow);
      cp1.y += archLift;

      const cp2 = start
        .clone()
        .lerp(end, 0.72)
        .addScaledVector(perp, lateralBow);
      cp2.y += archLift;

      const curve = new THREE.CubicBezierCurve3(start.clone(), cp1, cp2, end.clone());
      const lineGeo = new THREE.BufferGeometry().setFromPoints(curve.getPoints(34));
      const peerHex = peer.kind === 'env_ref' ? '#ecbeea' : '#f9f378';
      const baseOpacity = peer.active ? 0.94 : 0.36;
      const lineMat = new THREE.LineBasicMaterial({
        color: new THREE.Color(peerHex),
        transparent: true,
        opacity: baseOpacity,
      });
      scene.add(new THREE.Line(lineGeo, lineMat));
      disposables.push(lineGeo, lineMat);
      lineRefs.push({ idA: peer.sourceId, idB: peer.targetId, mat: lineMat, baseOpacity });

      if (peer.active) {
        const pMat = new THREE.MeshBasicMaterial({
          color: new THREE.Color(peerHex),
          transparent: true,
          opacity: 0.95,
        });
        const pMesh = new THREE.Mesh(pulseGeo, pMat);
        pMesh.scale.setScalar(1.05);
        scene.add(pMesh);
        disposables.push(pMat);
        peerPulses.push({ mesh: pMesh, curve, progress: (idx * 0.31) % 1 });
      }
    });

    // Interaction
    const raycaster = new THREE.Raycaster();
    const pointer = new THREE.Vector2();
    let hoveredId: string | null = null;
    let pointerDownPos = { x: 0, y: 0 };

    const onPointerMove = (evt: PointerEvent) => {
      const rect = renderer.domElement.getBoundingClientRect();
      pointer.x = ((evt.clientX - rect.left) / rect.width) * 2 - 1;
      pointer.y = -((evt.clientY - rect.top) / rect.height) * 2 + 1;
      raycaster.setFromCamera(pointer, camera);

      const hits = raycaster.intersectObjects(
        nodeRefs.map((n) => n.mesh),
        false
      );
      if (hits.length > 0) {
        const found = nodeRefs.find((n) => n.mesh === hits[0].object);
        if (found) {
          hoveredId = found.id;
          renderer.domElement.style.cursor = 'pointer';
          setHovered({
            label: found.label,
            sublabel: found.sublabel,
            x: evt.clientX - rect.left,
            y: evt.clientY - rect.top,
          });
          return;
        }
      }
      hoveredId = null;
      renderer.domElement.style.cursor = 'grab';
      setHovered(null);
    };

    const onPointerDown = (evt: PointerEvent) => {
      pointerDownPos = { x: evt.clientX, y: evt.clientY };
    };

    const onPointerUp = (evt: PointerEvent) => {
      if (Math.hypot(evt.clientX - pointerDownPos.x, evt.clientY - pointerDownPos.y) > 6) return;
      const rect = renderer.domElement.getBoundingClientRect();
      pointer.x = ((evt.clientX - rect.left) / rect.width) * 2 - 1;
      pointer.y = -((evt.clientY - rect.top) / rect.height) * 2 + 1;
      raycaster.setFromCamera(pointer, camera);

      const hits = raycaster.intersectObjects(
        nodeRefs.map((n) => n.mesh),
        false
      );
      if (hits.length === 0) return;

      const data = hits[0].object.userData as { kind: 'network' | 'container'; id: string };
      if (data.kind === 'network') {
        const net = filteredGraph.networks.find((n) => n.id === data.id);
        if (net) setSelected({ kind: 'network', network: net });
      } else {
        const cont = filteredGraph.containers.find((c) => c.id === data.id);
        if (cont) setSelected({ kind: 'container', container: cont });
      }
    };

    renderer.domElement.addEventListener('pointermove', onPointerMove);
    renderer.domElement.addEventListener('pointerdown', onPointerDown);
    renderer.domElement.addEventListener('pointerup', onPointerUp);

    const resizeObserver = new ResizeObserver((entries) => {
      const box = entries[0]?.contentRect;
      if (!box || box.width === 0 || box.height === 0) return;
      camera.aspect = box.width / box.height;
      camera.updateProjectionMatrix();
      renderer.setSize(box.width, box.height);
    });
    resizeObserver.observe(containerEl);

    let rafId = 0;
    const clock = new THREE.Clock();

    const animate = () => {
      rafId = requestAnimationFrame(animate);
      const dt = Math.min(0.05, clock.getDelta());
      const elapsed = clock.elapsedTime;

      controls.autoRotate = autoRotateRef.current;
      controls.update();

      const sel = selectedRef.current;
      const activeFocusId =
        hoveredId ??
        (sel?.kind === 'container'
          ? sel.container.id
          : sel?.kind === 'network'
            ? sel.network.id
            : null);

      const connectedSet = new Set<string>();
      if (activeFocusId) {
        connectedSet.add(activeFocusId);
        for (const e of filteredGraph.edges) {
          if (e.networkId === activeFocusId || e.target === activeFocusId) {
            connectedSet.add(e.networkId);
            connectedSet.add(e.target);
          }
        }
        for (const p of filteredGraph.peerLinks ?? []) {
          if (p.sourceId === activeFocusId || p.targetId === activeFocusId) {
            connectedSet.add(p.sourceId);
            connectedSet.add(p.targetId);
          }
        }
      }

      for (const node of nodeRefs) {
        const isFocus = !activeFocusId || connectedSet.has(node.id);
        const targetScale = hoveredId === node.id ? 1.25 : 1.0;
        node.mesh.scale.setScalar(THREE.MathUtils.lerp(node.mesh.scale.x, targetScale, 0.14));
        node.mesh.rotation.y += dt * (node.kind === 'network' ? 0.35 : 0.22);
        if (node.kind === 'container') {
          node.mesh.position.y = node.position.y + Math.sin(elapsed * 1.3 + node.position.x) * 0.12;
        }
        if (node.ring) node.ring.rotation.z += dt * 0.5;

        node.sprite.visible = showLabelsRef.current || (Boolean(activeFocusId) && isFocus);
        (node.sprite.material as THREE.SpriteMaterial).opacity = isFocus ? 1 : 0.24;
      }

      for (const lr of lineRefs) {
        if (!activeFocusId) {
          lr.mat.opacity = lr.baseOpacity;
        } else {
          const isLineFocus = connectedSet.has(lr.idA) && connectedSet.has(lr.idB);
          lr.mat.opacity = isLineFocus ? 0.96 : 0.06;
        }
      }

      for (const pulse of pulses) {
        const bps = trafficMapRef.current.get(pulse.edge.id) ?? pulse.edge.trafficBps;
        const speedFactor = 0.2 + Math.min(0.8, Math.log10(Math.max(1000, bps)) * 0.11);
        pulse.progress = (pulse.progress + dt * speedFactor) % 1;
        pulse.mesh.position.copy(pulse.curve.getPointAt(pulse.progress));
      }

      for (const pp of peerPulses) {
        pp.progress = (pp.progress + dt * 0.42) % 1;
        pp.mesh.position.copy(pp.curve.getPointAt(pp.progress));
      }

      renderer.render(scene, camera);
    };
    animate();

    return () => {
      cancelAnimationFrame(rafId);
      resizeObserver.disconnect();
      renderer.domElement.removeEventListener('pointermove', onPointerMove);
      renderer.domElement.removeEventListener('pointerdown', onPointerDown);
      renderer.domElement.removeEventListener('pointerup', onPointerUp);
      controls.dispose();
      for (const d of disposables) d.dispose();
      renderer.dispose();
    };
  }, [topologyKey]);

  const totalTraffic = useMemo(
    () => (filteredGraph?.edges ?? []).reduce((sum, e) => sum + e.trafficBps, 0),
    [filteredGraph]
  );

  return (
    <div
      className="liquid-glass"
      style={{
        position: 'relative',
        height: '100%',
        borderRadius: 24,
        overflow: 'hidden',
      }}
    >
      <div ref={mountRef} style={{ position: 'absolute', inset: 0 }} />

      {/* Top Controls Bar */}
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
          <div className="mono" style={{ fontSize: 11, color: 'var(--ink-secondary)', paddingRight: 4 }}>
            {filteredGraph?.edges.length ?? 0} bridges · {filteredGraph?.peerLinks?.length ?? 0} peer links ·{' '}
            {formatBps(totalTraffic)}
          </div>
          <button
            type="button"
            className={`glass-btn ${showLabels ? 'active' : ''}`}
            style={{ padding: '4px 8px', fontSize: 11 }}
            onClick={() => setShowLabels((v) => !v)}
            title="Toggle 3D floating labels"
          >
            <Tag size={12} /> Labels
          </button>
          <button
            type="button"
            className={`glass-btn ${autoRotate ? 'active' : ''}`}
            style={{ padding: '4px 9px', fontSize: 11 }}
            onClick={() => setAutoRotate((v) => !v)}
          >
            {autoRotate ? <Pause size={12} /> : <Play size={12} />}
            Orbit
          </button>
          <button
            type="button"
            className="glass-btn"
            style={{ padding: '4px 9px', fontSize: 11 }}
            onClick={() => setResetTick((t) => t + 1)}
          >
            <RotateCcw size={12} />
            Reset
          </button>
        </div>
      </div>

      {/* Hover Tooltip */}
      <AnimatePresence>
        {hovered && (
          <motion.div
            initial={{ opacity: 0, scale: 0.94 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.14 }}
            className="liquid-glass-elevated"
            style={{
              position: 'absolute',
              left: Math.min(hovered.x + 16, (mountRef.current?.clientWidth ?? 600) - 240),
              top: Math.max(66, hovered.y - 16),
              pointerEvents: 'none',
              padding: '7px 11px',
              borderRadius: 12,
              zIndex: 10,
            }}
          >
            <div style={{ fontSize: 12.5, fontWeight: 750 }}>{hovered.label}</div>
            <div className="mono" style={{ fontSize: 11, color: 'var(--ink-muted)' }}>
              {hovered.sublabel}
            </div>
          </motion.div>
        )}
      </AnimatePresence>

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
          <Network size={13} /> Top Tier = Docker Networks
        </span>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <Box size={13} /> Mid Islands = Bound Stacks · Outer Ring = Standalone
        </span>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <Activity size={13} /> Yellow/Pink Arcs = Bound Dependencies &amp; Env Refs
        </span>
      </div>

      {/* Selected Node Card */}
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
