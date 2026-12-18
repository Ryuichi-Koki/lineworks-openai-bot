import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import test, { afterEach, beforeEach } from "node:test";
import {
  createConsultation,
  createConsultationReplySession,
  getAuditRecords,
  getConsultation,
  getConsultationReplySession,
  getConversationHistory,
  scheduleExistingDeadline,
  type ConsultationRecord,
} from "../lib/approvals/store.ts";
import {
  handleConsultationCancel,
  handleConsultationClose,
  handleConsultationEdit,
  handleConsultationReplyStart,
  handleConsultationReplyText,
  handleConsultationSend,
  type ConsultationActionEvent,
} from "../lib/tax/consultationReplyService.ts";

import {
  activeConsultation, isOpenForCustomer, retryConsultationInbound, routeToConsultation,
} from "../lib/tax/consultationInbound.ts";
import { consultationIdForEvent } from "../lib/tax/consultationService.ts";
import { deadlineOf, deadlineText, END_NOTICE } from "../lib/tax/consultationDeadline.ts";
import { processConsultationNotices } from "../lib/tax/consultationNotices.ts";
type Content = { type: string; text?: string; contentText?: string; actions?: Array<{ label: string; postback: string }> };
type Push = { to: string; messages: Array<{ type: string; text: string }>; retryKey: string };
const privateKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const originalFetch = globalThis.fetch;
const originalEnv = { ...process.env };
let staffMessages: Content[];
let pushes: Push[];
let pushFailures: number;
let sentNotificationFailures: number;

beforeEach(() => {
  staffMessages = [];
  pushes = [];
  pushFailures = 0;
  sentNotificationFailures = 0;
  delete process.env.UPSTASH_REDIS_REST_URL;
  delete process.env.UPSTASH_REDIS_REST_TOKEN;
  delete process.env.LINE_API_BASE_URL;
  Object.assign(process.env, { NODE_ENV: "test" });
  process.env.LINE_CHANNEL_ACCESS_TOKEN = "test-line-token";
  process.env.LINEWORKS_BOT_ID = "test-bot";
  process.env.LINEWORKS_STAFF_CHANNEL_ID = "test-channel";
  process.env.LINEWORKS_CLIENT_ID = "test-client";
  process.env.LINEWORKS_CLIENT_SECRET = "test-secret";
  process.env.LINEWORKS_SERVICE_ACCOUNT = "test-service";
  process.env.LINEWORKS_PRIVATE_KEY = privateKey;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url === "https://auth.worksmobile.com/oauth2/v2.0/token") {
      return Response.json({ access_token: "test-works-token", expires_in: 3600 });
    }
    if (url.startsWith("https://www.worksapis.com/v1.0/bots/test-bot/")) {
      const content = JSON.parse(String(init?.body)).content as Content;
      staffMessages.push(content);
      if (content.actions?.some(action => action.label === "追加回答") && sentNotificationFailures-- > 0) {
        return new Response("notification failure", { status: 503 });
      }
      return new Response("", { status: 200 });
    }
    if (url === "https://api.line.me/v2/bot/message/push") {
      const body = JSON.parse(String(init?.body)) as Omit<Push, "retryKey">;
      pushes.push({ ...body, retryKey: new Headers(init?.headers).get("X-Line-Retry-Key") ?? "" });
      if (pushFailures-- > 0) return new Response("temporary failure", { status: 503 });
      return Response.json({ sentMessages: [] });
    }
    throw new Error(`Unexpected external request in test: ${url}`);
  };
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env, originalEnv);
});

async function setup(status: "waiting_reply" | "sent" = "waiting_reply") {
  const now = new Date().toISOString();
  const record: ConsultationRecord = {
    id: randomUUID(), lineUserId: `customer-${randomUUID()}`, staffContext: "共有不動産についての相談",
    status, lineRetryKey: randomUUID(), createdAt: now, updatedAt: now,
    ...(status === "sent" ? { replyText: "送信済みの1通目" } : {}),
  };
  await createConsultation(record);
  const event: ConsultationActionEvent = { consultationId: record.id, action: "reply", reviewerUserId: `reviewer-${randomUUID()}`, channelId: "test-channel" };
  return { record, event };
}

