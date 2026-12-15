import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { previewAvailable } from "@/lib/lineDrafts/preview";
import DraftPreview from "./preview";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: { absolute: "ApexBrain｜返信案の所内試験" } };
export default function Page() {
  if (!previewAvailable()) notFound();
  return <DraftPreview />;
}
