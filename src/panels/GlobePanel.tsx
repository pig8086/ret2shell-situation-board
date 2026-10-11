import { For, Show, createEffect, createMemo, onCleanup, onMount } from "solid-js";
import Panel from "../components/Panel";
import { formatNumber } from "../lib/format";
import { board } from "../lib/store";
import { categoryColor } from "../lib/theme";
import type { BoardEvent, Challenge } from "../lib/types";

type Vec3 = { x: number; y: number; z: number };

type GlobeNode = {
  challenge: Challenge;
  lat: number;
  lon: number;
  /** 刚刚有人解出时冲上去、随后衰减的热度。 */
  heat: number;
  /**
   * 静态权重：按平台统计的解题数归一化。
   * 热度会衰减归零，权重不会——因此「被打穿」的题在球面上长期更亮更大。
   */
  popularity: number;
};

type Strike = {
  challengeId: number;
  team: string;
  bornAt: number;
  life: number;
};

const SEGMENT_BUCKETS = 6;
/** 节点热度半衰期（秒）：一次解题的高亮大约 2.5s 后回落到一半。 */
const HEAT_HALF_LIFE = 2.5;
/**
 * 打标签的热度门槛与同时显示的标签上限。
 *
 * 赛题动辄上百道，把正面节点的名字全画出来会糊成一团无法阅读的文字墙。
 * 只标注「最近有人解出」的少数几道，标签本身也就成了一条信息。
 */
const LABEL_HEAT_MIN = 0.18;
/**
 * 同时显示的题目标签上限。
 *
 * 队名牌现在每 0.3s 就升起一个（同时约 4 个），球面上的文字总量比早先多了不少，
 * 因此题目标签从 7 收到 5：加起来仍是一屏能读完的量，又不会糊成文字墙。
 */
const MAX_LABELS = 4;
/** 长期热度（按平台解题数归一化）只要不是垫底就参与竞争标签位。 */
const LABEL_POPULARITY_MIN = 0.05;
/** 排序时长期热度占的权重：0.6 + 瞬时热度，保证"热题常驻、新解浮现"。 */
const LABEL_POPULARITY_WEIGHT = 0.6;
/**
 * 循环播放的间隔与冲击波寿命。
 *
 * 早先是一发一发地放（2.6s 间隔、1.8s 寿命），球面上任何时刻最多只有一个亮点，
 * 看起来像在"逐条播放"而不是"正在被打"。现在把节奏压到 0.3s 一发、寿命 1.1s，
 * 于是**同时有 3–4 圈冲击波在扩散**，球面持续处在被击穿的状态里。
 */
const ROTATE_INTERVAL_MS = 300;
const STRIKE_LIFE_MS = 1100;
/** 队名牌跟着冲击波一起出现、一起消失，避免屏幕上堆出一片名字。 */
const LABEL_LIFE_MS = 1000;
/** 轮播时记住最近几拍的队伍，避免同一支队在一轮里反复出现。 */
const RECENT_TEAM_MEMORY = 8;

/** 由题目 id 稳定地推导出球面上的经纬度：同一道题永远在同一个位置。 */
function anchorFor(id: number): { lat: number; lon: number } {
  const golden = 137.508;
  const raw = Math.sin(id * 12.9898) * 43758.5453;
  // 用 floor 取小数部分，保证落在 [0,1)——取模运算对负数会返回负值。
  const fraction = raw - Math.floor(raw);
  // 纬度限制在 ±55°，让节点集中在球体正面可视区，而不是堆到两极。
  const lat = fraction * 110 - 55;
  const lon = (id * golden) % 360;
  return { lat, lon };
}

function spherePoint(latDeg: number, lonDeg: number, radius: number, rotation: number): Vec3 {
  const lat = (latDeg * Math.PI) / 180;
  const lon = (lonDeg * Math.PI) / 180 + rotation;
  return {
    x: radius * Math.cos(lat) * Math.sin(lon),
    y: radius * Math.sin(lat),
    z: radius * Math.cos(lat) * Math.cos(lon),
  };
}

