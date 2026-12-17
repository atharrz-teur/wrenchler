import { AnimatePresence, motion } from 'framer-motion';
import { Terminal, Trash2, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { getApiHostId } from '../api/client';

interface TerminalModalProps {
  containerId: string | null;
  containerName: string;
  initialMode?: 'shell' | 'attach';
  onClose: () => void;
}

const ANSI_STRIP = /\u001b\[[0-9;?]*[A-Za-z]|\u001b\][^\u0007]*\u0007/g;

export function TerminalModal({
  containerId,
  containerName,
  initialMode = 'shell',
  onClose,
}: TerminalModalProps) {
  const [mode, setMode] = useState<'shell' | 'attach'>(initialMode);
  const [shellBin, setShellBin] = useState<'/bin/sh' | '/bin/bash'>('/bin/sh');
  const [status, setStatus] = useState<'connecting' | 'connected' | 'closed' | 'error'>('connecting');
  const [buffer, setBuffer] = useState('');
  const [cmdLine, setCmdLine] = useState('');
  const wsRef = useRef<WebSocket | null>(null);
  const outputRef = useRef<HTMLPreElement>(null);

  useEffect(() => {
    setMode(initialMode);
  }, [initialMode, containerId]);

  useEffect(() => {
    if (!containerId) return;
    setBuffer('');
    setStatus('connecting');

    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const qs = new URLSearchParams({
      id: containerId,
      hostId: getApiHostId(),
      mode,
      shell: shellBin,
    });
    const ws = new WebSocket(`${proto}//${window.location.host}/ws/terminal?${qs.toString()}`);
    wsRef.current = ws;

    ws.onopen = () => {
      setStatus('connected');
      ws.send(JSON.stringify({ type: 'resize', cols: 110, rows: 32 }));
    };
    ws.onmessage = (evt) => {
      try {
        const msg = JSON.parse(evt.data as string) as { type: string; data?: string; message?: string };
        if (msg.type === 'data' && msg.data) {
          const clean = msg.data.replace(ANSI_STRIP, '');
          setBuffer((prev) => (prev + clean).slice(-32000));
        } else if (msg.type === 'error' && msg.message) {
          setBuffer((prev) => `${prev}\n[error] ${msg.message}\n`);
          setStatus('error');
        } else if (msg.type === 'exit') {
          setStatus('closed');
        }
      } catch {
        // ignore
      }
    };
    ws.onerror = () => setStatus('error');
    ws.onclose = () => setStatus('closed');

    return () => {
      ws.close();
      wsRef.current = null;
    };
  }, [containerId, mode, shellBin]);

  useEffect(() => {
    if (outputRef.current) {
      outputRef.current.scrollTop = outputRef.current.scrollHeight;
    }
  }, [buffer]);

  const sendInput = (text: string) => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'input', data: text }));
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    sendInput(`${cmdLine}\n`);
    setCmdLine('');
  };

  return (
    <AnimatePresence>
      {containerId && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          onClick={onClose}
          style={{
            position: 'fixed',
            inset: 0,
            zIndex: 70,
            background: 'rgba(10, 8, 22, 0.5)',
            backdropFilter: 'blur(8px)',
            display: 'grid',
            placeItems: 'center',
            padding: 18,
          }}
        >
          <motion.div
            initial={{ opacity: 0, scale: 0.96, y: 12 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.96, y: 12 }}
            onClick={(e) => e.stopPropagation()}
            className="liquid-glass-elevated"
            style={{
              width: 'min(920px, 100%)',
              height: 'min(640px, 88vh)',
              borderRadius: 24,
              display: 'flex',
              flexDirection: 'column',
              overflow: 'hidden',
            }}
          >
            {/* Header */}
            <div
              style={{
                padding: '13px 16px',
                borderBottom: '1px solid var(--glass-border)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 10,
                flexWrap: 'wrap',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 9 }}>
                <Terminal size={16} />
                <strong style={{ fontSize: 14.5 }}>{containerName}</strong>
                <span
                  className="mono"
                  style={{
                    fontSize: 10.5,
                    padding: '2px 8px',
                    borderRadius: 999,
                    background:
                      status === 'connected'
                        ? 'rgba(195, 238, 121, 0.34)'
                        : 'rgba(236, 190, 234, 0.35)',
                    border: '1px solid var(--glass-border)',
                  }}
                >
                  {status.toUpperCase()}
                </span>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className={`glass-btn ${mode === 'shell' ? 'active' : ''}`}
                  style={{ padding: '4px 10px', fontSize: 11.5 }}
                  onClick={() => setMode('shell')}
                >
                  Interactive Shell
                </button>
                <button
                  type="button"
                  className={`glass-btn ${mode === 'attach' ? 'active' : ''}`}
                  style={{ padding: '4px 10px', fontSize: 11.5 }}
                  onClick={() => setMode('attach')}
                >
                  Attach PID 1
                </button>
                {mode === 'shell' && (
                  <button
                    type="button"
                    className="glass-btn mono"
                    style={{ padding: '4px 9px', fontSize: 11 }}
                    onClick={() => setShellBin((s) => (s === '/bin/sh' ? '/bin/bash' : '/bin/sh'))}
                  >
                    {shellBin}
                  </button>
                )}
                <button
                  type="button"
                  className="glass-btn"
                  style={{ padding: '4px 8px', fontSize: 11 }}
                  onClick={() => sendInput('\u0003')}
                  title="Send Ctrl+C"
                >
                  Ctrl+C
                </button>
                <button type="button" className="glass-btn" style={{ padding: 5 }} onClick={() => setBuffer('')}>
                  <Trash2 size={13} />
                </button>
                <button type="button" className="glass-btn" style={{ padding: 5 }} onClick={onClose}>
                  <X size={14} />
                </button>
              </div>
            </div>

            {/* Interactive Terminal Output */}
            <pre
              ref={outputRef}
              tabIndex={0}
              onKeyDown={(e) => {
                if (e.ctrlKey && e.key.toLowerCase() === 'c') {
                  e.preventDefault();
                  sendInput('\u0003');
                } else if (e.ctrlKey && e.key.toLowerCase() === 'd') {
                  e.preventDefault();
                  sendInput('\u0004');
                } else if (e.key === 'Tab') {
                  e.preventDefault();
                  sendInput('\t');
                }
              }}
              className="mono"
              style={{
                flex: 1,
                margin: 0,
                padding: 14,
                overflowY: 'auto',
                background: 'var(--terminal-bg)',
                fontSize: 12.4,
                lineHeight: 1.5,
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-word',
                outline: 'none',
              }}
            >
              {buffer || 'Connecting to container PTY session...'}
            </pre>

            {/* Input Line */}
            <form
              onSubmit={handleSubmit}
              style={{
                padding: '10px 14px',
                borderTop: '1px solid var(--glass-border)',
                display: 'flex',
                gap: 8,
                alignItems: 'center',
              }}
            >
              <span className="mono" style={{ fontSize: 12.5, fontWeight: 700, color: 'var(--accent-mint)' }}>
                $
              </span>
              <input
                className="glass-input mono"
                value={cmdLine}
                onChange={(e) => setCmdLine(e.target.value)}
                placeholder="Type command and press Enter (e.g. ls -la, env, ps aux, top -n 1)..."
                disabled={status !== 'connected'}
                autoFocus
                style={{ fontSize: 12.5 }}
              />
              <button type="submit" className="glass-btn active" disabled={status !== 'connected'}>
                Send
              </button>
            </form>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
