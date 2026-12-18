import { randomUUID } from "node:crypto";
import {
  appendAuditRecord,
  beginConsultationReply,
  cancelConsultationReply,
  closeConsultation,
  completeConsultationReply,
  createConsultationReplySession,
  deleteConsultationReplySession,
  getConsultation,
  getConsultationReplySession,
  getRevisionSession,
  transitionConsultation,
  updateConsultationReplySession,
  type ConsultationRecord,
  type ConsultationReplySession,
} from "../approvals/store.ts";
import { pushLineMessage } from "../line/client.ts";
import { deriveLineRetryKey } from "../line/retryKey.ts";
import {
  sendStaffChannelMessage,
  sendStaffConsultationConfirmation,
  sendStaffConsultationSent,
} from "../lineworks/client.ts";
import { markAsTaxProfessionalReply } from "./hybridService.ts";

export type ConsultationActionEvent = {
  consultationId: string;
  action: "reply" | "send" | "edit" | "cancel" | "close";
  inboundId?: string;
  reviewerUserId: string;
  channelId: string;
  replyKey?: string;
};

type Result = { status: string };

// Legacy confirmations without a reply key remain valid only for legacy sessions.
// Every newly started reply has a fresh key, including the second and third replies.
function matchesSession(
  event: ConsultationActionEvent,
  session: ConsultationReplySession | null,
  record: ConsultationRecord | null,
): session is ConsultationReplySession {
  return Boolean(
    session && record && session.consultationId === event.consultationId &&
    (session.confirmationKey ?? session.replyKey) === event.replyKey &&
    (session.replyKey === undefined || session.replyKey === record.lineRetryKey) &&
    record.reviewerUserId === event.reviewerUserId,
  );
}

export async function handleConsultationClose(event: ConsultationActionEvent): Promise<Result> {
  const closed = event.replyKey && await closeConsultation(event.consultationId, event.replyKey, event.inboundId ?? "");
  await sendStaffChannelMessage([
    closed ? "相談を終了しました。以降の通常メッセージはAI回答に戻ります。"
      : "このボタンは無効です。最新の質問・回答と終了状況をご確認ください。",
    `受付ID: ${event.consultationId}`,
  ].join("\n"));
  return { status: closed ? "consultation_closed" : "consultation_unchanged" };
}

export async function handleConsultationReplyStart(event: ConsultationActionEvent): Promise<Result> {
  if (await getRevisionSession(event.channelId, event.reviewerUserId)) {
    await sendStaffChannelMessage("返信案の修正を完了してから、個別相談への回答を開始してください。");
    return { status: "revision_session_exists" };
  }
  if (await getConsultationReplySession(event.channelId, event.reviewerUserId)) {
    await sendStaffChannelMessage("先に開始した個別相談の回答を完了または中止してから、別の相談を選択してください。");
    return { status: "consultation_session_exists" };
  }
  const current = await getConsultation(event.consultationId);
  if (!current) {
    await sendStaffChannelMessage(`対象の相談が見つかりません。受付IDをご確認ください。\n受付ID: ${event.consultationId}`);
    return { status: "not_found" };
  }
  if (current.closedAt) {
    await sendStaffChannelMessage("この相談はすでに終了しています。");
    return { status: "consultation_closed" };
  }
  if (current.status !== "waiting_reply" && current.status !== "sent") {
    await sendStaffChannelMessage(`この相談は回答作成中または送信処理中です。現在の回答を完了してから追加してください。\n受付ID: ${event.consultationId}`);
    return { status: current.status };
  }
  const claimed = await beginConsultationReply(event.consultationId, current.status, event.reviewerUserId);
  if (!claimed) return { status: "already_processed" };
  const session: ConsultationReplySession = {
    consultationId: event.consultationId,
    reviewerUserId: event.reviewerUserId,
    channelId: event.channelId,
    stage: "drafting",
    replyKey: claimed.lineRetryKey,
    createdAt: new Date().toISOString(),
  };
  const created = await createConsultationReplySession(session);
  if (!created) {
    await cancelConsultationReply(event.consultationId, event.reviewerUserId, claimed.lineRetryKey);
    return { status: "consultation_session_exists" };
  }
  try {
    await sendStaffChannelMessage([
      current.status === "sent" ? "この相談への追加回答を1,800文字以内で入力してください。" : "この相談への回答文を1,800文字以内で入力してください。",
      "入力した時点では公式LINEへ送信されません。",
      "入力後に表示される「公式LINEへ送信」ボタンで確定します。",
      `受付ID: ${event.consultationId}`,
    ].join("\n"));
    return { status: "consultation_drafting" };
  } catch (error) {
    await cancelConsultationReply(event.consultationId, event.reviewerUserId, claimed.lineRetryKey);
    await deleteConsultationReplySession(event.channelId, event.reviewerUserId, event.consultationId, session.replyKey);
    throw error;
  }
}

