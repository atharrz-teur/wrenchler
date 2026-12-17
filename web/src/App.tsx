import { motion } from 'framer-motion';
import {
  ArrowUpCircle,
  Bell,
  Box,
  Cpu,
  HardDrive,
  LayoutGrid,
  LogOut,
  Moon,
  Network,
  PanelLeftClose,
  PanelLeftOpen,
  ScrollText,
  Settings,
  ShieldCheck,
  Sun,
  Thermometer,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  AuthSessionState,
  ContainerSummary,
  ContainerUpdateInfo,
  DeviceTelemetry,
  DockerDiskUsageReport,
  HostHealthStatus,
  NetworkMapGraph,
} from '../../shared/types';
import { api, formatBytes, setApiHostId } from './api/client';
import { CommandPalette } from './components/CommandPalette';
import { ContainerInspector } from './components/ContainerInspector';
import { DeviceMonitorView } from './components/DeviceMonitorView';
import { GlassDialogProvider, useGlassDialog } from './components/GlassDialog';
import { HostOverview } from './components/HostOverview';
import { LiquidBackground } from './components/LiquidBackground';
import { LoginGate } from './components/LoginGate';
import { LogViewer } from './components/LogViewer';
import { NetworkMapView } from './components/NetworkMapView';
import { NotificationsView } from './components/NotificationsView';
import { ReclaimableExplorer } from './components/ReclaimableExplorer';
import { SettingsView } from './components/SettingsView';
import { Sidebar } from './components/Sidebar';
import { SqlAnalyticsDrawer } from './components/SqlAnalyticsDrawer';
import { TerminalModal } from './components/TerminalModal';
import { loadUiPrefs, saveUiPrefs, type WrenchlerUiPrefs } from './utils/prefs';

type ActiveTab = 'logs' | 'network' | 'device' | 'notifications' | 'settings';

export function App() {
  return (
    <GlassDialogProvider>
      <AppShell />
    </GlassDialogProvider>
  );
}

