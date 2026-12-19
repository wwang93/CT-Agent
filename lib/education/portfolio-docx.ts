import { Document, HeadingLevel, Packer, Paragraph, Tab, TextRun } from "docx";
import { STAGES, type Stage } from "./course";
import type { Portfolio, PortfolioRecord } from "./portfolio";

const beijing = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
});
function dateLabel(iso: string) {
  const date = new Date(iso);
  return Number.isFinite(date.getTime()) ? beijing.format(date) : "未记录";
}
function timeLabel(ms?: number) {
  if (ms === undefined) return "未记录";
  const seconds = Math.floor(ms / 1000);
  return `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
}
function stageLabel(stage: Stage) {
  return STAGES.find(item => item.id === stage)?.short ?? "学习记录";
}
function activityLabel(record: PortfolioRecord) {
  return record.activity ? `活动 ${record.activity}` : "历史学习记录";
}
export function portfolioFilename(data: Portfolio, single: boolean) {
  const first = data.records[0];
  const scope = single ? `_${activityLabel(first).replace(" ", "")}${first.archived ? "_历史作答" : ""}_第${first.attempt}次` : "";
  const code = data.learnerCode.replace(/[^A-Za-z0-9_-]/g, "_");
  return `教育心理学_${data.mode === "full" ? "完整学习档案" : "个人回答"}_${code}${scope}.docx`;
}

// The Word library escapes markup. Replace only characters XML 1.0 cannot store;
// use real Word line breaks and tabs instead of flattening the learner's text.
function clean(text: string) {
  return text.replace(/[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, "�");
}
function content(label: string, value: string, keepNext = false) {
  const runs = [new TextRun({ text: label + "：", bold: true })];
  for (const part of clean(value).split(/(\r\n?|\n|\t)/)) {
    if (!part) continue;
    runs.push(part === "\t" ? new TextRun({ children: [new Tab()] }) :
      part.startsWith("\n") || part.startsWith("\r") ? new TextRun({ break: 1 }) : new TextRun(part));
  }
  return new Paragraph({ children: runs, keepNext, widowControl: true });
}
function note(text: string) {
  return new Paragraph({ style: "Details", children: [new TextRun(clean(text))] });
}
const font = { ascii: "Times New Roman", hAnsi: "Times New Roman", eastAsia: "宋体" };
function heading(size: number, before: number) {
  return {
    run: { font: { ...font, eastAsia: "黑体" }, size, bold: true, color: "000000" },
    paragraph: { keepNext: true, keepLines: true, spacing: { before, after: 120 } },
  };
}

export async function portfolioDocx(data: Portfolio): Promise<Blob> {
  const full = data.mode === "full";
  const title = full ? "教育心理学完整学习档案" : "教育心理学个人回答";
  const pages: Paragraph[] = [
    new Paragraph({ heading: HeadingLevel.TITLE, text: title }),
    note(`学习编号：${data.learnerCode}　共 ${data.records.length} 份记录　时间均为北京时间`),
    note("用时从进入该阶段算到提交，包含离开页面的时间。"),
  ];
  data.records.forEach((record, index) => {
    // The server orders records by activity, version and attempt. Keep the
    // history together under one student-facing heading per activity.
    const sameActivity = index > 0 && data.records[index - 1].activity === record.activity;
    if (!sameActivity) {
      pages.push(new Paragraph({ heading: HeadingLevel.HEADING_1, pageBreakBefore: index > 0, text: activityLabel(record) }));
    }
    if (sameActivity || data.records[index + 1]?.activity === record.activity ||
        record.archived || record.superseded || record.attempt > 1 || !record.complete) {
      const status = record.complete ? "已完成" : record.superseded ? "中途结束" : "未完成";
      const attempt = record.attempt > 1 ? `第 ${record.attempt} 次作答（重做）` : "首次作答";
      pages.push(note(`${record.archived ? "历史记录　" : ""}${attempt}　${status}${record.superseded ? "，之后已重做" : ""}`));
    }
    if (record.answers.length && record.caseText) pages.push(content("学习案例", record.caseText));
    for (const answer of record.answers) {
      pages.push(
        new Paragraph({ heading: HeadingLevel.HEADING_2, text: stageLabel(answer.stage) }),
        note(`提交时间：${dateLabel(answer.submittedAt)}　阶段用时：${timeLabel(answer.elapsedMs)}`),
        content("题目", answer.prompt, true),
        content("我的回答", answer.text),
      );
    }
    if (full && record.interactions.length) {
      pages.push(new Paragraph({ heading: HeadingLevel.HEADING_2, text: "提示、答疑与教师反馈" }));
      for (const entry of record.interactions) {
        pages.push(note(`${stageLabel(entry.stage)}　${dateLabel(entry.createdAt)}`));
        if (entry.kind === "chat") {
          pages.push(content("我的问题", entry.text, Boolean(entry.reply)));
          if (entry.reply) pages.push(content("答疑回复", entry.reply));
        } else {
          pages.push(content(entry.kind === "hint" ? "已查看的提示" : "教师反馈", entry.text));
        }
      }
    }
  });
  const doc = new Document({
    title, creator: "教育心理学课程学习空间", lastModifiedBy: "教育心理学课程学习空间",
    styles: {
      default: {
        document: { run: { font, size: 24, color: "000000" }, paragraph: { spacing: { line: 264, after: 120 } } },
        title: heading(36, 0), heading1: heading(30, 240), heading2: heading(26, 160),
      },
      paragraphStyles: [{ id: "Details", name: "记录信息", basedOn: "Normal",
        run: { font, size: 21, color: "465950" }, paragraph: { keepNext: true, spacing: { after: 60 } } }],
    },
    sections: [{
      properties: { page: { size: { width: 12240, height: 15840 }, margin: { top: 1440, bottom: 1440, left: 1440, right: 1440 } } },
      children: pages,
    }],
  });
  return Packer.toBlob(doc);
}
