import { Bell, Plus, Send, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import type {
  AlertDestination,
  AlertKind,
  AlertRule,
  AlertTriggerEvent,
  DestinationKind,
} from '../../../shared/types';
import { api, formatRelativeCreated } from '../api/client';

interface NotificationsViewProps {
  onCountChange?: (unread: number) => void;
}

export function NotificationsView({ onCountChange }: NotificationsViewProps) {
  const [tab, setTab] = useState<'alerts' | 'destinations' | 'history'>('alerts');
  const [filter, setFilter] = useState<'all' | 'enabled' | 'paused'>('all');
  const [rules, setRules] = useState<AlertRule[]>([]);
  const [destinations, setDestinations] = useState<AlertDestination[]>([]);
  const [events, setEvents] = useState<AlertTriggerEvent[]>([]);
  const [showAddAlert, setShowAddAlert] = useState(false);
  const [newRule, setNewRule] = useState({
    name: '',
    kind: 'log' as AlertKind,
    containerFilter: '*',
    expression: 'level == "error"',
    cooldownSeconds: 300,
  });
  const [newDest, setNewDest] = useState({
    name: '',
    kind: 'discord' as DestinationKind,
    url: '',
  });
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  const load = async () => {
    const res = await api.getAlerts();
    setRules(res.rules);
    setDestinations(res.destinations);
    setEvents(res.events);
    onCountChange?.(res.unreadCount);
  };

  useEffect(() => {
    void load();
    void api.markAlertsRead().then(() => onCountChange?.(0));
  }, []);

  const visibleRules = rules.filter((r) => {
    if (filter === 'enabled') return r.enabled;
    if (filter === 'paused') return !r.enabled;
    return true;
  });

  const handleAddRule = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newRule.name.trim() || !newRule.expression.trim()) return;
    await api.saveAlert({
      name: newRule.name.trim(),
      kind: newRule.kind,
      containerFilter: newRule.containerFilter.trim() || '*',
      expression: newRule.expression.trim(),
      cooldownSeconds: newRule.cooldownSeconds,
      enabled: true,
    });
    setNewRule({ name: '', kind: 'log', containerFilter: '*', expression: 'level == "error"', cooldownSeconds: 300 });
    setShowAddAlert(false);
    await load();
  };

  const handleAddDest = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newDest.name.trim() || !newDest.url.trim()) return;
    await api.addDestination({
      name: newDest.name.trim(),
      kind: newDest.kind,
      url: newDest.url.trim(),
      enabled: true,
    });
    setNewDest({ name: '', kind: 'discord', url: '' });
    await load();
  };

  return (
    <div style={{ height: '100%', overflowY: 'auto', paddingRight: 4 }}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 14, paddingBottom: 16 }}>
        {/* Header */}
        <div className="liquid-glass" style={{ borderRadius: 22, padding: '16px 20px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 12 }}>
          <div>
            <h2 style={{ margin: 0, fontSize: 19, fontWeight: 800, display: 'flex', alignItems: 'center', gap: 9 }}>
              <Bell size={19} /> Notifications &amp; Alert Rules
            </h2>
            <p style={{ margin: '3px 0 0', fontSize: 12.5, color: 'var(--ink-muted)' }}>
              Configure local Docker event, resource metric, and log alerts + webhook destinations (no cloud required).
            </p>
          </div>
          <div style={{ display: 'flex', gap: 6 }}>
            <button type="button" className={`glass-btn ${tab === 'alerts' ? 'active' : ''}`} onClick={() => setTab('alerts')}>
              Alerts ({rules.length})
            </button>
            <button type="button" className={`glass-btn ${tab === 'destinations' ? 'active' : ''}`} onClick={() => setTab('destinations')}>
              Destinations ({destinations.length})
            </button>
            <button type="button" className={`glass-btn ${tab === 'history' ? 'active' : ''}`} onClick={() => setTab('history')}>
              Triggered ({events.length})
            </button>
          </div>
        </div>

        {statusMsg && (
          <div className="liquid-glass-subtle mono" style={{ borderRadius: 14, padding: '9px 14px', fontSize: 12 }}>
            {statusMsg}
          </div>
        )}

        {tab === 'alerts' && (
          <>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <div style={{ display: 'flex', gap: 6 }}>
                <button type="button" className={`glass-btn ${filter === 'all' ? 'active' : ''}`} onClick={() => setFilter('all')}>
                  All ({rules.length})
                </button>
                <button type="button" className={`glass-btn ${filter === 'enabled' ? 'active' : ''}`} onClick={() => setFilter('enabled')}>
                  Enabled ({rules.filter((r) => r.enabled).length})
                </button>
                <button type="button" className={`glass-btn ${filter === 'paused' ? 'active' : ''}`} onClick={() => setFilter('paused')}>
                  Paused ({rules.filter((r) => !r.enabled).length})
                </button>
              </div>
              <button type="button" className="glass-btn active" onClick={() => setShowAddAlert((v) => !v)}>
                <Plus size={14} /> Add alert
              </button>
            </div>

            {showAddAlert && (
              <form onSubmit={handleAddRule} className="liquid-glass" style={{ borderRadius: 18, padding: 16, display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 10 }}>
                <input className="glass-input" placeholder="Alert name" value={newRule.name} onChange={(e) => setNewRule({ ...newRule, name: e.target.value })} required />
                <select className="glass-input" value={newRule.kind} onChange={(e) => setNewRule({ ...newRule, kind: e.target.value as AlertKind })}>
                  <option value="log">Log filter</option>
                  <option value="metric">Metric</option>
                  <option value="event">Docker Event</option>
                </select>
                <input className="glass-input mono" placeholder="Container (* or name)" value={newRule.containerFilter} onChange={(e) => setNewRule({ ...newRule, containerFilter: e.target.value })} />
                <input className="glass-input mono" placeholder='e.g. cpu > 80 or level == "error"' value={newRule.expression} onChange={(e) => setNewRule({ ...newRule, expression: e.target.value })} required />
                <button type="submit" className="glass-btn active">Save Rule</button>
              </form>
            )}

            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              {visibleRules.map((rule) => (
                <div key={rule.id} className="liquid-glass" style={{ borderRadius: 18, padding: '14px 16px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                      <strong style={{ fontSize: 14.5 }}>{rule.name}</strong>
                      <span className="mono" style={{ fontSize: 10.5, padding: '2px 8px', borderRadius: 999, background: 'var(--code-bg)', textTransform: 'uppercase' }}>
                        {rule.kind}
                      </span>
                      <span className="mono" style={{ fontSize: 11, color: 'var(--ink-muted)' }}>
                        {rule.cooldownSeconds}s cooldown
                      </span>
                    </div>
                    <div className="mono" style={{ fontSize: 11.5, marginTop: 6, display: 'flex', gap: 10, flexWrap: 'wrap', color: 'var(--ink-secondary)' }}>
                      <span>Containers: <strong>{rule.containerFilter}</strong></span>
                      <span>Expr: <code>{rule.expression}</code></span>
                      <span style={{ color: 'var(--ink-muted)' }}>
                        Triggered: {rule.triggeredCount}x {rule.lastTriggeredAt ? `(${formatRelativeCreated(rule.lastTriggeredAt)})` : ''}
                      </span>
                    </div>
                  </div>

                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <button
                      type="button"
                      className={`glass-btn ${rule.enabled ? 'active' : ''}`}
                      onClick={() => void api.toggleAlert(rule.id, !rule.enabled).then(load)}
                    >
                      {rule.enabled ? 'Enabled' : 'Paused'}
                    </button>
                    <button
                      type="button"
                      className="glass-btn"
                      onClick={() => void api.deleteAlert(rule.id).then(load)}
                      title="Delete rule"
                      style={{ padding: 7 }}
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </>
        )}

        {tab === 'destinations' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <form onSubmit={handleAddDest} className="liquid-glass" style={{ borderRadius: 18, padding: 16, display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: 10 }}>
              <input className="glass-input" placeholder="Destination name (e.g. Ops Discord)" value={newDest.name} onChange={(e) => setNewDest({ ...newDest, name: e.target.value })} required />
              <select className="glass-input" value={newDest.kind} onChange={(e) => setNewDest({ ...newDest, kind: e.target.value as DestinationKind })}>
                <option value="discord">Discord Webhook</option>
                <option value="slack">Slack Webhook</option>
                <option value="ntfy">ntfy Topic URL</option>
                <option value="webhook">Generic JSON Webhook</option>
              </select>
              <input className="glass-input mono" placeholder="https://..." value={newDest.url} onChange={(e) => setNewDest({ ...newDest, url: e.target.value })} required />
              <button type="submit" className="glass-btn active">
                <Plus size={14} /> Add Destination
              </button>
            </form>

            {destinations.length === 0 ? (
              <div className="liquid-glass" style={{ borderRadius: 18, padding: 28, textAlign: 'center', color: 'var(--ink-muted)', fontSize: 13 }}>
                No webhook destinations configured yet. Triggered alerts are still recorded in the Triggered tab.
              </div>
            ) : (
              destinations.map((d) => (
                <div key={d.id} className="liquid-glass" style={{ borderRadius: 16, padding: '12px 16px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                  <div>
                    <div style={{ fontWeight: 750, fontSize: 14 }}>{d.name}</div>
                    <div className="mono" style={{ fontSize: 11.5, color: 'var(--ink-muted)' }}>
                      {d.kind.toUpperCase()} · {d.url}
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <button
                      type="button"
                      className="glass-btn"
                      onClick={async () => {
                        const res = await api.testDestination(d.id);
                        setStatusMsg(res.ok ? `Test notification sent to "${d.name}"` : `Failed: ${res.error}`);
                      }}
                    >
                      <Send size={12} /> Test
                    </button>
                    <button type="button" className="glass-btn" onClick={() => void api.deleteDestination(d.id).then(load)}>
                      <Trash2 size={13} />
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>
        )}

        {tab === 'history' && (
          <div className="liquid-glass" style={{ borderRadius: 18, padding: 14, display: 'flex', flexDirection: 'column', gap: 8 }}>
            {events.length === 0 ? (
              <div style={{ padding: 28, textAlign: 'center', color: 'var(--ink-muted)', fontSize: 13 }}>
                No alert events triggered yet in this session.
              </div>
            ) : (
              events.map((ev) => (
                <div key={ev.id} className="liquid-glass-subtle" style={{ borderRadius: 13, padding: '10px 12px', display: 'flex', justifyContent: 'space-between', gap: 10 }}>
                  <div>
                    <strong style={{ fontSize: 13 }}>{ev.ruleName}</strong> ·{' '}
                    <span className="mono" style={{ fontSize: 12 }}>{ev.containerName}</span>
                    <div className="mono" style={{ fontSize: 11.5, color: 'var(--ink-secondary)', marginTop: 2 }}>
                      {ev.summary}
                    </div>
                  </div>
                  <span className="mono" style={{ fontSize: 11, color: 'var(--ink-muted)', flexShrink: 0 }}>
                    {new Date(ev.timestamp).toLocaleTimeString()}
                  </span>
                </div>
              ))
            )}
          </div>
        )}
      </div>
    </div>
  );
}
