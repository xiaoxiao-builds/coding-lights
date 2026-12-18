// All coordinates are local to the transparent reminder. The physical lamps
// stay in their own window and show through the cutouts below.
export type BirdHome = {
  x: number;
  y: number;
  side: -1 | 1;
  expanded: boolean;
  visible: boolean;
  previous: [number, number] | null;
};

export type Pose = { x: number; y: number; scale: number; angle: number; opacity: number };
export const previewHome: BirdHome = { x: 440, y: 0, side: -1, visible: true, expanded: false, previous: null };
export const entryFrames = 78;
export const returnFrames = 33;
export const clamp = (v: number, min = 0, max = 1) => Math.max(min, Math.min(max, v));
function smooth(t: number) {
  const s = clamp(t);
  return s * s * (3 - 2 * s);
}
const mix = (a: number, b: number, u: number) => a + (b - a) * u;

export function landing(home: BirdHome) {
  const feet = home.y <= 109 ? home.y + 302 : clamp(home.y - 23, 245, 360);
  return { x: clamp(home.x + 180 * home.side, 180, 340), feet };
}

function peek(home: BirdHome, amount: number): Pose {
  const side = home.y < 80;
  const t = smooth(amount);
  const lampY = home.y + (home.expanded ? 35 : 23.5);
  return {
    x: home.x + home.side * t * (side ? 66 : 8),
    y: mix(lampY, side ? home.y + 35 : home.y - 11, t),
    scale: mix(0.12, side ? 0.288 : 0.345, t),
    angle: home.side * (side ? 1.17 : 0.1) * t,
    opacity: home.visible ? 1 : t,
  };
}

export function arrive(home: BirdHome, time: number): Pose {
  if (time < 1.16) {
    const out = clamp(time / 0.38) - 0.16 * smooth((time - 1.01) / 0.15);
    return peek(home, out);
  }
  const from = peek(home, 0.84);
  const to = landing(home);
  const u = clamp((time - 1.16) / 0.84);
  const scale = mix(from.scale, 0.54, smooth(u));
  const lift = home.y < 80 ? 44 : 106;
  const y = mix(from.y, to.feet - 76, u) - 4 * u * (1 - u) * lift;
  return {
    x: mix(from.x, to.x, 1 - (1 - u) ** 2.3),
    y: Math.max(scale * (120 + 28 * smooth(u / 0.3)), y),
    scale,
    angle: from.angle * (1 - smooth(u / 0.48)),
    opacity: 1,
  };
}

export function flyBack(home: BirdHome, start: Pose, time: number): Pose {
  const to = peek(home, 1);
  if (time >= 0.81) return peek(home, 1 - (time - 0.81) / 0.29);
  const u = smooth((time - 0.08) / 0.73);
  const scale = mix(start.scale, to.scale, u);
  const y = mix(start.y, to.y, u) - 4 * u * (1 - u) * 76;
  return {
    x: mix(start.x, to.x, u),
    y: Math.max(scale * (145 - 25 * smooth((u - 0.7) / 0.3)), y),
    scale,
    angle: mix(start.angle, to.angle, smooth((u - 0.57) / 0.43)),
    opacity: mix(start.opacity, 1, u),
  };
}

export function paintBird(ctx: CanvasRenderingContext2D, image: ImageBitmap | HTMLCanvasElement, home: BirdHome,
                          pose: Pose, flip: boolean) {
  const { x, y, scale, angle } = pose;
  const left = x - 320 * scale;
  const top = y - 152 * scale;
  const canvas = ctx.canvas;
  canvas.style.width = 640 * scale + "px";
  canvas.style.left = left + "px";
  canvas.style.top = top + "px";
  ctx.clearRect(0, 0, 640, 360);
  ctx.save();
  ctx.translate(320, 152);
  ctx.rotate(angle);
  if (flip) ctx.scale(-1, 1);
  ctx.drawImage(image, -320, -152);
  ctx.restore();

  if (!home.visible || Math.abs(x - home.x) > 74 + scale * 205) return;
  ctx.save();
  ctx.scale(1 / scale, 1 / scale);
  ctx.translate(home.x - left, home.y - top);
  ctx.globalCompositeOperation = "destination-out";
  ctx.beginPath();
  // Match the compact and expanded SignalTower, including the status strip.
  if (home.expanded) ctx.roundRect(-63, 9, 126, 52, 26);
  else {
    ctx.roundRect(-59, 0, 118, 47, 23.5);
    ctx.roundRect(-69, 51, 138, 18, 9);
  }
  ctx.roundRect(55, 3, 19, 19, 9.5);
  ctx.fill();
  ctx.restore();
}
