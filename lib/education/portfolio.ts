import type { Stage } from "./course";
import { taskForDisplay } from "./presentation";
import type { LearningSession } from "./types";

export type Portfolio = {
  learnerCode: string;
  mode: "answers" | "full";
  records: PortfolioRecord[];
};

export type PortfolioRecord = {
  activity: number;
  week: number;
  title: string;
  version: number;
  attempt: number;
  archived: boolean;
  complete: boolean;
  superseded: boolean;
  caseText: string;
  answers: { stage: Stage; prompt: string; text: string; submittedAt: string; elapsedMs?: number }[];
  interactions: { kind: "hint" | "chat" | "feedback"; stage: Stage; text: string; reply?: string; createdAt: string }[];
};

// Allow-list student-facing content. In particular, never serialize a task, an
// entry or a restart snapshot wholesale: they also contain private metadata.
export function portfolioRecord(session: LearningSession, mode: Portfolio["mode"]): PortfolioRecord {
  const task = taskForDisplay(session.task.task);
  const answers: PortfolioRecord["answers"] = [];
  const interactions: PortfolioRecord["interactions"] = [];
  for (const { kind, stage, text, reply, createdAt } of session.entries) {
    if (kind === "answer") {
      const elapsedMs = session.timing?.stages[stage]?.elapsedMs;
      answers.push({
        stage, prompt: task.prompts[stage], text, submittedAt: createdAt,
        ...(elapsedMs !== undefined && Number.isFinite(elapsedMs) && elapsedMs >= 0 ? { elapsedMs } : {}),
      });
    } else if (mode === "full" && (kind === "hint" || kind === "chat" || kind === "feedback")) {
      interactions.push({ kind, stage, text, createdAt, ...(kind === "chat" && reply !== undefined ? { reply } : {}) });
    }
  }
  return {
    activity: session.interventionId ?? session.task.interventionId ?? 0,
    week: session.task.scheduledWeek, title: task.title, version: session.task.version,
    attempt: session.attemptNumber ?? 1, archived: Boolean(session.archivedForTaskVersion),
    complete: session.stage === "complete", superseded: Boolean(session.supersededBy),
    caseText: task.caseText, answers, interactions,
  };
}
