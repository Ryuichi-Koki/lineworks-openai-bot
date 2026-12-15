import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as pause } from 'node:timers/promises';
import { diagnoseDraftWebhook } from '../lib/lineDrafts/diagnostics.ts';

// Starts only a local build, with no production credentials and no external calls.
const clean = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(OPENAI|LINE|UPSTASH|DATABASE|STRIPE|ADMIN|VERCEL|CRON|MEMBERSHIP|ONE_TIME|TAX_)/.test(name)));
const secret = randomBytes(32).toString('hex');
const cron = randomBytes(32).toString('hex');
const signed = raw => createHmac('sha256',secret).update(raw).digest('base64');
let checks = 0;
async function withServer(port, enabled, run, environment = 'production', liveTest = false) {
  const child = spawn(process.execPath,['node_modules/next/dist/bin/next','start','--hostname','127.0.0.1','--port',String(port)],{
    windowsHide:true, stdio:['ignore','ignore','ignore'], env:{...clean,NODE_ENV:'production',VERCEL_ENV:environment,NEXT_TELEMETRY_DISABLED:'1',LINE_DRAFT_RECEIVER_ENABLED:String(enabled),LINE_DRAFT_SCOPE:'internal-synthetic-test',LINE_DRAFT_CHANNEL_SECRET:secret,LINE_DRAFT_INTERNAL_TEST_ENABLED:String(liveTest),LINE_DRAFT_AI_MODE:'mock',LINE_DRAFT_NOTIFY_MODE:'preview',CRON_SECRET:cron},
  });
  const base=`http://127.0.0.1:${port}`;
  try {
    let ready=false;
    for(let i=0;i<200;i++) {
      if(child.exitCode!==null) throw new Error('Local test server exited');
      try { const r=await fetch(base+'/api/line/drafts/callback'); if(r.status===405){ready=true;break;} } catch {}
      await pause(100);
    }
    assert.ok(ready,'Local server ready');
    await run(base);
  } finally {
    if(child.exitCode===null) { const exited=once(child,'exit'); child.kill(); await exited; }
  }
}
async function status(url,options,expected) {
  const response=await fetch(url,options); await response.text(); assert.equal(response.status,expected); checks++;
}
await withServer(18765,false,async base=>{
  await status(base+'/api/line/drafts/callback',{method:'POST',body:'{"events":[]}'},503);
  await status(base+'/api/internal/line-drafts',{},401);
  await status(base+'/api/internal/line-drafts',{headers:{Authorization:`Bearer ${cron}`}},200);
  await status(base+'/preview/line-drafts',{},404);
  await status(base+'/api/internal/line-drafts/demo',{},404);
  await status(base+'/preview/line-drafts/live',{},404);
  await status(base+'/api/internal/line-drafts/live-test',{method:'POST',body:'{"action":"status"}'},404);
});
await withServer(18766,true,async base=>{
  const path=base+'/api/line/drafts/callback';
  const diagnostic = await diagnoseDraftWebhook({url:path,secret});
  assert.deepEqual(diagnostic,{category:'ok',phase:'invalid-signature',signedStatus:200,invalidSignatureStatus:401}); checks+=2;
  const invalid='{';
  await status(path,{method:'POST',body:invalid,headers:{'x-line-signature':signed(invalid)}},400);
  const big=' '.repeat(65537);
  await status(path,{method:'POST',body:big,headers:{'x-line-signature':signed(big)}},413);
  await status(base+'/api/internal/line-drafts',{},401);
  // No Redis configuration: no accidental fallback to in-memory production processing.
  await status(base+'/api/internal/line-drafts',{headers:{Authorization:`Bearer ${cron}`}},503);
});
await withServer(18767,false,async base=>{
  await status(base+'/preview/line-drafts',{},200);
  const response=await fetch(base+'/api/internal/line-drafts/demo');
  assert.equal(response.status,200);const report=await response.json();assert.ok(report.checks.every(c=>c.passed));assert.equal(report.previews.length,3);assert.equal(report.externalCalls,0);checks++;
  await status(base+'/api/line/drafts/callback',{method:'POST',body:'{"events":[]}'},503);
},'preview');
await withServer(18768,true,async base=>{
  const diagnostic = await diagnoseDraftWebhook({url:base+'/api/line/drafts/callback',secret});
  assert.deepEqual(diagnostic,{category:'ok',phase:'invalid-signature',signedStatus:200,invalidSignatureStatus:401}); checks+=2;
  await status(base+'/preview/line-drafts/live',{},200);
  await status(base+'/api/internal/line-drafts/live-test',{method:'POST',body:'{"action":"status"}'},401);
  await status(base+'/api/internal/line-drafts/live-test',{method:'POST',headers:{Authorization:`Bearer ${secret}`},body:'{"action":"invalid"}'},400);
  for(const body of ['{"action":"start","kind":"customer-only"}','{"action":"start","groupId":"FAKE_GROUP"}','{"action":"status","kind":"line-only"}','null','{']) {
    await status(base+'/api/internal/line-drafts/live-test',{method:'POST',headers:{Authorization:`Bearer ${secret}`},body},400);
  }
  await status(base+'/api/internal/line-drafts/live-test',{method:'POST',headers:{Authorization:`Bearer ${secret}`},body:' '.repeat(101)},413);
  // No live Redis configured: fail closed instead of persisting to process memory.
  await status(base+'/api/internal/line-drafts/live-test',{method:'POST',headers:{Authorization:`Bearer ${secret}`},body:'{"action":"start"}'},409);
  await status(base+'/api/internal/line-drafts/live-test',{method:'POST',headers:{Authorization:`Bearer ${secret}`},body:'{"action":"start","kind":"line-only"}'},409);
  for(const path of ['/admin/members','/billing/manage','/privacy','/api/line/callback','/api/lineworks/callback','/api/stripe/webhook','/api/internal/line-drafts','/api/internal/tax-review-deliveries']) {
    await status(base+path,{method:path.startsWith('/api/')?'POST':'GET',body:path.startsWith('/api/')?'{}':undefined},404);
  }
  const html=await(await fetch(base+'/preview/line-drafts/live')).text();
  assert.ok(html.includes('通常LINEのみ（先に確認）')&&html.includes('LINE WORKS混在（比較試験）'));checks++;
  const script=html.match(/src="([^\"]*\/_next\/static\/[^\"]+\.js[^\"]*)"/);
  assert.ok(script,'live page has a static client script');
  await status(new URL(script[1].replaceAll('&amp;','&'),base),{},200);
},'preview',true);
console.log(`Local HTTP smoke: ${checks} checks passed. No live credentials or external service requests.`);