function buttonEvent(event: ConsultationActionEvent, label: string): ConsultationActionEvent {
  const action = staffMessages.flatMap(content => content.actions ?? []).reverse().find(action => action.label === label);
  assert.ok(action, `Expected ${label} button`);
  const params = new URLSearchParams(action.postback);
  return { ...event, action: params.get("action") as ConsultationActionEvent["action"], replyKey: params.get("replyKey") ?? undefined, inboundId: params.get("inbound") ?? undefined };
}

async function draft(event: ConsultationActionEvent, text: string) {
  assert.equal((await handleConsultationReplyStart(event)).status, "consultation_drafting");
  assert.equal((await handleConsultationReplyText(event.reviewerUserId, event.channelId, text)).status, "consultation_confirming");
  return buttonEvent(event, "公式LINEへ送信");
}

async function paidCase(status: "waiting_reply" | "sent" = "sent") {
  process.env.MEMBERSHIP_BILLING_ENABLED = "true";
  const eventId = "stripe:" + randomUUID() + ":tax_review";
  const userId = randomUUID();
  const lookup = async () => ({ eventId, customerText: "相談本文", status: "completed", createdAt: Date.now() });
  const id = consultationIdForEvent(eventId);
  const earlier = new Date(Date.now() - 2 * 3600000).toISOString();
  const record = { id, lineUserId: userId, status, createdAt: earlier, updatedAt: earlier,
    lineRetryKey: randomUUID(), staffContext: "保管中の相談", replyText: "最初の回答" };
  await createConsultation(record);
  const incoming = { userId, eventId: randomUUID(), text: "AIではなく税理士さんにお願いします" };
  const event: ConsultationActionEvent = { consultationId: id, action: "reply", reviewerUserId: randomUUID(), channelId: "test-channel" };
  return { record, lookup, incoming, event };
}

test("既存の回答済み相談も最新回答から72時間未満だけ有効。終了・別人・未購入を区別", async () => {
  const { record, lookup, incoming } = await paidCase();
  const expires = Date.parse(record.updatedAt) + 72 * 3600000;
  assert.equal(isOpenForCustomer(record, expires - 1), true);
  assert.equal(isOpenForCustomer(record, expires), false);
  assert.equal(isOpenForCustomer({ ...record, closedAt: record.updatedAt }), false);
  assert.equal(await activeConsultation(incoming.userId, async () => null), null);
  await assert.rejects(activeConsultation("someone-else", lookup), /owner/);
  assert.equal(await routeToConsultation(incoming, lookup), true);
  assert.equal(await routeToConsultation(incoming, lookup), true);
  assert.equal(pushes.length, 0);
  assert.equal(staffMessages.length, 2);
  assert.ok(staffMessages[0].text?.includes(incoming.text));
  assert.ok(staffMessages[0].text?.includes(record.id));
  assert.equal((await getConversationHistory(incoming.userId)).length, 1);
});

test("回答前・作成中の長文も欠落なくマスクして担当者に転送し、回答ごとに期限を延ばす", async () => {
  const { record, lookup, incoming, event } = await paidCase("waiting_reply");
  assert.equal(await routeToConsultation(incoming, lookup), true);
  assert.equal((await handleConsultationReplyStart(event)).status, "consultation_drafting");
  const text = "あ".repeat(1699) + "😀".repeat(1000) + " 口座番号:1234567 終端";
  await routeToConsultation({ ...incoming, text, eventId: randomUUID() }, lookup);
  const all = staffMessages.map(m => m.text ?? "").join("");
  assert.equal(all.includes("1234567"), false);
  assert.equal((all.match(/😀/gu) ?? []).length, 1000);
  assert.match(all, /終端/);
  assert.equal(pushes.length, 0);
  await handleConsultationReplyText(event.reviewerUserId, event.channelId, "確認です");
  await handleConsultationSend(buttonEvent(event, "公式LINEへ送信"));
  const sent = await getConsultation(record.id);
  assert.ok(sent?.lastAnsweredAt && sent.lastAnsweredAt > record.updatedAt);
  assert.match(pushes[0].messages[0].text, /24時間/);
  const stale = buttonEvent(event, "相談終了");
  await routeToConsultation({ ...incoming, eventId: randomUUID() }, lookup);
  assert.equal((await handleConsultationClose(stale)).status, "consultation_unchanged");
  assert.equal((await handleConsultationClose(buttonEvent(event, "相談終了"))).status, "consultation_closed");
  assert.equal(await routeToConsultation({ ...incoming, eventId: randomUUID() }, lookup), false);
  assert.equal((await handleConsultationReplyStart(event)).status, "consultation_closed");
  assert.equal(pushes.length, 1);
});

