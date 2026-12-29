// Lightweight vector Spaces bird rendered purely in source for zero-media builds.
// Uses the same 640x360 canvas frame coordinates (center=320, feet bottom=293) as
// the optional .motion media pack so flight physics, housing cutout, contact shadow,
// and alpha-channel click-through probing stay identical without any media requests.

export interface SourceBirdFrameMetrics {
  center: number;
  bottom: number;
}

export function renderSourceBirdFrame(
  ctx: CanvasRenderingContext2D,
  { elapsed, flying, dance }: { elapsed: number; flying: boolean; dance: boolean },
): SourceBirdFrameMetrics {
  ctx.clearRect(0, 0, 640, 360);

  const bounce = flying
    ? Math.sin(elapsed * 18) * 5
    : dance
      ? -Math.abs(Math.sin(elapsed * 6.5)) * 11
      : Math.sin(elapsed * 2.6) * 2.5;
  const tilt = flying
    ? -0.08
    : dance
      ? Math.sin(elapsed * 6.5) * 0.08
      : Math.sin(elapsed * 1.4) * 0.025;
  const wingFlap = flying
    ? Math.sin(elapsed * 24) * 0.72 - 0.25
    : dance
      ? Math.sin(elapsed * 13) * 0.48 - 0.18
      : Math.sin(elapsed * 2.6) * 0.06;
  const blinkPhase = elapsed % 3.6;
  const blinking = !flying && blinkPhase > 3.44 && blinkPhase < 3.56;

  const cx = 320;
  const footY = flying ? 268 : 293 + (dance ? Math.min(0, bounce * 0.35) : 0);

  // Feet (tucked slightly during flight, grounded at y=293 when perched)
  ctx.save();
  ctx.strokeStyle = "#d99532";
  ctx.lineWidth = 7;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  for (const dx of [-22, 20]) {
    ctx.beginPath();
    ctx.moveTo(cx + dx, 256 + bounce * 0.4);
    ctx.lineTo(cx + dx, footY - 4);
    ctx.moveTo(cx + dx - 11, footY);
    ctx.lineTo(cx + dx, footY - 4);
    ctx.lineTo(cx + dx + 12, footY);
    ctx.stroke();
  }
  ctx.restore();

  ctx.save();
  ctx.translate(cx, 198 + bounce);
  ctx.rotate(tilt);

  // Tail feathers
  ctx.fillStyle = "#2f9e6f";
  ctx.beginPath();
  ctx.moveTo(64, 16);
  ctx.quadraticCurveTo(116, 4, 118, -14);
  ctx.quadraticCurveTo(96, 36, 56, 38);
  ctx.closePath();
  ctx.fill();

  // Back wing (visible when flapping/dancing)
  ctx.save();
  ctx.translate(-34, -6);
  ctx.rotate(-wingFlap * 0.85 - 0.2);
  ctx.fillStyle = "#3db882";
  ctx.beginPath();
  ctx.ellipse(-26, 4, 42, 22, -0.35, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();

  // Rounded cream body
  const bodyGrad = ctx.createLinearGradient(0, -88, 0, 74);
  bodyGrad.addColorStop(0, "#fffef7");
  bodyGrad.addColorStop(0.68, "#f8f2df");
  bodyGrad.addColorStop(1, "#e7dec4");
  ctx.fillStyle = bodyGrad;
  ctx.beginPath();
  ctx.ellipse(0, -4, 78, 74, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = "rgba(32, 43, 40, 0.14)";
  ctx.lineWidth = 2.5;
  ctx.stroke();

  // Head crest (Coding Lights mint green)
  ctx.fillStyle = "#5be3a2";
  ctx.beginPath();
  ctx.moveTo(-12, -74);
  ctx.quadraticCurveTo(-22, -108, 4, -104);
  ctx.quadraticCurveTo(0, -86, 12, -74);
  ctx.quadraticCurveTo(28, -98, 34, -84);
  ctx.quadraticCurveTo(26, -70, 14, -66);
  ctx.closePath();
  ctx.fill();

  // Front wing
  ctx.save();
  ctx.translate(22, 4);
  ctx.rotate(wingFlap);
  const wingGrad = ctx.createLinearGradient(-16, -24, 34, 34);
  wingGrad.addColorStop(0, "#6be8ad");
  wingGrad.addColorStop(1, "#2f9e6f");
  ctx.fillStyle = wingGrad;
  ctx.beginPath();
  ctx.ellipse(16, 10, 46, 26, 0.25, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();

  // Cheeks
  ctx.fillStyle = "rgba(244, 146, 126, 0.42)";
  ctx.beginPath();
  ctx.ellipse(-44, -6, 11, 7, 0, 0, Math.PI * 2);
  ctx.ellipse(6, -6, 11, 7, 0, 0, Math.PI * 2);
  ctx.fill();

  // Eyes
  for (const ex of [-34, -4]) {
    if (blinking) {
      ctx.strokeStyle = "#1b2623";
      ctx.lineWidth = 4;
      ctx.lineCap = "round";
      ctx.beginPath();
      ctx.arc(ex, -20, 7, 0.15 * Math.PI, 0.85 * Math.PI);
      ctx.stroke();
    } else {
      ctx.fillStyle = "#1b2623";
      ctx.beginPath();
      ctx.arc(ex, -22, 8.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = "#ffffff";
      ctx.beginPath();
      ctx.arc(ex - 2.6, -25, 3, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // Beak
  ctx.fillStyle = "#f5b544";
  ctx.beginPath();
  ctx.moveTo(-26, -12);
  ctx.lineTo(-42, -5);
  ctx.lineTo(-22, 2);
  ctx.closePath();
  ctx.fill();

  ctx.restore();
  return { center: cx, bottom: footY };
}
