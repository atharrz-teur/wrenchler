import {
  ArrowUpCircle,
  HardDrive,
  Info,
  ListFilter,
  Lock,
  PanelLeft,
  Plus,
  RefreshCw,
  Server,
  Sliders,
  Trash2,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import type {
  ContainerSummary,
  ContainerUpdateInfo,
  HostHealthStatus,
  HostKind,
  PruneScheduleConfig,
  SecuritySettings,
  UpdateScheduleConfig,
} from '../../../shared/types';
import { api, formatBytes, formatRelativeCreated } from '../api/client';
import { DEFAULT_UI_PREFS, type WrenchlerUiPrefs } from '../utils/prefs';

interface SettingsViewProps {
  theme: 'light' | 'dark';
  onChangeTheme: (t: 'light' | 'dark') => void;
  uiPrefs: WrenchlerUiPrefs;
  onChangeUiPrefs: (next: WrenchlerUiPrefs) => void;
  containers: ContainerSummary[];
  updatesMap: Record<string, ContainerUpdateInfo>;
  onCheckUpdates: () => void;
  onUpdateContainer: (id: string) => void;
  onHostsChanged: () => void;
}

type Section = 'general' | 'logs' | 'sidebar' | 'security' | 'hosts' | 'updates' | 'storage' | 'about';

const SECTIONS: Array<{ id: Section; label: string; icon: typeof Sliders }> = [
  { id: 'general', label: 'General', icon: Sliders },
  { id: 'logs', label: 'Logs', icon: ListFilter },
  { id: 'sidebar', label: 'Sidebar', icon: PanelLeft },
  { id: 'security', label: 'Security', icon: Lock },
  { id: 'hosts', label: 'Hosts', icon: Server },
  { id: 'updates', label: 'Updates', icon: ArrowUpCircle },
  { id: 'storage', label: 'Auto-Prune', icon: HardDrive },
  { id: 'about', label: 'About', icon: Info },
];

export function SettingsView({
  theme,
  onChangeTheme,
  uiPrefs,
  onChangeUiPrefs,
  containers,
  updatesMap,
  onCheckUpdates,
  onUpdateContainer,
  onHostsChanged,
}: SettingsViewProps) {
  const [section, setSection] = useState<Section>('general');
  const [security, setSecurity] = useState<SecuritySettings & { hasPassword: boolean }>({
    authEnabled: false,
    username: 'admin',
    enableActions: true,
    enableShell: true,
    hasPassword: false,
  });
  const [newPassword, setNewPassword] = useState('');
  const [hosts, setHosts] = useState<HostHealthStatus[]>([]);
  const [newHost, setNewHost] = useState({
    name: '',
    kind: 'wrenchler_agent' as HostKind,
    endpoint: 'http://192.168.1.10:8080',
    token: '',
  });
  const [pruneSched, setPruneSched] = useState<PruneScheduleConfig | null>(null);
  const [updateSched, setUpdateSched] = useState<UpdateScheduleConfig | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const loadConfig = async () => {
    const [cfg, hRes] = await Promise.all([api.getConfig(), api.getHosts()]);
    setSecurity({ ...cfg.security, hasPassword: cfg.hasPassword });
    setPruneSched(cfg.pruneSchedule);
    setUpdateSched(cfg.updateSchedule);
    setHosts(hRes.hosts);
  };

  useEffect(() => {
    void loadConfig();
  }, []);

  const saveSecurity = async (patch: Parameters<typeof api.updateSecurity>[0]) => {
    setNotice(null);
    try {
      const res = await api.updateSecurity(patch);
      setSecurity({ ...res.security, hasPassword: res.hasPassword });
      setNewPassword('');
      setNotice('Security settings saved.');
    } catch (err) {
      setNotice((err as Error).message);
    }
  };

  const namedVolumeContainers = containers.filter((c) => c.hasNamedVolume);

  return (
    <div className="liquid-glass" style={{ height: '100%', borderRadius: 22, display: 'flex', overflow: 'hidden' }}>
      {/* Left Settings Nav */}
      <aside style={{ width: 200, borderRight: '1px solid var(--glass-border)', padding: 12, display: 'flex', flexDirection: 'column', gap: 4, flexShrink: 0 }}>
        <div style={{ padding: '6px 10px 10px', fontSize: 16, fontWeight: 800 }}>Settings</div>
        {SECTIONS.map((s) => {
          const Icon = s.icon;
          const active = section === s.id;
          return (
            <button
              key={s.id}
              type="button"
              onClick={() => setSection(s.id)}
              className={`glass-btn ${active ? 'active' : ''}`}
              style={{
                justifyContent: 'flex-start',
                background: active ? 'var(--pill-active-bg)' : 'transparent',
                borderColor: active ? 'var(--pill-active-border)' : 'transparent',
                boxShadow: active ? undefined : 'none',
              }}
            >
              <Icon size={14} />
              {s.label}
            </button>
          );
        })}
        <div style={{ marginTop: 'auto' }}>
          <button
            type="button"
            className="glass-btn"
            style={{ width: '100%', fontSize: 11.5 }}
            onClick={() => onChangeUiPrefs({ ...DEFAULT_UI_PREFS })}
          >
            Reset UI defaults
          </button>
        </div>
      </aside>

      {/* Right Settings Body */}
      <div style={{ flex: 1, minWidth: 0, overflowY: 'auto', padding: 20, display: 'flex', flexDirection: 'column', gap: 14 }}>
        {notice && (
          <div className="liquid-glass-subtle mono" style={{ borderRadius: 12, padding: '8px 12px', fontSize: 12 }}>
            {notice}
          </div>
        )}

        {section === 'general' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <h3 style={{ margin: 0 }}>General Preferences</h3>
            <div className="liquid-glass-subtle" style={{ borderRadius: 16, padding: 14, display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
              <div>
                <strong>Theme</strong>
                <div style={{ fontSize: 12, color: 'var(--ink-muted)' }}>Pastel Liquid Glass Light or Midnight Dark</div>
              </div>
              <div style={{ display: 'flex', gap: 6 }}>
                <button type="button" className={`glass-btn ${theme === 'light' ? 'active' : ''}`} onClick={() => onChangeTheme('light')}>Light</button>
                <button type="button" className={`glass-btn ${theme === 'dark' ? 'active' : ''}`} onClick={() => onChangeTheme('dark')}>Dark</button>
              </div>
            </div>

            <div className="liquid-glass-subtle" style={{ borderRadius: 16, padding: 14, display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
              <div>
                <strong>Follow recreated containers</strong>
                <div style={{ fontSize: 12, color: 'var(--ink-muted)' }}>Automatically re-attach log stream when a container is updated or recreated</div>
              </div>
              <button
                type="button"
                className={`glass-btn ${uiPrefs.followRecreated ? 'active' : ''}`}
                onClick={() => onChangeUiPrefs({ ...uiPrefs, followRecreated: !uiPrefs.followRecreated })}
              >
                {uiPrefs.followRecreated ? 'Enabled' : 'Off'}
              </button>
            </div>

            <div className="liquid-glass-subtle" style={{ borderRadius: 16, padding: 14, display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
              <div>
                <strong>Show stdout / stderr labels</strong>
                <div style={{ fontSize: 12, color: 'var(--ink-muted)' }}>Display stream origin badge beside each log line</div>
              </div>
              <button
                type="button"
                className={`glass-btn ${uiPrefs.showStreamLabels ? 'active' : ''}`}
                onClick={() => onChangeUiPrefs({ ...uiPrefs, showStreamLabels: !uiPrefs.showStreamLabels })}
              >
                {uiPrefs.showStreamLabels ? 'Shown' : 'Hidden'}
              </button>
            </div>
          </div>
        )}

        {section === 'logs' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <h3 style={{ margin: 0 }}>Log Display &amp; Formatting</h3>
            <div
              className="mono"
              style={{
                borderRadius: 16,
                padding: uiPrefs.compactMode ? '8px 10px' : '12px 14px',
                background: 'var(--terminal-bg)',
                border: '1px solid var(--glass-border)',
                fontSize: uiPrefs.fontSize === 'small' ? 11 : uiPrefs.fontSize === 'large' ? 13.5 : 12.2,
              }}
            >
              <div>{uiPrefs.showTimestamps && <span style={{ color: 'var(--ink-muted)' }}>16:12:04 </span>}<strong>INFO</strong> HTTP GET /api/networks/map status=200 latency=4ms</div>
              <div style={uiPrefs.highlightErrorRows ? { background: 'rgba(236, 190, 234, 0.2)', borderRadius: 6, paddingInline: 4 } : undefined}>
                {uiPrefs.showTimestamps && <span style={{ color: 'var(--ink-muted)' }}>16:12:05 </span>}<strong style={{ color: 'var(--status-err)' }}>ERROR</strong> Upstream connection timeout {uiPrefs.foldRepeated && <span style={{ fontSize: 10, padding: '1px 6px', borderRadius: 999, background: 'var(--pill-active-bg)' }}>×3</span>}
              </div>
            </div>

            <div className="liquid-glass-subtle" style={{ borderRadius: 16, padding: 14, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <strong>Font size</strong>
              <div style={{ display: 'flex', gap: 6 }}>
                {(['small', 'medium', 'large'] as const).map((sz) => (
                  <button key={sz} type="button" className={`glass-btn ${uiPrefs.fontSize === sz ? 'active' : ''}`} onClick={() => onChangeUiPrefs({ ...uiPrefs, fontSize: sz })} style={{ textTransform: 'capitalize' }}>
                    {sz}
                  </button>
                ))}
              </div>
            </div>

            <div className="liquid-glass-subtle" style={{ borderRadius: 16, padding: 14, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <strong>Line style</strong>
              <div style={{ display: 'flex', gap: 6 }}>
                {(['raw', 'readable'] as const).map((st) => (
                  <button key={st} type="button" className={`glass-btn ${uiPrefs.lineStyle === st ? 'active' : ''}`} onClick={() => onChangeUiPrefs({ ...uiPrefs, lineStyle: st })} style={{ textTransform: 'capitalize' }}>
                    {st}
                  </button>
                ))}
              </div>
            </div>

            {(
              [
                ['foldRepeated', 'Fold repeated consecutive lines (×N)'],
                ['compactMode', 'Compact row spacing'],
                ['showTimestamps', 'Show timestamps'],
                ['softWrap', 'Soft wrap long log lines'],
                ['highlightErrorRows', 'Highlight error & fatal rows'],
              ] as Array<[keyof WrenchlerUiPrefs, string]>
            ).map(([key, label]) => (
              <div key={key} className="liquid-glass-subtle" style={{ borderRadius: 16, padding: 13, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <strong>{label}</strong>
                <button
                  type="button"
                  className={`glass-btn ${uiPrefs[key] ? 'active' : ''}`}
                  onClick={() => onChangeUiPrefs({ ...uiPrefs, [key]: !uiPrefs[key] })}
                >
                  {uiPrefs[key] ? 'On' : 'Off'}
                </button>
              </div>
            ))}
          </div>
        )}

        {section === 'sidebar' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <h3 style={{ margin: 0 }}>Sidebar Preferences</h3>
            <div className="liquid-glass-subtle" style={{ borderRadius: 16, padding: 14, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <div>
                <strong>Show stopped containers</strong>
                <div style={{ fontSize: 12, color: 'var(--ink-muted)' }}>Include exited/created containers in the left tree by default</div>
              </div>
              <button
                type="button"
                className={`glass-btn ${uiPrefs.showStoppedContainers ? 'active' : ''}`}
                onClick={() => onChangeUiPrefs({ ...uiPrefs, showStoppedContainers: !uiPrefs.showStoppedContainers })}
              >
                {uiPrefs.showStoppedContainers ? 'Shown' : 'Running only'}
              </button>
            </div>
          </div>
        )}

        {section === 'security' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <h3 style={{ margin: 0 }}>Security &amp; Access Controls</h3>
            <div className="liquid-glass-subtle" style={{ borderRadius: 16, padding: 15, display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <div>
                  <strong>Simple Login Authentication</strong>
                  <div style={{ fontSize: 12, color: 'var(--ink-muted)' }}>
                    Require username &amp; password (cookie HMAC session) to access Wrenchler API &amp; UI
                  </div>
                </div>
                <button
                  type="button"
                  className={`glass-btn ${security.authEnabled ? 'active' : ''}`}
                  onClick={() =>
                    void saveSecurity({
                      authEnabled: !security.authEnabled,
                      username: security.username,
                      password: newPassword || undefined,
                    })
                  }
                >
                  {security.authEnabled ? 'Login On' : 'Login Off'}
                </button>
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr auto', gap: 8 }}>
                <input
                  className="glass-input"
                  value={security.username}
                  onChange={(e) => setSecurity({ ...security, username: e.target.value })}
                  placeholder="Username"
                />
                <input
                  type="password"
                  className="glass-input"
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  placeholder={security.hasPassword ? 'New password (optional)' : 'Set password'}
                />
                <button
                  type="button"
                  className="glass-btn active"
                  onClick={() =>
                    void saveSecurity({
                      username: security.username,
                      password: newPassword || undefined,
                    })
                  }
                >
                  Save Credentials
                </button>
              </div>
            </div>

            <div className="liquid-glass-subtle" style={{ borderRadius: 16, padding: 14, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <div>
                <strong>Start, stop, restart, update &amp; prune actions</strong>
                <div style={{ fontSize: 12, color: 'var(--ink-muted)' }}>Allow lifecycle mutations from the web UI</div>
              </div>
              <button
                type="button"
                className={`glass-btn ${security.enableActions ? 'active' : ''}`}
                onClick={() => void saveSecurity({ enableActions: !security.enableActions })}
              >
                {security.enableActions ? 'Allowed' : 'Disabled'}
              </button>
            </div>

            <div className="liquid-glass-subtle" style={{ borderRadius: 16, padding: 14, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <div>
                <strong>Container Shell &amp; Attach</strong>
                <div style={{ fontSize: 12, color: 'var(--ink-muted)' }}>Allow interactive PTY shell sessions and non-interactive exec</div>
              </div>
              <button
                type="button"
                className={`glass-btn ${security.enableShell ? 'active' : ''}`}
                onClick={() => void saveSecurity({ enableShell: !security.enableShell })}
              >
                {security.enableShell ? 'Allowed' : 'Disabled'}
              </button>
            </div>
          </div>
        )}

        {section === 'hosts' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <h3 style={{ margin: 0 }}>Connected Docker Hosts</h3>
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                await api.addHost(newHost);
                setNewHost({ name: '', kind: 'wrenchler_agent', endpoint: 'http://', token: '' });
                await loadConfig();
                onHostsChanged();
              }}
              className="liquid-glass-subtle"
              style={{ borderRadius: 16, padding: 14, display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 8 }}
            >
              <input className="glass-input" placeholder="Host name (e.g. VPS-2)" value={newHost.name} onChange={(e) => setNewHost({ ...newHost, name: e.target.value })} required />
              <select className="glass-input" value={newHost.kind} onChange={(e) => setNewHost({ ...newHost, kind: e.target.value as HostKind })}>
                <option value="wrenchler_agent">Wrenchler Agent (HTTP/S)</option>
                <option value="docker_tcp">Docker TCP Socket (2375)</option>
              </select>
              <input className="glass-input mono" placeholder="http://192.168.1.10:8080" value={newHost.endpoint} onChange={(e) => setNewHost({ ...newHost, endpoint: e.target.value })} required />
              <button type="submit" className="glass-btn active">
                <Plus size={13} /> Add Host
              </button>
            </form>

            {hosts.map((h) => (
              <div key={h.id} className="liquid-glass-subtle" style={{ borderRadius: 15, padding: '12px 14px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10 }}>
                <div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <strong>{h.name}</strong>
                    <span className="mono" style={{ fontSize: 10.5, padding: '2px 8px', borderRadius: 999, background: h.connected ? 'rgba(195,238,121,0.34)' : 'rgba(236,190,234,0.35)' }}>
                      {h.connected ? 'ONLINE' : 'OFFLINE'}
                    </span>
                  </div>
                  <div className="mono" style={{ fontSize: 11, color: 'var(--ink-muted)', marginTop: 2 }}>
                    {h.kind} · {h.endpoint} · {h.containerCount} containers {h.dockerVersion ? `· Docker ${h.dockerVersion}` : ''}
                  </div>
                </div>
                {h.id !== 'local' && (
                  <button
                    type="button"
                    className="glass-btn"
                    onClick={async () => {
                      await api.removeHost(h.id);
                      await loadConfig();
                      onHostsChanged();
                    }}
                  >
                    <Trash2 size={13} />
                  </button>
                )}
              </div>
            ))}
          </div>
        )}

        {section === 'updates' && updateSched && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
              <h3 style={{ margin: 0 }}>Open-Source Image Updates</h3>
              <div style={{ display: 'flex', gap: 6 }}>
                <button type="button" className="glass-btn" onClick={onCheckUpdates}>
                  <RefreshCw size={12} /> Check Updates
                </button>
                <button
                  type="button"
                  className="glass-btn active"
                  onClick={async () => {
                    const res = await api.runUpdatesNow();
                    setNotice(`Checked ${res.checkedCount} containers · Updated ${res.updatedCount} container(s).`);
                    await loadConfig();
                    onCheckUpdates();
                  }}
                >
                  Run Scheduled Updates Now
                </button>
              </div>
            </div>

            <div className="liquid-glass-subtle" style={{ borderRadius: 16, padding: 14, display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <div>
                  <strong>Update automatically</strong>
                  <div style={{ fontSize: 12, color: 'var(--ink-muted)' }}>Checks public registries at quiet hour and recreates updated containers with automatic rollback</div>
                </div>
                <button
                  type="button"
                  className={`glass-btn ${updateSched.enabled ? 'active' : ''}`}
                  onClick={() => void api.updateUpdateSchedule({ enabled: !updateSched.enabled }).then(setUpdateSched)}
                >
                  {updateSched.enabled ? 'Enabled' : 'Off'}
                </button>
              </div>

              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <select className="glass-input" style={{ width: 170 }} value={updateSched.cadence} onChange={(e) => void api.updateUpdateSchedule({ cadence: e.target.value as 'daily' | 'weekly' }).then(setUpdateSched)}>
                  <option value="daily">Daily</option>
                  <option value="weekly">Weekly on Sunday</option>
                </select>
                <select className="glass-input mono" style={{ width: 120 }} value={updateSched.hour} onChange={(e) => void api.updateUpdateSchedule({ hour: Number(e.target.value) }).then(setUpdateSched)}>
                  {Array.from({ length: 24 }, (_, h) => (
                    <option key={h} value={h}>{String(h).padStart(2, '0')}:00</option>
                  ))}
                </select>
                <select className="glass-input" style={{ width: 'min(260px, 100%)' }} value={updateSched.scope} onChange={(e) => void api.updateUpdateSchedule({ scope: e.target.value as UpdateScheduleConfig['scope'] }).then(setUpdateSched)}>
                  <option value="wrenchler_only">Wrenchler only</option>
                  <option value="labelled">Labelled (dev.wrenchler.update=auto)</option>
                  <option value="all_open_source">All open-source (unless =off)</option>
                </select>
              </div>
            </div>

            {namedVolumeContainers.length > 0 && (
              <div className="liquid-glass-subtle" style={{ borderRadius: 14, padding: '10px 13px', borderColor: 'rgba(249, 243, 120, 0.7)' }}>
                <strong style={{ fontSize: 12.5 }}>
                  Named-Volume Safety Notice ({namedVolumeContainers.length} container{namedVolumeContainers.length === 1 ? '' : 's'})
                </strong>
                <div className="mono" style={{ fontSize: 11, color: 'var(--ink-muted)', marginTop: 3 }}>
                  {namedVolumeContainers.map((c) => c.name).join(', ')} keep persistent data in named Docker volumes. Label <code>dev.wrenchler.update=off</code> to exclude databases from major version bumps.
                </div>
              </div>
            )}

            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {containers.map((c) => {
                const u = updatesMap[c.id];
                return (
                  <div key={c.id} className="liquid-glass-subtle" style={{ borderRadius: 13, padding: '9px 12px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, minWidth: 0 }}>
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <strong style={{ fontSize: 13, display: 'block', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{c.name}</strong>
                      <div className="mono" style={{ fontSize: 11, color: 'var(--ink-muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{c.image}</div>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
                      <span className="mono" style={{ fontSize: 10.5, padding: '2px 8px', borderRadius: 999, background: 'var(--code-bg)', whiteSpace: 'nowrap' }}>
                        {u ? u.status.replace('_', ' ').toUpperCase() : 'UNCHECKED'}
                      </span>
                      {u?.isOpenSource && (
                        <button type="button" className={`glass-btn ${u.status === 'update_available' ? 'active' : ''}`} style={{ padding: '4px 9px', fontSize: 11, whiteSpace: 'nowrap' }} onClick={() => onUpdateContainer(c.id)}>
                          Update
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {section === 'storage' && pruneSched && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
              <h3 style={{ margin: 0 }}>Scheduled Auto-Prune</h3>
              <button
                type="button"
                className="glass-btn active"
                onClick={async () => {
                  const res = await api.runPruneNow();
                  setNotice(`Auto-prune freed ${formatBytes(res.reclaimedBytes)} (${res.deletedCount} items).`);
                  await loadConfig();
                }}
              >
                Run Scheduled Prune Now
              </button>
            </div>
            <div className="liquid-glass-subtle" style={{ borderRadius: 16, padding: 14, display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <div>
                  <strong>Clean up automatically</strong>
                  <div style={{ fontSize: 12, color: 'var(--ink-muted)' }}>
                    Prunes selected unused Docker resources on schedule. Named volumes are never auto-deleted.
                  </div>
                </div>
                <button
                  type="button"
                  className={`glass-btn ${pruneSched.enabled ? 'active' : ''}`}
                  onClick={() => void api.updatePruneSchedule({ enabled: !pruneSched.enabled }).then(setPruneSched)}
                >
                  {pruneSched.enabled ? 'Enabled' : 'Off'}
                </button>
              </div>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <select className="glass-input" style={{ width: 170 }} value={pruneSched.cadence} onChange={(e) => void api.updatePruneSchedule({ cadence: e.target.value as 'daily' | 'weekly' }).then(setPruneSched)}>
                  <option value="daily">Daily</option>
                  <option value="weekly">Weekly on Sunday</option>
                </select>
                <select className="glass-input mono" style={{ width: 120 }} value={pruneSched.hour} onChange={(e) => void api.updatePruneSchedule({ hour: Number(e.target.value) }).then(setPruneSched)}>
                  {Array.from({ length: 24 }, (_, h) => (
                    <option key={h} value={h}>{String(h).padStart(2, '0')}:00</option>
                  ))}
                </select>
              </div>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <button type="button" className={`glass-btn ${pruneSched.includeDanglingImages ? 'active' : ''}`} onClick={() => void api.updatePruneSchedule({ includeDanglingImages: !pruneSched.includeDanglingImages }).then(setPruneSched)}>
                  Dangling Images
                </button>
                <button type="button" className={`glass-btn ${pruneSched.includeStoppedContainers ? 'active' : ''}`} onClick={() => void api.updatePruneSchedule({ includeStoppedContainers: !pruneSched.includeStoppedContainers }).then(setPruneSched)}>
                  Stopped Containers
                </button>
                <button type="button" className={`glass-btn ${pruneSched.includeBuildCache ? 'active' : ''}`} onClick={() => void api.updatePruneSchedule({ includeBuildCache: !pruneSched.includeBuildCache }).then(setPruneSched)}>
                  Build Cache
                </button>
              </div>
              {pruneSched.lastRunAt && (
                <div className="mono" style={{ fontSize: 11.5, color: 'var(--ink-muted)' }}>
                  Last run {formatRelativeCreated(pruneSched.lastRunAt)} · freed {formatBytes(pruneSched.lastReclaimedBytes ?? 0)}
                </div>
              )}
            </div>
          </div>
        )}

        {section === 'about' && (
          <div className="liquid-glass-subtle" style={{ borderRadius: 18, padding: 18, display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
              <img src="/wrenchler-nobg.png" alt="Wrenchler" style={{ width: 42, height: 42 }} />
              <div>
                <h3 style={{ margin: 0 }}>Wrenchler</h3>
                <div className="mono" style={{ fontSize: 12, color: 'var(--ink-muted)' }}>
                  Local-Only Docker Observability · 2D/3D Network Map · Thermal Hardware Telemetry
                </div>
              </div>
            </div>
            <div style={{ fontSize: 13, color: 'var(--ink-secondary)', lineHeight: 1.6 }}>
              Wrenchler operates 100% locally against your Docker socket and hardware sensors without cloud dependencies, remote beacons, or telemetry leaks.
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