test("追加回答の取消では期限を延長せず、古い終了ボタンからその後の回答を閉じない", async () => {
  const { record, event } = await paidCase();
  await draft(event, "送らない回答");
  await handleConsultationCancel(buttonEvent(event, "中止"));
  assert.equal((await getConsultation(record.id))?.lastAnsweredAt, record.updatedAt);
  await handleConsultationSend(await draft(event, "新しい回答"));
  const old = buttonEvent(event, "相談終了");
  await handleConsultationSend(await draft(event, "追記"));
  assert.equal((await handleConsultationClose(old)).status, "consultation_unchanged");
});

test("WORKSボタン通知のみ失敗時は本文を二重送信せず、再試行しても顧客への送信はゼロ", async () => {
  const { lookup, incoming } = await paidCase();
  sentNotificationFailures = 1;
  assert.equal(await routeToConsultation(incoming, lookup), true);
  await retryConsultationInbound();
  await retryConsultationInbound();
  assert.equal(staffMessages.filter(c => c.text).length, 1);
  assert.equal(staffMessages.filter(c => c.actions).length, 2);
  assert.equal(pushes.length, 0);
});

test("日本時間の曜日と年越しを含む受付日時", () => {
  assert.equal(deadlineText(Date.parse("2026-12-21T06:55:17.481Z")), "2026年12月21日（月）15:55");
  assert.equal(deadlineText(Date.parse("2026-12-31T15:07:59Z")), "2027年1月1日（金）00:07");
});

test("既存案内の再実行で期限は動かず、次の回答から24時間。期限直前と終了後の二重通知を防止", async () => {
  const { record, lookup, event } = await paidCase();
  await scheduleExistingDeadline(record);
  await scheduleExistingDeadline(record);
  await processConsultationNotices(lookup);
  assert.equal(pushes.length, 1);
  assert.match(pushes[0].messages[0].text, /72時間.*24時間/);
  assert.ok(pushes[0].messages[0].text.includes(deadlineText(Date.parse(record.updatedAt) + 72 * 3600000)));
  assert.equal((await getConsultation(record.id))?.updatedAt, record.updatedAt);
  await handleConsultationSend(await draft(event, "追加回答"));
  const sent = (await getConsultation(record.id))!;
  const end = Date.parse(sent.lastAnsweredAt!) + 24 * 3600000;
  assert.equal(deadlineOf(sent), end);
  assert.ok(pushes[1].messages[0].text.includes(deadlineText(end)));
  assert.doesNotMatch(pushes[1].messages[0].text, /72時間/);
  assert.ok(isOpenForCustomer(sent, end - 1));
  assert.equal(isOpenForCustomer(sent, end), false);
  await processConsultationNotices(lookup, end - 1);
  assert.equal(pushes.length, 2);
  await processConsultationNotices(lookup, end);
  await processConsultationNotices(lookup, end + 72 * 3600000);
  assert.equal(pushes.length, 3);
  assert.equal(pushes[2].messages[0].text, END_NOTICE);
  assert.equal(pushes[2].to, record.lineUserId);
});

test("期限更新前の予約・返金・別の相談に切り替わった場合は終了案内を送らない", async () => {
  const { record, lookup, event } = await paidCase();
  await scheduleExistingDeadline(record);
  await handleConsultationSend(await draft(event, "新しい回答"));
  await processConsultationNotices(lookup);
  assert.equal(pushes.length, 1);
  await processConsultationNotices(async () => null, Date.now() + 24 * 3600000);
  await processConsultationNotices(async () => ({ eventId: "different" }), Date.now() + 72 * 3600000);
  assert.equal(pushes.length, 1);
});

