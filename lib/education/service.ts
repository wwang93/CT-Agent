import "server-only";
import crypto from "node:crypto";
import { ACTIVE_UNIT_IDS, COURSE, INTERVENTIONS, databaseTaskId, getInterventionForUnit, type Stage } from "./course";
import { actionId, applyAnswer, applyHint, assertCurrentAttempt, assertOwner, assertUnlocked, EducationError, requiredText, sessionSummary, unitId, validateTask, redactText } from "./engine";
import { readRecord, writeRecord, listRecords } from "./store";
import { coachReply, PROMPT_VERSION } from "./coach";
import { aiConfigured, getAISelection, getAIStatus } from "./provider";
import type { Consent, CourseSettings, LearningSession, PublishedTask, ResearchConsentStatus } from "./types";
import type { UserRole } from "@/lib/types";
import { canReadAllCourseRecords, issueLearningAccount, requireCourseRecordAdministrator, resetLearningAccessCode, verifiedLearningId } from "./learning-accounts";
import { ADMINISTRATION_ACCESS_VERSION, withCourseAdministrationNotice } from "./privacy";
import { acquireAIPermit, aiCapacityStatus, releaseAIPermit } from "./ai-capacity";
import { attemptViews, endStage, MAX_ATTEMPTS, newTiming } from "./timing";
import { STAGES } from "./course";
import { isInTaskScope, taskVersionView, usesLatestTask } from "./task-version";
import { portfolioRecord, type Portfolio } from "./portfolio";

