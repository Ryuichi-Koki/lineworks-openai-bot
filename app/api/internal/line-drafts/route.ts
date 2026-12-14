import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { configuredBindings, draftReceiverEnabled, drainGroupDrafts } from "@/lib/lineDrafts/service";
import { groupKey, type Binding } from "@/lib/lineDrafts/core";
import { redisDraftStore } from "@/lib/lineDrafts/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;
function authorized(request: Request): boolean {
  const expected = process.env.CRON_SECRET;
  const actual = request.headers.get("authorization") ?? "";
  if (!expected) return false;
  const a = Buffer.from(actual); const b = Buffer.from(`Bearer ${expected}`);
  return a.length === b.length && timingSafeEqual(a, b);
}
async function handle(request: Request, retry: boolean): Promise<NextResponse> {
  if (!authorized(request)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!draftReceiverEnabled()) return NextResponse.json({ enabled: false });
  try {
    const result = await drainGroupDrafts({ retry });
    const counts = [];
    for (const b of await configuredBindings()) {
      const state = await redisDraftStore().read(groupKey(b.groupId));
      counts.push({ pending: state.pending.length, previews: state.previews.length, attempts: state.attempts, failure: state.failure, revocationsPending: state.revocations.length });
    }
    return NextResponse.json({ enabled: true, ...result, counts }, { headers: { "Cache-Control": "no-store" } });
  } catch { return NextResponse.json({ error: "Draft processing unavailable" }, { status: 503 }); }
}
export async function GET(request: Request) { return handle(request, false); }
export async function POST(request: Request) { return handle(request, true); }
export async function PUT(request: Request): Promise<NextResponse> {
  if (!authorized(request)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!draftReceiverEnabled()) return NextResponse.json({ error: "Draft receiver disabled" }, { status: 503 });
  try {
    const reader = request.body?.getReader(); const chunks: Uint8Array[] = []; let size = 0;
    if (reader) while (true) {
      const {value,done} = await reader.read(); if(done) break;
      size += value.byteLength; if(size > 8192) { await reader.cancel(); return NextResponse.json({error:"Too large"},{status:413}); }
      chunks.push(value);
    }
    const body: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!Array.isArray(body)) throw new Error("Invalid bindings");
    const count = await redisDraftStore().register(body as Binding[]);
    return NextResponse.json({ registered: count }, { headers: { "Cache-Control": "no-store" } });
  } catch { return NextResponse.json({ error: "Invalid test registration or unavailable store" }, { status: 400 }); }
}
