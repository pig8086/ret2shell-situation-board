export type AutoScrollOptions = {
  /** 每秒滚动的像素数。大屏上建议 12–20，太快会看不清。 */
  speed?: number;
  /** 到顶或到底之后的停留时间，给观众读完一屏的时间。 */
  pauseMs?: number;
  /** 悬停时是否暂停（调试用）。 */
  pauseOnHover?: boolean;
};

export type AutoScrollHandle = {
  /** 停止滚动并释放 rAF，请在 onCleanup 中调用。 */
  detach(): void;
  /** 在列表头部插入了 deltaY 像素的新内容时调用，把内部位置一起挪，避免下一帧被拉回。 */
  nudge(deltaY: number): void;
  /** 回到顶部并重新计时（列表整体换了一批内容时用）。 */
  reset(): void;
  /** 当前滚动位置（像素）。用于「已经滚下去了才补偿插入位移」这类判断。 */
  position(): number;
};

/**
 * 让一个可滚动容器自行往返滚动：自上而下 → 到底停留 → 自下而上 → 到顶停留 → 循环。
 *
 * 早先的版本是「到底后淡出并跳回顶部」。往返滚动更符合阅读直觉：
 * 观众的眼睛可以一直跟着内容走，不必在跳回的瞬间重新定位。
 *
 * ── 为什么位置要自己持有，而不是读写 element.scrollTop ──
 *
 * 浏览器会把滚动位置吸附到整数像素：写入 0.3px 再读回来是 0。
 * 曾经的写法是 `element.scrollTop += speed * delta`，60fps 下每帧只前进
 * 0.2–0.3px，于是每一帧都被吸附抹平——列表永远停在原地。唯一的例外是切回
 * 标签页后的第一帧：那时 delta 被钳到 64ms，位移约 1.1px，刚好够跨过一个像素。
 * 这就是「切到标签页时滚了一点点，然后就再也不动」的全部原因。
 *
 * 所以这里用浮点累加器持有权威位置，只在**取整后的像素值真的变了**时才写回 DOM。
 * 这样低速度也能稳定前进，而每一帧最多只写一次 scrollTop。
 */
export function attachAutoScroll(element: HTMLElement, options: AutoScrollOptions = {}): AutoScrollHandle {
  const speed = options.speed ?? 14;
  const pauseMs = options.pauseMs ?? 3000;

  let frame = 0;
  let disposed = false;
  let last = performance.now();
  let pausedUntil = last + pauseMs;
  let direction = 1;

  /** 权威位置（浮点，单位像素）。 */
  let offset = 0;
  /** 上一次真正写进 DOM 的整数位置，避免无意义的重写。 */
  let written = Number.NaN;

  const limit = () => Math.max(0, element.scrollHeight - element.clientHeight);

  const write = (value: number) => {
    const pixels = Math.round(value);
    if (pixels === written) return;
    element.scrollTop = pixels;
    written = pixels;
  };

  const tick = (now: number) => {
    if (disposed) return;
    // 标签页被挂起后 now 会跳很大一截，钳住它，避免切回来时位置瞬移。
    const delta = Math.min(64, now - last) / 1000;
    last = now;

    const maxScroll = limit();

    if (maxScroll > 4) {
      // 内容变短（例如排行榜刷新后条目减少）时把位置夹回合法范围。
      if (offset > maxScroll) offset = maxScroll;

      if (now >= pausedUntil) {
        offset += direction * speed * delta;

        if (offset >= maxScroll) {
          offset = maxScroll;
          direction = -1;
          pausedUntil = now + pauseMs;
        } else if (offset <= 0) {
          offset = 0;
          direction = 1;
          pausedUntil = now + pauseMs;
        }
      }

      write(offset);
    } else {
      offset = 0;
      write(0);
    }

    frame = requestAnimationFrame(tick);
  };

  if (options.pauseOnHover) {
    element.addEventListener("mouseenter", () => {
      pausedUntil = Number.POSITIVE_INFINITY;
    });
    element.addEventListener("mouseleave", () => {
      pausedUntil = performance.now() + pauseMs;
    });
  }

  frame = requestAnimationFrame(tick);

  return {
    detach() {
      if (disposed) return;
      disposed = true;
      cancelAnimationFrame(frame);
    },
    nudge(deltaY) {
      if (disposed || deltaY === 0) return;
      offset = Math.max(0, Math.min(limit(), offset + deltaY));
      write(offset);
    },
    reset() {
      if (disposed) return;
      offset = 0;
      direction = 1;
      pausedUntil = performance.now() + pauseMs;
      write(0);
    },
    position() {
      return offset;
    },
  };
}