type Auth = { userId: string; role: UserRole };
const defaults: CourseSettings = { researchEnabled: false, researchProtocol: "", consentNotice: "", noticeVersion: 0, updatedAt: "" };
const digest = (text: string) => crypto.createHash("sha256").update(text).digest("hex");
export const learnerCode = (id: string) => `L-${digest(`${COURSE.id}:${id}`).slice(0, 12)}`;
// Preserve the legacy slot for existing current-version sessions. New versioned
// sessions use versioned slots, so earlier attempts cannot consume their redo.
const restartSessionId = (session: LearningSession) => digest(`${COURSE.id}:${session.ownerId}:unit:${session.unitId}:${session.attemptScope === "task-version-v1" ? `task-version:${session.task.version}:` : ""}one-restart-v1`).slice(0,32);
function requireRole(auth: Auth, roles: UserRole[]) { if (!roles.includes(auth.role)) throw new EducationError("当前账号没有此操作的权限。", 403); }
async function requireMember(auth: Auth, allowClosed = false) {
  requireRole(auth, ["student"]);
  if (!allowClosed && process.env.EDU_CLASSROOM_ENABLED !== "true") throw new EducationError("正式课堂尚未开放。请等待教师完成数据库权限与隐私配置，目前可使用样板预览。", 503);
  if (!await readRecord(`member:${auth.userId}`)) throw new EducationError("请先使用教师提供的课程邀请码加入课程。", 403);
  if (!allowClosed) {
    const settings = await getSettings();
    if (!settings.teachingPrivacy?.reviewedAt || settings.teachingPrivacy.administrationAccessVersion !== ADMINISTRATION_ACCESS_VERSION) throw new EducationError("教师尚未确认最新教学记录访问范围与联系、保存安排，正式学习暂不可开始。", 409);
    const ack = await readRecord<{ version: number }>(`teaching-ack:${auth.userId}`);
    if (ack?.value.version !== settings.teachingPrivacy.version) throw new EducationError("请先在我的学习首页阅读并确认最新教学记录说明；这不是研究参与同意。", 409);
  }
}
export async function getSettings() { return (await readRecord<CourseSettings>("settings"))?.value ?? defaults; }
export async function overview(auth: Auth) {
  const [settings, configs, sessions, member, consent, teachingAck] = await Promise.all([
    getSettings(), listRecords<PublishedTask>("config:"),
    auth.role === "student" ? listRecords<LearningSession>("session:", auth.userId) : Promise.resolve({ records: [] as LearningSession[], truncated: false }),
    auth.role === "student" ? readRecord(`member:${auth.userId}`) : Promise.resolve(null), readRecord<Consent>(`consent:${auth.userId}`),
    auth.role === "student" ? readRecord<{ version: number; acknowledgedAt: string }>(`teaching-ack:${auth.userId}`) : Promise.resolve(null),
  ]);
  const { inviteHash, ...publicSettings } = settings;
  const learningId = await verifiedLearningId(auth.userId);
  const visibleConfigs = configs.records.filter((item) => auth.role === "instructor" || (item.published && ACTIVE_UNIT_IDS.includes(item.task.unitId)));
  return { user: { id: auth.userId, role: auth.role, learnerCode: learningId ?? learnerCode(auth.userId), canReadAllCourseRecords: await canReadAllCourseRecords(auth) }, member: auth.role !== "student" || Boolean(member),
    configs: visibleConfigs,
    sessions: attemptViews(sessions.records).map(s => taskVersionView(s,configs.records.find(c => c.task.unitId === s.unitId))).map(sessionSummary).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
    attemptLimits: ACTIVE_UNIT_IDS.filter(unitId => !databaseTaskId(unitId) || auth.role === "instructor" || visibleConfigs.some(c => c.task.unitId === unitId && c.interventionId === getInterventionForUnit(unitId)?.id)).map(unitId => {
      const taskVersion = configs.records.find(c => c.task.unitId === unitId)?.version;
      const used = sessions.records.filter(s => isInTaskScope(s,unitId,taskVersion)).length;
      return { unitId, taskVersion, used, maxAttempts: MAX_ATTEMPTS, remainingRestarts: Math.max(0, MAX_ATTEMPTS - Math.max(1,used)) };
    }),
    settings: { ...publicSettings, inviteEnabled: Boolean(inviteHash) }, consent: consent?.value ?? { enabled: false, noticeVersion: 0, updatedAt: "" },
    aiEnabled: getAIStatus().configured, ai: getAIStatus(),
    aiAvailability: { deepseek: Boolean(process.env.DEEPSEEK_API_KEY?.trim()), openai: Boolean(process.env.OPENAI_API_KEY?.trim()) },
    classroomEnabled: process.env.EDU_CLASSROOM_ENABLED === "true", truncated: sessions.truncated,
    teachingAcknowledgement: teachingAck?.value ?? null,
    ...(auth.role === "instructor" ? { aiCapacity: await aiCapacityStatus() } : {}),
  };
}
export async function studentPortfolio(auth: Auth, mode: string, recordId: string | null): Promise<Portfolio> {
  // Access to one's own history survives classroom closure and is independent
  // of research consent. Never look up an arbitrary session supplied by a caller.
  await requireMember(auth, true);
  if (mode !== "answers" && mode !== "full") throw new EducationError("请选择个人回答版或完整学习档案版。");
  if (recordId !== null) requiredText(recordId, "学习记录编号", 64);
  const [own, configs, learningId] = await Promise.all([
    listRecords<LearningSession>("session:", auth.userId),
    listRecords<PublishedTask>("config:"),
    verifiedLearningId(auth.userId),
  ]);
  if (own.truncated || configs.truncated) throw new EducationError("学习记录读取不完整，暂不能下载，请联系教师。", 409);
  for (const session of own.records) assertOwner(session, auth.userId);
  // Compute attempt numbers and replacements before selecting a single record.
  const selected = attemptViews(own.records).filter(s => recordId === null || s.id === recordId);
  if (recordId !== null && !selected.length) throw new EducationError("没有找到这次学习记录。", 404);
  const records = selected
    .map(s => taskVersionView(s, configs.records.find(c => c.task.unitId === s.unitId)))
    .map(s => portfolioRecord(s, mode))
    .filter(r => r.answers.length || r.interactions.length)
    .sort((a, b) => a.activity - b.activity || a.version - b.version || a.attempt - b.attempt);
  if (!records.length) throw new EducationError(mode === "answers" ? "还没有已提交的回答可供下载。" : "还没有可下载的回答或互动记录。", 404);
  return { learnerCode: learningId ?? learnerCode(auth.userId), mode, records };
}
export async function loadSession(auth: Auth, id: string) {
  if (auth.role === "researcher") await requireCourseRecordAdministrator(auth);
  const record = await readRecord<LearningSession>(`session:${id}`);
  if (!record) throw new EducationError("没有找到这次学习记录。", 404);
  if (auth.role === "student") assertOwner(record.value, auth.userId);
  else requireRole(auth, ["instructor", "researcher"]);
  if (auth.role === "researcher") await auditAdministrationAccess(auth, "session", { sessionId: id });
  // Derive retirement from the single replacement slot. Never clear or rewrite
  // the original record merely to render its status.
  const [replacement, config] = await Promise.all([
    readRecord<LearningSession>(`session:${restartSessionId(record.value)}`),
    usesLatestTask(record.value.unitId) ? readRecord<PublishedTask>(`config:${record.value.unitId}`) : Promise.resolve(null),
  ]);
  if (replacement?.value.restartOf === id) {
    const view = attemptViews([record.value,replacement.value]).find(s => s.id === id)!;
    return { ...record, value: taskVersionView(view,config?.value) };
  }
  return { ...record, value: taskVersionView(record.value,config?.value) };
}
export async function performAction(auth: Auth, body: Record<string, unknown>) {
  const now = new Date().toISOString();
  switch (body.action) {
    case "timingPolicy": {
      requireRole(auth,["instructor"]);
      const seconds = body.suggestedSeconds as Record<string, unknown> | undefined;
      if (!seconds || STAGES.some(s => !Number.isInteger(seconds[s.id]) || Number(seconds[s.id]) < 60 || Number(seconds[s.id]) > 7200)) throw new EducationError("各阶段建议用时须为 1—120 分钟的整数分钟。");
      if (STAGES.some(s => Number(seconds[s.id]) % 60 !== 0)) throw new EducationError("请按整数分钟设置建议用时。");
      const record = await readRecord<CourseSettings>("settings");
      await writeRecord("settings",{ ...(record?.value ?? defaults), timingPolicy: { version: (record?.value.timingPolicy?.version ?? 0) + 1, suggestedSeconds: Object.fromEntries(STAGES.map(s => [s.id, Number(seconds[s.id])])) as Record<Stage,number> }, updatedAt: now },auth.userId,record?.revision ?? 0);
      return { saved: true };
    }
    case "issueLearningId": return issueLearningAccount(auth, body);
    case "resetLearningCode": return resetLearningAccessCode(auth, body);
    case "teachingPrivacy": {
      requireRole(auth, ["instructor"]);
      if (body.reviewed !== true) throw new EducationError("请教师确认教学记录说明、保存安排和联系渠道。");
      const notice = requiredText(withCourseAdministrationNotice(requiredText(body.notice, "教学记录说明", 4000)), "教学记录说明", 4000), contact = requiredText(body.contact, "联系渠道", 200), retention = requiredText(body.retention, "保存期限及到期处理安排", 1000);
      if (/待填写|TODO|请填写|\[填写/i.test(`${notice} ${contact} ${retention}`)) throw new EducationError("请填写实际联系渠道与保存安排，不要保留占位内容。");
      const record = await readRecord<CourseSettings>("settings");
      const previous = record?.value.teachingPrivacy;
      const changed = !previous || previous.notice !== notice || previous.contact !== contact || previous.retention !== retention || previous.administrationAccessVersion !== ADMINISTRATION_ACCESS_VERSION;
      const teachingPrivacy = { notice, contact, retention, version: (previous?.version ?? 0) + (changed ? 1 : 0), reviewedAt: now, administrationAccessVersion: ADMINISTRATION_ACCESS_VERSION };
      await writeRecord("settings", { ...(record?.value ?? defaults), teachingPrivacy, updatedAt: now }, auth.userId, record?.revision ?? 0);
      return { saved: true };
    }
    case "acknowledgeTeachingNotice": {
      await requireMember(auth, true);
      const privacy = (await getSettings()).teachingPrivacy;
      if (!privacy || privacy.administrationAccessVersion !== ADMINISTRATION_ACCESS_VERSION || body.version !== privacy.version || body.acknowledged !== true) throw new EducationError("说明尚未发布或访问范围已变化，请等待教师确认后重新阅读。", 409);
      const key = `teaching-ack:${auth.userId}`, record = await readRecord(key);
      await writeRecord(key, { version: privacy.version, acknowledgedAt: now }, auth.userId, record?.revision ?? 0);
      return { saved: true };
    }
    case "join": {
      requireRole(auth, ["student"]);
      if (process.env.EDU_CLASSROOM_ENABLED !== "true") throw new EducationError("正式课堂尚未开放，请先使用样板预览。", 503);
      const settings = await getSettings();
      const code = requiredText(body.code, "邀请码", 40).toUpperCase();
      if (!settings.inviteHash || digest(code) !== settings.inviteHash) throw new EducationError("邀请码无效或已更新，请向教师确认。", 403);
      const key = `member:${auth.userId}`;
      if (!await readRecord(key)) await writeRecord(key, { userId: auth.userId, joinedAt: now }, auth.userId, 0);
      return { joined: true };
    }
    case "invite": {
      requireRole(auth, ["instructor"]);
      const record = await readRecord<CourseSettings>("settings");
      const code = crypto.randomBytes(6).toString("hex").toUpperCase();
      await writeRecord("settings", { ...(record?.value ?? defaults), inviteHash: digest(code), updatedAt: now }, auth.userId, record?.revision ?? 0);
      return { code };
    }
    case "settings": {
      requireRole(auth, ["instructor"]);
      const record = await readRecord<CourseSettings>("settings");
      const enabled = body.researchEnabled === true;
      if (enabled && body.approved !== true) throw new EducationError("请先确认研究方案与告知文本已经获得所需审核。");
      const protocol = enabled ? requiredText(body.researchProtocol, "研究方案编号或名称", 200) : "";
      const notice = enabled ? requiredText(body.consentNotice, "研究告知文本", 4000) : "";
      const changed = record?.value.researchProtocol !== protocol || record?.value.consentNotice !== notice || record?.value.researchEnabled !== enabled;
      const value = { ...(record?.value ?? defaults), researchEnabled: enabled, researchProtocol: protocol, consentNotice: notice, noticeVersion: (record?.value.noticeVersion ?? 0) + (changed ? 1 : 0), updatedAt: now };
      await writeRecord("settings", value, auth.userId, record?.revision ?? 0);
      return { saved: true };
    }
    case "consent": {
      await requireMember(auth, true);
      const settings = await getSettings();
      if (body.enabled === true && (!settings.researchEnabled || body.noticeVersion !== settings.noticeVersion)) throw new EducationError("研究告知已变化，请重新阅读后选择。", 409);
      const key = `consent:${auth.userId}`, previous = await readRecord<Consent>(key);
      await writeRecord(key, { enabled: body.enabled === true, noticeVersion: settings.noticeVersion, updatedAt: now }, auth.userId, previous?.revision ?? 0);
      return { saved: true };
    }
    case "saveDraft": case "publish": {
      requireRole(auth, ["instructor"]);
      const unit = unitId(body.unitId), key = `config:${unit}`;
      const record = await readRecord<PublishedTask>(key);
      if (body.expectedVersion !== (record?.value.version ?? 0)) throw new EducationError("任务已被更新，请重新加载后编辑。", 409);
      const reviewed = body.action === "publish" && body.reviewed === true;
      if (body.action === "publish" && !reviewed) throw new EducationError("请先审核案例、提示、来源与完成标准。");
      if (!Number.isInteger(body.scheduledWeek) || Number(body.scheduledWeek) < 1 || Number(body.scheduledWeek) > 30) throw new EducationError("教学周须为 1—30 的整数，与课程单元编号分别设置。");
      const value: PublishedTask = { task: validateTask(body.task, unit), version: (record?.value.version ?? 0) + 1, published: reviewed && body.published === true,
        scheduledWeek: Number(body.scheduledWeek), interventionId: getInterventionForUnit(unit)!.id,
        teacherNotes: typeof body.teacherNotes === "string" ? body.teacherNotes.trim().slice(0, 2000) : "", reviewedAt: reviewed ? now : "", reviewedBy: reviewed ? auth.userId : "" };
      await writeRecord(key, value, auth.userId, record?.revision ?? 0);
      return { config: value };
    }
    case "start": {
      await requireMember(auth);
      const unit = unitId(body.unitId), requestId = actionId(body.requestId);
      const config = await readRecord<PublishedTask>(`config:${unit}`);
      if (usesLatestTask(unit) && !config?.value.published) throw new EducationError("教师尚未发布本单元任务。", 409);
      const own = await listRecords<LearningSession>("session:", auth.userId);
      const scoped = own.records.filter(item => isInTaskScope(item,unit,config?.value.version));
      const existing = scoped.find((item) => item.startRequestId === requestId);
      if (existing) return { session: (await loadSession(auth,existing.id)).value };
      const same = attemptViews(scoped);
      const active = [...same].reverse().find(item => item.stage !== "complete" && !item.supersededBy);
      if (active) return { session: taskVersionView(active,config?.value) };
      // Old clients' Start/Continue remains safe: it never silently spends a redo.
      if (same.length) return { session: taskVersionView(same.at(-1)!,config?.value) };
      if (own.truncated) throw new EducationError("学习记录读取不完整，暂不能新开作答，请联系教师。",409);
      if (!config?.value.published) throw new EducationError("教师尚未发布本单元任务。", 409);
      if (config.value.interventionId !== getInterventionForUnit(unit)!.id) throw new EducationError("请教师审核并发布新的讲义干预版本；旧版记录保留，但不自动纳入本次干预。", 409);
      const id = digest(`${COURSE.id}:${auth.userId}:unit:${unit}:${usesLatestTask(unit) ? `task-version:${config.value.version}:` : ""}first-attempt-v1`).slice(0, 32);
      const session: LearningSession = { id, startRequestId: requestId, ownerId: auth.userId, unitId: unit,
        interventionId: config.value.interventionId, courseVersion: COURSE.version, ai: getAISelection(),
        task: config.value, stage: "initial", entries: [], language: requiredText(body.language ?? "英语", "所学语言", 30), createdAt: now, updatedAt: now,
        attemptNumber: 1, ...(usesLatestTask(unit) ? { attemptScope: "task-version-v1" as const } : {}), timing: newTiming(now,(await getSettings()).timingPolicy) };
      try { await writeRecord(`session:${id}`, session, auth.userId, 0); }
      catch (error) {
        if (!(error instanceof EducationError) || error.status !== 409) throw error;
        const concurrent = await readRecord<LearningSession>(`session:${id}`);
        if (!concurrent) throw error;
        return { session: concurrent.value };
      }
      return { session };
    }
    case "restart": {
      await requireMember(auth);
      const requestId = actionId(body.requestId);
      if (body.confirmed !== true) throw new EducationError("请确认使用唯一一次重做机会，原回答和聊天将继续保留。");
      const source = (await loadSession(auth,requiredText(body.sessionId,"学习记录编号",64))).value;
      if (source.archivedForTaskVersion || source.latestTaskPublished === false) assertCurrentAttempt(source);
      const unit = unitId(source.unitId), id = restartSessionId(source);
      const existing = await readRecord<LearningSession>(`session:${id}`);
      if (existing) {
        if (existing.value.restartOf === source.id || existing.value.startRequestId === requestId) return { session: existing.value };
        throw new EducationError("本次干预的重做机会已使用，请继续或回看已保存记录。",409);
      }
      assertCurrentAttempt(source); assertUnlocked(source);
      const own = await listRecords<LearningSession>("session:",auth.userId);
      if (own.truncated) throw new EducationError("记录读取不完整，暂不能重做，请联系教师。",409);
      if (own.records.filter(s => isInTaskScope(s,unit,source.task.version)).length >= MAX_ATTEMPTS) throw new EducationError("本次干预当前题目已有至少两次作答，不能再重做。历史记录和未完成作答均保留。",409);
      const draft = (value: unknown, limit: number) => { if (value === undefined) return ""; if (typeof value !== "string" || value.length > limit) throw new EducationError("重做前草稿格式无效，输入仍保留。"); return value; };
      const session: LearningSession = { id, startRequestId: requestId, ownerId: auth.userId, unitId: unit,
        interventionId: source.interventionId ?? source.task.interventionId, courseVersion: source.courseVersion, ai: source.ai ?? getAISelection(),
        task: source.task, stage: "initial", entries: [], language: source.language, createdAt: now, updatedAt: now, attemptNumber: 2, restartOf: source.id, ...(source.attemptScope ? { attemptScope: source.attemptScope } : {}),
        timing: newTiming(now,(await getSettings()).timingPolicy), restartSnapshot: { sourceSessionId: source.id, sourceStage: source.stage, restartedAt: now,
          answerDraft: draft(body.answerDraft,5000), questionDraft: draft(body.questionDraft,1000),
          ...(source.stage !== "complete" ? { stageTiming: endStage(source.timing,source.stage,now,body.observation,false) } : {}) } };
      // One deterministic insert is both the new history and the quota claim.
      // Concurrent retries converge here. No destructive source update or migration.
      try { await writeRecord(`session:${id}`,session,auth.userId,0); }
      catch(error) {
        if (!(error instanceof EducationError) || error.status !== 409) throw error;
        const concurrent = await readRecord<LearningSession>(`session:${id}`);
        if (!concurrent) throw error;
        return { session: concurrent.value };
      }
      return { session };
    }
    case "answer": case "hint": case "chat": {
      await requireMember(auth);
      const id = requiredText(body.sessionId, "学习记录编号", 64), requestId = actionId(body.requestId);
      const record = await loadSession(auth, id), session = record.value;
      if (session.archivedForTaskVersion || session.latestTaskPublished === false) assertCurrentAttempt(session);
      if (session.entries.some((entry) => entry.id === requestId)) return { session };
      if (body.action === "answer" || body.action === "hint") {
        const timed = session.timing ? session : { ...session, timing: { ...newTiming(now,(await getSettings()).timingPolicy), stages: {} } };
        const updated = body.action === "answer" ? applyAnswer(timed, { id: requestId, stage: body.stage, text: body.text, observation: body.observation }, now) : applyHint(session, requestId, now);
        await writeRecord(`session:${id}`, updated, auth.userId, record.revision);
        return { session: updated };
      }
      assertUnlocked(session);
      assertCurrentAttempt(session);
      if (session.stage !== "revision") throw new EducationError("个性化答疑仅在解释与修订阶段开放。", 409);
      if (session.entries.filter((entry) => entry.kind === "chat").length >= 8) throw new EducationError("本次学习已完成八轮答疑。请先整理并提交自己的解释，或向教师求助。");
      if (session.entries.filter((entry) => entry.kind === "chat" || entry.kind === "ai_error").length >= 20) throw new EducationError("本次学习的答疑请求已达上限，请使用教师提示或联系教师。", 429);
      const text = requiredText(body.text, "问题", 1000);
      const selection = session.ai ?? getAISelection();
      if (!aiConfigured(selection)) throw new EducationError("学习答疑尚未启用，请使用教师分层提示。", 503);
      const permit = await acquireAIPermit(auth.userId);
      try {
      const locked = { ...session, pending: { id: requestId, startedAt: now } };
      await writeRecord(`session:${id}`, locked, auth.userId, record.revision);
      try {
        const answer = await coachReply(session, text);
        const updated: LearningSession = { ...session, pending: undefined, updatedAt: new Date().toISOString(), entries: [...session.entries, { id: requestId, kind: "chat", stage: "revision", text, ...answer, createdAt: now }] };
        await writeRecord(`session:${id}`, updated, auth.userId, record.revision + 1);
        return { session: updated };
      } catch (error) {
        const failed: LearningSession = { ...session, pending: undefined, updatedAt: new Date().toISOString(), entries: [...session.entries,
          { id: crypto.randomUUID(), requestId, kind: "ai_error", stage: "revision", text,
            provider: selection.provider, model: selection.model, thinking: selection.thinking, promptVersion: PROMPT_VERSION,
            errorCode: error instanceof EducationError ? `application_${error.status}` : "provider_unavailable", createdAt: now }] };
        // Error events and lock release use the same compare-and-swap as answers.
        // Use a separate event ID so retrying a failed request cannot look successful.
        await writeRecord(`session:${id}`, failed, auth.userId, record.revision + 1);
        if (error instanceof EducationError) throw error;
        throw new EducationError("学习答疑暂时不可用。你的学习记录没有丢失，可以使用分层提示或稍后重试。", 502);
      }
      } finally { await releaseAIPermit(permit); }
    }
    case "feedback": {
      requireRole(auth, ["instructor"]);
      const record = await loadSession(auth, requiredText(body.sessionId, "学习记录编号", 64));
      const id = actionId(body.requestId);
      if (record.value.entries.some((item) => item.id === id)) return { saved: true };
      assertUnlocked(record.value);
      const stage: Stage = record.value.stage === "complete" ? "reflection" : record.value.stage;
      const updated: LearningSession = { ...record.value, updatedAt: now, entries: [...record.value.entries, { id, kind: "feedback", stage, text: requiredText(body.text, "教师反馈", 2000), createdAt: now, authorRole: "instructor" }] };
      await writeRecord(`session:${record.value.id}`, updated, record.value.ownerId, record.revision);
      return { saved: true };
    }
    default: throw new EducationError("不支持的操作。");
  }
}
async function auditAdministrationAccess(auth: Auth, view: "list" | "session", details: { sessionId?: string; recordCount?: number }) {
  await writeRecord(`access-audit:${crypto.randomUUID()}`, { actorId: auth.userId, actorRole: auth.role, scope: "course-administration", view, ...details, createdAt: new Date().toISOString() }, auth.userId, 0);
}
export async function analytics(auth: Auth, forResearch: boolean, includeRecords = false, forAdministration = false) {
  requireRole(auth, forResearch || forAdministration ? ["researcher"] : ["instructor"]);
  if (forAdministration) {
    await requireCourseRecordAdministrator(auth);
    if (includeRecords) throw new EducationError("全班记录管理视图不提供研究导出，请使用授权研究资料。", 403);
  }
  const [all, settings, members, configs] = await Promise.all([listRecords<LearningSession>("session:"), getSettings(), listRecords<{userId: string}>("member:"), listRecords<PublishedTask>("config:")]);
  if (includeRecords && (all.truncated || members.truncated)) throw new EducationError("记录超过当前读取上限，暂不可完整导出，请联系管理员扩展分页。", 409);
  // Consent ownership lives in the storage key; enumerate known members, not emails.
  const authorized = new Set<string>();
  const consentStates = new Map<string, ResearchConsentStatus>();
  if (forResearch || forAdministration) {
    for (let start = 0; start < members.records.length; start += 20) {
      const batch = members.records.slice(start, start + 20);
      const values = await Promise.all(batch.map((member) => readRecord<Consent>(`consent:${member.userId}`)));
      values.forEach((record, index) => {
        const state: ResearchConsentStatus = !settings.researchEnabled ? "disabled" : !record?.value.enabled ? "not-consented" : record.value.noticeVersion !== settings.noticeVersion ? "outdated" : "authorized";
        consentStates.set(batch[index].userId, state);
        if (state === "authorized") authorized.add(batch[index].userId);
      });
    }
  }
  const sessions = attemptViews(all.records).map(s => taskVersionView(s,configs.records.find(c => c.task.unitId === s.unitId))).filter((session) => forAdministration || !forResearch || authorized.has(session.ownerId));
  const learningIds = new Map<string, string>();
  if (!forResearch || forAdministration) {
    const owners = [...new Set(sessions.map((item) => item.ownerId))];
    for (let start = 0; start < owners.length; start += 20) {
      await Promise.all(owners.slice(start, start + 20).map(async (owner) => { const id = await verifiedLearningId(owner); if (id) learningIds.set(owner, id); }));
    }
  }
  // Research retains the original pseudonym rather than the distributed roster ID.
  const rows = sessions.map((session) => ({ ...sessionSummary(session), learnerCode: learningIds.get(session.ownerId) ?? learnerCode(session.ownerId), ...(forAdministration ? { researchConsent: consentStates.get(session.ownerId) ?? (settings.researchEnabled ? "not-consented" : "disabled") } : {}) }));
  if (forAdministration) await auditAdministrationAccess(auth, "list", { recordCount: rows.length });
  return { rows, total: rows.length, learners: new Set(sessions.map((item) => item.ownerId)).size, completed: rows.filter((item) => item.stage === "complete").length,
    hints: rows.reduce((sum, row) => sum + row.hints, 0), chats: rows.reduce((sum, row) => sum + row.chats, 0),
    aiErrors: rows.reduce((sum, row) => sum + row.aiErrors, 0),
    members: forResearch && !forAdministration ? undefined : members.records.length, accessScope: forAdministration ? "course-administration" as const : forResearch ? "authorized-research" as const : "teaching" as const, researchEnabled: settings.researchEnabled, protocol: settings.researchProtocol,
    truncated: all.truncated || members.truncated, generatedAt: new Date().toISOString(),
    units: [...new Set([...ACTIVE_UNIT_IDS, ...rows.map((row) => row.unitId)])].map((id) => ({ unitId: id, started: rows.filter((row) => row.unitId === id).length, completed: rows.filter((row) => row.unitId === id && row.stage === "complete").length })),
    interventions: INTERVENTIONS.map((item) => ({ id: item.id, title: item.title, ready: item.ready,
      started: rows.filter((row) => row.interventionId === item.id).length,
      completed: rows.filter((row) => row.interventionId === item.id && row.stage === "complete").length })),
    ...(forResearch && includeRecords ? { records: sessions.map((session) => ({
      learnerCode: learnerCode(session.ownerId), sessionId: session.id, unitId: session.unitId,
      interventionId: session.interventionId ?? session.task.interventionId, scheduledWeek: session.task.scheduledWeek,
      courseVersion: session.courseVersion, taskVersion: session.task.version, ai: session.ai,
      taskSnapshot: JSON.parse(redactText(JSON.stringify(session.task.task))), prompts: JSON.parse(redactText(JSON.stringify(session.task.task.prompts))),
      language: redactText(session.language), stage: session.stage, createdAt: session.createdAt, updatedAt: session.updatedAt,
      attemptNumber: session.attemptNumber, restartOf: session.restartOf, supersededBy: session.supersededBy, supersededAt: session.supersededAt, timing: session.timing,
      archivedForTaskVersion: session.archivedForTaskVersion, latestTaskPublished: session.latestTaskPublished,
      ...(session.restartSnapshot ? { restartSnapshot: JSON.parse(redactText(JSON.stringify(session.restartSnapshot))) } : {}),
      entries: session.entries.map(({id, kind, stage, text, reply, createdAt, level, model, provider, servedModel, thinking, promptVersion, tokens, inputTokens, outputTokens, latencyMs, requestId, errorCode}) =>
        ({id,kind,stage,text:redactText(text),reply:reply ? redactText(reply) : undefined,createdAt,level,model,provider,servedModel,thinking,promptVersion,tokens,inputTokens,outputTokens,latencyMs,requestId,errorCode})),
    })), exportNotice: "仅含导出时仍同意当前告知版本的学生。假名化并非匿名化；自动遮蔽邮箱和部分电话不保证去除个人信息，分享前必须人工审查。" } : {}),
  };
}
