import assert from "node:assert/strict";
import test from "node:test";
import { createEventBook, normalizeEvent, primaryTag } from "./events.mjs";

/**
 * 这些用例的核心目的只有一个：**锁死线上键名**。
 *
 * 平台的 `Event` 枚举带 `#[serde(rename_all = "snake_case")]`，线上键名是全小写的。
 * 一旦这里改回首字母大写，事件会被静默丢弃——大屏照常显示，但永远不再更新，
 * 属于最难排查的一类故障。因此用测试把它钉住。
 */

test("小写 submission 事件能被识别（线上真实形态）", () => {
  const raw = {
    submission: {
      submission: {
        id: 42,
        content: "flag{this_is_the_secret_flag}",
        state: 3,
      },
      blood_state: 1,
      milestones: [],
      operator: { id: 7, nickname: "alice", email: "alice@example.com", account: "alice01" },
      team: { id: 3, name: "星尘实验室" },
      challenge: { id: 9, name: "ez_upload", tag: [{ name: "Web", primary: true }] },
      peer_team: null,
      reason: null,
      event_type: "correct",
    },
  };

  const event = normalizeEvent(raw);
  assert.ok(event, "应当识别出 submission 事件");
  // 一血不做判定：即使平台推了 blood_state，看板也只当作普通解题。
  assert.equal(event.kind, "solve");
  assert.equal(event.blood, null);
  assert.equal(event.severity, "success");
  assert.equal(event.team.name, "星尘实验室");
  assert.equal(event.challenge.name, "ez_upload");
  assert.equal(event.challenge.category, "Web");
  assert.equal(event.user.name, "alice");
});

test("实时推送的提交事件复用提交 id，与日志回填天然去重", () => {
  const raw = {
    submission: {
      submission: { id: 9001 },
      blood_state: null,
      operator: { id: 1, nickname: "bob" },
      team: { id: 2, name: "白泽" },
      challenge: { id: 3, name: "babystack", tag: [] },
      event_type: "correct",
    },
  };

  const event = normalizeEvent(raw);
  // 与 deriveSubmissionEvents 产出的 id 完全一致：同一次提交只会被记一次，
  // 不会因为"先被实时推到、又被日志回填"而在大屏上出现两遍。
  assert.equal(event.id, "s:9001");
});

test("实时推送缺失提交 id 时退回自生成的 id", () => {
  const event = normalizeEvent({
    submission: { submission: {}, operator: {}, team: {}, challenge: {}, event_type: "correct" },
  });
  assert.match(event.id, /^e\d/);
});

test("绝不外泄 flag 内容与邮箱", () => {  const raw = {
    submission: {
      submission: { id: 1, content: "flag{do_not_leak_me}" },
      blood_state: null,
      operator: { id: 1, nickname: "bob", email: "bob@secret.example" },
      team: { id: 1, name: "白泽" },
      challenge: { id: 2, name: "jwt_forge", tag: [] },
      event_type: "correct",
    },
  };

  const serialized = JSON.stringify(normalizeEvent(raw));
  assert.ok(!serialized.includes("do_not_leak_me"), "flag 内容不得出现在归一化结果里");
  assert.ok(!serialized.includes("bob@secret.example"), "邮箱不得出现在归一化结果里");
});

test("同时兼容首字母大写键名", () => {
  const event = normalizeEvent({
    Submission: {
      submission: { id: 1 },
      blood_state: 2,
      operator: { id: 1, nickname: "carol" },
      team: { id: 2, name: "N30" },
      challenge: { id: 5, name: "babystack", tag: [{ name: "Pwn", primary: true }] },
      event_type: "correct",
    },
  });

  assert.ok(event);
  assert.equal(event.kind, "solve");
  assert.equal(event.message.includes("N30"), true);
});

