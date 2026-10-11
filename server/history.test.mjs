import assert from "node:assert/strict";
import test from "node:test";
import { countSolvedChallenges, deriveSolveEvents } from "./history.mjs";

/**
 * 记分牌历史回填的测试。
 *
 * 这块逻辑决定了看板在「平台没有实时事件」时到底有没有内容可看——
 * 而平台的 WebSocket 只推实时事件、没有任何历史回放，
 * 所以比赛后期或看板上线晚时，这里是唯一的数据来源。
 */

const challenges = [
  { id: 1, name: "ez_upload", category: "Web" },
  { id: 2, name: "babystack", category: "Pwn" },
];

/**
 * 固定一个基准时刻。
 *
 * 事件 id 里含解题时间戳（`h:<team>:<at>:<challenge>`），而 `teams()` 会被调用多次。
 * 如果这里现取 `Date.now()`，两次调用得到的时间戳会差几毫秒，
 * 「同一份历史重复推导得到相同 id」那条测试就会随机失败——测的其实是时钟。
 */
const BASE = Date.now();
const at = (minutesAgo) => BASE - minutesAgo * 60 * 1000;

function teams() {
  return [
    {
      id: 10,
      name: "星尘实验室",
      history: [
        { score: 100, at: at(120), challengeId: 1, blood: 1 },
        { score: 200, at: at(60), challengeId: 2, blood: null },
      ],
    },
    {
      id: 20,
      name: "白泽",
      history: [{ score: 50, at: at(30), challengeId: 1, blood: 2 }],
    },
    // 没有 id 的队伍必须被跳过，否则会产出 id 为 null 的畸形事件
    { id: null, name: "幽灵队", history: [{ score: 10, at: at(5), challengeId: 1, blood: null }] },
  ];
}

test("按时间倒序还原解题事件，最新的在最前", () => {
  const events = deriveSolveEvents(teams(), challenges, { since: at(180) });

  assert.equal(events.length, 3);
  const times = events.map((event) => event.ts);
  assert.deepEqual(times, [...times].sort((a, b) => b - a), "应当按时间倒序");
  assert.equal(events[0].team.name, "白泽", "最新的解题应排在第一位");
});

test("不做一血判定：即使历史里带 blood 字段也只记为普通解题", () => {
  const events = deriveSolveEvents(teams(), challenges, { since: at(180) });

  const withBlood = events.find((event) => event.team.name === "星尘实验室" && event.challenge.id === 1);
  assert.equal(withBlood.kind, "solve");
  assert.equal(withBlood.blood, null);
  assert.ok(!events.some((event) => event.kind === "first_blood"));

  const normal = events.find((event) => event.challenge.id === 2);
  assert.equal(normal.kind, "solve");
});

test("题目名与分类来自题目清单", () => {
  const events = deriveSolveEvents(teams(), challenges, { since: at(180) });
  const target = events.find((event) => event.challenge.id === 2);
  assert.equal(target.challenge.name, "babystack");
  assert.equal(target.challenge.category, "Pwn");
});

test("题目清单缺失时退化为占位名，而不是丢掉事件", () => {
  const events = deriveSolveEvents(teams(), [], { since: at(180) });
  assert.equal(events.length, 3);
  assert.equal(events[0].challenge.name, "题目 #1");
  assert.equal(events[0].challenge.category, "未分类");
});

test("时间窗之外的历史被排除", () => {
  const events = deriveSolveEvents(teams(), challenges, { since: at(45) });
  assert.equal(events.length, 1, "只有 30 分钟前那条落在窗口内");
  assert.equal(events[0].team.name, "白泽");
});

test("id 稳定：同一份历史重复推导得到完全相同的 id（去重的前提）", () => {
  const first = deriveSolveEvents(teams(), challenges, { since: at(180) });
  const second = deriveSolveEvents(teams(), challenges, { since: at(180) });

  assert.deepEqual(
    first.map((event) => event.id),
    second.map((event) => event.id)
  );
  // 不同队伍 / 不同时间 / 不同题目必须产生不同 id
  assert.equal(new Set(first.map((event) => event.id)).size, first.length);
});

test("没有 id 的队伍被跳过", () => {
  const events = deriveSolveEvents(teams(), challenges, { since: at(180) });
  assert.equal(events.some((event) => event.team.name === "幽灵队"), false);
});

test("空输入不抛异常", () => {
  assert.deepEqual(deriveSolveEvents([], [], { since: 0 }), []);
  assert.deepEqual(deriveSolveEvents(null, null, { since: 0 }), []);
});

test("已攻克题目数优先取平台统计", () => {
  const statistics = { challenge_solves: { 1: 300, 2: 0, 3: 12 } };
  assert.equal(countSolvedChallenges(statistics, challenges, {}), 2, "应当数出有解的题目数");

  // 统计缺失时才回退到本地热度
  assert.equal(countSolvedChallenges(null, challenges, { 2: 5 }), 1);
});
