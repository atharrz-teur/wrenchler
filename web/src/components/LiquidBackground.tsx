import type { CSSProperties } from 'react';

interface LiquidBackgroundProps {
  theme: 'light' | 'dark';
}

export function LiquidBackground({ theme }: LiquidBackgroundProps) {
  const isDark = theme === 'dark';

  const orbStyle = (
    color: string,
    size: string,
    pos: { top?: string; bottom?: string; left?: string; right?: string },
    anim: string
  ): CSSProperties => ({
    position: 'absolute',
    width: size,
    height: size,
    borderRadius: '50%',
    background: `radial-gradient(circle at 35% 35%, ${color}, transparent 72%)`,
    filter: isDark ? 'blur(90px)' : 'blur(72px)',
    opacity: isDark ? 0.22 : 0.62,
    animation: anim,
    pointerEvents: 'none',
    willChange: 'transform',
    ...pos,
  });

  return (
    <div
      aria-hidden="true"
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 0,
        overflow: 'hidden',
        pointerEvents: 'none',
      }}
    >
      {/* Five-color liquid glass ambient light field: #ecbeea, #9de7e2, #f9f378, #c3ee79, #d7a9ec */}
      <div style={orbStyle('#ecbeea', '44vw', { top: '-12vh', left: '-8vw' }, 'floatOrbA 22s ease-in-out infinite')} />
      <div style={orbStyle('#9de7e2', '42vw', { top: '6vh', right: '-10vw' }, 'floatOrbB 26s ease-in-out infinite')} />
      <div style={orbStyle('#d7a9ec', '38vw', { bottom: '-14vh', left: '18vw' }, 'floatOrbC 24s ease-in-out infinite')} />
      <div style={orbStyle('#c3ee79', '30vw', { bottom: '-10vh', right: '14vw' }, 'floatOrbA 28s ease-in-out infinite reverse')} />
      <div style={orbStyle('#f9f378', '28vw', { top: '34vh', left: '38vw' }, 'floatOrbB 30s ease-in-out infinite')} />

      {/* Micro-frost refraction overlay */}
      <div
        style={{
          position: 'absolute',
          inset: 0,
          backgroundImage:
            'radial-gradient(rgba(255,255,255,0.08) 1px, transparent 0)',
          backgroundSize: '24px 24px',
          opacity: isDark ? 0.25 : 0.35,
        }}
      />
    </div>
  );
}
