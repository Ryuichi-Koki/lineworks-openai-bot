import assert from "node:assert/strict";
import {createHmac} from "node:crypto";
import test,{afterEach} from "node:test";
import {bindingKey,groupKey,ingest,freshState,readBindings,type Event} from "../lib/lineDrafts/core.ts";
import {enroll,enrollmentText,liveContext,liveStatus,liveTestEnabled,parseLiveCommand,parseSession,prepareLiveEvents,startLiveTest,stopLiveTest,testBinding,type TestSession,type TestKind} from "../lib/lineDrafts/liveTest.ts";
import {CAS_SCRIPT,GUARDED_CAS_SCRIPT,START_TEST_SCRIPT,UPDATE_TEST_SCRIPT,REGISTER_TEST_SCRIPT,STOP_TEST_SCRIPT,UNLOCK_SCRIPT,DraftStore} from "../lib/lineDrafts/store.ts";
import {drainGroupDrafts,receiveDraftEvents} from "../lib/lineDrafts/service.ts";
const env={...process.env};const originalFetch=globalThis.fetch;
afterEach(()=>{process.env={...env};globalThis.fetch=originalFetch;});
function memory(){
  const data=new Map<string,{value:string;expiresAt:number}>();
  const get=(k:string)=>{const v=data.get(k);if(!v||v.expiresAt<=Date.now()){data.delete(k);return null;}return v.value;};
  const set=(k:string,v:string,ttl:number)=>data.set(k,{value:v,expiresAt:Date.now()+ttl});
  const store=new DraftStore(async command=>{
    const [name,...args]=command;
    if(name==="GET")return get(String(args[0]));
    if(name==="MGET")return args.map(x=>get(String(x)));
    if(name==="DEL"){for(const k of args)data.delete(String(k));return args.length;}
    if(name==="SET"){if(args.includes("NX")&&get(String(args[0]))!==null)return null;set(String(args[0]),String(args[1]),args.includes("PX")?Number(args[args.indexOf("PX")+1]):90000);return "OK";}
    if(name!=="EVAL")throw Error("Unexpected command");
    const script=args[0];const count=Number(args[1]);const keys=args.slice(2,2+count).map(String);const values=args.slice(2+count).map(String);
    if(script===START_TEST_SCRIPT){if(get(keys[0])!==null)return 0;set(keys[0],values[0],Number(values[2]));set(keys[1],values[1],Number(values[2]));return 1;}
    if(script===UPDATE_TEST_SCRIPT){if(get(keys[1])!==values[2])return -1;if(get(keys[0])!==values[0])return 0;set(keys[0],values[1],Number(values[3]));return 1;}
    if(script===REGISTER_TEST_SCRIPT){if(get(keys[1])!==values[1])return -1;set(keys[0],values[0],Number(values[2]));return 1;}
    if(script===STOP_TEST_SCRIPT){const value=get(keys[0]);for(const key of keys)data.delete(key);return value;}
    if(script===UNLOCK_SCRIPT){if(get(keys[0])!==values[0])return 0;data.delete(keys[0]);return 1;}
    if(script===CAS_SCRIPT||script===GUARDED_CAS_SCRIPT){const guarded=script===GUARDED_CAS_SCRIPT;const eventKeys=keys.slice(1,guarded?-1:undefined);if(guarded&&get(keys.at(-1)!)!==values[3])return -1;if((get(keys[0])??"")!==values[0]||eventKeys.some(k=>get(k)!==null))return 0;set(keys[0],values[1],Number(values[2]));for(const key of eventKeys)set(key,"1",guarded?Number(values[2]):82800000);return 1;}
    throw Error("Unexpected script");
  });return {store,data};
}
const session=():TestSession=>({id:"FAKE_SESSION",code:"FAKE_CODE",startedAt:Date.now()-1000,expiresAt:Date.now()+600000,conflict:false});
const marker=(s:TestSession,role:"customer"|"staff",type:"group"|"room"="group",id="FAKE_CONVERSATION"):Event=>({type:"message",webhookEventId:`FAKE_ENROLL_${role}`,timestamp:Date.now(),source:{type,...(type==="group"?{groupId:id}:{roomId:id}),userId:`FAKE_${role}`},message:{id:`FAKE_ENROLL_MSG_${role}`,type:"text",text:enrollmentText(s,role)}});
test("live test has a separate opt-in and is unavailable in production",()=>{process.env.LINE_DRAFT_INTERNAL_TEST_ENABLED="true";process.env.VERCEL_ENV="production";assert.equal(liveTestEnabled(),false);process.env.VERCEL_ENV="preview";assert.equal(liveTestEnabled(),true);delete process.env.LINE_DRAFT_INTERNAL_TEST_ENABLED;assert.equal(liveTestEnabled(),false);});
test("only exact fresh markers in group or room can enroll",()=>{const s=session();assert.equal(enroll(s,{...marker(s,"customer"),timestamp:s.startedAt-1}),false);const direct=marker(s,"customer");direct.source!.type="user";assert.equal(enroll(s,direct),false);const ordinary=marker(s,"customer");ordinary.message!.text="ordinary consultation";assert.equal(enroll(s,ordinary),false);assert.equal(enroll(s,null as unknown as Event),false);assert.equal(testBinding(s),null);});
test("unknown staff without API user ID cannot enable drafting",()=>{const s=session();enroll(s,marker(s,"customer"));const staff=marker(s,"staff");delete staff.source!.userId;enroll(s,staff);assert.equal(s.staff?.userId,null);assert.equal(testBinding(s),null);});
test("conflicting conversations, duplicate roles, and same person fail closed",()=>{for(const kind of ["conversation","role","person"]){const s=session();enroll(s,marker(s,"customer"));if(kind==="conversation")enroll(s,marker(s,"staff","room"));if(kind==="role"){const other=marker(s,"customer");other.source!.userId="FAKE_OTHER";enroll(s,other);}if(kind==="person"){const same=marker(s,"staff");same.source!.userId="FAKE_customer";enroll(s,same);}assert.equal(s.conflict,true);assert.equal(testBinding(s),null);}});
test("room bindings cannot ingest same-ID group messages",()=>{const s=session();enroll(s,marker(s,"customer","room"));enroll(s,marker(s,"staff","room"));const b=testBinding(s)!;assert.equal(readBindings(JSON.stringify([b])).length,1);assert.notEqual(bindingKey(b),groupKey(b.groupId));const state=freshState();const question=marker(s,"customer");question.message!.text="架空の質問";ingest(state,[question],b,Date.now());assert.equal(state.messages.length,0);question.source={type:"room",roomId:b.groupId,userId:b.customers[0]};ingest(state,[question],b,Date.now());assert.equal(state.messages.length,1);});
test("signed enrollment stores no consultation body and status exposes no source IDs",async()=>{const {store}=memory();const s=await startLiveTest(store);assert.equal(s.expiresAt-s.startedAt,1200000);const unrelated=marker(s,"customer");unrelated.message!.text="UNREGISTERED_PRIVATE_BODY";await prepareLiveEvents([unrelated],store);assert.equal((await liveContext(store)).bindings.length,0);await prepareLiveEvents([marker(s,"customer","room"),marker(s,"staff","room")],store);const status=await liveStatus(store);assert.equal(status.registration,"ready");assert.equal(status.sourceType,"room");assert.equal(status.previews?.length,0);assert.ok(!JSON.stringify(status).includes("FAKE_CONVERSATION"));assert.ok(!JSON.stringify(status).includes("FAKE_customer"));assert.ok(!(await store.testSession())?.includes("UNREGISTERED_PRIVATE_BODY"));});
test("session cannot be replaced and expired session cannot register",async()=>{const {store}=memory();await startLiveTest(store);await assert.rejects(()=>startLiveTest(store));assert.equal(parseSession(JSON.stringify({...session(),expiresAt:Date.now()-1})),null);});
test("stop atomically prevents stale registration and body writes",async()=>{const {store}=memory();const s=await startLiveTest(store);await prepareLiveEvents([marker(s,"customer"),marker(s,"staff")],store);const context=await liveContext(store);const b=context.bindings[0];await context.store.mutate(bindingKey(b),state=>{state.messages.push({id:"FAKE_BODY",role:"customer",text:"架空相談",media:false,timestamp:Date.now(),receivedAt:Date.now()});},["FAKE_EVENT_HASH"]);await stopLiveTest(store);await assert.rejects(()=>context.store.register([b]));await assert.rejects(()=>context.store.mutate(bindingKey(b),state=>{state.version++;}));assert.equal((await store.read(bindingKey(b))).messages.length,0);assert.equal((await liveStatus(store)).active,false);});
test("all live state and deduplication TTLs are bounded by the test window",async()=>{const {store,data}=memory();const s=await startLiveTest(store);await prepareLiveEvents([marker(s,"customer"),marker(s,"staff")],store);const c=await liveContext(store);await c.store.mutate(bindingKey(c.bindings[0]),state=>{state.version++;},["FAKE_EVENT_HASH"]);assert.ok([...data.values()].every(v=>v.expiresAt<=s.expiresAt+5));});
test("live test forcibly uses mock AI and preview even if external settings are present",async()=>{process.env.VERCEL_ENV="preview";process.env.LINE_DRAFT_INTERNAL_TEST_ENABLED="true";process.env.LINE_DRAFT_AI_MODE="openai";process.env.LINE_DRAFT_EXTERNAL_AI_APPROVED="true";process.env.LINE_DRAFT_NOTIFY_MODE="lineworks";globalThis.fetch=async()=>{throw Error("Network forbidden");};const {store}=memory();const s=await startLiveTest(store);await prepareLiveEvents([marker(s,"customer"),marker(s,"staff")],store);const c=await liveContext(store);const b=c.bindings[0];await c.store.mutate(bindingKey(b),state=>{state.messages=[{id:"FAKE_QUESTION",role:"customer",text:"賞与の変更について",media:false,timestamp:Date.now(),receivedAt:Date.now()}];state.pending=["FAKE_QUESTION"];state.dueAt=Date.now()-1;state.version=1;});let sent=0;await drainGroupDrafts({store:c.store,bindings:[b],notify:async()=>{sent++;},liveNotify:true});assert.equal(sent,0);assert.equal((await c.store.read(bindingKey(b))).previews[0].draft?.mode,"mock");});
test("invalid signatures cannot invoke enrollment or storage",async()=>{process.env.VERCEL_ENV="preview";process.env.LINE_DRAFT_INTERNAL_TEST_ENABLED="true";globalThis.fetch=async()=>{throw Error("Network forbidden");};assert.equal((await receiveDraftEvents('{"events":[]}',"invalid",undefined,undefined,"FAKE_SECRET")).status,401);});

