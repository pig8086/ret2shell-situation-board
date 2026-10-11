import { createSignal, onCleanup, onMount } from "solid-js";
import Starfield from "./components/Starfield";
import Ticker from "./components/Ticker";
import TopBar from "./components/TopBar";
import ChallengePodsPanel from "./panels/ChallengePodsPanel";
import EventFeedPanel from "./panels/EventFeedPanel";
import GlobePanel from "./panels/GlobePanel";
import NodeResourcePanel from "./panels/NodeResourcePanel";
import PodPanel from "./panels/PodPanel";
import RankingPanel from "./panels/RankingPanel";
import TrafficPanel from "./panels/TrafficPanel";
import TrendPanel from "./panels/TrendPanel";
import { bootstrap, markStaleIfNeeded, shutdown } from "./lib/store";

const STAGE_WIDTH = 1920;
const STAGE_HEIGHT = 1080;

/**
 * 大屏根组件。
 *
 * 关键决定：整块看板画在一张固定的 1920×1080 舞台上，用 CSS transform 整体缩放去适配
 * 实际分辨率。这样布局永远不会回流——无论投屏是 1080p、2K 还是 4K，
 * 构图比例、字号层级与面板位置都完全一致，也就不会出现「在会议室里错位」这类问题。
 */
export default function App() {
  const [now, setNow] = createSignal(Date.now());
  const [scale, setScale] = createSignal(1);

  onMount(() => {
    bootstrap();

    const clock = window.setInterval(() => {
      const current = Date.now();
      setNow(current);
      markStaleIfNeeded(current);
    }, 1000);

    const updateScale = () => {
      // 只缩不放：屏幕比舞台更大时保持 1:1，避免字被拉虚。
      setScale(Math.min(window.innerWidth / STAGE_WIDTH, window.innerHeight / STAGE_HEIGHT, 1));
    };
    updateScale();
    window.addEventListener("resize", updateScale);

    onCleanup(() => {
      window.clearInterval(clock);
      window.removeEventListener("resize", updateScale);
      shutdown();
    });
  });

  return (
    <div class="stage-wrap">
      <div class="stage" style={{ "--stage-scale": String(scale()) }}>
        <Starfield />

        <div class="relative z-10 flex h-full flex-col">
          <TopBar now={now()} />

          <main class="flex min-h-0 flex-1 gap-3 px-4 pb-3">
            {/* 左栏：排名与实时动态 —— 回答「谁在领先、刚刚发生了什么」 */}
            <div class="flex w-[400px] flex-none flex-col gap-3">
              <RankingPanel now={now()} />
              <EventFeedPanel now={now()} />
            </div>

            {/* 中栏：态势主视觉 + 趋势与流量 —— 回答「整体局面如何」 */}
            <div class="flex min-w-0 flex-1 flex-col gap-3">
              <GlobePanel />
              <div class="flex h-[292px] flex-none gap-3">
                <div class="flex min-w-0 flex-[3]">
                  <TrendPanel />
                </div>
                <div class="flex min-w-0 flex-[2]">
                  <TrafficPanel />
                </div>
              </div>
            </div>

            {/* 右栏：基础设施健康度 —— 回答「平台稳不稳」。
                节点资源只留四项整体水位、靶机容器只留构成，高度让给逐台靶机资源。 */}
            <div class="flex w-[440px] flex-none flex-col gap-3">
              <NodeResourcePanel />
              <PodPanel />
              <ChallengePodsPanel />
            </div>
          </main>

          <Ticker now={now()} />
        </div>
      </div>
    </div>
  );
}
