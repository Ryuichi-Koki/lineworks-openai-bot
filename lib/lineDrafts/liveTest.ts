import { randomBytes, randomUUID } from "node:crypto";
import { RETENTION_MS, bindingKey, type Binding, type Event } from "./core.ts";
import { redisDraftStore, type DraftStore } from "./store.ts";

export const liveTestEnabled = () => process.env.VERCEL_ENV === "preview" && process.env.LINE_DRAFT_INTERNAL_TEST_ENABLED === "true";
export type TestKind = "line-only" | "mixed";
export const isTestKind = (value: unknown): value is TestKind => value === "line-only" || value === "mixed";
type LiveCommand = { action: "start"; kind: TestKind } | { action: "status" | "drain" | "stop" };
export function parseLiveCommand(raw: string): LiveCommand | null {
  let command: unknown;
  try { command = JSON.parse(raw); } catch { return null; }
  if (!command || typeof command !== "object" || Array.isArray(command)) return null;
  const fields = command as Record<string, unknown>;
  if (fields.action === "start") {
    if (Object.keys(fields).some(key => key !== "action" && key !== "kind")) return null;
    if (fields.kind !== undefined && !isTestKind(fields.kind)) return null;
    return { action: "start", kind: fields.kind ?? "mixed" };
  }
  if (Object.keys(fields).length === 1 && (fields.action === "status" || fields.action === "drain" || fields.action === "stop")) return { action: fields.action };
  return null;
}
type Role = "customer" | "staff";
type Receipt = { userId: string | null; postedAt: number; receivedAt: number };
export type TestSession = { id: string; code: string; kind?: TestKind; startedAt: number; expiresAt: number; sourceType?: "group" | "room"; conversationId?: string; customer?: Receipt; staff?: Receipt; conflict: boolean };
export function parseSession(json: string | null, now = Date.now()): TestSession | null {
  if (!json) return null;
  const s = JSON.parse(json) as TestSession;
  if (!s || typeof s.id !== "string" || typeof s.code !== "string" || (s.kind !== undefined && !isTestKind(s.kind)) || !Number.isFinite(s.expiresAt) || s.expiresAt <= now) return null;
  return s;
}
export const enrollmentText = (s: TestSession, role: Role) => `[ApexBrain:${s.code}:${role}]`;
export function testBinding(s: TestSession): Binding | null {
  if (s.conflict || !s.sourceType || !s.conversationId || !s.customer?.userId || !s.staff?.userId || s.customer.userId === s.staff.userId) return null;
  return { groupId: s.conversationId, sourceType: s.sourceType, label: s.kind === "line-only" ? "所内通常LINEテスト" : "所内混在テスト", customers: [s.customer.userId], staff: [s.staff.userId], registeredAt: s.startedAt, expiresAt: s.expiresAt };
}
export async function startLiveTest(store = redisDraftStore(), kind: TestKind = "mixed") {
  if (!isTestKind(kind)) throw new Error("Invalid test kind");
  const startedAt = Date.now();
  const session: TestSession = { id: randomUUID(), code: randomBytes(12).toString("hex"), kind, startedAt, expiresAt: startedAt + RETENTION_MS, conflict: false };
  if (!await store.startTest(JSON.stringify(session),session)) throw new Error("A test session is already active");
  return session;
}
export function enroll(s: TestSession, event: Event, now = Date.now()): boolean {
  if (!event || typeof event !== "object" || s.expiresAt <= now || event.type !== "message" || event.message?.type !== "text" || typeof event.timestamp !== "number" || event.timestamp < s.startedAt || event.timestamp > now + 60000) return false;
  const role = (["customer","staff"] as const).find(r => event.message?.text === enrollmentText(s,r));
  if (!role) return false;
  const sourceType = event.source?.type;
  const conversationId = sourceType === "group" ? event.source?.groupId : sourceType === "room" ? event.source?.roomId : null;
  if ((sourceType !== "group" && sourceType !== "room") || typeof conversationId !== "string" || !conversationId || conversationId.length > 200) return false;
  if (s.sourceType && (s.sourceType !== sourceType || s.conversationId !== conversationId)) { s.conflict = true; return true; }
  s.sourceType = sourceType; s.conversationId = conversationId;
  const uid = event.source?.userId;
  const userId = typeof uid === "string" && uid.length > 0 && uid.length < 200 ? uid : null;
  if (s[role] && s[role]?.userId !== userId) s.conflict = true;
  else s[role] = { userId, postedAt: event.timestamp, receivedAt: now };
  if (s.customer?.userId && s.customer.userId === s.staff?.userId) s.conflict = true;
  return true;
}
// Called only after signature verification. Unmarked events never enroll anyone.
export async function prepareLiveEvents(events: Event[], store: DraftStore) {
  for (let attempt=0; attempt<8; attempt++) {
    const original = await store.testSession(); const s = parseSession(original);
    if (!s) return { events: [] as Event[], bindings: [] as Binding[], store };
    const remaining: Event[] = []; let changed = false;
    for (const event of events) { if (enroll(s,event)) changed = true; else remaining.push(event); }
    const guarded = store.guarded(s);
    if (changed) {
      const result = await store.updateTest(original!,JSON.stringify(s),s);
      if (result === -1) return { events: [], bindings: [], store: guarded };
      if (result !== 1) continue;
    }
    const binding = testBinding(s);
    if (binding) await guarded.register([binding]);
    return { events: remaining, bindings: binding ? [binding] : [], store: guarded };
  }
  throw new Error("Test enrollment contention");
}
export async function liveContext(store = redisDraftStore()) {
  const session = parseSession(await store.testSession());
  const binding = session && testBinding(session);
  return { session, bindings: binding ? [binding] : [], store: session ? store.guarded(session) : store };
}
export async function stopLiveTest(store = redisDraftStore()) {
  const json = await store.stopTest();
  if (json) {
    const s = JSON.parse(json) as TestSession;
    if (s.conversationId && s.sourceType) await store.erase({ groupId: s.conversationId, sourceType: s.sourceType } as Binding);
  }
}
export async function liveStatus(store = redisDraftStore()) {
  const {session:s,bindings} = await liveContext(store);
  if (!s) return { active:false };
  const state = bindings.length ? await store.read(bindingKey(bindings[0])) : null;
  const receipt = (r?: Receipt) => ({received:!!r,identified:!!r?.userId,postedAt:r?.postedAt ?? null,receivedAt:r?.receivedAt ?? null});
  return { active:true, kind:s.kind ?? "mixed", expiresAt:s.expiresAt, sourceType:s.sourceType ?? null, conflict:s.conflict,
    enrollment:{ customer:receipt(s.customer),staff:receipt(s.staff) },
    registration:bindings.length ? "ready" : "waiting-or-unidentifiable", customerText:enrollmentText(s,"customer"),staffText:enrollmentText(s,"staff"),
    received:state ? {customer:state.messages.filter(m=>m.role==="customer").length,staff:state.messages.filter(m=>m.role==="staff").length} : {customer:0,staff:0},
    pending:state?.pending.length ?? 0, failure:state?.failure ?? null,
    previews:state?.previews.map(p=>({status:p.status,mode:p.draft?.mode,summary:p.draft?.summary,reply:p.draft?.reply,checks:p.draft?.checks,postedAt:p.postedAt,receivedAt:p.receivedAt,createdAt:p.createdAt})) ?? [] };
}
