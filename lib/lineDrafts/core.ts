import { createHash } from "node:crypto";
import { redactSensitiveText } from "../security/redaction.ts";

export const RETENTION_MS = 20 * 60 * 1000;
export const DEBOUNCE_MS = 2500;
export type Binding = { groupId: string; sourceType?: "group" | "room"; label: string; customers: string[]; staff: string[]; registeredAt: number; expiresAt: number };
export type Draft = { needsReply: boolean; summary: string; reply: string; checks: string[]; deadlineQuote: string | null; mode: "mock" | "openai" };
export type Message = { id: string; role: "customer" | "staff"; text: string; media: boolean; timestamp: number; receivedAt: number };
export type Preview = { id: string; refs: string[]; draft: Draft | null; createdAt: number; expiresAt: number; postedAt: number; receivedAt: number; status: "preview" | "attempting" | "notified" | "uncertain" | "revoked"; deliveryAttempted: boolean };
export type State = { expiresAt: number; version: number; messages: Message[]; seen: Record<string, number>; cancelled: Record<string, number>; pending: string[]; dueAt: number | null; staffAt: number; attempts: number; failure: string | null; previews: Preview[]; revocations: string[] };
export type Event = { type?: unknown; webhookEventId?: unknown; timestamp?: unknown; source?: { type?: unknown; groupId?: unknown; roomId?: unknown; userId?: unknown }; message?: { id?: unknown; type?: unknown; text?: unknown }; unsend?: { messageId?: unknown } };
export const groupKey = (groupId: string) => createHash("sha256").update(groupId).digest("hex");
export const bindingKey = (b: Binding) => groupKey(b.sourceType === "room" ? `room:${b.groupId}` : b.groupId);
export const matchesBinding = (e: Event, b: Binding) => e?.source?.type === (b.sourceType ?? "group") && (b.sourceType === "room" ? e.source.roomId : e.source.groupId) === b.groupId;
export const freshState = (now = Date.now()): State => ({ expiresAt: now + RETENTION_MS, version: 0, messages: [], seen: {}, cancelled: {}, pending: [], dueAt: null, staffAt: 0, attempts: 0, failure: null, previews: [], revocations: [] });

export function readBindings(json: string | undefined, now = Date.now()): Binding[] {
  if (!json) return [];
  const entries: unknown = JSON.parse(json);
  if (!Array.isArray(entries) || entries.length > 20) throw new Error("Invalid test bindings");
  const active: Binding[] = [];
  for (const entry of entries) {
    const b = entry as Binding;
    if (!b || typeof b.groupId !== "string" || !b.groupId || b.groupId.length > 200 || (b.sourceType !== undefined && b.sourceType !== "group" && b.sourceType !== "room") || typeof b.label !== "string" || b.label.length > 50 ||
      !Array.isArray(b.customers) || !Array.isArray(b.staff) || !b.customers.length || !b.staff.length ||
      b.customers.length + b.staff.length > 30 || ![...b.customers, ...b.staff].every(x => typeof x === "string" && x.length > 0 && x.length < 200) ||
      b.customers.some(x => b.staff.includes(x)) || !Number.isFinite(b.registeredAt) || !Number.isFinite(b.expiresAt) ||
      b.expiresAt <= b.registeredAt || b.expiresAt - b.registeredAt > 23 * 60 * 60 * 1000 || b.registeredAt > now + 60000) throw new Error("Invalid test bindings");
    if (b.expiresAt > now) active.push(b);
  }
  if (new Set(active.map(bindingKey)).size !== active.length) throw new Error("Duplicate test group");
  return active;
}

export function prune(state: State, now: number): void {
  const previous = state.messages.length;
  state.messages = state.messages.filter(m => now - m.receivedAt < RETENTION_MS);
  const validIds = new Set(state.messages.map(m => m.id));
  state.pending = state.pending.filter(id => validIds.has(id));
  state.previews = state.previews.filter(p => p.expiresAt > now);
  for (const [key, at] of Object.entries(state.seen)) if (now - at >= RETENTION_MS) delete state.seen[key];
  for (const [key, at] of Object.entries(state.cancelled)) if (now - at >= RETENTION_MS) delete state.cancelled[key];
  if (state.messages.length !== previous) state.version++;
  if (!state.pending.length && !state.revocations.length) state.dueAt = null;
}

function revoke(state: State, match: (p: Preview) => boolean): void {
  for (const preview of state.previews) if (match(preview) && preview.status !== "revoked") {
    preview.draft = null; preview.refs = []; preview.status = "revoked";
    if (preview.deliveryAttempted && !state.revocations.includes(preview.id)) state.revocations.push(preview.id);
  }
}

