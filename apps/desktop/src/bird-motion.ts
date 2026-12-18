// One record per frame at 30 fps. A little-endian byte length and four
// 16-bit silhouette bounds precede each independently decodable WebP.
export function birdFrames(data: ArrayBuffer, expected: number) {
  const view = new DataView(data);
  const frames: {start:number; end:number; center:number; bottom:number}[] = [];
  for (let p = 0; p < data.byteLength;) {
    const start = p + 12;
    const end = start + view.getUint32(p, true);
    const left = view.getUint16(p + 4, true);
    const right = view.getUint16(p + 8, true);
    const bottom = view.getUint16(p + 10, true);
    if (end > data.byteLength || end === start || right >= 640 || left > right || bottom >= 360) {
      throw Error("Invalid bird frame");
    }
    frames.push({ start, end, center: (left + right) / 2, bottom });
    p = end;
  }
  if (frames.length !== expected) throw Error("Incomplete animation");
  return frames;
}

export async function loadBird(track: "eye" | "dance" | "flight", signal: AbortSignal, basePath = "/media") {
  const response = await fetch(`${basePath}/${track}.motion`, {signal});
  if (!response.ok) throw Error("Could not load bird");
  const data = await response.arrayBuffer();
  const frames = birdFrames(data, {eye: 240, dance: 1800, flight: 111}[track]);
  const source = new Blob([data], {type:"image/webp"});
  return async (index: number) => {
    const frame = frames[index];
    const image = await createImageBitmap(source.slice(frame.start, frame.end, "image/webp"));
    return {image, ...frame};
  };
}

// The guide packs straight color and its opacity mask in a single video.
// Decode both from the same frame so seeking cannot put the mask out of sync.
export function guideRenderer() {
  const size = 352;
  const canvas = document.createElement("canvas");
  canvas.width = size * 2;
  canvas.height = size;
  const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
  const bird = document.createElement("canvas");
  bird.width = 640;
  bird.height = 360;
  const output = bird.getContext("2d")!;
  return (video: HTMLVideoElement) => {
    ctx.drawImage(video, 0, 0);
    const pixels = ctx.getImageData(0, 0, canvas.width, size);
    const data = pixels.data;
    const stride = size * 4;
    for (let row = 0; row < data.length; row += stride * 2) {
      for (let i = row; i < row + stride; i += 4) {
        const alpha = data[i + stride];
        data[i + 3] = alpha < 8 ? 0 : alpha > 247 ? 255 : alpha;
      }
    }
    output.putImageData(pixels, (bird.width - size) / 2, 0, 0, 0, size, size);
    return bird;
  };
}