/**
 * 攻防态势地球。
 *
 * 这是整块大屏的视觉锚点：一个由经纬线构成的线框球体，题目作为发光节点钉在球面上，
 * 每次解题都会在对应节点炸开一圈冲击波并升起队名牌。球体持续自转，
 * 因此节点天然地周期性转到正面——不需要额外的轮播逻辑。
 *
 * 为什么用 canvas：一个球面上几十个节点、上千条线段的逐帧重绘，用 DOM 做合成层
 * 会让投屏主机掉帧；canvas 只有一次绘制循环。
 */
export default function GlobePanel() {
  let canvas!: HTMLCanvasElement;
  let wrapper!: HTMLDivElement;

  const nodes = new Map<number, GlobeNode>();
  const strikes: Strike[] = [];
  const labels: { text: string; bornAt: number; life: number; color: string; challengeId: number }[] = [];

  // 记录已处理过的最新事件 id，避免同一事件重复触发冲击波。
  let lastHeadId: string | null = null;
  /** 循环游标：指向「解题动态」里下一个要播放的解题。 */
  let cursor = 0;
  /** 上一次播放的队伍，用来避免连着十几拍都是同一支队。 */
  let lastTeam: string | null = null;
  /** 最近播放过的队伍，用来做「一轮之内不重样」的轮播。 */
  const recentTeams: string[] = [];

  /** 「解题动态」里的解题事件，顺序与左侧列表一致（最新的在前）。 */
  const solveEvents = () => board.events.filter((event) => event.kind === "solve");

  /**
   * 从 cursor 开始挑下一个要播放的解题。
   *
   * 同一支队连着提交是常态（一次交好几道题，或者反复试错），列表里同一支队伍
   * 会连续出现好几条。严格按顺序播就会出现「A、B、A、B、A……」这种原地打转的观感，
   * 看起来仍然像卡住了。
   *
   * 因此这里做两级筛选：优先选最近 RECENT_TEAM_MEMORY 拍里没出现过的队伍，
   * 一轮下来球面上依次亮起的就是不同的队伍；实在凑不齐（列表里就那么几支队）
   * 才退回到「和上一拍不同」，再不行才顺序播放。
   */
  const pickNext = (list: BoardEvent[]): number => {
    let fallback = -1;

    for (let step = 0; step < list.length; step += 1) {
      const index = (cursor + step) % list.length;
      const name = list[index]?.team?.name ?? null;
      if (!name) continue;
      if (!recentTeams.includes(name)) return index;
      if (fallback < 0 && name !== lastTeam) fallback = index;
    }

    return fallback >= 0 ? fallback : cursor % Math.max(1, list.length);
  };

  /** 在球面上打一发：点亮节点 + 冲击波 + 队名牌。 */
  const fire = (event: BoardEvent) => {
    if (event.kind !== "solve") return;
    const challengeId = event.challenge?.id;
    if (challengeId === undefined || challengeId === null) return;

    const node = nodes.get(challengeId);
    if (node) node.heat = 1;

    const born = performance.now();
    const team = event.team?.name ?? null;
    lastTeam = team;

    if (team) {
      recentTeams.push(team);
      if (recentTeams.length > RECENT_TEAM_MEMORY) recentTeams.shift();
    }

    strikes.push({
      challengeId,
      team: team ?? "未知队伍",
      bornAt: born,
      life: STRIKE_LIFE_MS,
    });

    labels.push({
      text: team ?? "未知队伍",
      bornAt: born,
      life: LABEL_LIFE_MS,
      color: categoryColor(event.challenge?.category),
      challengeId,
    });
  };

  /**
   * 真正到达的实时解题：立刻打一发，并把循环游标拨回列表头部，
   * 之后继续按顺序往下轮播。
   */
  createEffect(() => {
    const head = board.events[0];
    if (!head || head.id === lastHeadId) return;
    const isFirst = lastHeadId === null;
    lastHeadId = head.id;
    if (isFirst) return; // 首屏快照不炸开几十个冲击波

    cursor = 0;
    fire(head);
  });

  /**
   * 循环播放「解题动态」里的全部解题。
   *
   * 早先这条动画由服务端驱动：后端把最近的解题塞进一个回放队列，每 2.8s 发一条
   * `replay` 消息。问题出在队列的构造上——它按时间倒序取最新的 200 条，而同一支
   * 队伍常常连着提交很多次，于是队首几十条都是同一支队；再加上每次抓到新提交都会
   * 把游标重置为 0，屏幕上就一直是「刚刚提交的那支队」，看起来像卡住了。
   *
   * 改成前端按「解题动态」列表顺序循环，有几个直接的好处：播放的内容和左边列表
   * 完全一致；一轮能覆盖列表里所有队伍；也不再需要后端为了动画而伪造事件。
   */
  onMount(() => {
    const timer = window.setInterval(() => {
      const list = solveEvents();
      if (list.length === 0) return;

      const index = pickNext(list);
      fire(list[index]);
      cursor = (index + 1) % list.length;
    }, ROTATE_INTERVAL_MS);

    onCleanup(() => window.clearInterval(timer));
  });

  const challenges = () => board.challenges ?? [];

  /** 平台统计的每道题解题数（覆盖全部队伍，比本地观察到的更全）。 */
  const platformSolves = () => board.statistics?.challenge_solves ?? {};

  /** 题目集合变化时补齐节点；已有节点保留其热度。 */
  const syncNodes = () => {
    const solves = platformSolves();
    let peak = 0;
    for (const value of Object.values(solves)) peak = Math.max(peak, Number(value) || 0);
    const scale = peak > 0 ? peak : 1;

    for (const challenge of challenges()) {
      const popularity = Math.min(1, (Number(solves[challenge.id]) || 0) / scale);
      const existing = nodes.get(challenge.id);
      if (existing) {
        existing.challenge = challenge;
        existing.popularity = popularity;
        continue;
      }
      const anchor = anchorFor(challenge.id);
      nodes.set(challenge.id, { challenge, lat: anchor.lat, lon: anchor.lon, heat: 0, popularity });
    }
  };

  /**
   * 题目一到就立刻建节点。
   *
   * 早先的版本把建节点塞在渲染循环里按累积帧时间触发，依赖「帧时间先攒够 1 秒」——
   * 在低帧率或后台标签页里球面上会长时间空无一物。改成响应式副作用后，
   * 节点在数据到达的同一帧就存在。
   */
  createEffect(() => {
    // 订阅题目清单与平台统计：两者任一到达都要重算节点权重。
    void board.challenges;
    void board.statistics;
    syncNodes();
  });

  onMount(() => {
    const context = canvas.getContext("2d");
    if (!context) return;

    let width = 0;
    let height = 0;
    let dpr = 1;

    const resize = () => {
      dpr = Math.min(2, window.devicePixelRatio || 1);
      width = wrapper.clientWidth;
      height = wrapper.clientHeight;
      canvas.width = Math.max(1, Math.round(width * dpr));
      canvas.height = Math.max(1, Math.round(height * dpr));
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
    };

    const observer = new ResizeObserver(resize);
    observer.observe(wrapper);
    resize();

    // 球体内部的微星场，给球面一点纵深参照。
    const innerStars = Array.from({ length: 70 }, () => ({
      x: Math.random(),
      y: Math.random(),
      r: Math.random() * 1.1 + 0.3,
      phase: Math.random() * Math.PI * 2,
    }));

    const paths: Path2D[] = [];
    let frame = 0;
    let last = performance.now();
    let rotation = 0;

    const render = (now: number) => {
      const delta = Math.min(64, now - last) / 1000;
      last = now;
      rotation += delta * 0.085;

      context.setTransform(dpr, 0, 0, dpr, 0, 0);
      context.clearRect(0, 0, width, height);

      const cx = width / 2;
      const cy = height / 2;
      const radius = Math.min(width * 0.34, height * 0.46);
      const fov = radius * 4.2;
      // 透视投影下球体的真实轮廓略大于球半径（正面被放大）。球体、裁剪与轮廓光
      // 都必须用这个半径，否则刚越过赤道的线框与节点会溢出到「球」的外面。
      const silhouette = (radius * fov) / Math.sqrt(fov * fov - radius * radius);

      // ── 球体大气辉光 ──────────────────────────────────────────
      const atmosphere = context.createRadialGradient(cx, cy, radius * 0.62, cx, cy, radius * 1.5);
      atmosphere.addColorStop(0, "rgba(77, 159, 255, 0.16)");
      atmosphere.addColorStop(0.55, "rgba(53, 208, 232, 0.07)");
      atmosphere.addColorStop(1, "rgba(10, 17, 64, 0)");
      context.fillStyle = atmosphere;
      context.beginPath();
      context.arc(cx, cy, radius * 1.5, 0, Math.PI * 2);
      context.fill();

      // ── 内部星场 ──────────────────────────────────────────────
      for (const star of innerStars) {
        const alpha = 0.12 + 0.16 * (0.5 + 0.5 * Math.sin(now / 1100 + star.phase));
        context.beginPath();
        context.arc(star.x * width, star.y * height, star.r, 0, Math.PI * 2);
        context.fillStyle = `rgba(214, 232, 255, ${alpha.toFixed(3)})`;
        context.fill();
      }

      // ── 球体本体：一个极暗的实心盘，让背面的线不干扰正面 ────────
      const body = context.createRadialGradient(cx - radius * 0.3, cy - radius * 0.34, radius * 0.1, cx, cy, radius);
      body.addColorStop(0, "rgba(10, 24, 66, 0.95)");
      body.addColorStop(0.7, "rgba(6, 16, 48, 0.93)");
      body.addColorStop(1, "rgba(5, 12, 38, 0.9)");
      context.fillStyle = body;
      context.beginPath();
      context.arc(cx, cy, silhouette, 0, Math.PI * 2);
      context.fill();

      // ── 球面光照 ──────────────────────────────────────────────
      // 冷色线框单独看会显得单薄，所以补两层：暖色内核（呼应参考图里的橙褐色行星）
      // 与左上方的冷色受光面。两层都裁剪在球体内，避免溢出成一片光晕。
      context.save();
      context.beginPath();
      context.arc(cx, cy, silhouette, 0, Math.PI * 2);
      context.clip();

      const core = context.createRadialGradient(
        cx - radius * 0.22,
        cy + radius * 0.26,
        radius * 0.05,
        cx - radius * 0.1,
        cy + radius * 0.1,
        radius * 1.05
      );
      core.addColorStop(0, "rgba(255, 176, 76, 0.26)");
      core.addColorStop(0.45, "rgba(255, 150, 70, 0.13)");
      core.addColorStop(1, "rgba(255, 201, 60, 0)");
      context.fillStyle = core;
      context.fillRect(cx - radius, cy - radius, radius * 2, radius * 2);

      const sheen = context.createRadialGradient(
        cx - radius * 0.42,
        cy - radius * 0.46,
        0,
        cx - radius * 0.42,
        cy - radius * 0.46,
        radius * 1.2
      );
      sheen.addColorStop(0, "rgba(140, 194, 255, 0.17)");
      sheen.addColorStop(0.5, "rgba(77, 159, 255, 0.05)");
      sheen.addColorStop(1, "rgba(77, 159, 255, 0)");
      context.fillStyle = sheen;
      context.fillRect(cx - radius, cy - radius, radius * 2, radius * 2);
      context.restore();

      // 边缘轮廓光：把球体从背景里「切」出来
      context.beginPath();
      context.arc(cx, cy, silhouette, 0, Math.PI * 2);
      context.strokeStyle = "rgba(140, 194, 255, 0.34)";
      context.lineWidth = 1.4;
      context.stroke();

      // ── 经纬线框：按深度分批描边，把上千条线段压成 6 次 stroke ──
      for (let index = 0; index < SEGMENT_BUCKETS; index += 1) paths[index] = new Path2D();

      const addSegment = (a: Vec3, b: Vec3) => {
        const depth = (a.z + b.z) / 2 / radius; // -1（远）→ 1（近）
        const bucket = Math.min(
          SEGMENT_BUCKETS - 1,
          Math.max(0, Math.round(((depth + 1) / 2) * (SEGMENT_BUCKETS - 1)))
        );
        const pa = project(a, cx, cy, fov);
        const pb = project(b, cx, cy, fov);
        paths[bucket].moveTo(pa.x, pa.y);
        paths[bucket].lineTo(pb.x, pb.y);
      };

      // 纬线
      for (let lat = -80; lat <= 80; lat += 20) {
        for (let lon = 0; lon < 360; lon += 12) {
          addSegment(
            spherePoint(lat, lon, radius, rotation),
            spherePoint(lat, lon + 12, radius, rotation)
          );
        }
      }
      // 经线
      for (let lon = 0; lon < 360; lon += 30) {
        for (let lat = -90; lat < 90; lat += 15) {
          addSegment(
            spherePoint(lat, lon, radius, rotation),
            spherePoint(lat + 15, lon, radius, rotation)
          );
        }
      }

      for (let bucket = 0; bucket < SEGMENT_BUCKETS; bucket += 1) {
        const t = bucket / (SEGMENT_BUCKETS - 1);
        // 背面几乎不可见，正面接近亮青色——形成清晰的「球」而不是一团网。
        const alpha = 0.05 + t * t * 0.3;
        context.strokeStyle = `rgba(77, 159, 255, ${alpha.toFixed(3)})`;
        context.lineWidth = 0.6 + t * 0.7;
        context.stroke(paths[bucket]);
      }

      // ── 赤道轨道：视觉基准线，同时呼应参考图里的行星环 ──────────
      context.save();
      context.beginPath();
      context.ellipse(cx, cy, radius * 1.26, radius * 0.3, -0.32, 0, Math.PI * 2);
      context.strokeStyle = "rgba(255, 201, 60, 0.26)";
      context.lineWidth = 1.2;
      context.stroke();
      context.beginPath();
      context.ellipse(cx, cy, radius * 1.52, radius * 0.42, 0.22, 0, Math.PI * 2);
      context.strokeStyle = "rgba(139, 140, 255, 0.16)";
      context.lineWidth = 1;
      context.stroke();

      // 轨道上的两个游标，给静态构图加入持续运动
      for (const [index, orbit] of [
        { rx: radius * 1.26, ry: radius * 0.3, tilt: -0.32, speed: 0.32, color: "#ffc93c" },
        { rx: radius * 1.52, ry: radius * 0.42, tilt: 0.22, speed: -0.22, color: "#8b8cff" },
      ].entries()) {
        const angle = now / 1000 * orbit.speed + index * 2.1;
        const px = Math.cos(angle) * orbit.rx;
        const py = Math.sin(angle) * orbit.ry;
        const ox = cx + px * Math.cos(orbit.tilt) - py * Math.sin(orbit.tilt);
        const oy = cy + px * Math.sin(orbit.tilt) + py * Math.cos(orbit.tilt);
        const glow = context.createRadialGradient(ox, oy, 0, ox, oy, 16);
        glow.addColorStop(0, `${orbit.color}cc`);
        glow.addColorStop(1, `${orbit.color}00`);
        context.fillStyle = glow;
        context.beginPath();
        context.arc(ox, oy, 16, 0, Math.PI * 2);
        context.fill();
        context.fillStyle = orbit.color;
        context.beginPath();
        context.arc(ox, oy, 3, 0, Math.PI * 2);
        context.fill();
      }
      context.restore();

      // ── 热点节点 ──────────────────────────────────────────────
      const projected: { node: GlobeNode; x: number; y: number; scale: number; depth: number }[] = [];

      for (const node of nodes.values()) {
        const point = spherePoint(node.lat, node.lon, radius, rotation);
        const projectedPoint = project(point, cx, cy, fov);
        projected.push({
          node,
          x: projectedPoint.x,
          y: projectedPoint.y,
          scale: projectedPoint.scale,
          depth: point.z / radius,
        });
        // 热度按半衰期衰减，且与帧率无关。
        node.heat *= 0.5 ** (delta / HEAT_HALF_LIFE);
        if (node.heat < 0.002) node.heat = 0;
      }

      // 先画背面节点，再画正面，保证遮挡关系正确。
      projected.sort((a, b) => a.depth - b.depth);

      const labelCandidates: { node: GlobeNode; x: number; y: number; size: number; facing: number }[] = [];

      for (const item of projected) {
        const { node } = item;
        const color = categoryColor(node.challenge.category);
        const facing = Math.max(0, item.depth);
        // 权重打底、热度叠加：被打穿的题长期可见，刚被解的题瞬间发亮。
        const emphasis = Math.min(1, node.popularity * 0.55 + node.heat);
        const baseAlpha = 0.08 + facing * 0.92;
        const size = (2.6 + emphasis * 5.2) * item.scale;

        if (facing <= 0.02 && emphasis <= 0.01) continue;

        // 光晕：先铺一层柔光，节点在星云背景上才有体积，不然只是些彩色噪点
        const haloRadius = size * 4.2;
        const halo = context.createRadialGradient(item.x, item.y, 0, item.x, item.y, haloRadius);
        halo.addColorStop(0, hexAlpha(color, 0.34 * baseAlpha + emphasis * 0.42));
        halo.addColorStop(0.45, hexAlpha(color, 0.1 * baseAlpha + emphasis * 0.14));
        halo.addColorStop(1, hexAlpha(color, 0));
        context.fillStyle = halo;
        context.beginPath();
        context.arc(item.x, item.y, haloRadius, 0, Math.PI * 2);
        context.fill();

        // 同心环：两层细环 + 高亮核心，读起来像一个瞄准环。
        // 参考图里的节点就是这种"靶环"结构，单圈加实心点的观感差得很远。
        context.strokeStyle = hexAlpha(color, Math.min(1, baseAlpha * 0.75 + emphasis * 0.5));
        context.lineWidth = 1.2;
        context.beginPath();
        context.arc(item.x, item.y, size * 2.4, 0, Math.PI * 2);
        context.stroke();

        context.strokeStyle = hexAlpha(color, baseAlpha * 0.38 + emphasis * 0.3);
        context.lineWidth = 0.9;
        context.beginPath();
        context.arc(item.x, item.y, size * 4.2, 0, Math.PI * 2);
        context.stroke();

        // 核心
        context.fillStyle = hexAlpha(color, Math.min(1, baseAlpha * 0.9 + emphasis * 0.6));
        context.beginPath();
        context.arc(item.x, item.y, size, 0, Math.PI * 2);
        context.fill();

        // 标签候选：正面 + （有一点长期热度 或 刚被解出）。
        //
        // 这里刻意以 popularity 为主：早先只看瞬时热度，于是"刚打开时满屏名字、
        // 十几秒后热度衰减完就只剩当前那一个"。改成按长期解题数排序后，
        // 标签数量恒定在 MAX_LABELS 个左右，只是随着球体自转在题目之间轮换。
        if (facing > 0.45 && (node.popularity > LABEL_POPULARITY_MIN || node.heat > LABEL_HEAT_MIN)) {
          labelCandidates.push({ node, x: item.x, y: item.y, size, facing });
        }
      }

      // ── 题目标签 ──────────────────────────────────────────────
      // 按「长期热度 + 瞬时热度」取前几道，因此标签密度不会随题目总数增长。
      labelCandidates
        .sort(
          (a, b) =>
            (b.node.popularity * LABEL_POPULARITY_WEIGHT + b.node.heat) * b.facing -
            (a.node.popularity * LABEL_POPULARITY_WEIGHT + a.node.heat) * a.facing
        )
        .slice(0, MAX_LABELS)
        .forEach((candidate) => {
          const name = candidate.node.challenge.name;
          // 大字号 + 深色描边：参考图里题目标签是直接压在球面上的大白字，
          // 11px 的小字在星云背景上根本立不住。
          context.font = "600 19px 'Reverier Mono', monospace";
          context.textAlign = "left";
          context.textBaseline = "middle";
          context.shadowColor = "rgba(4, 9, 27, 0.95)";
          context.shadowBlur = 8;
          context.fillStyle = hexAlpha("#ffffff", Math.min(0.97, 0.42 + candidate.facing * 0.6));
          context.fillText(
            name.length > 16 ? `${name.slice(0, 15)}…` : name,
            candidate.x + candidate.size * 4.6 + 4,
            candidate.y
          );
          context.shadowBlur = 0;
        });

      // ── 解题冲击波 ────────────────────────────────────────────
      for (let index = strikes.length - 1; index >= 0; index -= 1) {
        const strike = strikes[index];
        const age = (now - strike.bornAt) / strike.life;
        if (age >= 1) {
          strikes.splice(index, 1);
          continue;
        }

        const node = nodes.get(strike.challengeId);
        if (!node) continue;

        const point = spherePoint(node.lat, node.lon, radius, rotation);
        const projectedPoint = project(point, cx, cy, fov);
        const color = "#2fd39c";
        const fade = 1 - age;
        // 缓出：出膛那一瞬扩得最快，随后减速。比匀速扩张更像一次爆开，
        // 也让 3–4 圈同时扩散时不至于糊成一片。
        const burst = 1 - (1 - age) ** 2;

        // 扩散圆环
        context.strokeStyle = hexAlpha(color, fade * 0.85);
        context.lineWidth = 2.4 * fade + 0.4;
        context.beginPath();
        context.arc(projectedPoint.x, projectedPoint.y, 8 + burst * 54, 0, Math.PI * 2);
        context.stroke();

        // 第二圈，稍慢，形成层次
        context.strokeStyle = hexAlpha(color, fade * 0.4);
        context.lineWidth = 1;
        context.beginPath();
        context.arc(projectedPoint.x, projectedPoint.y, 4 + burst * 30, 0, Math.PI * 2);
        context.stroke();

        // 向上的光柱
        const beamHeight = 26 * (1 - burst);
        const beam = context.createLinearGradient(
          projectedPoint.x,
          projectedPoint.y,
          projectedPoint.x,
          projectedPoint.y - beamHeight
        );
        beam.addColorStop(0, hexAlpha(color, fade * 0.7));
        beam.addColorStop(1, hexAlpha(color, 0));
        context.strokeStyle = beam;
        context.lineWidth = 2;
        context.beginPath();
        context.moveTo(projectedPoint.x, projectedPoint.y);
        context.lineTo(projectedPoint.x, projectedPoint.y - beamHeight);
        context.stroke();
      }

      // ── 队名牌：从节点升起并淡出 ──────────────────────────────
      for (let index = labels.length - 1; index >= 0; index -= 1) {
        const label = labels[index];
        const age = (now - label.bornAt) / label.life;
        if (age >= 1) {
          labels.splice(index, 1);
          continue;
        }

        const node = nodes.get(label.challengeId);
        if (!node) continue;

        const point = spherePoint(node.lat, node.lon, radius, rotation);
        const projectedPoint = project(point, cx, cy, fov);
        const fade = age < 0.15 ? age / 0.15 : 1 - (age - 0.15) / 0.85;
        const rise = age * 34;

        context.font = "bold 12px 'Reverier Mono', monospace";
        context.textAlign = "center";
        context.textBaseline = "bottom";
        const metrics = context.measureText(label.text);
        const padding = 7;
        const boxWidth = metrics.width + padding * 2;
        const boxHeight = 20;
        const boxX = projectedPoint.x - boxWidth / 2;
        const boxY = projectedPoint.y - 26 - rise - boxHeight;

        context.fillStyle = hexAlpha("#070b2e", fade * 0.88);
        context.beginPath();
        context.roundRect(boxX, boxY, boxWidth, boxHeight, 3);
        context.fill();

        context.strokeStyle = hexAlpha(label.color, fade * 0.9);
        context.lineWidth = 1;
        context.stroke();

        context.fillStyle = hexAlpha(label.color, fade);
        context.fillText(label.text, projectedPoint.x, boxY + boxHeight - 5);
      }

      frame = requestAnimationFrame(render);
    };

    frame = requestAnimationFrame(render);

    onCleanup(() => {
      cancelAnimationFrame(frame);
      observer.disconnect();
    });
  });

  /**
   * 分类图例。
   *
   * 只列分类名与颜色：附在后面的「已解/总数」既挤又难解读，
   * 数量信息交给上方 KPI 与右侧面板，图例只负责说明颜色含义。
   */
  const legend = createMemo(() => {
    const counts = new Map<string, number>();
    for (const challenge of challenges()) {
      counts.set(challenge.category, (counts.get(challenge.category) ?? 0) + 1);
    }
    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8)
      .map(([category]) => category);
  });

  const kpis = () => {
    const stats = board.eventStats;
    const lastLive = stats.lastLiveEventAt;
    // 没有实时流量时，「每分钟 0.0 次」虽然属实却会被读成看板坏了；
    // 此时改报回填窗口内的平均节奏。
    const live = Boolean(lastLive) && Date.now() - (lastLive ?? 0) < 5 * 60 * 1000;

    return [
      // 平台统计覆盖全部 647 支队伍，比看板自己观察到的那几十支更权威，优先用。
      {
        label: "总解题",
        value: formatNumber(stats.platformTotalSolves ?? stats.totalSolves),
        color: "#4d9fff",
      },
      {
        label: "已攻克题目",
        value: `${stats.solvedChallenges}/${challenges().length}`,
        color: "#ffc93c",
      },
      {
        label: live ? "解题/分钟" : "解题/小时",
        // 静默时用服务端按实际覆盖时长算出的节奏，而不是"累计数 ÷ 固定窗口"。
        value: live ? stats.solvesPerMinute.toFixed(1) : stats.windowSolvesPerHour.toFixed(1),
        color: "#2fd39c",
      },
      {
        label: "参赛队伍",
        value: formatNumber(stats.platformTotalTeams ?? board.scoreboardTotal),
        color: "#8b8cff",
      },
      { label: "总提交", value: formatNumber(stats.platformTotalSubmissions), color: "#35d0e8" },
      { label: "运行 Pod", value: formatNumber(board.metrics?.pods.running ?? null), color: "#ffc93c" },
    ];
  };

  return (
    <Panel
      title="攻防态势"
      subtitle="题目节点 · 循环播放解题动态"
      accent="#4d9fff"
      class="flex-1"
      bodyClass="min-h-0"
    >
      {/* KPI 条：压在球体上方，构成「先看结论再看态势」的阅读顺序 */}
      <div class="relative z-10 grid grid-cols-6 gap-px border-b border-hud-line-soft bg-hud-line-soft/30">
        <For each={kpis()}>
          {(kpi) => (
            <div class="bg-hud-abyss/70 px-3 py-2 text-center">
              <div class="hud-label">{kpi.label}</div>
              <div class="hud-value mt-[3px] text-[20px]" style={{ color: kpi.color }}>
                {kpi.value}
              </div>
            </div>
          )}
        </For>
      </div>

      <div ref={wrapper} class="relative min-h-0 flex-1">
        <canvas ref={canvas} class="absolute inset-0" />

        {/* 底部压暗：轨道椭圆会从图例文字后面穿过，没有这层遮罩时数字会被切线割开 */}
        <div class="pointer-events-none absolute inset-x-0 bottom-0 h-[46px] bg-gradient-to-t from-hud-void via-hud-void/80 to-transparent" />

        {/* 分类图例 */}
        <div class="pointer-events-none absolute bottom-2 left-0 right-0 flex flex-wrap items-center justify-center gap-x-5 gap-y-1 px-4">
          <For each={legend()}>
            {(category) => (
              <span class="flex items-center gap-2 text-[11px] text-hud-mute">
                <span
                  class="h-[7px] w-[7px] rounded-full"
                  style={{
                    background: categoryColor(category),
                    "box-shadow": `0 0 8px ${categoryColor(category)}`,
                  }}
                />
                {category}
              </span>
            )}
          </For>
          <Show when={legend().length === 0}>
            <span class="text-[11px] text-hud-dim">等待题目清单…</span>
          </Show>
        </div>
      </div>
    </Panel>
  );
}

/** 把 #rrggbb 转成 rgba(...)，用于逐帧改变透明度。 */
function hexAlpha(hex: string, alpha: number): string {
  const clamped = Math.max(0, Math.min(1, alpha));
  const value = hex.replace("#", "");
  const full = value.length === 3 ? value.split("").map((char) => char + char).join("") : value;
  const r = Number.parseInt(full.slice(0, 2), 16);
  const g = Number.parseInt(full.slice(2, 4), 16);
  const b = Number.parseInt(full.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${clamped.toFixed(3)})`;
}

function project(point: Vec3, cx: number, cy: number, fov: number): { x: number; y: number; scale: number } {
  // z 朝向观察者为正，因此用 fov - z 做透视除法：越近越大。
  const scale = fov / (fov - point.z);
  return { x: cx + point.x * scale, y: cy - point.y * scale, scale };
}