function AppShell() {
  const dialog = useGlassDialog();
  const [theme, setTheme] = useState<'light' | 'dark'>(() => {
    const saved = localStorage.getItem('wrenchler-theme');
    return saved === 'dark' ? 'dark' : 'light';
  });
  const [uiPrefs, setUiPrefs] = useState<WrenchlerUiPrefs>(() => loadUiPrefs());

  const [session, setSession] = useState<AuthSessionState | null>(null);
  const [activeTab, setActiveTab] = useState<ActiveTab>('logs');
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);

  const [activeHostId, setActiveHostId] = useState('local');
  const [hosts, setHosts] = useState<HostHealthStatus[]>([]);
  const [dockerConnected, setDockerConnected] = useState(true);
  const [containers, setContainers] = useState<ContainerSummary[]>([]);
  const [selectedIds, setSelectedIds] = useState<string[]>(() => {
    const cParam = new URLSearchParams(window.location.search).get('c');
    return cParam ? [cParam] : [];
  });
  const [mergedGroup, setMergedGroup] = useState<{ ids: string[]; label: string } | null>(null);

  const [inspectId, setInspectId] = useState<string | null>(null);
  const [terminalTarget, setTerminalTarget] = useState<{
    id: string;
    name: string;
    mode: 'shell' | 'attach';
  } | null>(null);
  const [sqlScope, setSqlScope] = useState<{ ids?: string[]; label: string } | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);

  const [networkGraph, setNetworkGraph] = useState<NetworkMapGraph | null>(null);
  const [telemetry, setTelemetry] = useState<DeviceTelemetry | null>(null);
  const [diskReport, setDiskReport] = useState<DockerDiskUsageReport | null>(null);
  const [explorerOpen, setExplorerOpen] = useState(false);
  const [updatesMap, setUpdatesMap] = useState<Record<string, ContainerUpdateInfo>>({});
  const [checkingUpdates, setCheckingUpdates] = useState(false);
  const [updatingId, setUpdatingId] = useState<string | null>(null);
  const [unreadAlerts, setUnreadAlerts] = useState(0);

  const prevContainersRef = useRef<ContainerSummary[]>([]);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    localStorage.setItem('wrenchler-theme', theme);
  }, [theme]);

  const handleUpdateUiPrefs = (next: WrenchlerUiPrefs) => {
    setUiPrefs(next);
    saveUiPrefs(next);
  };

  const refreshSession = useCallback(async () => {
    try {
      const s = await api.getSession();
      setSession(s);
    } catch {
      setSession({
        authRequired: false,
        authenticated: true,
        enableActions: true,
        enableShell: true,
      });
    }
  }, []);

  useEffect(() => {
    void refreshSession();
  }, [refreshSession]);

  const isAuthenticated = Boolean(session && (!session.authRequired || session.authenticated));

  const refreshHosts = useCallback(async () => {
    if (!isAuthenticated) return;
    try {
      const res = await api.getHosts();
      setHosts(res.hosts);
    } catch {
      // ignore
    }
  }, [isAuthenticated]);

  const refreshContainers = useCallback(async () => {
    if (!isAuthenticated) return;
    try {
      const res = await api.listContainers();
      setDockerConnected(res.dockerConnected);

      // Follow recreated containers automatically by matching container name
      setSelectedIds((prev) => {
        if (prev.length === 0) return prev;
        const nextIds: string[] = [];
        for (const id of prev) {
          if (res.containers.some((c) => c.id === id)) {
            nextIds.push(id);
          } else if (uiPrefs.followRecreated) {
            const old = prevContainersRef.current.find((c) => c.id === id);
            const replacement = old
              ? res.containers.find((c) => c.name === old.name)
              : undefined;
            if (replacement) nextIds.push(replacement.id);
          }
        }
        return nextIds;
      });

      prevContainersRef.current = res.containers;
      setContainers(res.containers);
    } catch {
      // ignore transient poll failures
    }
  }, [isAuthenticated, uiPrefs.followRecreated]);

  const refreshNetworkMap = useCallback(async () => {
    if (!isAuthenticated) return;
    try {
      setNetworkGraph(await api.getNetworkMap());
    } catch {
      // ignore
    }
  }, [isAuthenticated]);

  const refreshTelemetry = useCallback(async () => {
    if (!isAuthenticated) return;
    try {
      setTelemetry(await api.getDeviceTelemetry());
    } catch {
      // ignore
    }
  }, [isAuthenticated]);

  const refreshDiskUsage = useCallback(async () => {
    if (!isAuthenticated) return;
    try {
      setDiskReport(await api.getDockerDiskUsage());
    } catch {
      // ignore
    }
  }, [isAuthenticated]);

  const refreshUpdates = useCallback(
    async (force = false) => {
      if (!isAuthenticated) return;
      setCheckingUpdates(true);
      try {
        const res = await api.getContainerUpdates(force);
        const map: Record<string, ContainerUpdateInfo> = {};
        for (const u of res.updates) {
          map[u.containerId] = u;
        }
        setUpdatesMap(map);
      } catch {
        // ignore
      } finally {
        setCheckingUpdates(false);
      }
    },
    [isAuthenticated]
  );

  const refreshAlertsCount = useCallback(async () => {
    if (!isAuthenticated) return;
    try {
      const res = await api.getAlerts();
      setUnreadAlerts(res.unreadCount);
    } catch {
      // ignore
    }
  }, [isAuthenticated]);

  useEffect(() => {
    if (!isAuthenticated) return;
    void refreshHosts();
    void refreshContainers();
    void refreshNetworkMap();
    void refreshTelemetry();
    void refreshDiskUsage();
    void refreshUpdates(false);
    void refreshAlertsCount();

    const timer = setInterval(() => {
      void refreshContainers();
      if (activeTab === 'network') void refreshNetworkMap();
      void refreshTelemetry();
    }, 2400);

    const slowTimer = setInterval(() => {
      void refreshDiskUsage();
      void refreshAlertsCount();
    }, 15000);

    return () => {
      clearInterval(timer);
      clearInterval(slowTimer);
    };
  }, [
    isAuthenticated,
    activeHostId,
    activeTab,
    refreshHosts,
    refreshContainers,
    refreshNetworkMap,
    refreshTelemetry,
    refreshDiskUsage,
    refreshUpdates,
    refreshAlertsCount,
  ]);

  // Global keyboard shortcuts: Ctrl+K (command palette), S (SQL analytics)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPaletteOpen((v) => !v);
        return;
      }
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (e.key.toLowerCase() === 's' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        if (activeTab === 'logs') {
          e.preventDefault();
          const ids = mergedGroup?.ids ?? (selectedIds.length > 0 ? selectedIds : undefined);
          const label =
            mergedGroup?.label ??
            (selectedIds.length === 1
              ? containers.find((c) => c.id === selectedIds[0])?.name ?? 'Container'
              : 'All Host Containers');
          setSqlScope({ ids, label });
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeTab, mergedGroup, selectedIds, containers]);

  const handleChangeHost = (nextHostId: string) => {
    setApiHostId(nextHostId);
    setActiveHostId(nextHostId);
    setSelectedIds([]);
    setMergedGroup(null);
  };

  const handleGoHome = () => {
    setSelectedIds([]);
    setMergedGroup(null);
    setActiveTab('logs');
  };

  const handleSelectSingle = (id: string) => {
    setMergedGroup(null);
    setSelectedIds([id]);
    setActiveTab('logs');
  };

  const handleToggleSplit = (id: string) => {
    setMergedGroup(null);
    setSelectedIds((prev) => {
      if (prev.includes(id)) {
        return prev.length > 1 ? prev.filter((x) => x !== id) : prev;
      }
      return prev.length >= 4 ? [...prev.slice(1), id] : [...prev, id];
    });
    setActiveTab('logs');
  };

  const handleMergeStack = (ids: string[], label: string) => {
    setSelectedIds([]);
    setMergedGroup({ ids, label });
    setActiveTab('logs');
  };

  const handleMergeAll = () => {
    const runningIds = containers.filter((c) => c.state === 'running').map((c) => c.id);
    const ids = runningIds.length > 0 ? runningIds : containers.map((c) => c.id);
    setSelectedIds([]);
    setMergedGroup({ ids, label: `All Host Logs (${ids.length} containers)` });
    setActiveTab('logs');
  };

  const handleUpdateContainer = async (id: string) => {
    if (session && !session.enableActions) {
      await dialog.alert({
        title: 'Actions Disabled',
        message: 'Container actions are disabled in Security settings.',
        tone: 'danger',
      });
      return;
    }
    const c = containers.find((item) => item.id === id);
    if (!c) return;
    const ok = await dialog.confirm({
      title: 'Update & Recreate Container',
      message: `Pull latest "${c.image}" and recreate "${c.name}" in place? Automatic rollback triggers if startup fails.`,
      confirmLabel: 'Pull & Recreate',
      cancelLabel: 'Cancel',
      tone: 'warning',
    });
    if (!ok) return;
    setUpdatingId(id);
    try {
      await api.updateContainer(id);
      await Promise.all([refreshContainers(), refreshNetworkMap(), refreshDiskUsage(), refreshUpdates(true)]);
    } catch (err) {
      await dialog.alert({
        title: 'Update Failed',
        message: (err as Error).message,
        tone: 'danger',
      });
    } finally {
      setUpdatingId(null);
    }
  };

  if (!session) {
    return (
      <div style={{ position: 'relative', height: '100vh', width: '100vw', overflow: 'hidden' }}>
        <LiquidBackground theme={theme} />
      </div>
    );
  }

  if (session.authRequired && !session.authenticated) {
    return (
      <div style={{ position: 'relative', height: '100vh', width: '100vw', overflow: 'hidden' }}>
        <LiquidBackground theme={theme} />
        <LoginGate onSuccess={() => void refreshSession()} />
      </div>
    );
  }

  const peakTemp = telemetry?.thermals.reduce((m, t) => Math.max(m, t.celsius), 0) ?? 0;
  const availableUpdatesCount = Object.values(updatesMap).filter(
    (u) => u.status === 'update_available'
  ).length;

  const tabs: Array<{ id: ActiveTab; label: string; icon: typeof ScrollText }> = [
    {
      id: 'logs',
      label: selectedIds.length > 0 || mergedGroup ? 'Live Logs' : 'Overview',
      icon: selectedIds.length > 0 || mergedGroup ? ScrollText : LayoutGrid,
    },
    { id: 'network', label: 'Network Map', icon: Network },
    { id: 'device', label: 'Device & Thermals', icon: Cpu },
    { id: 'notifications', label: 'Alerts', icon: Bell },
    { id: 'settings', label: 'Settings', icon: Settings },
  ];

  return (
    <div style={{ position: 'relative', height: '100vh', width: '100vw', overflow: 'hidden' }}>
      <LiquidBackground theme={theme} />

      <div
        style={{
          position: 'relative',
          zIndex: 1,
          height: '100%',
          display: 'flex',
          gap: 14,
          padding: 14,
        }}
      >
        <Sidebar
          containers={containers}
          dockerConnected={dockerConnected}
          hosts={hosts}
          activeHostId={activeHostId}
          onChangeHost={handleChangeHost}
          updatesMap={updatesMap}
          selectedIds={selectedIds}
          showStoppedDefault={uiPrefs.showStoppedContainers}
          onSelectSingle={handleSelectSingle}
          onToggleSplit={handleToggleSplit}
          onMergeStack={handleMergeStack}
          onMergeAll={handleMergeAll}
          onOpenCommandPalette={() => setPaletteOpen(true)}
          onInspect={setInspectId}
          onGoHome={handleGoHome}
          collapsed={sidebarCollapsed}
        />

        <main style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 12 }}>
          {/* Liquid Glass Top Navigation Bar */}
          <header
            className="liquid-glass"
            style={{
              borderRadius: 20,
              padding: '8px 12px',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 10,
              flexWrap: 'wrap',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="glass-btn"
                onClick={() => setSidebarCollapsed((v) => !v)}
                title={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
                style={{ padding: 7 }}
              >
                {sidebarCollapsed ? <PanelLeftOpen size={16} /> : <PanelLeftClose size={16} />}
              </button>

              {/* Liquid Pill Nav */}
              <nav
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 4,
                  padding: 3,
                  borderRadius: 15,
                  background: 'var(--glass-bg-subtle)',
                  border: '1px solid var(--glass-border)',
                  flexWrap: 'wrap',
                }}
              >
                {tabs.map((tab) => {
                  const Icon = tab.icon;
                  const active = activeTab === tab.id;
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      onClick={() => setActiveTab(tab.id)}
                      style={{
                        position: 'relative',
                        border: 'none',
                        background: 'transparent',
                        color: 'var(--ink-primary)',
                        padding: '6px 12px',
                        borderRadius: 12,
                        fontSize: 12.5,
                        fontWeight: 700,
                        cursor: 'pointer',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 6,
                      }}
                    >
                      {active && (
                        <motion.span
                          layoutId="wrenchler-active-tab"
                          transition={{ type: 'spring', stiffness: 380, damping: 32 }}
                          style={{
                            position: 'absolute',
                            inset: 0,
                            borderRadius: 12,
                            background: 'var(--pill-active-bg)',
                            border: '1px solid var(--pill-active-border)',
                            boxShadow: 'inset 0 1px 0 var(--glass-specular)',
                            zIndex: 0,
                          }}
                        />
                      )}
                      <Icon size={14} style={{ position: 'relative', zIndex: 1 }} />
                      <span style={{ position: 'relative', zIndex: 1 }}>{tab.label}</span>
                      {tab.id === 'notifications' && unreadAlerts > 0 && (
                        <span
                          className="mono"
                          style={{
                            position: 'relative',
                            zIndex: 1,
                            fontSize: 10,
                            padding: '1px 5px',
                            borderRadius: 999,
                            background: '#ecbeea',
                            color: '#191528',
                            fontWeight: 800,
                          }}
                        >
                          {unreadAlerts}
                        </span>
                      )}
                    </button>
                  );
                })}
              </nav>

              {(selectedIds.length > 0 || mergedGroup) && activeTab === 'logs' && (
                <button
                  type="button"
                  className="glass-btn"
                  onClick={handleGoHome}
                  style={{ fontSize: 11.5, padding: '6px 10px' }}
                  title="Clear selection and return to Host Overview"
                >
                  <LayoutGrid size={13} /> Overview
                </button>
              )}
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
              {availableUpdatesCount > 0 && (
                <button
                  type="button"
                  className="glass-btn active mono"
                  onClick={() => setActiveTab('settings')}
                  style={{ fontSize: 11.5 }}
                  title="Open-source container image updates available"
                >
                  <ArrowUpCircle size={13} />
                  {availableUpdatesCount} update{availableUpdatesCount === 1 ? '' : 's'}
                </button>
              )}

              <button
                type="button"
                className="glass-btn mono"
                onClick={() => {
                  void refreshDiskUsage();
                  setExplorerOpen(true);
                }}
                style={{ fontSize: 11.5 }}
                title="Open Storage & Reclaimable Junk Explorer"
              >
                <HardDrive size={13} />
                {formatBytes(diskReport?.reclaimableBytes ?? 0)} junk
              </button>

              {telemetry && (
                <button
                  type="button"
                  className="glass-btn mono"
                  onClick={() => setActiveTab('device')}
                  style={{ fontSize: 11.5 }}
                  title="Peak Host Temp — Open Device & Thermals for Global Stats"
                >
                  <Thermometer size={13} />
                  {peakTemp.toFixed(1)}°C
                </button>
              )}

              <span
                className="glass-btn"
                style={{
                  cursor: 'default',
                  fontSize: 11.5,
                  background: dockerConnected
                    ? 'rgba(157, 231, 226, 0.24)'
                    : 'rgba(236, 190, 234, 0.34)',
                }}
                title="Direct Docker Engine socket status"
              >
                <Box size={13} />
                {dockerConnected ? 'Docker Live' : 'Docker Offline'}
              </span>

              <span
                className="glass-btn"
                style={{ cursor: 'default', fontSize: 11.5, background: 'rgba(195, 238, 121, 0.24)' }}
                title="Cloud features intentionally omitted — 100% local"
              >
                <ShieldCheck size={13} />
                Local-Only
              </span>

              <button
                type="button"
                className="glass-btn"
                onClick={() => setTheme((t) => (t === 'light' ? 'dark' : 'light'))}
                title={`Switch to ${theme === 'light' ? 'Dark' : 'Light'} Mode`}
              >
                {theme === 'light' ? <Moon size={14} /> : <Sun size={14} />}
                {theme === 'light' ? 'Dark' : 'Light'}
              </button>

              {session.authRequired && (
                <button
                  type="button"
                  className="glass-btn"
                  onClick={() => void api.logout().then(refreshSession)}
                  title={`Logout (${session.username})`}
                >
                  <LogOut size={14} />
                </button>
              )}
            </div>
          </header>

          {/* Active Workspace */}
          <div style={{ flex: 1, minHeight: 0 }}>
            {activeTab === 'logs' &&
              (selectedIds.length === 0 && !mergedGroup ? (
                <HostOverview
                  containers={containers}
                  telemetry={telemetry}
                  diskReport={diskReport}
                  dockerConnected={dockerConnected}
                  hosts={hosts}
                  updatesMap={updatesMap}
                  checkingUpdates={checkingUpdates}
                  updatingId={updatingId}
                  onCheckUpdates={() => void refreshUpdates(true)}
                  onUpdateContainer={(id) => void handleUpdateContainer(id)}
                  onSelectContainer={handleSelectSingle}
                  onToggleSplit={handleToggleSplit}
                  onInspect={setInspectId}
                  onOpenExplorer={() => {
                    void refreshDiskUsage();
                    setExplorerOpen(true);
                  }}
                  onOpenCommandPalette={() => setPaletteOpen(true)}
                />
              ) : (
                <LogViewer
                  containers={containers}
                  selectedIds={selectedIds}
                  mergedGroup={mergedGroup}
                  uiPrefs={uiPrefs}
                  enableShell={session.enableShell}
                  onRemovePane={(id) => setSelectedIds((prev) => prev.filter((x) => x !== id))}
                  onClearMergedGroup={() => setMergedGroup(null)}
                  onReplacePane={(oldId, newId) =>
                    setSelectedIds((prev) => prev.map((x) => (x === oldId ? newId : x)))
                  }
                  onInspect={setInspectId}
                  onOpenTerminal={(id, mode) => {
                    const c = containers.find((item) => item.id === id);
                    setTerminalTarget({ id, name: c?.name ?? id, mode });
                  }}
                  onOpenSql={(ids, label) => setSqlScope({ ids, label })}
                />
              ))}

            {activeTab === 'network' && (
              <NetworkMapView
                graph={networkGraph}
                theme={theme}
                onOpenLogs={(id) => {
                  setMergedGroup(null);
                  setSelectedIds([id]);
                  setActiveTab('logs');
                }}
                onInspect={setInspectId}
              />
            )}

            {activeTab === 'device' && <DeviceMonitorView telemetry={telemetry} />}
            {activeTab === 'notifications' && (
              <NotificationsView onCountChange={setUnreadAlerts} />
            )}
            {activeTab === 'settings' && (
              <SettingsView
                theme={theme}
                onChangeTheme={setTheme}
                uiPrefs={uiPrefs}
                onChangeUiPrefs={handleUpdateUiPrefs}
                containers={containers}
                updatesMap={updatesMap}
                onCheckUpdates={() => void refreshUpdates(true)}
                onUpdateContainer={(id) => void handleUpdateContainer(id)}
                onHostsChanged={() => {
                  void refreshHosts();
                  void refreshSession();
                }}
              />
            )}
          </div>
        </main>
      </div>

      <ContainerInspector
        containerId={inspectId}
        enableActions={session.enableActions}
        enableShell={session.enableShell}
        onClose={() => setInspectId(null)}
        onActionDone={() => {
          void refreshContainers();
          void refreshNetworkMap();
          void refreshDiskUsage();
        }}
        onOpenTerminal={(id, mode) => {
          const c = containers.find((item) => item.id === id);
          setTerminalTarget({ id, name: c?.name ?? id, mode });
        }}
        onUpdatedContainer={(newId) => {
          setInspectId(newId);
          void refreshUpdates(true);
        }}
      />

      <TerminalModal
        containerId={terminalTarget?.id ?? null}
        containerName={terminalTarget?.name ?? ''}
        initialMode={terminalTarget?.mode ?? 'shell'}
        onClose={() => setTerminalTarget(null)}
      />

      <SqlAnalyticsDrawer
        open={sqlScope !== null}
        containerIds={sqlScope?.ids}
        scopeLabel={sqlScope?.label ?? 'Host'}
        onClose={() => setSqlScope(null)}
      />

      <CommandPalette
        open={paletteOpen}
        containers={containers}
        onClose={() => setPaletteOpen(false)}
        onSelectContainer={handleSelectSingle}
        onMergeStack={handleMergeStack}
        onMergeAll={handleMergeAll}
        onNavigate={(target) => {
          if (target === 'overview') handleGoHome();
          else setActiveTab(target);
        }}
      />

      <ReclaimableExplorer
        open={explorerOpen}
        hostname={telemetry?.host.hostname ?? 'local-host'}
        report={diskReport}
        onClose={() => setExplorerOpen(false)}
        onRefresh={refreshDiskUsage}
      />
    </div>
  );
}

export default App;
