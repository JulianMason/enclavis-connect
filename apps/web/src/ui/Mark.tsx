import { useEffect, useState } from "react";
import { Liquid } from "liquid-gooey";

/* ========================= the Enclavis mark ========================
   Four drops sit in the four quarters of the enclave, fall together and
   fuse into one eye, the eye tightens to a pupil, then the iris and both
   hexagons draw around it. The liquid filter is thrown away the moment
   the mark is whole, so it costs nothing at rest. */

const OUTER = "M50 8L88 27V73L50 92L12 73V27L50 8Z";
const INNER = "M50 24L74 37V63L50 76L26 63V37L50 24Z";
const PUPIL_R = 5;
const IRIS_R = 12;
const RAYS = [[50, 35, 50, 28], [62, 40, 67, 35], [38, 40, 33, 35]];
const SEATS = [[-26, -22], [26, -22], [-26, 22], [26, 22]];

interface MarkProps {
  size: number;
  /** Already whole. Nothing falls, nothing draws, no filter is made. */
  still?: boolean;
  /** Change it to play the whole thing again. */
  run?: unknown;
}

export function Mark({ size, still, run }: MarkProps) {
  const [stage, setStage] = useState(still ? 2 : 0);
  const [whole, setWhole] = useState(!!still);

  useEffect(() => {
    if (still) { setStage(2); setWhole(true); return; }
    setStage(0);
    setWhole(false);
    /* A window that is hidden or covered holds its frames back but not its
       timers, so this frame can land after the mark is whole. It only moves
       the mark forward, never back to undrawn. */
    const a = requestAnimationFrame(() => setStage((current) => Math.max(current, 1)));
    const b = setTimeout(() => setStage(2), 520);
    const c = setTimeout(() => setWhole(true), 1500);
    return () => { cancelAnimationFrame(a); clearTimeout(b); clearTimeout(c); };
  }, [still, run]);

  const u = size / 100;
  const pupil = PUPIL_R * 2 * u;
  const fused = IRIS_R / PUPIL_R;
  const scale = stage === 0 ? fused * 0.62 : stage === 1 ? fused : 1;

  /* The blur follows the drops, not the box. Four wide drops need a wide
     blur to reach each other. One small pupil does not. */
  const blur = stage === 2 ? Math.max(1, size * 0.025) : Math.max(3, size * 0.07);

  const drawn = stage === 2;
  const draw = (delay: number, duration = 420) => ({
    strokeDasharray: "1 2",
    strokeDashoffset: drawn ? 0 : 1,
    transition: `stroke-dashoffset ${duration}ms ease-out ${delay}ms`,
  });

  return (
    <div className={`mark${whole ? " live" : ""}`} style={{ width: size, height: size }} role="img" aria-label="Enclavis">
      {!whole && (
        <div className="mark-drops">
          <Liquid fill="currentColor" blur={blur} contrast={26} filterPadding={Math.round(size * 0.5)} style={{ width: size, height: size }}>
            {SEATS.map(([dx, dy], i) => (
              <Liquid.Item
                key={i}
                x={stage === 0 ? dx! * u : 0}
                y={stage === 0 ? dy! * u : 0}
                scale={scale}
                transition={{ stiffness: 260, damping: 21 }}
                delay={stage === 0 ? i * 60 : 0}
                style={{
                  position: "absolute",
                  left: `calc(50% - ${pupil / 2}px)`,
                  top: `calc(50% - ${pupil / 2}px)`,
                  width: pupil, height: pupil, borderRadius: "50%",
                }}
              />
            ))}
          </Liquid>
        </div>
      )}
      <svg viewBox="0 0 100 100" fill="none" className="mark-svg" aria-hidden="true">
        <circle cx="50" cy="50" r={IRIS_R} stroke="currentColor" strokeWidth="2" pathLength={1} style={draw(0)} />
        <path d={INNER} stroke="currentColor" strokeWidth="1.5" opacity="0.35" pathLength={1} style={draw(140)} />
        <path d={OUTER} stroke="currentColor" strokeWidth="2.5" pathLength={1} style={draw(280, 520)} />
        {RAYS.map(([x1, y1, x2, y2], i) => (
          <line key={i} x1={x1} y1={y1} x2={x2} y2={y2} stroke="currentColor" strokeWidth="1.5"
                opacity={drawn ? 0.5 : 0}
                style={{ transition: `opacity 300ms ease-out ${620 + i * 70}ms` }} />
        ))}
        {whole && <circle className="pupil" cx="50" cy="50" r={PUPIL_R} />}
      </svg>
    </div>
  );
}
