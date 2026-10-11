import { onCleanup, onMount } from "solid-js";

type Star = {
  x: number;
  y: number;
  radius: number;
  speed: number;
  phase: number;
  base: number;
};

/**
 * 星场背景。
 *
 * 用 canvas 而不是 DOM 粒子：220 颗星在 60fps 下的开销只有一个绘制循环，
 * 而 DOM 版本会产生大量合成层，投屏机器往往是低配小主机。
 */
export default function Starfield() {
  let canvas!: HTMLCanvasElement;

  onMount(() => {
    const context = canvas.getContext("2d");
    if (!context) return;

    const width = 1920;
    const height = 1080;
    canvas.width = width;
    canvas.height = height;

    const stars: Star[] = Array.from({ length: 260 }, () => ({
      x: Math.random() * width,
      y: Math.random() * height,
      radius: Math.random() < 0.86 ? Math.random() * 1.2 + 0.35 : Math.random() * 1.9 + 1.3,
      speed: Math.random() * 6 + 2,
      phase: Math.random() * Math.PI * 2,
      base: Math.random() * 0.5 + 0.4,
    }));

    let frame = 0;
    let last = performance.now();

    const render = (now: number) => {
      const delta = Math.min(64, now - last) / 1000;
      last = now;
      context.clearRect(0, 0, width, height);

      for (const star of stars) {
        // 缓慢向左下漂移，制造极轻微的视差。
        star.x -= star.speed * delta;
        star.y += star.speed * 0.35 * delta;
        if (star.x < -4) star.x = width + 4;
        if (star.y > height + 4) star.y = -4;

        const twinkle = 0.65 + 0.35 * Math.sin(now / 900 + star.phase);
        const alpha = star.base * twinkle;
        context.beginPath();
        context.arc(star.x, star.y, star.radius, 0, Math.PI * 2);
        context.fillStyle = `rgba(222, 238, 255, ${alpha.toFixed(3)})`;
        context.fill();

        // 亮星带一圈光晕：星云背景上光点要有体积，否则只是一片噪点。
        if (star.radius > 1.2) {
          context.beginPath();
          context.arc(star.x, star.y, star.radius * 3.8, 0, Math.PI * 2);
          context.fillStyle = `rgba(140, 194, 255, ${(alpha * 0.22).toFixed(3)})`;
          context.fill();
        }
      }

      frame = requestAnimationFrame(render);
    };

    frame = requestAnimationFrame(render);
    onCleanup(() => cancelAnimationFrame(frame));
  });

  return <canvas ref={canvas} class="starfield" aria-hidden="true" />;
}