test("手動終了で案内を前倒し、再送は同じキーを使い、旧期限で二重送信しない", async () => {
  const { event, lookup } = await paidCase();
  await handleConsultationSend(await draft(event, "回答"));
  await handleConsultationClose(buttonEvent(event, "相談終了"));
  pushFailures = 1;
  const now = Date.now();
  assert.equal((await processConsultationNotices(lookup, now)).retry, 1);
  await processConsultationNotices(lookup, now + 300001);
  await processConsultationNotices(lookup, now + 25 * 3600000);
  assert.equal(pushes.length, 3);
  assert.equal(pushes[1].retryKey, pushes[2].retryKey);
  assert.equal(pushes[2].messages[0].text, END_NOTICE);
});

test("LINE WORKSで1通目・追加2通目・追加3通目を確認後に同じ相談者へ送れる", async () => {
  const { record, event } = await setup();
  const keys = [];
  for (const text of ["最初の回答", "続きの2通目", "補足の3通目"]) {
    const send = await draft(event, text);
    const before = pushes.length;
    assert.equal((await handleConsultationSend(send)).status, "consultation_sent");
    assert.equal(pushes.length, before + 1);
    assert.equal(pushes.at(-1)?.to, record.lineUserId);
    assert.ok(pushes.at(-1)?.messages.some(message => message.text.includes(text)));
    keys.push(pushes.at(-1)?.retryKey);
    assert.equal((await getConsultation(record.id))?.status, "sent");
    assert.equal(await getConsultationReplySession(event.channelId, event.reviewerUserId), null);
    assert.equal(buttonEvent(event, "追加回答").action, "reply");
  }
  assert.equal(new Set(keys).size, 3, "Every intentional additional reply must use a fresh LINE retry key");
  assert.equal((await getConversationHistory(record.lineUserId)).length, 3);
  assert.equal((await getAuditRecords(record.id)).length, 3);
});

test("前の回答や書き直す前の古い確認ボタンからは送信されない", async () => {
  const { record, event } = await setup();
  const firstSend = await draft(event, "1通目");
  await handleConsultationSend(firstSend);
  assert.equal((await handleConsultationSend(firstSend)).status, "consultation_session_not_found");
  const secondSend = await draft(event, "2通目の草案");
  assert.equal((await handleConsultationSend(firstSend)).status, "consultation_session_not_found");
  await handleConsultationEdit(buttonEvent(event, "書き直す"));
  await handleConsultationReplyText(event.reviewerUserId, event.channelId, "書き直した2通目");
  const revisedSend = buttonEvent(event, "公式LINEへ送信");
  assert.notEqual(revisedSend.replyKey, secondSend.replyKey);
  assert.equal((await handleConsultationSend(secondSend)).status, "consultation_session_not_found");
  assert.equal((await handleConsultationCancel({ ...secondSend, action: "cancel" })).status, "consultation_session_not_found");
  assert.equal(pushes.length, 1);
  await handleConsultationSend(revisedSend);
  assert.equal(pushes.length, 2);
  assert.equal((await getConsultation(record.id))?.replyText, "書き直した2通目");
});

test("追加回答の中止で1通目の本文・回答済み状態・送信キーを保持する", async () => {
  const { record, event } = await setup("sent");
  await draft(event, "中止する追加回答");
  assert.equal((await handleConsultationCancel(buttonEvent(event, "中止"))).status, "consultation_cancelled");
  const restored = await getConsultation(record.id);
  assert.equal(restored?.status, "sent");
  assert.equal(restored?.replyText, record.replyText);
  assert.equal(restored?.lineRetryKey, record.lineRetryKey);
  assert.equal(pushes.length, 0);
  await draft(event, "改めて作る追加回答");
  assert.notEqual((await getConsultation(record.id))?.lineRetryKey, record.lineRetryKey);
});

test("初回回答の中止は未回答へ戻り、他の担当者は進行中の回答を送れない", async () => {
  const { record, event } = await setup();
  const send = await draft(event, "回答草案");
  assert.equal((await handleConsultationSend({ ...send, reviewerUserId: "other-reviewer" })).status, "consultation_session_not_found");
  await handleConsultationCancel(buttonEvent(event, "中止"));
  assert.equal((await getConsultation(record.id))?.status, "waiting_reply");
  assert.equal((await getConsultation(record.id))?.replyText, undefined);
  assert.equal(pushes.length, 0);
});

