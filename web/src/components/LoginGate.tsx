import { motion } from 'framer-motion';
import { KeyRound, Lock, User } from 'lucide-react';
import { useState } from 'react';
import { api } from '../api/client';

interface LoginGateProps {
  onSuccess: () => void;
}

export function LoginGate({ onSuccess }: LoginGateProps) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      await api.login(username, password);
      onSuccess();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      style={{
        position: 'relative',
        zIndex: 10,
        height: '100vh',
        width: '100vw',
        display: 'grid',
        placeItems: 'center',
        padding: 20,
      }}
    >
      <motion.form
        onSubmit={handleSubmit}
        initial={{ opacity: 0, scale: 0.96, y: 12 }}
        animate={{ opacity: 1, scale: 1, y: 0 }}
        className="liquid-glass-elevated"
        style={{
          width: 'min(390px, 100%)',
          borderRadius: 26,
          padding: 28,
          display: 'flex',
          flexDirection: 'column',
          gap: 14,
        }}
      >
        <div style={{ textAlign: 'center', marginBottom: 4 }}>
          <div
            style={{
              width: 58,
              height: 58,
              margin: '0 auto 12px',
              borderRadius: 18,
              background:
                'linear-gradient(135deg, rgba(215, 169, 236, 0.72), rgba(157, 231, 226, 0.65))',
              border: '1px solid var(--glass-border)',
              display: 'grid',
              placeItems: 'center',
            }}
          >
            <img
              src="/wrenchler-nobg.png"
              alt="Wrenchler"
              style={{ width: 42, height: 42, objectFit: 'contain' }}
            />
          </div>
          <h1 style={{ margin: 0, fontSize: 20, fontWeight: 800 }}>Authentication Required</h1>
          <p style={{ margin: '4px 0 0', fontSize: 12.5, color: 'var(--ink-muted)' }}>
            Sign in to access local Wrenchler Docker telemetry
          </p>
        </div>

        <label style={{ display: 'flex', flexDirection: 'column', gap: 5, fontSize: 12, fontWeight: 700 }}>
          <span>Username</span>
          <div style={{ position: 'relative' }}>
            <User
              size={14}
              style={{ position: 'absolute', left: 11, top: '50%', transform: 'translateY(-50%)', color: 'var(--ink-muted)' }}
            />
            <input
              className="glass-input"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              placeholder="admin"
              autoComplete="username"
              required
              style={{ paddingLeft: 34 }}
            />
          </div>
        </label>

        <label style={{ display: 'flex', flexDirection: 'column', gap: 5, fontSize: 12, fontWeight: 700 }}>
          <span>Password</span>
          <div style={{ position: 'relative' }}>
            <KeyRound
              size={14}
              style={{ position: 'absolute', left: 11, top: '50%', transform: 'translateY(-50%)', color: 'var(--ink-muted)' }}
            />
            <input
              type="password"
              className="glass-input"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="••••••••"
              autoComplete="current-password"
              required
              style={{ paddingLeft: 34 }}
            />
          </div>
        </label>

        {error && (
          <div
            className="mono"
            style={{
              fontSize: 11.5,
              padding: '8px 10px',
              borderRadius: 10,
              background: 'rgba(236, 190, 234, 0.36)',
              color: 'var(--status-err)',
            }}
          >
            {error}
          </div>
        )}

        <button type="submit" className="glass-btn active" disabled={busy} style={{ padding: '10px 14px', fontSize: 13.5 }}>
          <Lock size={14} />
          {busy ? 'Signing in...' : 'Login'}
        </button>
      </motion.form>
    </div>
  );
}
