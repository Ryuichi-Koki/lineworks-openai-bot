import { notFound } from "next/navigation";
import { liveTestEnabled } from "@/lib/lineDrafts/liveTest";
import LiveTest from "./screen";
export const dynamic="force-dynamic";
export const metadata={title:"ApexBrain｜実LINEの所内試験"};
export default function Page(){if(!liveTestEnabled())notFound();return <LiveTest/>;}