test("test commands select explicit kinds and preserve legacy mixed starts",()=>{
  assert.deepEqual(parseLiveCommand('{"action":"start"}'),{action:"start",kind:"mixed"});
  for(const kind of ["line-only","mixed"]) assert.deepEqual(parseLiveCommand(JSON.stringify({action:"start",kind})),{action:"start",kind});
  for(const action of ["status","drain","stop"]) assert.deepEqual(parseLiveCommand(JSON.stringify({action})),{action});
});

test("invalid modes, arbitrary fields and malformed commands are rejected",()=>{
  for(const raw of ['null','[]','"start"','{','{}','{"action":"invalid"}','{"action":"start","kind":null}','{"action":"start","kind":"customer-only"}','{"action":"start","groupId":"FAKE_GROUP"}','{"action":"status","kind":"line-only"}','{"action":"stop","text":"PRIVATE_BODY"}']) assert.equal(parseLiveCommand(raw),null);
  assert.equal(parseSession(JSON.stringify({...session(),kind:"unsupported"})),null);
  assert.equal(parseSession(JSON.stringify(session()))?.kind,undefined);
});

for(const kind of ["line-only","mixed"] as TestKind[]) test(`${kind} records its own label and receipt times without relaxing identification`,async()=>{
  const {store}=memory();const s=await startLiveTest(store,kind);
  await prepareLiveEvents([marker(s,"customer")],store);
  let status=await liveStatus(store);
  assert.equal(status.kind,kind);assert.equal(status.registration,"waiting-or-unidentifiable");
  assert.equal(status.enrollment?.staff.postedAt,null);assert.equal(status.enrollment?.staff.receivedAt,null);
  const staff=marker(s,"staff");staff.source!.userId="FAKE_customer";
  await prepareLiveEvents([staff],store);
  status=await liveStatus(store);
  assert.equal(status.conflict,true);assert.equal(status.registration,"waiting-or-unidentifiable");
  assert.equal(typeof status.enrollment?.customer.postedAt,"number");assert.equal(typeof status.enrollment?.staff.receivedAt,"number");
  assert.ok(!JSON.stringify(status).includes("FAKE_customer"));
  await stopLiveTest(store);
  const next=await startLiveTest(store,kind);
  await prepareLiveEvents([marker(next,"customer"),marker(next,"staff")],store);
  const b=(await liveContext(store)).bindings[0];
  assert.equal(b.label,kind==="line-only"?"所内通常LINEテスト":"所内混在テスト");
  assert.equal((await liveStatus(store)).registration,"ready");
});

