import { createHash } from "node:crypto";
import {
  claimInboundRetries, enqueueInbound, getConsultation, saveInboundProgress,
  type ConsultationRecord, type ConsultationInbound,
} from "../approvals/store.ts";
import { latestConsultationJob, membershipBillingEnabled } from "../membership/store.ts";
import { sendStaffChannelMessage, sendStaffInboundActions } from "../lineworks/client.ts";
import { maskLineOutput } from "../security/redaction.ts";
import { consultationIdForEvent, prepareTaxProfessionalReview } from "./consultationService.ts";

import { deadlineOf, deadlineGuide, LEGACY_WINDOW_MS } from "./consultationDeadline.ts";
export const ACTIVE_GUIDE = "税理士への個別相談を受付中です。同じご相談の補足や追加質問は、このトークへ文章でお送りください。追加のお支払いは不要です。";

export function isOpenForCustomer(record: ConsultationRecord, now = Date.now()) {
  if (record.closedAt) return false;
  // Existing sent records predate lastAnsweredAt. Drafts and cancellations
  // must not restart the clock.
  const deadline = deadlineOf(record);
  return deadline === null || now < deadline;
}

export async function activeConsultation(
  userId: string,
  lookup = latestConsultationJob,
) {
  if (!membershipBillingEnabled()) return null;
  const job = await lookup(userId);
  if (!job) return null;
  const id = consultationIdForEvent(job.eventId);
  let record = await getConsultation(id);
  if (!record && job.status !== "completed" && job.createdAt > Date.now() - 14 * 86400000) {
    // The payment is saved but the delivery worker may still be starting.
    record = (await prepareTaxProfessionalReview({ ...job, userId })).consultation;
  }
  if (!record) {
    if (job.createdAt > Date.now() - LEGACY_WINDOW_MS) throw new Error("Recent consultation missing");
    return null;
  }
  if (record.lineUserId !== userId || record.id !== id) throw new Error("Consultation owner mismatch");
  return isOpenForCustomer(record) ? record : null;
}

export async function activeGuideFor(userId: string) {
  const record = await activeConsultation(userId);
  if (!record) return null;
  const deadline = deadlineOf(record);
  return deadline ? deadlineGuide(deadline, !record.followupUntil) : ACTIVE_GUIDE;
}

async function deliver(job: ConsultationInbound) {
  if (job.historical) {
    const original = await getConsultation(job.consultationId);
    if (!original || !isOpenForCustomer(original)) {
      await saveInboundProgress(job, true);
      return;
    }
    const active = await activeConsultation(original.lineUserId);
    if (active?.id !== original.id) throw new Error("Recovery target is not the current consultation");
  }
  const parts: string[] = [];
  // The WORKS client limits each message to 1,900 UTF-16 code units.
  let part = "";
  for (const char of job.text) {
    if (part.length + char.length > 1700) {
      parts.push(part);
      part = "";
    }
    part += char;
  }
  parts.push(part);
  const time = new Date(Date.parse(job.createdAt) + 9 * 3600000).toISOString().slice(0,16).replace("T", " ");
  for (; job.nextPart < parts.length;) {
    await sendStaffChannelMessage([
      `${job.historical ? "【公式LINE・過去の追加質問の共有】" : "【公式LINE・追加質問】"}${time}（日本時間）`,
      `受付ID: ${job.consultationId}`,
      `投稿: ${job.id.slice(0, 10)}（${job.nextPart + 1}/${parts.length}）`,
      "", parts[job.nextPart],
    ].join("\n"));
    job.nextPart++;
    await saveInboundProgress(job, false);
  }
  const record = await getConsultation(job.consultationId);
  if (record) await sendStaffInboundActions(record);
  await saveInboundProgress(job, true);
}

async function tryDelivery(job: ConsultationInbound) {
  try {
    await deliver(job);
  } catch {
    // Only the staff notification is retried. Never fall through to the AI
    // or make the customer submit the message again.
    console.error("Consultation follow-up queued for retry", job.id.slice(0, 10));
  }
}

export async function routeToConsultation(
  event: { userId: string; eventId: string; text: string },
  lookup = latestConsultationJob,
) {
  const record = await activeConsultation(event.userId, lookup);
  if (!record) return false;
  const job: ConsultationInbound = {
    id: createHash("sha256").update(event.eventId).digest("hex").slice(0,32),
    consultationId: record.id, text: maskLineOutput(event.text),
    createdAt: new Date().toISOString(), nextPart: 0,
  };
  if (await enqueueInbound(record, job)) await tryDelivery(job);
  return true;
}

export async function retryConsultationInbound() {
  const jobs = await claimInboundRetries();
  for (const job of jobs) await tryDelivery(job);
}
