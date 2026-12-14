import { createHmac, randomUUID } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import { DEBOUNCE_MS, groupKey, mockDraft, type Binding, type Event } from "./core.ts";
import { generateGroupDraft } from "./generate.ts";
import { drainGroupDrafts, receiveDraftEvents } from "./service.ts";
import { CAS_SCRIPT, DraftStore, UNLOCK_SCRIPT } from "./store.ts";

export const previewAvailable = (environment = process.env.VERCEL_ENV) => environment === "preview";
export type SyntheticReport = {
  mode: "synthetic-mock-preview";
  completedAt: string;
  checks: Array<{ name: string; passed: boolean }>;
  previews: Array<{ label: string; summary: string; reply: string; checks: string[]; postedJst: string; receivedJst: string; previewJst: string; elapsedSeconds: number }>;
  externalCalls: 0;
};

// A disposable command adapter for synthetic fixtures only. This is never the
// real receiver's storage and never uses environment credentials or real IDs.
function fixture() {
  const memory = new Map<string, { value: string; expiresAt: number }>();
  const secret = randomUUID();
  let seq = 0;
  const now = Date.now();
  const bindings: Binding[] = ["A", "B"].map(letter => ({ groupId: `FAKE_GROUP_${letter}`, label: `テスト${letter}社（架空）`, customers: [`FAKE_CUSTOMER_${letter}`], staff: [`FAKE_STAFF_${letter}`], registeredAt: now, expiresAt: now + 60000 }));
  const read = (key: string) => { const item = memory.get(key); if (!item || item.expiresAt <= Date.now()) { memory.delete(key); return null; } return item.value; };
  const store = new DraftStore(async command => {
    const [name, ...args] = command;
    if (name === "GET") return read(String(args[0]));
    if (name === "MGET") return args.map(key => read(String(key)));
    if (name === "SET") {
      const key = String(args[0]); if (args.includes("NX") && read(key) !== null) return null;
      const ttl = args.includes("PX") ? Number(args[args.indexOf("PX") + 1]) : 90000;
      memory.set(key, { value: String(args[1]), expiresAt: Date.now() + ttl }); return "OK";
    }
    if (name === "EVAL" && args[0] === CAS_SCRIPT) {
      const count = Number(args[1]); const keys = args.slice(2, 2 + count).map(String); const values = args.slice(2 + count).map(String);
      if ((read(keys[0]) ?? "") !== values[0] || keys.slice(1).some(k => read(k) !== null)) return 0;
      memory.set(keys[0], { value: values[1], expiresAt: Date.now() + Number(values[2]) });
      for (const key of keys.slice(1)) memory.set(key, { value: "1", expiresAt: Date.now() + 82800000 });
      return 1;
    }
    if (name === "EVAL" && args[0] === UNLOCK_SCRIPT) {
      const key = String(args[2]); if (read(key) !== args[3]) return 0;
      memory.delete(key); return 1;
    }
    throw new Error("Unexpected synthetic command");
  });
  const event = (text = "来月の役員賞与の支給日を変更したいです。", letter = "A", role = "CUSTOMER"): Event => ({ type: "message", webhookEventId: `FAKE_EVENT_${++seq}`, timestamp: Date.now(), source: { type: "group", groupId: `FAKE_GROUP_${letter}`, userId: `FAKE_${role}_${letter}` }, message: { id: `FAKE_MESSAGE_${seq}`, type: "text", text } });
  const receive = (events: Event[], invalid = false) => {
    const raw = Buffer.from(JSON.stringify({ events }));
    const signature = invalid ? "invalid" : createHmac("sha256", secret).update(raw).digest("base64");
    return receiveDraftEvents(raw, signature, store, bindings, secret);
  };
  const cancel = (e: Event): Event => ({ type: "unsend", webhookEventId: `FAKE_CANCEL_${++seq}`, timestamp: Date.now(), source: e.source, unsend: { messageId: e.message?.id } });
  const state = (letter = "A") => store.read(groupKey(`FAKE_GROUP_${letter}`));
  const drain = () => drainGroupDrafts({ store, bindings, generate: async m => mockDraft(m), liveNotify: false });
  const ready = async () => { await store.mutate(groupKey("FAKE_GROUP_A"), s => { if (s.pending.length) s.dueAt = Date.now() - 1; }); };
  return { store, bindings, event, receive, cancel, state, drain, ready };
}