test("非解题类提交的语义映射", () => {
  const cheated = normalizeEvent({
    submission: { submission: {}, operator: {}, challenge: {}, team: {}, event_type: "cheated", reason: "抄袭" },
  });
  assert.equal(cheated.severity, "danger");
  assert.equal(cheated.kind, "submission");

  const tooQuick = normalizeEvent({
    submission: { submission: {}, operator: {}, challenge: {}, team: {}, event_type: "too_quick" },
  });
  assert.equal(tooQuick.severity, "warning");
});

test("devops / game / challenge 事件", () => {
  const devops = normalizeEvent({ devops: { event_type: "cluster_overloaded", running: 300, pending: 40 } });
  assert.equal(devops.severity, "danger");
  assert.match(devops.message, /300/);

  const freeze = normalizeEvent({ game: { event_type: "freeze", message: "", operator: {} } });
  assert.equal(freeze.kind, "freeze");
  assert.equal(freeze.message, "比赛已冻结");

  const hint = normalizeEvent({
    challenge: { event_type: "new_hint", challenge: { id: 3, name: "heap_notes", tag: [{ name: "Pwn", primary: true }] }, operator: {} },
  });
  assert.equal(hint.kind, "challenge_hint");
});

test("题目讨论（chat）整条丢弃：选手发言不能出现在看板上", () => {
  const chat = normalizeEvent({
    chat: {
      team: { id: 1, name: "玄武" },
      operator: { nickname: "dave" },
      challenge: { id: 1, name: "ez_upload", tag: [] },
      content: "有人过了吗",
      event_type: "message",
    },
  });

  // 关键不是「不显示」而是「不进入账本」：返回 null 之后，
  // 发言内容根本不会被广播、不会被缓存，前端也无从渲染。
  assert.equal(chat, null);
});

test("未知或畸形输入返回 null 而不是抛异常", () => {
  assert.equal(normalizeEvent(null), null);
  assert.equal(normalizeEvent({}), null);
  assert.equal(normalizeEvent({ unknown_variant: {} }), null);
  assert.equal(normalizeEvent({ submission: null }), null);
});

test("primaryTag 取 primary 标签，缺失时回退", () => {
  assert.equal(primaryTag({ tag: [{ name: "Web", primary: false }, { name: "Pwn", primary: true }] }), "Pwn");
  assert.equal(primaryTag({ tag: [{ name: "Misc" }] }), "Misc");
  assert.equal(primaryTag({}), "未分类");
});

test("事件账本统计解题数与题目热度", () => {
  const book = createEventBook();

  book.record({ id: "1", ts: Date.now(), kind: "solve", challenge: { id: 10 }, team: { id: 1 } });
  book.record({ id: "2", ts: Date.now(), kind: "solve", challenge: { id: 10 }, team: { id: 2 } });
  book.record({ id: "3", ts: Date.now(), kind: "solve", challenge: { id: 11 }, team: { id: 1 } });
  // 错误提交进日志、但不计入解题数
  book.record({ id: "4", ts: Date.now(), kind: "submission", severity: "warning" });
  book.record({ id: "5", ts: Date.now(), kind: "new_notification" });

  assert.equal(book.totalSolves, 3, "只有 solve 计入解题数");
  assert.equal(book.solveCountInHistory(), 3);
  assert.deepEqual(book.challengeHeat(), { 10: 2, 11: 1 });
  assert.equal(book.size(), 5, "账本保留全部事件，包括错误提交");
  assert.equal(book.recent(2).length, 2);
  // 最新事件在最前
  assert.equal(book.recent(1)[0].id, "5");
});

test("同 id 事件只记一次（实时推送与日志回填会描述同一次提交）", () => {
  const book = createEventBook();

  assert.equal(book.record({ id: "s:42", ts: Date.now(), kind: "solve", challenge: { id: 1 } }), true);
  assert.equal(book.record({ id: "s:42", ts: Date.now(), kind: "solve", challenge: { id: 1 } }), false);
  assert.equal(book.totalSolves, 1, "重复事件不得重复计数");
  assert.equal(book.size(), 1);
});
