import { AnimatePresence, motion } from 'framer-motion';
import {
  Bell,
  Cpu,
  Layers,
  LayoutGrid,
  Network,
  ScrollText,
  Search,
  Settings,
  X,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { ContainerSummary } from '../../../shared/types';

interface CommandPaletteProps {
  open: boolean;
  containers: ContainerSummary[];
  onClose: () => void;
  onSelectContainer: (id: string) => void;
  onMergeStack: (ids: string[], label: string) => void;
  onMergeAll: () => void;
  onNavigate: (tab: 'overview' | 'network' | 'device' | 'notifications' | 'settings') => void;
}

interface PaletteItem {
  id: string;
  title: string;
  subtitle: string;
  group: string;
  icon: typeof ScrollText;
  action: () => void;
}

export function CommandPalette({
  open,
  containers,
  onClose,
  onSelectContainer,
  onMergeStack,
  onMergeAll,
  onNavigate,
}: CommandPaletteProps) {
  const [query, setQuery] = useState('');
  const [cursor, setCursor] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open) {
      setQuery('');
      setCursor(0);
      setTimeout(() => inputRef.current?.focus(), 30);
    }
  }, [open]);

  const items = useMemo(() => {
    const list: PaletteItem[] = [
      {
        id: 'nav-overview',
        title: 'Host & Containers Overview',
        subtitle: 'Return to host histograms and sortable container table',
        group: 'Navigation',
        icon: LayoutGrid,
        action: () => onNavigate('overview'),
      },
      {
        id: 'nav-merge-all',
        title: 'Merge All Host Container Logs',
        subtitle: `Stream all ${containers.filter((c) => c.state === 'running').length} running containers together`,
        group: 'Navigation',
        icon: Layers,
        action: onMergeAll,
      },
      {
        id: 'nav-network',
        title: '2D / 3D Docker Network Map',
        subtitle: 'Explore networks, Compose clusters, and bound container links',
        group: 'Navigation',
        icon: Network,
        action: () => onNavigate('network'),
      },
      {
        id: 'nav-device',
        title: 'Device & Thermals Monitor',
        subtitle: 'CPU cores, hwmon thermal gauges, memory, disks & fans',
        group: 'Navigation',
        icon: Cpu,
        action: () => onNavigate('device'),
      },
      {
        id: 'nav-alerts',
        title: 'Notifications & Alert Rules',
        subtitle: 'Event/metric/log rules and webhook destinations',
        group: 'Navigation',
        icon: Bell,
        action: () => onNavigate('notifications'),
      },
      {
        id: 'nav-settings',
        title: 'Settings (Security, Hosts, Updates, Storage)',
        subtitle: 'Configure login, multi-host connections, schedules & log UI',
        group: 'Navigation',
        icon: Settings,
        action: () => onNavigate('settings'),
      },
    ];

    const stacks = new Map<string, ContainerSummary[]>();
    for (const c of containers) {
      if (c.stack) {
        const arr = stacks.get(c.stack) ?? [];
        arr.push(c);
        stacks.set(c.stack, arr);
      }
    }
    for (const [stackName, members] of stacks.entries()) {
      if (members.length > 1) {
        list.push({
          id: `stack-${stackName}`,
          title: `Merge stack: ${stackName}`,
          subtitle: `${members.length} containers (${members.map((m) => m.name).join(', ')})`,
          group: 'Stacks',
          icon: Layers,
          action: () => onMergeStack(members.map((m) => m.id), stackName),
        });
      }
    }

    for (const c of containers) {
      list.push({
        id: `c-${c.id}`,
        title: c.name,
        subtitle: `${c.image} · ${c.status}`,
        group: 'Containers',
        icon: ScrollText,
        action: () => onSelectContainer(c.id),
      });
    }

    const q = query.trim().toLowerCase();
    if (!q) return list.slice(0, 18);
    return list
      .filter(
        (i) =>
          i.title.toLowerCase().includes(q) ||
          i.subtitle.toLowerCase().includes(q) ||
          i.group.toLowerCase().includes(q)
      )
      .slice(0, 18);
  }, [containers, query, onNavigate, onMergeAll, onMergeStack, onSelectContainer]);

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setCursor((c) => Math.min(items.length - 1, c + 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setCursor((c) => Math.max(0, c - 1));
    } else if (e.key === 'Enter' && items[cursor]) {
      e.preventDefault();
      items[cursor].action();
      onClose();
    } else if (e.key === 'Escape') {
      onClose();
    }
  };

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          onClick={onClose}
          style={{
            position: 'fixed',
            inset: 0,
            zIndex: 80,
            background: 'rgba(10, 8, 22, 0.44)',
            backdropFilter: 'blur(7px)',
            display: 'flex',
            justifyContent: 'center',
            alignItems: 'flex-start',
            paddingTop: '11vh',
            paddingInline: 16,
          }}
        >
          <motion.div
            initial={{ opacity: 0, scale: 0.96, y: -10 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.96, y: -10 }}
            onClick={(e) => e.stopPropagation()}
            className="liquid-glass-elevated"
            style={{
              width: 'min(580px, 100%)',
              borderRadius: 22,
              overflow: 'hidden',
              display: 'flex',
              flexDirection: 'column',
            }}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 10,
                padding: '12px 15px',
                borderBottom: '1px solid var(--glass-border)',
              }}
            >
              <Search size={16} style={{ color: 'var(--ink-muted)' }} />
              <input
                ref={inputRef}
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setCursor(0);
                }}
                onKeyDown={handleKeyDown}
                placeholder="Jump to container, stack, or page..."
                style={{
                  flex: 1,
                  border: 'none',
                  outline: 'none',
                  background: 'transparent',
                  color: 'var(--ink-primary)',
                  fontSize: 14,
                  fontFamily: 'inherit',
                }}
              />
              <button type="button" className="glass-btn" style={{ padding: 5 }} onClick={onClose}>
                <X size={14} />
              </button>
            </div>

            <div style={{ maxHeight: 390, overflowY: 'auto', padding: 8, display: 'flex', flexDirection: 'column', gap: 4 }}>
              {items.length === 0 ? (
                <div style={{ padding: 24, textAlign: 'center', fontSize: 13, color: 'var(--ink-muted)' }}>
                  No matching containers or commands
                </div>
              ) : (
                items.map((item, idx) => {
                  const Icon = item.icon;
                  const active = idx === cursor;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onMouseEnter={() => setCursor(idx)}
                      onClick={() => {
                        item.action();
                        onClose();
                      }}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 10,
                        padding: '9px 11px',
                        borderRadius: 13,
                        border: `1px solid ${active ? 'var(--pill-active-border)' : 'transparent'}`,
                        background: active ? 'var(--pill-active-bg)' : 'transparent',
                        color: 'var(--ink-primary)',
                        cursor: 'pointer',
                        textAlign: 'left',
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
                        <Icon size={15} style={{ flexShrink: 0 }} />
                        <div style={{ minWidth: 0 }}>
                          <div style={{ fontWeight: 700, fontSize: 13 }}>{item.title}</div>
                          <div
                            className="mono"
                            style={{
                              fontSize: 10.8,
                              color: 'var(--ink-muted)',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                            }}
                          >
                            {item.subtitle}
                          </div>
                        </div>
                      </div>
                      <span className="mono" style={{ fontSize: 10, color: 'var(--ink-muted)', flexShrink: 0 }}>
                        {item.group}
                      </span>
                    </button>
                  );
                })
              )}
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