export async function runSyntheticPreview(): Promise<SyntheticReport> {
  const checks: SyntheticReport["checks"] = [];
  const add = (name: string, passed: boolean) => { checks.push({ name, passed }); };
  const trials = [1, 2, 3].map(async number => {
    const f = fixture();
    const e = f.event(); await f.receive([e]);
    await f.drain(); const before = await f.state();
    await pause(DEBOUNCE_MS + 100); await f.drain();
    const state = await f.state(); const p = state.previews[0];
    if (!p?.draft) throw new Error("Synthetic preview missing");
    add(`返信案の作成 ${number}回目`, before.previews.length === 0 && state.previews.length === 1 && p.draft.mode === "mock");
    const jst = (t: number) => new Date(t).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo", hour12: false });
    return { label: `テストA社（架空）・試行${number}`, summary: p.draft.summary, reply: p.draft.reply, checks: p.draft.checks, postedJst: jst(p.postedAt), receivedJst: jst(p.receivedAt), previewJst: jst(p.createdAt), elapsedSeconds: (p.createdAt - p.postedAt) / 1000 };
  });
  const f = fixture(); const question = f.event();
  add("不正署名を拒否", (await f.receive([question], true)).status === 401);
  add("空イベントの検証に応答", (await f.receive([])).status === 200);
  await f.receive([question, f.event("変更理由についても確認したいです。")]); await f.ready(); await f.drain();
  add("連投を1件に集約", (await f.state()).previews.length === 1);
  await f.receive([question]); await f.drain(); add("再送で案を増やさない", (await f.state()).previews.length === 1);
  await f.receive([f.cancel(question)]); const cancelled = await f.state();
  add("取消された本文と案を使用停止", !cancelled.messages.some(m => m.id === question.message?.id) && cancelled.previews[0]?.draft === null && cancelled.previews[0]?.status === "revoked");

  const staff = fixture(); await staff.receive([staff.event(), staff.event("担当者が確認します。", "A", "STAFF")]); await staff.ready(); await staff.drain();
  add("担当者の発言後は案を抑止", (await staff.state()).previews.length === 0);
  const thanks = fixture(); await thanks.receive([thanks.event("ありがとうございます。")]); await thanks.ready(); await thanks.drain();
  add("お礼だけの投稿を除外", (await thanks.state()).previews.length === 0);
  const unknown = fixture(); const direct = unknown.event(); direct.source!.type = "user";
  const missing = unknown.event(); delete missing.source!.userId;
  await unknown.receive([unknown.event("未許可の架空相談", "X"), direct, missing]); await unknown.ready(); await unknown.drain();
  add("未許可・個人宛て・不明送信者を除外", (await unknown.state()).previews.length === 0);

  const separated = fixture(); await separated.receive([separated.event("架空A社の質問"), separated.event("架空B社の質問", "B")]); await separated.ready();
  await separated.store.mutate(groupKey("FAKE_GROUP_B"), s => { s.dueAt = Date.now() - 1; }); await separated.drain();
  const a = (await separated.state()).previews[0]; const b = (await separated.state("B")).previews[0];
  add("別グループの文脈を分離", !!a?.draft?.summary.includes("架空A社") && !a.draft.summary.includes("架空B社") && !!b?.draft?.summary.includes("架空B社") && !b.draft.summary.includes("架空A社"));
  const media = fixture(); const file = media.event(); file.message!.type = "file"; await media.receive([file]); await media.ready();
  await drainGroupDrafts({ store: media.store, bindings: media.bindings, generate: generateGroupDraft, liveNotify: false });
  add("添付を解析せず担当者確認へ", (await media.state()).previews[0]?.draft?.reply === "");

  const failure = fixture(); await failure.receive([failure.event()]); await failure.ready();
  await drainGroupDrafts({ store: failure.store, bindings: failure.bindings, generate: async () => { throw new Error("Synthetic outage"); }, liveNotify: false });
  add("模擬AI障害を確認可能", (await failure.state()).attempts === 1 && (await failure.state()).previews.length === 0);
  await failure.store.mutate(groupKey("FAKE_GROUP_A"), s => { s.attempts = 0; s.dueAt = Date.now() - 1; }); await failure.drain();
  add("失敗した処理を再試行", (await failure.state()).previews.length === 1);
  const quiet = fixture(); await quiet.receive([quiet.event()]); await quiet.ready(); let notificationCalls = 0;
  await drainGroupDrafts({ store: quiet.store, bindings: quiet.bindings, generate: async m => mockDraft(m), liveNotify: false, notify: async () => { notificationCalls++; } });
  add("通知プレビューでは送信しない", notificationCalls === 0 && (await quiet.state()).previews[0]?.status === "preview");
  const previews: SyntheticReport["previews"] = await Promise.all(trials);
  return { mode: "synthetic-mock-preview", completedAt: new Date().toISOString(), checks, previews, externalCalls: 0 };
}
