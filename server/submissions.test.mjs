import assert from "node:assert/strict";
import test from "node:test";
import { normalizeSubmission } from "./ret2shell.mjs";
import { deriveSubmissionEvents } from "./history.mjs";

/**
 * 提交日志回填的测试。
 *
 * 这是解题动态的**主数据源**：后台「提交日志」用的就是这个接口，
 * 因此它必须同时覆盖正确与错误的提交，并且一血的判定要和平台一致。
 */

const challenges = [
  { id: 1, name: "ez_upload", category: "Web" },
  { id: 2, name: "babystack", category: "Pwn" },
];

const at = (minutesAgo) => Date.now() - minutesAgo * 60 * 1000;

const submission = (id, minutesAgo, teamId, teamName, challengeId, solved) => ({
  id,
  at: at(minutesAgo),
  teamId,
  teamName,
  userId: teamId * 10,
  userName: `${teamName}-队员`,
  challengeId,
  challengeName: null,
  solved,
});

test("normalizeSubmission 只取必要字段，绝不带上原始 flag", () => {
  const normalized = normalizeSubmission({
    id: 7,
    created_at: Math.floor(Date.now() / 1000),
    team_id: 3,
    team_name: "星尘实验室",
    user_id: 9,
    user_name: "alice",
    challenge_id: 1,
    challenge_name: "ez_upload",
    content: "flag{do_not_leak_me}",
    result: "checker said: flag{do_not_leak_me} is correct",
    solved: true,
  });

  assert.equal(normalized.id, 7);
  assert.equal(normalized.teamName, "星尘实验室");
  assert.equal(normalized.solved, true);

  const serialized = JSON.stringify(normalized);
  assert.ok(!serialized.includes("do_not_leak_me"), "flag 内容不得出现在归一化结果里");
  assert.ok(!("content" in normalized), "content 字段必须被丢弃");
  assert.ok(!("result" in normalized), "result 字段必须被丢弃");
});

test("正确提交记为解题，错误提交记为告警——这正是后台日志的样子", () => {
  const events = deriveSubmissionEvents(
    [
      submission(1, 30, 1, "星尘实验室", 1, true),
      submission(2, 25, 2, "白泽", 1, false),
      submission(3, 20, 2, "白泽", 1, true),
    ],
    challenges,
    { since: 0 }
  );

  assert.equal(events.length, 3, "错误提交也必须进事件流");

  const wrong = events.find((event) => event.id === "s:2");
  assert.equal(wrong.kind, "submission");
  assert.equal(wrong.severity, "warning");
  assert.match(wrong.message, /提交错误/);

  for (const id of ["s:1", "s:3"]) {
    const event = events.find((item) => item.id === id);
    assert.equal(event.kind, "solve");
    assert.match(event.message, /解题成功/);
  }
});

test("刻意不判定「一血」：窗口外的提交无从得知，猜出来的名次比没有更糟", () => {
  // 故意打乱传入顺序，并且同一道题有 4 次正确提交
  const events = deriveSubmissionEvents(
    [
      submission(4, 5, 4, "丁", 1, true),
      submission(1, 30, 1, "甲", 1, true),
      submission(3, 10, 3, "丙", 1, true),
      submission(2, 20, 2, "乙", 1, true),
    ],
    challenges,
    { since: 0 }
  );

  assert.equal(events.length, 4);
  for (const event of events) {
    assert.equal(event.kind, "solve", "全部按普通解题处理");
    assert.equal(event.blood, null, "不得携带任何血数");
  }
  assert.ok(
    !events.some((event) => event.kind === "first_blood"),
    "不应产出 first_blood 事件"
  );
  assert.ok(
    !events.some((event) => /一血|二血|三血/.test(event.message)),
    "文案里也不应出现「几血」"
  );
});

test("事件 id 用提交 id，与实时推送共用同一 id 空间", () => {
  const events = deriveSubmissionEvents([submission(555, 5, 1, "甲", 1, true)], challenges, { since: 0 });
  assert.equal(events[0].id, "s:555");
});

test("题目名优先取题目清单，缺失时回退到提交自带的名称", () => {
  const withRoster = deriveSubmissionEvents([submission(1, 5, 1, "甲", 2, true)], challenges, { since: 0 });
  assert.equal(withRoster[0].challenge.name, "babystack");
  assert.equal(withRoster[0].challenge.category, "Pwn");

  const withoutRoster = deriveSubmissionEvents(
    [{ ...submission(2, 5, 1, "甲", 99, true), challengeName: "神秘题目" }],
    [],
    { since: 0 }
  );
  assert.equal(withoutRoster[0].challenge.name, "神秘题目");
  assert.equal(withoutRoster[0].challenge.category, "未分类");
});

test("solved 为 null（等待判定）也能进事件流", () => {
  const events = deriveSubmissionEvents([submission(1, 5, 1, "甲", 1, null)], challenges, { since: 0 });
  assert.equal(events[0].kind, "submission");
  assert.equal(events[0].severity, "info");
  assert.match(events[0].message, /等待判定/);
});

test("空输入不抛异常", () => {
  assert.deepEqual(deriveSubmissionEvents([], [], { since: 0 }), []);
  assert.deepEqual(deriveSubmissionEvents(null, null, { since: 0 }), []);
});
