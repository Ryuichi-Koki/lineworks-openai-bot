import { claimNotices, finishNotice, getConsultation } from "../approvals/store.ts";
import { latestConsultationJob } from "../membership/store.ts";
import { pushLineMessage } from "../line/client.ts";
import { deriveLineRetryKey } from "../line/retryKey.ts";
import { consultationIdForEvent } from "./consultationService.ts";
import { answeredAt, deadlineGuide, deadlineOf, END_NOTICE } from "./consultationDeadline.ts";

type Lookup = (userId: string) => Promise<{ eventId: string } | null>;

async function sendIfCurrent(key: string, lookup: Lookup, now: number) {
  const [kind, id, answer] = key.split("|");
  if (kind !== "guide" && kind !== "end") return "skipped";
  const first = await getConsultation(id);
  if (!first || answeredAt(first) !== answer) return "skipped";
  const job = await lookup(first.lineUserId);
  if (!job || consultationIdForEvent(job.eventId) !== id) return "skipped";
  // Recheck after SQL in case another answer or a manual close won the race.
  const record = await getConsultation(id);
  if (!record || record.lineUserId !== first.lineUserId || answeredAt(record) !== answer) return "skipped";
  const expires = deadlineOf(record);
  if (!expires) return "skipped";
  if (record.status === "sending") return "retry";
  const ended = Boolean(record.closedAt) || now >= expires;
  if (kind === "guide" && ended) return "skipped";
  if (kind === "end" && !ended) return "retry";
  const due = kind === "guide" ? Date.parse(answer) : Math.min(expires, record.closedAt ? Date.parse(record.closedAt) : expires);
  // Avoid late end notices and duplicates beyond the LINE retry-key window.
  if (kind === "end" && now - due >= 23 * 3600000) return "skipped";
  const message = kind === "guide" ? deadlineGuide(expires, true) : END_NOTICE;
  await pushLineMessage(record.lineUserId, message, deriveLineRetryKey(key, "consultation-notice"));
  return "sent";
}

export async function processConsultationNotices(lookup: Lookup = latestConsultationJob, now = Date.now()) {
  const results = { sent: 0, skipped: 0, retry: 0 };
  for (const key of await claimNotices(now)) {
    try {
      const result = await sendIfCurrent(key, lookup, now);
      if (result !== "retry") await finishNotice(key, result);
      results[result]++;
    } catch {
      results.retry++;
      console.error("Consultation notice pending retry");
    }
  }
  return results;
}
