import type { ConsultationRecord } from "../approvals/store.ts";

export const FOLLOWUP_MS = 24 * 60 * 60 * 1000;
// Replies sent before the 24-hour rollout retain the original 72-hour window.
export const LEGACY_WINDOW_MS = 72 * 60 * 60 * 1000;

export function answeredAt(record: ConsultationRecord) {
  return record.lastAnsweredAt ?? (record.status === "sent" ? record.updatedAt : undefined);
}

export function deadlineOf(record: ConsultationRecord): number | null {
  const answered = answeredAt(record);
  return answered ? record.followupUntil ?? Date.parse(answered) + LEGACY_WINDOW_MS : null;
}

export function deadlineText(expires: number) {
  const deadline = new Date(expires + 9 * 3600000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${deadline.getUTCFullYear()}年${deadline.getUTCMonth()+1}月${deadline.getUTCDate()}日（${"日月火水木金土"[deadline.getUTCDay()]}）${pad(deadline.getUTCHours())}:${pad(deadline.getUTCMinutes())}`;
}

export function deadlineGuide(expires: number, existing = false) {
  return [
    "💬 追加のご質問について",
    "今回のご相談に関する追加のご質問は、無料で承ります。",
    "",
    "⏰ 受付期限（日本時間）",
    `${deadlineText(expires)}まで`,
    "",
    "ご質問はこのトークにそのまま文章でお送りください。",
    existing
      ? "今回は前回の税理士回答から72時間、無料でご質問いただけます。次の税理士回答からは、回答のたびにその時点から24時間後が新しい受付期限になります。"
      : "税理士が回答するたびに、その回答から24時間後が新しい受付期限になります。",
    "受付終了後は、通常のAI自動回答に切り替わります。",
  ].join("\n");
}

export const END_NOTICE = [
  "✅ 税理士個別相談の受付終了",
  "",
  "今回のご相談に関する無料の追加質問の受付は終了しました。ご利用いただきありがとうございました。",
  "",
  "これ以降のご質問にはAIが自動回答します。",
  "改めて税理士へのご相談をご希望の場合は、メニューの「税理士相談」からお申し込みください。",
].join("\n");
