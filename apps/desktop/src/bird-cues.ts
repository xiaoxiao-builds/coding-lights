import { languageSnapshot, type Language } from "./language.ts";

// Transcribed from 空格领操 and 即刻开跳 © 2026 xiaoxiao (CC BY 4.0).
// The desktop guide shares the original film's clock. See ASSET_LICENSES.md.
export type BirdCue = {
  section?: string;
  phase?: string;
  title: string;
  lines?: string;
  beat?: number;
};

type Entry = [seconds: number, cue: BirdCue | null];
type Instruction = [title: string, lines: string];

function steps(section: string, phase: string, ...items: [number, ...Instruction][]): Entry[] {
  return items.map(([start, title, lines]) => [start, { section, phase, title, lines }]);
}

function createCues(language: Language) {
  const text = (zh: string, en: string) => language === "zh" ? zh : en;
  // Four sets of eight. The film advances one beat every 30 frames at 25 fps.
  function practice(section: string, start: number, first: Instruction, second = first): Entry[] {
    const frame = Math.round(start * 25);
    return Array.from({ length: 32 }, (_, index) => {
      const beat = index % 8 + 1;
      const [title, lines] = beat <= 4 ? first : second;
      const set = Math.floor(index / 8) + 1;
      const phase = text(`第 ${set} 组 / 共 4 组`, `Set ${set} of 4`);
      return [(frame + index * 30) / 25, { section, phase, title, lines, beat }];
    });
  }

  const eyes: Entry[] = [
    ...steps(text("准备", "Ready"), text("眼保健操", "Eye exercises"),
      [0, text("眼保健操", "Eye exercises"), text("洗净双手\n摘下眼镜", "Wash your hands.\nRemove your glasses.")],
      [7.20, text("先坐好", "Sit comfortably"), text("双脚平放，双手搭在腿上\n慢慢放松肩膀", "Feet flat, hands on knees.\nRelax your shoulders.")],
      [15.60, text("轻轻闭眼", "Close your eyes"), text("动作放轻，别按到眼球\n如果不舒服，就停下来", "Avoid pressing your eyes.\nStop if uncomfortable.")],
      [24, text("慢慢呼气", "Breathe out slowly"), text("肩膀放松", "Relax your shoulders.")]),
    ...steps(text("第一节", "Part 1"), text("定位", "Position"),
      [28.72, text("按揉攒竹穴", "Inner brows"), text("两边的眉头下方\n靠近鼻梁的小凹陷", "Find the dips under your\nbrows, close to your nose.")],
      [36.40, text("找到眉头", "Find the dips"), text("拇指轻放在两侧凹陷处\n其余四指贴在额头上", "Rest your thumbs there.\nFingers on your forehead.")],
      [44.92, text("轻轻画圈", "Small circles"), text("用拇指指腹揉动\n一拍一圈", "Use your thumb pads.\nOne circle per beat.")]),
    ...practice(text("第一节", "Part 1"), 55.68, [text("轻揉眉头", "Circle gently"), text("拇指指腹画圈\n一拍一圈", "Use your thumb pads.\nOne circle per beat.")]),
    ...steps(text("第二节", "Part 2"), text("定位", "Position"),
      [94.08, text("按压睛明穴", "Nose bridge"), text("闭眼，找到两侧内眼角\n靠近鼻梁的位置", "Close your eyes. Find the\nbridge by the inner corners.")],
      [102.24, text("食指贴着鼻骨", "Index fingers"), text("左右食指放在鼻梁两侧\n其余手指自然弯曲", "Rest one on each side.\nLet other fingers curl.")],
      [113.28, text("轻轻按动", "Press gently"), text("食指上下轻按，一拍一次\n别碰到眼球", "Up and down to the beat.\nAvoid your eyes.")]),
    ...practice(text("第二节", "Part 2"), 121.56, [text("轻按鼻梁两侧", "By the bridge"), text("食指贴着鼻骨，避开眼球\n上下轻按，一拍一次", "Avoid the eyes. Press gently\nup and down on each beat.")]),
    ...steps(text("第三节", "Part 3"), text("定位", "Position"),
      [159.92, text("按揉四白穴", "Cheeks"), text("并拢两手的食指和中指\n手指轻贴脸颊", "Rest index and middle\nfingers on each cheek.")],
      [168.32, text("中指对准鼻翼", "Line up fingers"), text("中指第一指关节与鼻翼齐平\n食指指尖下方就是四白穴", "Middle joint by each nostril.\nIndex tips mark the spots.")],
      [180.32, text("收起中指", "Index fingers only"), text("留下食指，轻贴脸颊\n其他手指自然放松", "Keep them on your cheeks.\nRelax the other fingers.")],
      [188.72, text("用食指画小圈", "Small circles"), text("左右一起，力度放轻\n一拍一圈", "Both sides, gently.\nOne circle per beat.")]),
    ...practice(text("第三节", "Part 3"), 197.88, [text("轻揉脸颊", "Circle gently"), text("食指轻轻画小圈\n一拍一圈", "Use your index fingers.\nOne circle per beat.")]),
    ...steps(text("第四节", "Part 4"), text("定位", "Position"),
      [236.24, text("揉太阳穴，刮上眼眶", "Temples & brows"), text("从眉梢向后，找到小凹陷\n洗净双手，动作要轻", "Wash your hands. Find the\ndips past your outer brows.")],
      [244.04, text("找到太阳穴", "Find the temples"), text("从眉梢向后摸到小凹陷\n两手拇指轻轻贴住", "Rest thumbs in the dips\npast your outer brows.")],
      [259, text("轻揉太阳穴", "Circle gently"), text("拇指指腹画小圈\n一拍一圈，揉四圈", "Four small thumb circles.\nOne per beat.")],
      [268.08, text("从眉头开始", "Inner brows"), text("拇指不动，弯起食指\n用第二个指节的内侧贴住眉头", "Keep thumbs still. Rest bent\nindex knuckles on brows.")],
      [276.56, text("沿眉弓向外", "Sweep outward"), text("从眉头轻刮到眉梢\n两拍一次，做两次", "Twice along your brows.\nTwo beats per sweep.")],
      [286.88, text("轻轻闭眼", "Close your eyes"), text("先揉四圈，再向外刮两次\n别按到眼球", "Four circles, two sweeps.\nAvoid pressing your eyes.")]),
    ...practice(text("第四节", "Part 4"), 290.40, [text("轻揉太阳穴", "Circle gently"), text("拇指指腹画圈\n一拍一圈，揉四圈", "Four small thumb circles.\nOne per beat.")],
      [text("沿眉弓向外", "Sweep outward"), text("拇指不动，从眉头轻刮到眉梢\n两拍一次，做两次", "Thumbs still. Sweep twice.\nTwo beats per sweep.")]),
    ...steps(text("第五节", "Part 5"), text("定位", "Position"),
      [328.80, text("按揉风池穴", "Base of the skull"), text("双手掌心轻贴耳朵\n手指张开，托住后脑", "Palms over ears. Spread\nfingers behind your head.")],
      [335.76, text("摸到后颈两侧", "Find the dips"), text("拇指放在发际线下方\n两侧的小凹陷处", "Place thumbs just below\nyour hairline on each side.")],
      [344.16, text("用拇指轻揉", "Circle gently"), text("一拍一圈\n肩膀自然放松", "One circle per beat.\nRelax your shoulders.")]),
    ...practice(text("第五节", "Part 5"), 352, [text("轻揉后颈两侧", "Neck circles"), text("双手托住后脑\n拇指画圈，一拍一圈", "Support your head. Circle\nthumbs once per beat.")]),
    ...steps(text("第六节", "Part 6"), text("定位", "Position"),
      [390.40, text("揉耳垂，脚趾抓地", "Ears & toes"), text("用拇指和食指\n轻捏两侧耳垂中间", "Gently hold each earlobe\nwith thumb and finger.")],
      [398.80, text("轻揉耳垂", "Circle gently"), text("每拍揉一圈\n双肩放松，双脚平放", "One circle per beat.\nRelax shoulders, feet flat.")],
      [406, text("脚趾一抓一松", "Curl your toes"), text("轻揉耳垂的同时\n脚趾跟着节拍抓地、放松", "Circle your earlobes.\nCurl and relax to the beat.")]),
    ...practice(text("第六节", "Part 6"), 415.40, [text("揉耳垂，动脚趾", "Ears & toes"), text("拇指和食指轻揉耳垂\n一拍一圈，脚趾一抓一松", "Circle once per beat.\nCurl and relax your toes.")]),
    ...steps(text("收尾", "Finish"), text("放松", "Relax"),
      [453.80, text("慢慢睁眼", "Open eyes slowly"), text("放下双手，松一松肩膀\n自然地眨眨眼", "Lower hands, relax shoulders.\nBlink naturally.")],
      [461, text("眨眨眼", "Blink gently"), text("抬起头，望一会儿远处", "Look up into the distance.")]),
    [468, null],
    [479.10, { title: text("好了，换我们值班。", "We’ll keep watch.") }],
    [482.40, null],
  ];

  const dance: Entry[] = [
    [0.12, { title: text("到点了。", "It’s time."), lines: text("起来，跟我跳！", "Get up and dance!") }],
    [2.32, null],
    [50.26, { title: text("等等。", "Wait."), lines: text("这就坐回去啦？", "Sitting down already?") }],
    [53.58, null],
    [53.72, { title: text("你再去走走。", "Take a short walk.") }],
    [54.86, { title: text("你再去走走。", "Take a short walk."), lines: text("这儿我盯着。", "I’ll keep watch.") }],
    [60, null],
  ];
  return { eyes, dance };
}

const cues: Partial<Record<Language, ReturnType<typeof createCues>>> = {};

// Reuse the same object until the next cue, including while paused.
export function birdCueAt(isDance: boolean, seconds: number): BirdCue | null {
  const { language } = languageSnapshot();
  const { dance, eyes } = cues[language] ??= createCues(language);
  const entries = isDance ? dance : eyes;
  let low = 0, high = entries.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (entries[mid][0] <= seconds) low = mid + 1;
    else high = mid;
  }
  return entries[low - 1]?.[1] ?? null;
}
