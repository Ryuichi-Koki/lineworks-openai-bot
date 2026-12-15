import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { liveStatus, liveTestEnabled, parseLiveCommand, startLiveTest, stopLiveTest } from "@/lib/lineDrafts/liveTest";
import { draftReceiverEnabled, drainGroupDrafts } from "@/lib/lineDrafts/service";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;
export async function POST(request: Request) {
  const headers = {"Cache-Control":"no-store"};
  if (!liveTestEnabled()) return NextResponse.json({error:"Not found"},{status:404,headers});
  const secret = process.env.LINE_DRAFT_CHANNEL_SECRET;
  const actual = Buffer.from(request.headers.get("authorization") ?? "");
  const expected = Buffer.from(`Bearer ${secret ?? ""}`);
  if (!secret || actual.length !== expected.length || !timingSafeEqual(actual,expected)) return NextResponse.json({error:"Unauthorized"},{status:401,headers});
  if (!draftReceiverEnabled()) return NextResponse.json({error:"Receiver disabled"},{status:503,headers});
  // Exact tiny command bodies only; never accept arbitrary content or identifiers.
  let raw=""; const reader=request.body?.getReader();
  if(reader) while(true) { const {done,value}=await reader.read();if(done)break; if(raw.length+value.byteLength>100){await reader.cancel();return NextResponse.json({error:"Too large"},{status:413,headers});} raw+=new TextDecoder().decode(value); }
  try {
    const command=parseLiveCommand(raw);
    if(!command) return NextResponse.json({error:"Invalid command"},{status:400,headers});
    if(command.action==="start") await startLiveTest(undefined,command.kind);
    else if(command.action==="stop") await stopLiveTest();
    else if(command.action==="drain") await drainGroupDrafts();
    else if(command.action!=="status") return NextResponse.json({error:"Invalid command"},{status:400,headers});
    return NextResponse.json(await liveStatus(),{headers});
  } catch { return NextResponse.json({error:"Test operation unavailable or session already active"},{status:409,headers}); }
}