export async function handleConsultationReplyText(reviewerUserId: string, channelId: string, replyText: string): Promise<Result> {
  const session = await getConsultationReplySession(channelId, reviewerUserId);
  if (!session) return { status: "ignored" };
  if (session.stage !== "drafting") {
    await sendStaffChannelMessage("現在は送信確認中です。「公式LINEへ送信」「書き直す」「中止」のいずれかを選択してください。");
    return { status: "consultation_confirming" };
  }
  if (!replyText.trim() || replyText.length > 1800) {
    await sendStaffChannelMessage("回答文は空欄にせず、1,800文字以内で入力してください。");
    return { status: "reply_too_long" };
  }
  const record = await getConsultation(session.consultationId);
  if (!record || record.reviewerUserId !== reviewerUserId || (session.replyKey !== undefined && session.replyKey !== record.lineRetryKey)) {
    return { status: "consultation_session_not_found" };
  }
  const replyKey = record.lineRetryKey;
  const confirmationKey = randomUUID();
  const updated = await transitionConsultation(session.consultationId, "drafting", "awaiting_send", reviewerUserId, replyText, replyKey);
  if (!updated) return { status: "already_processed" };
  await updateConsultationReplySession({ ...session, stage: "confirming", replyKey, confirmationKey });
  try {
    await sendStaffConsultationConfirmation(updated, confirmationKey);
    return { status: "consultation_confirming" };
  } catch (error) {
    await transitionConsultation(session.consultationId, "awaiting_send", "drafting", reviewerUserId, undefined, replyKey);
    await updateConsultationReplySession({ ...session, stage: "drafting", replyKey });
    throw error;
  }
}

export async function handleConsultationSend(event: ConsultationActionEvent): Promise<Result> {
  const session = await getConsultationReplySession(event.channelId, event.reviewerUserId);
  const current = await getConsultation(event.consultationId);
  if (!matchesSession(event, session, current) || !current || session.stage !== "confirming") {
    // Preserve recovery for replies sent by the historical receipt/reply-key bug.
    // New replies never use this path: old confirmations cannot send their body.
    if (event.replyKey === undefined && current?.status === "sent" && !current.closedAt && current.replyText && current.replyProtocol !== "versioned") {
      const sentReply = markAsTaxProfessionalReply(current.replyText, current.lastAnsweredAt ?? current.updatedAt);
      await pushLineMessage(current.lineUserId, sentReply, deriveLineRetryKey(current.lineRetryKey, "tax-professional-reply"));
      await appendAuditRecord({ approvalId: current.id, eventType: "reply_sent", recordedAt: new Date().toISOString(), answer: sentReply, reviewerUserId: event.reviewerUserId });
      await sendStaffConsultationSent(current);
      return { status: "consultation_sent" };
    }
    return { status: "consultation_session_not_found" };
  }
  const replyKey = current.lineRetryKey;
  let completed = current.status === "sent" ? current : null;
  if (!completed) {
    const claimed = await transitionConsultation(event.consultationId, "awaiting_send", "sending", event.reviewerUserId, undefined, replyKey);
    if (!claimed?.replyText) return { status: "already_processed" };
    const sentReply = markAsTaxProfessionalReply(claimed.replyText, claimed.updatedAt);
    try {
      await pushLineMessage(claimed.lineUserId, sentReply, deriveLineRetryKey(replyKey, "tax-professional-reply"));
      completed = await completeConsultationReply(event.consultationId, event.reviewerUserId, replyKey, sentReply);
      if (!completed) throw new Error("Consultation send completion could not be recorded");
    } catch (error) {
      // Reuse this reply's retry key after any uncertain API result. A completed
      // send cannot be reverted by a later notification or cleanup failure.
      await transitionConsultation(event.consultationId, "sending", "awaiting_send", event.reviewerUserId, undefined, replyKey);
      throw error;
    }
  }
  await deleteConsultationReplySession(event.channelId, event.reviewerUserId, event.consultationId, session.replyKey);
  await sendStaffConsultationSent(completed);
  return { status: "consultation_sent" };
}

export async function handleConsultationEdit(event: ConsultationActionEvent): Promise<Result> {
  const session = await getConsultationReplySession(event.channelId, event.reviewerUserId);
  const current = await getConsultation(event.consultationId);
  if (!matchesSession(event, session, current) || !current || session.stage !== "confirming") return { status: "consultation_session_not_found" };
  const updated = await transitionConsultation(event.consultationId, "awaiting_send", "drafting", event.reviewerUserId, undefined, current.lineRetryKey);
  if (!updated) return { status: "already_processed" };
  await updateConsultationReplySession({ ...session, stage: "drafting" });
  await sendStaffChannelMessage("回答文を書き直して送信してください。");
  return { status: "consultation_drafting" };
}

export async function handleConsultationCancel(event: ConsultationActionEvent): Promise<Result> {
  const session = await getConsultationReplySession(event.channelId, event.reviewerUserId);
  const current = await getConsultation(event.consultationId);
  if (!matchesSession(event, session, current) || !current) return { status: "consultation_session_not_found" };
  const restored = await cancelConsultationReply(event.consultationId, event.reviewerUserId, current.lineRetryKey);
  if (!restored) return { status: "already_processed" };
  await deleteConsultationReplySession(event.channelId, event.reviewerUserId, event.consultationId, session.replyKey);
  await sendStaffChannelMessage([
    restored.status === "sent" ? "追加回答の作成を中止しました。送信済みの回答は保持されています。" : "回答作成を中止しました。相談は未回答へ戻りました。",
    `受付ID: ${event.consultationId}`,
  ].join("\n"));
  return { status: "consultation_cancelled" };
}
