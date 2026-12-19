import assert from "node:assert/strict";
import test from "node:test";
import JSZip from "jszip";
import { GET } from "../app/api/education/route";
import { COURSE, STAGES, TASKS } from "../lib/education/course";
import { portfolioRecord, type Portfolio } from "../lib/education/portfolio";
import { portfolioDocx, portfolioFilename } from "../lib/education/portfolio-docx";
import { studentPortfolio } from "../lib/education/service";
import { newTiming } from "../lib/education/timing";
import type { LearningSession } from "../lib/education/types";

const now = "2026-11-09T03:00:00.000Z";
const owner = { userId: "student-one", role: "student" as const };
function history(id: string, version: number): LearningSession {
  const task = structuredClone(TASKS[10]);
  task.prompts.initial = "当时的题目 " + version;
  task.prompts.transfer = "未提交的迁移题";
  task.hints[2] = "未使用的提示";
  return {
    id, ownerId: owner.userId, unitId: 10, interventionId: 2, stage: "revision",
    task: { task, version, published: true, scheduledWeek: 10, teacherNotes: "内部备注", reviewedBy: "teacher-id", reviewedAt: now },
    createdAt: now, updatedAt: now, language: "英语",
    entries: [
      { id: "answer-id", kind: "answer", stage: "initial", text: "我的原文 <&>\n第二段", createdAt: now },
      { id: "hint-id", kind: "hint", stage: "revision", text: "已使用的提示", createdAt: now },
      { id: "chat-id", kind: "chat", stage: "revision", text: "请问为何？", reply: "对话回复", model: "private-model", tokens: 123, createdAt: now },
      { id: "failed", kind: "ai_error", stage: "revision", text: "失败的请求", createdAt: now },
      { id: "feedback-id", kind: "feedback", stage: "initial", text: "教师反馈", createdAt: now },
    ],
  };
}

test("portfolio projects only submitted prompts and explicitly selected interactions", () => {
  const source = history("original", 8);
  const answers = portfolioRecord(source, "answers");
  assert.deepEqual(answers.answers, [{ stage: "initial", prompt: "当时的题目 8", text: "我的原文 <&>\n第二段", submittedAt: now }]);
  assert.deepEqual(answers.interactions, []);
  assert.doesNotMatch(JSON.stringify(answers), /对话回复|教师反馈|已使用的提示/);
  const full = portfolioRecord(source, "full");
  assert.deepEqual(full.interactions.map(i => i.kind), ["hint", "chat", "feedback"]);
  assert.equal(full.interactions[1].reply, "对话回复");
  assert.doesNotMatch(JSON.stringify(full), /未提交的迁移题|未使用的提示|失败的请求|private-model|tokens|内部备注|teacher-id|student-one|chat-id/);
  source.timing = newTiming(now);
  source.timing.stages.initial = { elapsedMs: 0, submittedAt: now };
  source.stage = "complete";
  for (const { id } of STAGES.slice(1)) source.entries.push({ id, kind: "answer", text: "答".repeat(5000), stage: id, createdAt: now });
  const completed = portfolioRecord(source, "answers");
  assert.ok(completed.complete);
  assert.equal(completed.answers[0].elapsedMs, 0);
  assert.deepEqual(completed.answers.map(a => a.stage), STAGES.map(s => s.id));
  assert.equal(completed.answers[2].text, "答".repeat(5000));
});

