import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import test, { afterEach, beforeEach } from "node:test";
import { complete, freshState, groupKey, ingest, mockDraft, readBindings, RETENTION_MS, snapshot, type Binding, type Event, type State } from "../lib/lineDrafts/core.ts";
import { generateGroupDraft, parseDraft } from "../lib/lineDrafts/generate.ts";
import { configuredBindings, draftReceiverEnabled, drainGroupDrafts, notifyDraftStaff, receiveDraftEvents } from "../lib/lineDrafts/service.ts";
import { CAS_SCRIPT, DraftStore, UNLOCK_SCRIPT } from "../lib/lineDrafts/store.ts";

let time = 0;
let seq = 0;
const actualNow = Date.now;
const originalEnv = { ...process.env };
const originalFetch = globalThis.fetch;
beforeEach(() => { time = actualNow(); seq = 0; Date.now = () => time; });
afterEach(() => { Date.now = actualNow; globalThis.fetch = originalFetch; process.env = { ...originalEnv }; });
const tick = (ms = 3000) => { time += ms; };
const binding = (group = "A"): Binding => ({ groupId: `FAKE_GROUP_${group}`, label: `テスト${group}社（架空）`, customers: [`FAKE_CUSTOMER_${group}`], staff: [`FAKE_STAFF_${group}`], registeredAt: time, expiresAt: time + 3600000 });
const event = (text = "役員賞与の支給日を変更したいです。", group = "A", role = "CUSTOMER"): Event => ({ type: "message", webhookEventId: `FAKE_EVENT_${++seq}`, timestamp: time, source: { type: "group", groupId: `FAKE_GROUP_${group}`, userId: `FAKE_${role}_${group}` }, message: { id: `FAKE_MESSAGE_${seq}`, type: "text", text } });
const unsend = (e: Event): Event => ({ type: "unsend", webhookEventId: `FAKE_CANCEL_${++seq}`, timestamp: time, source: e.source, unsend: { messageId: e.message?.id } });
const secret = "FAKE_ONLY_NOT_A_LIVE_CREDENTIAL";
const sign = (raw: string | Buffer, key = secret) => createHmac("sha256", key).update(raw).digest("base64");

function memoryRedis() {
  const data = new Map<string, { value: string; expiresAt: number }>();
  let conflicts = 0;
  function get(key: string): string | null { const e = data.get(key); if (!e || e.expiresAt <= time) { data.delete(key); return null; } return e.value; }
  const command = async (args: Array<string | number>): Promise<unknown> => {
    const [cmd, ...rest] = args;
    if (cmd === "GET") return get(String(rest[0]));
    if (cmd === "MGET") return rest.map(x => get(String(x)));
    if (cmd === "SET") {
      const [key, value] = rest.map(String);
      if (rest.includes("NX") && get(key) !== null) return null;
      const ttl = rest.includes("PX") ? Number(rest[rest.indexOf("PX")+1]) : 90000;
      data.set(key, { value, expiresAt: time + ttl }); return "OK";
    }
    if (cmd === "EVAL" && rest[0] === CAS_SCRIPT) {
      if (conflicts > 0) { conflicts--; return 0; }
      const n = Number(rest[1]); const keys = rest.slice(2, 2+n).map(String); const av = rest.slice(2+n).map(String);
      if ((get(keys[0]) ?? "") !== av[0] || keys.slice(1).some(k => get(k) !== null)) return 0;
      data.set(keys[0], { value: av[1], expiresAt: time + Number(av[2]) });
      for (const key of keys.slice(1)) data.set(key, { value: "1", expiresAt: time + 82800000 });
      return 1;
    }
    if (cmd === "EVAL" && rest[0] === UNLOCK_SCRIPT) {
      if (get(String(rest[2])) !== String(rest[3])) return 0;
      data.delete(String(rest[2])); return 1;
    }
    throw new Error("Unexpected fake Redis command");
  };
  return { store: new DraftStore(command), data, conflict: (n: number) => { conflicts = n; } };
}
async function receive(events: Event[], store: DraftStore, bindings = [binding()]) { const raw = JSON.stringify({ events }); return receiveDraftEvents(raw, sign(raw), store, bindings, secret); }