test("同時に追加回答を始めても1人だけが取得する", async () => {
  const { record, event } = await setup("sent");
  const other = { ...event, reviewerUserId: "second-reviewer" };
  const results = await Promise.all([handleConsultationReplyStart(event), handleConsultationReplyStart(other)]);
  assert.equal(results.filter(result => result.status === "consultation_drafting").length, 1);
  const sessions = await Promise.all([getConsultationReplySession(event.channelId, event.reviewerUserId), getConsultationReplySession(other.channelId, other.reviewerUserId)]);
  assert.equal(sessions.filter(Boolean).length, 1);
  assert.equal((await getConsultation(record.id))?.status, "drafting");
});

test("API失敗後の再送は同じキーを使い、成功時の履歴を1回だけ記録する", async () => {
  const { record, event } = await setup("sent");
  const send = await draft(event, "追加回答");
  pushFailures = 1;
  await assert.rejects(handleConsultationSend(send), /503/);
  assert.equal((await getConsultation(record.id))?.status, "awaiting_send");
  assert.equal((await getAuditRecords(record.id)).length, 0);
  await handleConsultationSend(send);
  assert.equal(pushes.length, 2);
  assert.equal(pushes[0].retryKey, pushes[1].retryKey);
  assert.equal((await getAuditRecords(record.id)).length, 1);
  assert.equal((await getConversationHistory(record.lineUserId)).length, 1);
});

test("送信後の職員通知だけが失敗しても、回答済み状態を戻さず再送しない", async () => {
  const { record, event } = await setup("sent");
  const send = await draft(event, "追加回答");
  sentNotificationFailures = 1;
  await assert.rejects(handleConsultationSend(send), /503/);
  assert.equal((await getConsultation(record.id))?.status, "sent");
  assert.equal((await getAuditRecords(record.id)).length, 1);
  assert.equal((await handleConsultationSend(send)).status, "consultation_session_not_found");
  assert.equal(pushes.length, 1);
  assert.equal((await handleConsultationReplyStart(event)).status, "consultation_drafting");
});

test("1,800文字を超える本文や空欄は送らず、確認前にも顧客へ送らない", async () => {
  const { record, event } = await setup("sent");
  await handleConsultationReplyStart(event);
  await handleConsultationReplyText(event.reviewerUserId, event.channelId, "あ".repeat(1801));
  await handleConsultationReplyText(event.reviewerUserId, event.channelId, "  \n");
  assert.equal((await getConsultation(record.id))?.status, "drafting");
  assert.equal(pushes.length, 0);
  await handleConsultationReplyText(event.reviewerUserId, event.channelId, "あ".repeat(1800));
  assert.equal((await getConsultation(record.id))?.status, "awaiting_send");
  assert.equal(pushes.length, 0);
});

test("更新前に確認中だった回答の送信ボタンも1回だけ利用できる", async () => {
  const { record, event } = await setup();
  const existing: ConsultationRecord = { ...record, id: randomUUID(), status: "awaiting_send", reviewerUserId: event.reviewerUserId, replyText: "更新前の確認済み回答" };
  await createConsultation(existing);
  await createConsultationReplySession({ consultationId: existing.id, reviewerUserId: event.reviewerUserId, channelId: event.channelId, stage: "confirming", createdAt: record.createdAt });
  const send = { ...event, consultationId: existing.id, action: "send" as const };
  assert.equal((await handleConsultationSend(send)).status, "consultation_sent");
  await handleConsultationSend(send);
  assert.equal(pushes.length, 1);
  assert.equal((await getAuditRecords(existing.id)).length, 1);
});

test("以前の未到達回答の復旧では受付通知とは別の回答専用キーを使う", async () => {
  const { record, event } = await setup("sent");
  const send = { ...event, action: "send" as const };
  await handleConsultationSend(send);
  await handleConsultationSend(send);
  assert.equal(pushes.length, 2);
  assert.notEqual(pushes[0].retryKey, record.lineRetryKey);
  assert.equal(pushes[0].retryKey, pushes[1].retryKey, "Historical recovery keeps its dedicated idempotency key");
});
