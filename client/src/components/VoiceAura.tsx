import { useEffect, useRef } from "react";
import type { OrbState } from "../lib/types.ts";

/**
 * A fluid, audio-reactive aura drawn behind the orb: soft blobs of light
 * orbiting the core, swelling with Julia's voice. It reads the live level from
 * the orb's `--level` CSS variable each frame, so there is no React re-render
 * per audio frame. Static (one frame) under prefers-reduced-motion.
 */
export function VoiceAura({ state }: { state: OrbState }) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const stateRef = useRef(state);
  stateRef.current = state;

  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const orb = canvas.parentElement;
    let raf = 0;
    let smooth = 0;
    let energy = reduce ? 0.5 : 0;
    const t0 = performance.now();

    const blobs = [
      { hue: "0, 229, 255", speed: 0.00021, phase: 0, wobble: 0.9 },
      { hue: "64, 120, 255", speed: -0.00016, phase: 2.1, wobble: 1.3 },
      { hue: "160, 110, 255", speed: 0.00013, phase: 4.2, wobble: 1.1 },
      { hue: "0, 200, 190", speed: -0.00024, phase: 5.3, wobble: 0.7 },
    ];

    const resize = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const { width, height } = canvas.getBoundingClientRect();
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    resize();
    const ro = new ResizeObserver(resize);
    ro.observe(canvas);

    const draw = (now: number) => {
      const t = now - t0;
      const s = stateRef.current;
      const level = Number(orb ? getComputedStyle(orb).getPropertyValue("--level") : 0) || 0;
      smooth += ((s === "speaking" ? level : 0) - smooth) * 0.18;
      const target = s === "speaking" ? 1 : s === "listening" ? 0.8 : s === "connecting" ? 0.6 : s === "idle" ? 0.55 : 0.15;
      energy += (target - energy) * 0.04;

      const { width: w, height: h } = canvas.getBoundingClientRect();
      const cx = w / 2;
      const cy = h / 2;
      const base = Math.min(w, h) * 0.3;
      ctx.clearRect(0, 0, w, h);
      ctx.globalCompositeOperation = "lighter";

      for (const b of blobs) {
        const a = b.phase + t * b.speed * (1 + smooth * 2.5);
        const orbitR = base * (0.32 + 0.12 * Math.sin(t * 0.0007 * b.wobble + b.phase)) * (1 + smooth * 0.6);
        const x = cx + Math.cos(a) * orbitR;
        const y = cy + Math.sin(a * 1.13) * orbitR;
        const r = base * (1.05 + smooth * 0.55 + 0.08 * Math.sin(t * 0.0011 + b.phase));
        const g = ctx.createRadialGradient(x, y, 0, x, y, r);
        g.addColorStop(0, `rgba(${b.hue}, ${0.42 * energy + smooth * 0.3})`);
        g.addColorStop(0.55, `rgba(${b.hue}, ${0.14 * energy})`);
        g.addColorStop(1, `rgba(${b.hue}, 0)`);
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.arc(x, y, r, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.globalCompositeOperation = "source-over";
      if (!reduce) raf = requestAnimationFrame(draw);
    };
    raf = requestAnimationFrame(draw);

    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
    };
  }, []);

  return <canvas ref={canvasRef} className="orb__aura" aria-hidden="true" />;
}
