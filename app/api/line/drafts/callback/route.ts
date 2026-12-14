import { after, NextResponse } from "next/server";
import { setTimeout } from "node:timers/promises";
import { draftReceiverEnabled, drainGroupDrafts, receiveDraftEvents } from "@/lib/lineDrafts/service";

export const runtime = "nodejs";
export const maxDuration = 120;
export async function POST(request: Request): Promise<NextResponse> {
  if (!draftReceiverEnabled()) return NextResponse.json({ error: "Draft receiver disabled" }, { status: 503 });
  if (Number(request.headers.get("content-length")) > 65536) return NextResponse.json({ error: "Too large" }, { status: 413 });
  try {
    // Bounded stream read before any parsing. HMAC verification precedes JSON deserialization.
    const reader = request.body?.getReader(); const chunks: Uint8Array[] = []; let size = 0;
    if (reader) while (true) {
      const { value, done } = await reader.read(); if (done) break;
      size += value.byteLength;
      if (size > 65536) { await reader.cancel(); return NextResponse.json({ error: "Too large" }, { status: 413 }); }
      chunks.push(value);
    }
    const raw = Buffer.concat(chunks);
    const result = await receiveDraftEvents(raw, request.headers.get("x-line-signature"));
    if (result.status === 200 && result.groups) after(async () => {
      await setTimeout(2700);
      try { await drainGroupDrafts(); } catch { console.error("Group draft background processing failed"); }
    });
    return NextResponse.json({ ok: result.status === 200 }, { status: result.status });
  } catch {
    // No message body, identifiers, URLs, credential values, or provider error text.
    return NextResponse.json({ error: "Draft queue unavailable" }, { status: 503 });
  }
}
