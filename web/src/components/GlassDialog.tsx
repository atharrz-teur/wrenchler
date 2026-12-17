import { AnimatePresence, motion } from 'framer-motion';
import { AlertTriangle, Info, ShieldAlert, X } from 'lucide-react';
import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

export type DialogTone = 'info' | 'warning' | 'danger';

export interface ConfirmDialogOptions {
  title?: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  tone?: DialogTone;
}

export interface AlertDialogOptions {
  title?: string;
  message: string;
  confirmLabel?: string;
  tone?: DialogTone;
}

interface ActiveDialogState {
  mode: 'confirm' | 'alert';
  title: string;
  message: string;
  confirmLabel: string;
  cancelLabel: string;
  tone: DialogTone;
}

interface GlassDialogContextValue {
  confirm: (opts: ConfirmDialogOptions) => Promise<boolean>;
  alert: (opts: AlertDialogOptions) => Promise<void>;
}

const GlassDialogContext = createContext<GlassDialogContextValue | null>(null);

const TONE_ACCENT: Record<DialogTone, { color: string; bg: string; Icon: typeof Info }> = {
  info: { color: '#9de7e2', bg: 'rgba(157, 231, 226, 0.16)', Icon: Info },
  warning: { color: '#f9f378', bg: 'rgba(249, 243, 120, 0.16)', Icon: AlertTriangle },
  danger: { color: '#ecbeea', bg: 'rgba(236, 190, 234, 0.18)', Icon: ShieldAlert },
};

