import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { getLineWorksAccessToken } from "../lineworks/auth.ts";
import { bindingKey, complete, formatPreview, formatRevocation, groupKey, ingest, matchesBinding, mockDraft, snapshot, type Binding, type Draft, type Event, type Message } from "./core.ts";
import { liveContext, liveTestEnabled, prepareLiveEvents } from "./liveTest.ts";
import { generateGroupDraft } from "./generate.ts";
import { redisDraftStore, type DraftStore } from "./store.ts";

export const draftReceiverEnabled = () => process.env.LINE_DRAFT_RECEIVER_ENABLED === "true" && process.env.LINE_DRAFT_SCOPE === "internal-synthetic-test";
export const configuredBindings = (store = redisDraftStore()) => store.bindings();

export async function receiveDraftEvents(raw: string | Buffer, signature: string | null, store?: DraftStore, bindings?: Binding[], secret = process.env.LINE_DRAFT_CHANNEL_SECRET): Promise<{ status: number; groups: number }> {
  if (!secret) return { status: 503, groups: 0 }; // Never fall back to the existing account's secret.
  const bytes = typeof raw === "string" ? Buffer.from(raw, "utf8") : raw;
  const expected = Buffer.from(createHmac("sha256", secret).update(bytes).digest("base64"));
  const actual = Buffer.from(signature ?? "");
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return { status: 401, groups: 0 };
  if (bytes.length > 65536) return { status: 413, groups: 0 };
  let body: { events?: unknown };
  try { body = JSON.parse(bytes.toString("utf8")); } catch { return { status: 400, groups: 0 }; }
  if (!body || !Array.isArray(body.events) || body.events.length > 100) return { status: 400, groups: 0 };
  if (!body.events.length) return { status: 200, groups: 0 };
  let repository = store ?? redisDraftStore();
  let allowed = bindings ?? await configuredBindings(repository);
  let events = body.events as Event[];
  if (liveTestEnabled() && !store && !bindings) {
    const context = await prepareLiveEvents(events,repository);
    repository = context.store; allowed = context.bindings; events = context.events;
  }
  const queued = new Map<Binding, Event[]>();
  for (const event of events) {
    const binding = allowed.find(b => matchesBinding(event,b) && b.expiresAt > Date.now());
    if (binding) queued.set(binding, [...(queued.get(binding) ?? []), event]);
  }
  if (!queued.size) return { status: 200, groups: 0 };
  for (const [binding, events] of queued) {
    const valid = events.filter(e => typeof e.webhookEventId === "string" && e.webhookEventId.length > 0 && e.webhookEventId.length <= 200);
    if (!valid.length) continue;
    await repository.mutate(bindingKey(binding), (s, unseen) => {
      const pending = valid.filter(e => unseen.has(groupKey(e.webhookEventId as string)));
      if (pending.length) ingest(s, pending, binding, Date.now());
    }, valid.map(e => groupKey(e.webhookEventId as string)));
  }
  return { status: 200, groups: queued.size };
}

// Destination is exclusively configured by the operator; it cannot come from LINE or AI text.
export async function notifyDraftStaff(text: string): Promise<void> {
  if (process.env.LINE_DRAFT_NOTIFY_MODE !== "lineworks") throw new Error("Draft notifications are not configured");
  const channel = process.env.LINE_DRAFT_LINEWORKS_CHANNEL_ID;
  const bot = process.env.LINEWORKS_BOT_ID;
  if (!channel || !bot) throw new Error("Dedicated draft test channel is required");
  const token = await Promise.race([getLineWorksAccessToken(), new Promise<never>((_, reject) => { const timer = setTimeout(() => reject(new Error("Draft notification auth timeout")), 10000); timer.unref(); })]);
  const response = await fetch(`https://www.worksapis.com/v1.0/bots/${encodeURIComponent(bot)}/channels/${encodeURIComponent(channel)}/messages`, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ content: { type: "text", text: text.slice(0, 1900) } }), signal: AbortSignal.timeout(10000) });
  if (!response.ok) throw new Error("Draft staff notification failed");
}

export async function drainGroupDrafts(options: { store?: DraftStore; bindings?: Binding[]; generate?: (m: Message[]) => Promise<Draft>; notify?: (text: string) => Promise<void>; liveNotify?: boolean; retry?: boolean } = {}) {
  const context = liveTestEnabled() && !options.store && !options.bindings ? await liveContext() : null;
  const store = options.store ?? context?.store ?? redisDraftStore();
  const bindings = options.bindings ?? context?.bindings ?? await configuredBindings(store);
  const generate = liveTestEnabled() ? async (m: Message[]) => mockDraft(m) : options.generate ?? generateGroupDraft;
  const notify = options.notify ?? notifyDraftStaff;
  const live = !liveTestEnabled() && (options.liveNotify ?? process.env.LINE_DRAFT_NOTIFY_MODE === "lineworks");
  const counts = { processed: 0, failed: 0, uncertain: 0 };
  // Bounded work; the dedicated Cron retries persisted pending groups after an interrupted invocation.
  for (const binding of bindings) {
    if (counts.processed + counts.failed >= 2) break;
    if (binding.expiresAt <= Date.now()) continue;
    const key = bindingKey(binding);
    const token = await store.lock(key); if (!token) continue;
    try {
      if (options.retry) await store.mutate(key, s => { s.attempts = 0; s.failure = null; if (s.pending.length) s.dueAt = Date.now(); });
      await store.mutate(key, s => {
        for (const p of s.previews) if (p.status === "attempting") { p.status = "uncertain"; s.failure = "staff_notification_uncertain"; }
      });
      const state = await store.read(key);
      if (live && state.revocations.length) {
        for (const id of state.revocations.slice(0, 5)) {
          await notify(formatRevocation(binding.label, id));
          await store.mutate(key, s => { s.revocations = s.revocations.filter(x => x !== id); });
        }
      }
      const input = snapshot(await store.read(key), Date.now());
      if (!input) continue;
      const draft = await generate(input.messages);
      const id = randomUUID();
      const preview = await store.mutate(key, s => complete(s, input, draft, id, Date.now()));
      if (!preview) continue;
      counts.processed++;
      if (!live) continue;
      const sending = await store.mutate(key, s => {
        const p = s.previews.find(x => x.id === id);
        if (!p?.draft || p.status !== "preview" || s.version !== input.version) return null;
        p.status = "attempting"; p.deliveryAttempted = true; return structuredClone(p);
      });
      if (!sending) continue;
      try {
        await notify(formatPreview(binding.label, sending));
        await store.mutate(key, s => { const p = s.previews.find(x => x.id === id); if (p?.status === "attempting") p.status = "notified"; });
      } catch {
        counts.uncertain++;
        await store.mutate(key, s => { const p = s.previews.find(x => x.id === id); if (p?.status === "attempting") p.status = "uncertain"; s.failure = "staff_notification_uncertain"; });
      }
    } catch {
      counts.failed++;
      await store.mutate(key, s => { s.attempts++; s.failure = "generation_or_store_or_revocation_failed"; if (s.pending.length) s.dueAt = Date.now() + 2000 * (2 ** s.attempts); });
    } finally { await store.unlock(key, token); }
  }
  return counts;
}