test("receiver is off by default; scope, secret and bindings fail closed", async () => {
  delete process.env.LINE_DRAFT_RECEIVER_ENABLED; delete process.env.LINE_DRAFT_SCOPE;
  assert.equal(draftReceiverEnabled(), false);
  process.env.LINE_DRAFT_RECEIVER_ENABLED = "true"; process.env.LINE_DRAFT_SCOPE = "internal-synthetic-test";
  assert.equal(draftReceiverEnabled(), true);
  delete process.env.LINE_DRAFT_CHANNEL_SECRET; process.env.LINE_CHANNEL_SECRET = secret;
  const raw = '{"events":[]}';
  assert.equal((await receiveDraftEvents(raw, sign(raw))).status, 503);
  assert.deepEqual(await configuredBindings(memoryRedis().store), []);
});
test("raw-byte signature, body tampering, empty events and invalid JSON", async () => {
  const r = memoryRedis(); const raw = Buffer.from('{"events":[]}');
  assert.equal((await receiveDraftEvents(raw, sign(raw),r.store,[],secret)).status,200);
  assert.equal((await receiveDraftEvents(Buffer.concat([raw,Buffer.from(' ')]),sign(raw),r.store,[],secret)).status,401);
  assert.equal((await receiveDraftEvents(raw,null,r.store,[],secret)).status,401);
  const bad = Buffer.from('{'); assert.equal((await receiveDraftEvents(bad,sign(bad),r.store,[],secret)).status,400);
  assert.equal(r.data.size,0);
});
test("malformed envelopes and oversized signed bodies are rejected", async () => {
  for (const body of [null,{}, {events:{}}, {events:Array(101).fill(null)}]) {
    const raw = JSON.stringify(body); assert.equal((await receiveDraftEvents(raw,sign(raw),undefined,[],secret)).status,400);
  }
  const raw = ' '.repeat(65537); assert.equal((await receiveDraftEvents(raw,sign(raw),undefined,[],secret)).status,413);
});
test("bindings expire within 23h, have explicit roles and cannot overlap", () => {
  const b = binding(); assert.equal(readBindings(JSON.stringify([b]),time).length,1);
  assert.deepEqual(readBindings(JSON.stringify([b]),b.expiresAt),[]);
  assert.throws(()=>readBindings(JSON.stringify([{...b,expiresAt:time+86400000}]),time));
  assert.throws(()=>readBindings(JSON.stringify([{...b,staff:b.customers}]),time));
  assert.throws(()=>readBindings(JSON.stringify([b,b]),time));
});
test("multiple posts debounce into one draft and no notification is sent in preview mode", async () => {
  const r = memoryRedis(); await receive([event(),event("希望日についても確認したいです。")],r.store);
  let called = 0;
  const notify = async () => { called++; };
  await drainGroupDrafts({store:r.store,bindings:[binding()],notify}); assert.equal((await r.store.read(groupKey(binding().groupId))).previews.length,0);
  tick(); await drainGroupDrafts({store:r.store,bindings:[binding()],notify});
  const state = await r.store.read(groupKey(binding().groupId));
  assert.equal(state.previews.length,1); assert.equal(state.pending.length,0); assert.equal(called,0);
});
test("same event deduplicates before/after generation and across body-window expiry", async () => {
  const r = memoryRedis(); const b = binding(); const first = event(); await receive([first],r.store,[b]);
  tick(18*60000); const later = event("架空の追加相談です。"); await receive([later],r.store,[b]); tick();
  await drainGroupDrafts({store:r.store,bindings:[b]});
  await receive([later],r.store,[b]); assert.equal((await r.store.read(groupKey(b.groupId))).previews.length,1);
  tick(2*60000); await receive([later],r.store,[b]);
  assert.equal((await r.store.read(groupKey(b.groupId))).pending.length,0);
});
test("unknown group, user chat, unknown sender, missing actor and stale message excluded", async () => {
  const r = memoryRedis(); const direct = event(); direct.source!.type = "user";
  const missing = event(); delete missing.source!.userId;
  const old = event(); old.timestamp = time - RETENTION_MS;
  await receive([event("架空","X"),direct,missing,old,event("架空","A","UNKNOWN")],r.store);
  tick(); await drainGroupDrafts({store:r.store,bindings:[binding()]});
  assert.equal((await r.store.read(groupKey(binding().groupId))).previews.length,0);
});
test("gratitude alone suppresses a draft, gratitude plus request does not", () => {
  const s = freshState(); const b=binding(); ingest(s,[event("ありがとうございます。")],b,time); tick(); assert.equal(snapshot(s,time),null);
  ingest(s,[event("ありがとうございます。明日までに確認をお願いできますか？")],b,time); tick(); assert.ok(snapshot(s,time));
});
test("staff message cancels pending questions and suppresses out-of-order older ones", () => {
  const s=freshState(); const b=binding(); const old=event(); ingest(s,[event()],b,time); tick(1); ingest(s,[event("確認しました","A","STAFF"),old],b,time); tick(); assert.equal(snapshot(s,time),null);
});
test("different groups retain separate context, and later groups are not starved", async () => {
  const r=memoryRedis(); const groups=[binding("A"),binding("B"),binding("C")];
  await receive([event("B社のみの架空内容","B"),event("C社のみの架空内容","C")],r.store,groups); tick();
  const inputs: string[]=[]; await drainGroupDrafts({store:r.store,bindings:groups,generate:async m=>{inputs.push(m.map(x=>x.text).join(''));return mockDraft(m);}});
  assert.equal(inputs.length,2); assert.ok(inputs.every(x=>!(x.includes("B社のみ")&&x.includes("C社のみ"))));
});
test("unsend before generation and before the original delivery removes content", () => {
  const b=binding(); const s=freshState(); const e=event(); ingest(s,[e,unsend(e)],b,time);
  assert.equal(s.messages.length,0); assert.equal(s.pending.length,0);
  const late=event(); ingest(s,[unsend(late),late],b,time); assert.equal(s.messages.length,0);
});
test("unsend after staff preview clears content and queues a revocation notice", () => {
  const b=binding(); const s=freshState(); const e=event(); ingest(s,[e],b,time); tick(); const input=snapshot(s,time)!;
  const p=complete(s,input,mockDraft(input.messages),"FAKE_PREVIEW",time)!; p.deliveryAttempted=true; p.status="notified";
  ingest(s,[unsend(e)],b,time); assert.equal(s.messages.length,0); assert.equal(p.draft,null); assert.equal(p.status,"revoked"); assert.deepEqual(s.revocations,["FAKE_PREVIEW"]);
});
test("two completed workers cannot publish the same pending batch twice", () => {
  const s=freshState(); const b=binding(); ingest(s,[event()],b,time);tick();const input=snapshot(s,time)!;
  assert.ok(complete(s,input,mockDraft(input.messages),"FAKE_FIRST",time));
  assert.equal(complete(s,input,mockDraft(input.messages),"FAKE_SECOND",time),null);assert.equal(s.previews.length,1);
});
test("unsend or staff reply arriving during AI generation blocks the stale result", async () => {
  for (const action of ["cancel","staff"]) {
    const r=memoryRedis(); const b=binding(); const e=event(); await receive([e],r.store,[b]); tick();
    let resolve!: (d: ReturnType<typeof mockDraft>)=>void;
    const job=drainGroupDrafts({store:r.store,bindings:[b],generate:m=>new Promise(done=>{resolve=()=>done(mockDraft(m));})});
    // Synchronize on generation without wall-clock sleeps.
    for(let i=0;i<30&&!resolve;i++) await Promise.resolve();
    assert.ok(resolve); await receive([action==="cancel"?unsend(e):event("担当者の回答","A","STAFF")],r.store,[b]); resolve(mockDraft([])); await job;
    assert.equal((await r.store.read(groupKey(b.groupId))).previews.length,0);
  }
});
test("AI failures are persisted, stop after 3 attempts, and manual retry works", async () => {
  const r=memoryRedis(); const b=binding(); await receive([event()],r.store,[b]); tick();
  const fail=async()=>{throw new Error("synthetic outage");};
  for(let i=0;i<4;i++){await drainGroupDrafts({store:r.store,bindings:[b],generate:fail});tick(20000);}
  assert.equal((await r.store.read(groupKey(b.groupId))).attempts,3);
  await drainGroupDrafts({store:r.store,bindings:[b],retry:true}); assert.equal((await r.store.read(groupKey(b.groupId))).previews.length,1);
});
test("uncertain notification is retained and never auto-resends the draft", async () => {
  const r=memoryRedis(); const b=binding(); await receive([event()],r.store,[b]); tick(); let calls=0;
  const notify=async()=>{calls++;throw new Error("synthetic uncertain delivery");};
  await drainGroupDrafts({store:r.store,bindings:[b],liveNotify:true,notify});
  await drainGroupDrafts({store:r.store,bindings:[b],liveNotify:true,notify,retry:true});
  assert.equal(calls,1); assert.equal((await r.store.read(groupKey(b.groupId))).previews[0].status,"uncertain");
});
test("revocation goes only to the operator's fixed notifier, without original content", async () => {
  const r=memoryRedis(); const b=binding(); const e=event("架空の取り消す本文"); await receive([e],r.store,[b]);tick(); const notices:string[]=[];
  const notify=async(t:string)=>{notices.push(t);};
  await drainGroupDrafts({store:r.store,bindings:[b],liveNotify:true,notify}); await receive([unsend(e)],r.store,[b]);
  await drainGroupDrafts({store:r.store,bindings:[b],liveNotify:true,notify});
  assert.equal(notices.length,2); assert.match(notices[1],/使用停止/); assert.ok(!notices[1].includes("取り消す本文"));
});
test("attachments never call the AI or fetch LINE message contents", async () => {
  const m=event(); m.message!.type="file"; const s=freshState();ingest(s,[m],binding(),time);
  globalThis.fetch=async()=>{throw new Error("No network allowed");};
  const result=await generateGroupDraft(s.messages);assert.equal(result.reply,"");assert.match(result.checks[0],/手動確認/);
});
test("mock AI does not call any network, even with existing production keys present", async () => {
  process.env.LINE_DRAFT_AI_MODE="mock";process.env.OPENAI_API_KEY="FAKE_EXISTING_KEY";
  globalThis.fetch=async()=>{throw new Error("No network allowed");};
  const result=await generateGroupDraft([]);assert.equal(result.mode,"mock");
  process.env.LINE_DRAFT_AI_MODE="openai";delete process.env.LINE_DRAFT_EXTERNAL_AI_APPROVED;
  await assert.rejects(()=>generateGroupDraft([]),/not approved/);
});
test("structured output business rules reject fabricated deadlines and blank drafts", () => {
  const valid={needsReply:true,summary:"架空",reply:"確認事項を教えてください。",checks:[],deadlineQuote:"明日まで"};
  assert.equal(parseDraft(valid,"明日までにお願いできますか").deadlineQuote,"明日まで");
  assert.throws(()=>parseDraft(valid,"期限指定はありません"));assert.throws(()=>parseDraft({...valid,reply:""},"明日まで"));
});
test("Redis CAS retries contention and group lock unlocks only for its owner", async () => {
  const r=memoryRedis();r.conflict(2);await r.store.mutate("fake",s=>{s.failure="synthetic";});assert.equal((await r.store.read("fake")).failure,"synthetic");
  const token=await r.store.lock("fake");assert.ok(token);await r.store.unlock("fake","wrong");assert.equal(await r.store.lock("fake"),null);
  await r.store.unlock("fake",token);assert.ok(await r.store.lock("fake"));
});
test("body state has a fixed 20-minute physical expiry while dedup lasts 23 hours", async () => {
  const r=memoryRedis();const b=binding();await receive([event()],r.store,[b]);
  tick(5*60000);await receive([event()],r.store,[b]);
  const contents=[...r.data.entries()].filter(([key])=>!key.includes(":event:")&&!key.includes(":lock:"));
  assert.equal(contents.length,1);assert.equal(contents[0][1].expiresAt-time,15*60000);
  tick(14*60000);await assert.rejects(()=>receive([event()],r.store,[b]),/window ending/);
  tick(2*60000);assert.equal((await r.store.read(groupKey(b.groupId))).messages.length,0);
});
test("customer APIs and existing approval records are unreachable from the new path", () => {
  const paths=["../lib/lineDrafts/core.ts","../lib/lineDrafts/store.ts","../lib/lineDrafts/service.ts","../lib/lineDrafts/generate.ts","../app/api/line/drafts/callback/route.ts"];
  const all=paths.map(p=>readFileSync(new URL(p,import.meta.url),"utf8")).join("\n");
  assert.doesNotMatch(all,/api\.line\.me|LINE_CHANNEL_ACCESS_TOKEN|createApproval|sendStaffApprovalMessage|pushLineMessage/);
});
test("notification fails closed without a dedicated test channel", async () => {
  process.env.LINE_DRAFT_NOTIFY_MODE="lineworks"; delete process.env.LINE_DRAFT_LINEWORKS_CHANNEL_ID;
  process.env.LINEWORKS_STAFF_CHANNEL_ID="FAKE_EXISTING_LIVE_ROOM";
  await assert.rejects(()=>notifyDraftStaff("架空データ"),/Dedicated draft test channel/);
});
test("test group roles live only in an expiring registry, not permanent environment config", async () => {
  const r=memoryRedis(); const b=binding(); assert.equal(await r.store.register([b]),1);
  assert.equal((await configuredBindings(r.store))[0].groupId,b.groupId);
  tick(3600000); assert.deepEqual(await configuredBindings(r.store),[]);
  assert.equal(await r.store.register([]),0);
});