/** Provides custom Liquid Glass confirmation and alert dialogs replacing all browser-native modals. */
export function GlassDialogProvider({ children }: { children: React.ReactNode }) {
  const [dialog, setDialog] = useState<ActiveDialogState | null>(null);
  const resolverRef = useRef<((value: boolean) => void) | null>(null);

  const closeWith = useCallback((accepted: boolean) => {
    const resolve = resolverRef.current;
    resolverRef.current = null;
    setDialog(null);
    resolve?.(accepted);
  }, []);

  const confirm = useCallback((opts: ConfirmDialogOptions) => {
    if (resolverRef.current) resolverRef.current(false);
    setDialog({
      mode: 'confirm',
      title: opts.title ?? 'Confirm Action',
      message: opts.message,
      confirmLabel: opts.confirmLabel ?? 'Continue',
      cancelLabel: opts.cancelLabel ?? 'Cancel',
      tone: opts.tone ?? 'warning',
    });
    return new Promise<boolean>((resolve) => {
      resolverRef.current = resolve;
    });
  }, []);

  const alert = useCallback((opts: AlertDialogOptions) => {
    if (resolverRef.current) resolverRef.current(false);
    setDialog({
      mode: 'alert',
      title: opts.title ?? 'Notice',
      message: opts.message,
      confirmLabel: opts.confirmLabel ?? 'OK',
      cancelLabel: '',
      tone: opts.tone ?? 'info',
    });
    return new Promise<void>((resolve) => {
      resolverRef.current = () => resolve();
    });
  }, []);

  useEffect(() => {
    if (!dialog) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        closeWith(false);
      } else if (e.key === 'Enter') {
        e.preventDefault();
        closeWith(true);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [dialog, closeWith]);

  const toneMeta = dialog ? TONE_ACCENT[dialog.tone] : TONE_ACCENT.info;
  const Icon = toneMeta.Icon;

  return (
    <GlassDialogContext.Provider value={{ confirm, alert }}>
      {children}
      {typeof document !== 'undefined' &&
        createPortal(
          <AnimatePresence>
            {dialog && (
              <motion.div
                key="glass-dialog-backdrop"
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                onClick={() => closeWith(false)}
                style={{
                  position: 'fixed',
                  inset: 0,
                  zIndex: 140,
                  background: 'rgba(10, 8, 22, 0.56)',
                  backdropFilter: 'blur(12px)',
                  WebkitBackdropFilter: 'blur(12px)',
                  display: 'grid',
                  placeItems: 'center',
                  padding: 20,
                }}
              >
                <motion.div
                  role="dialog"
                  aria-modal="true"
                  aria-labelledby="wrenchler-dialog-title"
                  initial={{ opacity: 0, scale: 0.94, y: 12 }}
                  animate={{ opacity: 1, scale: 1, y: 0 }}
                  exit={{ opacity: 0, scale: 0.95, y: 8 }}
                  transition={{ duration: 0.18, ease: 'easeOut' }}
                  onClick={(e) => e.stopPropagation()}
                  className="liquid-glass-elevated specular-card"
                  style={{
                    width: 'min(460px, 94vw)',
                    borderRadius: 22,
                    padding: '20px 22px',
                    borderColor: toneMeta.color,
                    boxShadow: `0 24px 60px rgba(8, 6, 20, 0.52), 0 0 28px ${toneMeta.bg}`,
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 14,
                    color: 'var(--ink-primary)',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 11, minWidth: 0 }}>
                      <div
                        style={{
                          width: 36,
                          height: 36,
                          borderRadius: 12,
                          background: toneMeta.bg,
                          border: `1px solid ${toneMeta.color}`,
                          color: toneMeta.color,
                          display: 'grid',
                          placeItems: 'center',
                          flexShrink: 0,
                        }}
                      >
                        <Icon size={18} />
                      </div>
                      <h3
                        id="wrenchler-dialog-title"
                        style={{ margin: 0, fontSize: 16, fontWeight: 800, letterSpacing: '-0.01em' }}
                      >
                        {dialog.title}
                      </h3>
                    </div>
                    <button
                      type="button"
                      onClick={() => closeWith(false)}
                      aria-label="Close modal"
                      className="liquid-glass-subtle"
                      style={{
                        width: 30,
                        height: 30,
                        borderRadius: 9,
                        display: 'grid',
                        placeItems: 'center',
                        cursor: 'pointer',
                        color: 'var(--ink-muted)',
                      }}
                    >
                      <X size={15} />
                    </button>
                  </div>

                  <p
                    style={{
                      margin: 0,
                      fontSize: 13.5,
                      lineHeight: 1.55,
                      color: 'var(--ink-secondary)',
                      whiteSpace: 'pre-line',
                    }}
                  >
                    {dialog.message}
                  </p>

                  <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10, marginTop: 4 }}>
                    {dialog.mode === 'confirm' && (
                      <button
                        type="button"
                        onClick={() => closeWith(false)}
                        className="liquid-glass-subtle"
                        style={{
                          padding: '8px 16px',
                          borderRadius: 12,
                          fontSize: 13,
                          fontWeight: 700,
                          color: 'var(--ink-primary)',
                          cursor: 'pointer',
                        }}
                      >
                        {dialog.cancelLabel}
                      </button>
                    )}
                    <button
                      type="button"
                      autoFocus
                      onClick={() => closeWith(true)}
                      className="liquid-glass-pill"
                      style={{
                        padding: '8px 18px',
                        borderRadius: 12,
                        fontSize: 13,
                        fontWeight: 800,
                        cursor: 'pointer',
                        background: toneMeta.bg,
                        borderColor: toneMeta.color,
                        color: 'var(--ink-primary)',
                      }}
                    >
                      {dialog.confirmLabel}
                    </button>
                  </div>
                </motion.div>
              </motion.div>
            )}
          </AnimatePresence>,
          document.body
        )}
    </GlassDialogContext.Provider>
  );
}

/** Returns custom Liquid Glass confirm/alert triggers so browser native dialogs are never invoked. */
export function useGlassDialog(): GlassDialogContextValue {
  const ctx = useContext(GlassDialogContext);
  if (!ctx) {
    throw new Error('useGlassDialog must be used within GlassDialogProvider');
  }
  return ctx;
}
