import { NextResponse } from "next/server";
import { previewAvailable, runSyntheticPreview } from "@/lib/lineDrafts/preview";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;
export async function GET(): Promise<NextResponse> {
  if (!previewAvailable()) return NextResponse.json({ error: "Not found" }, { status: 404 });
  try { return NextResponse.json(await runSyntheticPreview(), { headers: { "Cache-Control": "no-store" } }); }
  catch { return NextResponse.json({ error: "Synthetic preview failed" }, { status: 500 }); }
}