test("Word downloads preserve long answers and only include the requested content", async () => {
  const original = history("first", 8);
  original.archivedForTaskVersion = 9;
  original.supersededBy = "next-id";
  const redo = history("second", 9);
  redo.attemptNumber = 2;
  redo.timing = newTiming(now);
  redo.timing.stages.initial = { elapsedMs: 61000 };
  redo.entries[0].text = "长".repeat(4900) + "行尾\t第二栏\u0001📝";
  const records = [original, redo].map(s => portfolioRecord(s, "full"));
  for (const mode of ["answers", "full"] as const) {
    const data = { mode, records, learnerCode: "QA-001" };
    const file = await portfolioDocx(data);
    const zip = await JSZip.loadAsync(await file.arrayBuffer(), { checkCRC32: true });
    const xml = await zip.file("word/document.xml")!.async("string");
    assert.match(xml, /我的原文 &lt;&amp;&gt;.*<w:br\s*\/>.*第二段/);
    assert.ok(xml.includes("长".repeat(4900) + "行尾"));
    assert.match(xml, /<w:tab\s*\/>.*第二栏�📝/);
    assert.match(xml, /阶段用时：未记录/);
    assert.match(xml, /11:00:00.*阶段用时：1 分 1 秒/);
    assert.equal((xml.match(/>活动 2</g) ?? []).length, 1);
    assert.match(xml, /历史记录.*首次作答.*中途结束.*第 2 次作答（重做）/);
    assert.doesNotMatch(xml, /任务 v|v8|v9|（旧版）|第 10 周/);
    assert.doesNotMatch(xml, /未提交的迁移题|private-model|teacher-id|next-id|未使用的提示/);
    for (const text of ["已使用的提示", "请问为何？", "对话回复", "教师反馈"]) {
      assert.equal(xml.includes(text), mode === "full");
    }
    assert.match(portfolioFilename(data, false), /_QA-001\.docx$/);
    assert.match(portfolioFilename({ ...data, records: [records[1]] }, true), /活动2_第2次\.docx$/);
    assert.match(portfolioFilename({ ...data, records: [records[0]] }, true), /活动2_历史作答_第1次\.docx$/);
  }
});

test("the five Word sections use only activity numbers without changing quoted text", async () => {
  const records = [5, 9, 3, 2, 2].map((version, i) => {
    const source = history(String(i), version);
    source.interventionId = i + 1;
    source.task.task.title = `任务 v${version}`;
    source.stage = "complete";
    source.entries[0].text = "我的原文保留 v2 字样。";
    return portfolioRecord(source, "answers");
  });
  const blob = await portfolioDocx({ learnerCode: "QA-001", mode: "answers", records });
  const zip = await JSZip.loadAsync(await blob.arrayBuffer());
  const xml = await zip.file("word/document.xml")!.async("string");
  assert.deepEqual(xml.match(/活动 \d+(?=<\/w:t>)/g), ["活动 1", "活动 2", "活动 3", "活动 4", "活动 5"]);
  assert.doesNotMatch(xml, /任务 v|第 \d+ 周|首次作答/);
  assert.equal((xml.match(/我的原文保留 v2 字样。/g) ?? []).length, 5);
});