test("ordinary LINE control creates three signed synthetic previews, deduplicates, revokes on staff reply and stops",async()=>{
  process.env.VERCEL_ENV="preview";process.env.LINE_DRAFT_INTERNAL_TEST_ENABLED="true";
  globalThis.fetch=async()=>{throw Error("External network forbidden");};
  const actualNow=Date.now;let clock=actualNow();Date.now=()=>clock;
  try {
    const {store}=memory();const s=await startLiveTest(store,"line-only");
    await prepareLiveEvents([marker(s,"customer"),marker(s,"staff")],store);
    const context=await liveContext(store);const b=context.bindings[0];let notifications=0;
    async function receive(e:Event){const raw=JSON.stringify({events:[e]});const signature=createHmac("sha256","FAKE_LOCAL_SECRET").update(raw).digest("base64");return receiveDraftEvents(raw,signature,context.store,context.bindings,"FAKE_LOCAL_SECRET");}
    for(const [i,text] of ["試算表の作成をお願いします。対象は11月分です。","売上の集計をお願いします。対象は11月分です。","役員賞与の支給日を変更できますか。"].entries()){
      clock+=1000;const e=marker(s,"customer");e.webhookEventId=`FAKE_QUESTION_${i}`;e.message={id:`FAKE_QUESTION_${i}`,type:"text",text};
      assert.equal((await receive(e)).status,200);clock+=3000;
      await drainGroupDrafts({store:context.store,bindings:context.bindings,notify:async()=>{notifications++;},liveNotify:true});
      await receive(e);const status=await liveStatus(store);
      assert.equal(status.kind,"line-only");assert.equal(status.previews?.length,i+1);
      assert.equal(status.previews?.at(-1)?.mode,"mock");assert.equal(status.previews?.at(-1)?.postedAt,clock-3000);
      assert.equal(status.previews?.at(-1)?.createdAt,clock);
    }
    assert.equal(notifications,0);
    clock+=1000;const staff=marker(s,"staff");staff.webhookEventId="FAKE_STAFF_REPLY";staff.message={id:"FAKE_STAFF_REPLY",type:"text",text:"こちらで確認します。少々お待ちください。"};
    assert.equal((await receive(staff)).status,200);
    const status=await liveStatus(store);
    assert.equal(status.received?.customer,3);assert.equal(status.received?.staff,1);
    assert.ok(status.previews?.every(p=>p.status==="revoked"&&p.reply===undefined));
    assert.equal(status.pending,0);
    await stopLiveTest(store);assert.deepEqual(await liveStatus(store),{active:false});
    assert.equal((await store.read(bindingKey(b))).messages.length,0);
  } finally {Date.now=actualNow;}
});