export function ingest(state: State, events: Event[], binding: Binding, now: number): void {
  prune(state, now);
  // A fixed window gives a physical Redis expiry for all retained bodies. Near
  // its end reject fresh work with 503, so LINE can retry into the next window.
  if (state.expiresAt - now < 90000) throw new Error("Test context window ending");
  for (const event of events) {
    if (!event || typeof event !== "object" || !matchesBinding(event, binding) ||
      typeof event.webhookEventId !== "string" || !event.webhookEventId || event.webhookEventId.length > 200 ||
      typeof event.timestamp !== "number" || !Number.isFinite(event.timestamp) || now - event.timestamp >= RETENTION_MS || event.timestamp > now + 60000) continue;
    // Hash user-controlled identifiers so __proto__ cannot modify object prototypes.
    const eid = groupKey(event.webhookEventId);
    if (Object.hasOwn(state.seen, eid)) continue;
    if (Object.keys(state.seen).length >= 1000) throw new Error("Test queue capacity");
    state.seen[eid] = now;
    if (event.type === "unsend" && typeof event.unsend?.messageId === "string") {
      const mid = event.unsend.messageId;
      state.cancelled[groupKey(mid)] = now;
      state.messages = state.messages.filter(m => m.id !== mid);
      state.pending = state.pending.filter(id => id !== mid);
      revoke(state, p => p.refs.includes(mid)); state.version++;
      if (state.revocations.length) state.dueAt = now;
      continue;
    }
    const uid = event.source?.userId;
    const role = typeof uid !== "string" ? null : binding.staff.includes(uid) ? "staff" : binding.customers.includes(uid) ? "customer" : null;
    if (!role || event.type !== "message" || typeof event.message?.id !== "string" || typeof event.message.type !== "string") continue;
    const id = event.message.id;
    if (id.length > 200 || !id || Object.hasOwn(state.cancelled, groupKey(id)) || state.messages.some(m => m.id === id)) continue;
    if (state.messages.length >= 100) throw new Error("Test queue capacity");
    const media = event.message.type !== "text";
    if (!media && (typeof event.message.text !== "string" || event.message.text.length > 5000 || !event.message.text.trim())) continue;
    const text = media ? "添付あり。ファイル取得・解析はせず担当者の確認が必要。" : redactSensitiveText(event.message.text as string);
    state.messages.push({ id, role, media, text, timestamp: event.timestamp, receivedAt: now }); state.version++;
    if (role === "staff") {
      state.staffAt = Math.max(state.staffAt, event.timestamp);
      state.pending = state.pending.filter(mid => (state.messages.find(m => m.id === mid)?.timestamp ?? 0) > state.staffAt);
      revoke(state, () => true);
      if (state.revocations.length) state.dueAt = now;
    } else if (event.timestamp > state.staffAt && (media || !/^\s*(ありがとうございます|ありがとう|承知しました|了解しました)[！!。\s]*$/.test(text))) {
      state.pending.push(id); state.dueAt = now + DEBOUNCE_MS; state.attempts = 0; state.failure = null;
    }
  }
  if (!state.pending.length && !state.revocations.length) state.dueAt = null;
}

export function snapshot(state: State, now: number) {
  prune(state, now);
  if (!state.pending.length || state.dueAt === null || state.dueAt > now || state.attempts >= 3) return null;
  return { version: state.version, ids: [...state.pending], messages: structuredClone(state.messages).sort((a, b) => a.timestamp - b.timestamp).slice(-30) };
}

export function complete(state: State, input: NonNullable<ReturnType<typeof snapshot>>, draft: Draft, id: string, now: number): Preview | null {
  prune(state, now);
  if (state.version !== input.version || !input.ids.every(id => state.pending.includes(id))) return null;
  state.pending = state.pending.filter(mid => !input.ids.includes(mid)); state.attempts = 0; state.failure = null;
  state.dueAt = state.revocations.length ? now : null;
  if (!draft.needsReply) return null;
  const source = input.messages.filter(m => input.ids.includes(m.id));
  if (!source.length) return null;
  const preview: Preview = { id, refs: input.messages.map(m => m.id), draft, createdAt: now, expiresAt: Math.min(...input.messages.map(m => m.receivedAt)) + RETENTION_MS, postedAt: Math.min(...source.map(m => m.timestamp)), receivedAt: Math.min(...source.map(m => m.receivedAt)), status: "preview", deliveryAttempted: false };
  state.previews = [...state.previews, preview].slice(-20);
  return preview;
}

export function mockDraft(messages: Message[]): Draft {
  const text = messages.filter(m => m.role === "customer").map(m => m.text).join("\n");
  return { needsReply: true, summary: text.slice(-400), reply: /賞与/.test(text) ? "ご連絡ありがとうございます。確認に必要なため、当初の支給予定日と変更後の希望日、変更の理由を教えていただけますか。" : "ご連絡ありがとうございます。対象の取引・期間と具体的なご相談内容、回答期限のご希望を教えていただけますか。", checks: ["模擬AIです。事実関係と必要資料を担当者が確認してください。"], deadlineQuote: null, mode: "mock" };
}

export function formatRevocation(label: string, id: string): string {
  return `【所内テスト／使用停止】${label}\n案ID: ${id}\n元の投稿が取り消されたか、担当者が発言しました。この案は使用しないでください。`;
}
export function formatPreview(label: string, p: Preview): string {
  if (!p.draft) return formatRevocation(label, p.id);
  const jst = (at: number) => new Date(at).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo", hour12: false });
  return [`【所内テスト／返信案・未送信】${label}`, `案ID: ${p.id}`, p.draft.mode === "mock" ? "模擬AI（API未使用）" : "AI生成・担当者確認必須", `投稿 ${jst(p.postedAt)} JST`, `受信 ${jst(p.receivedAt)} JST`, `案作成 ${jst(p.createdAt)} JST`, `相談: ${p.draft.summary}`, `返信案: ${p.draft.reply || "添付の内容を担当者が確認してください。"}`, `所内確認: ${p.draft.checks.join("／")}`, `期限原文: ${p.draft.deadlineQuote ?? "指定を確認できず"}`, "顧客への送信ボタンはありません。確認後、担当者が手動返信してください。"].join("\n");
}