test("portfolio endpoint is read-only, student-scoped and independent of classroom and research state", async t => {
  const first = history("first", 9), older = history("older", 8), redo = history("redo", 9);
  redo.restartOf = first.id;
  redo.restartSnapshot = { sourceSessionId: first.id, sourceStage: "revision", restartedAt: now, answerDraft: "未提交的草稿", questionDraft: "问题草稿" };
  const other = history("foreign", 9);
  other.ownerId = "student-two";
  other.entries[0].text = "别人的回答";
  const empty = history("empty", 7);
  empty.entries = [];
  const sessions = [redo, first, older, other, empty];
  const before = structuredClone(sessions);
  const env = { SUPABASE_URL: "https://test.invalid", SUPABASE_SERVICE_ROLE_KEY: "test-only", EDU_CLASSROOM_ENABLED: "false" };
  const saved = { ...process.env }, previous = globalThis.__CT_AGENT_SUPABASE_SERVER__;
  Object.assign(process.env, env);
  t.after(() => {
    for (const key of Object.keys(env)) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    globalThis.__CT_AGENT_SUPABASE_SERVER__ = previous;
  });
  let truncated = false, isMember = true;
  // No write primitives or network. Both filtering on updated_by and validating
  // the embedded owner are required, just as with the real aggregate store.
  const fake = {
    auth: { getUser: async () => ({ data: { user: { id: owner.userId } }, error: null }) },
    from(table: string) {
      const filters: Record<string, string | number> = {};
      const query = {
        select() { return query; },
        eq(key: string, value: string | number) { filters[key] = value; return query; },
        like(key: string, value: string) { filters[key] = value; return query; },
        order() { return query; },
        range() { return query; },
        maybeSingle() {
          if (table === "profiles") return { data: { role: owner.role } };
          const key = filters.assignment_id;
          if (key === "edu:learning-user:student-one") return { data: null };
          assert.equal(key, "edu:member:student-one");
          return { data: isMember ? { scaffolds: [{ userId: owner.userId }] } : null };
        },
        then(resolve: (value: unknown) => void) {
          assert.equal(table, "course_templates");
          assert.equal(filters.course_id, COURSE.id);
          if (filters.assignment_id === "edu:config:%") return resolve({ data: [{ scaffolds: [first.task] }] });
          assert.equal(filters.assignment_id, "edu:session:%");
          assert.equal(filters.updated_by, owner.userId);
          const rows = truncated ? Array(200).fill(first) : sessions.filter(s => s !== other);
          resolve({ data: rows.map(s => ({ scaffolds: [s] })) });
        },
      };
      return query;
    },
  };
  globalThis.__CT_AGENT_SUPABASE_SERVER__ = fake as unknown as typeof globalThis.__CT_AGENT_SUPABASE_SERVER__;
  const request = (suffix = "", login = true) => GET(new Request("https://test.invalid/api/education?view=portfolio" + suffix,
    { headers: login ? { Authorization: "Bearer offline-token" } : {} }));
  assert.equal((await request("", false)).status, 401);
  isMember = false;
  assert.equal((await request()).status, 403);
  isMember = true;
  for (const role of ["researcher", "instructor"] as const) {
    await assert.rejects(studentPortfolio({ ...owner, role }, "full", null), { status: 403 });
  }
  for (const arg of ["&mode=bad", "&record=", "&record=first&record=redo", "&ownerId=student-two", "&session=foreign"]) {
    assert.equal((await request(arg)).status, 400);
  }
  const response = await request();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  const data = await response.json() as Portfolio;
  assert.equal(data.mode, "answers");
  assert.deepEqual(data.records.map(r => [r.activity, r.version, r.attempt, r.archived, r.superseded]), [
    [2, 8, 1, true, false], [2, 9, 1, false, true], [2, 9, 2, false, false],
  ]);
  assert.equal(data.records[0].answers[0].prompt, "当时的题目 8");
  assert.doesNotMatch(JSON.stringify(data), /别人的回答|草稿|未提交的迁移题|对话回复|student-one|first|older|redo/);
  const single = await (await request("&mode=full&record=redo")).json() as Portfolio;
  assert.equal(single.records.length, 1);
  assert.equal(single.records[0].attempt, 2);
  assert.equal(single.records[0].interactions.length, 3);
  assert.doesNotMatch(JSON.stringify(single), /草稿|别人的回答/);
  assert.equal((await request("&record=foreign")).status, 404);
  assert.equal((await request("&record=empty")).status, 404);
  assert.deepEqual(sessions, before);
  empty.entries.push({ id: "note", kind: "feedback", stage: "initial", text: "补充提醒", createdAt: now });
  assert.equal((await request("&record=empty")).status, 404);
  const onlyFeedback = await (await request("&record=empty&mode=full")).json() as Portfolio;
  assert.equal(onlyFeedback.records[0].answers.length, 0);
  assert.equal(onlyFeedback.records[0].interactions[0].text, "补充提醒");
  assert.doesNotMatch(JSON.stringify(onlyFeedback), /当时的题目|未提交的迁移题/);
  first.ownerId = other.ownerId;
  assert.equal((await request()).status, 403);
  truncated = true;
  assert.equal((await request()).status, 409);
});
