"use client";
import { useState } from "react";

type TestKind = "line-only" | "mixed";
type Receipt = { received: boolean; identified: boolean; postedAt: number | null; receivedAt: number | null };
type Report = {
  active: boolean; kind?: TestKind; expiresAt?: number; sourceType?: string; conflict?: boolean;
  registration?: string; customerText?: string; staffText?: string;
  enrollment?: { customer: Receipt; staff: Receipt }; received?: { customer: number; staff: number };
  pending?: number; failure?: string;
  previews?: Array<{ status: string; mode?: string; summary?: string; reply?: string; checks?: string[]; postedAt: number; receivedAt: number; createdAt: number }>;
};
const labels: Record<TestKind, string> = { "line-only": "通常LINEのみ", mixed: "LINE WORKS混在" };

export default function LiveTest() {
  const [secret, setSecret] = useState("");
  const [kind, setKind] = useState<TestKind>("line-only");
  const [report, setReport] = useState<Report | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  async function run(action: string) {
    setBusy(true); setMessage("");
    try {
      const response = await fetch("/api/internal/line-drafts/live-test", {
        method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${secret}` },
        body: JSON.stringify(action === "start" ? { action, kind } : { action }), cache: "no-store",
      });
      if (!response.ok) throw Error();
      const next: Report = await response.json();
      setReport(next); if (next.active && next.kind) setKind(next.kind);
      setMessage("確認しました。顧客への送信は行っていません。");
    } catch {
      setMessage("接続・認証・試験期限を確認してください。既に開始済みの場合は「状態を更新」を押してください。");
    } finally { setBusy(false); }
  }
  const jst = (at: number) => new Date(at).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo", hour12: false });
  const activeKind = report?.kind ?? kind;
  const staffLabel = activeKind === "line-only" ? "職員役（別の通常LINEアカウント）" : "職員役（LINE WORKS）";
  function receipt(label: string, r?: Receipt) {
    return <p>{label}：登録受信 {r?.received ? "あり" : "なし"}・識別 {r?.identified ? "可" : "未確認または不可"}
      {r?.postedAt != null && r.receivedAt != null && <><br />登録投稿 {jst(r.postedAt)} ／ 登録受信 {jst(r.receivedAt)} JST</>}</p>;
  }
  return <main style={{ maxWidth: 950, margin: "40px auto", padding: 24, color: "#17382d", background: "#f5faf7", fontFamily: "sans-serif", lineHeight: 1.8 }}>
    <p>所内限定・架空相談・20分間</p><h1>実LINEの受信と返信案の確認</h1>
    <p>通常LINEだけの試験を先に行い、LINE WORKS混在の試験と分けて記録します。AIは模擬応答、通知はこの画面のプレビューだけです。</p>
    <label>試験するトーク <select aria-label="試験するトーク" value={kind} disabled={busy || !!report?.active} onChange={e => setKind(e.target.value as TestKind)}>
      <option value="line-only">通常LINEのみ（先に確認）</option><option value="mixed">LINE WORKS混在（比較試験）</option>
    </select></label>
    <p>通常LINEのみの場合は、別々の通常LINEアカウント2人と公式アカウントが参加する所内グループを使ってください。参加者が使うアプリは試験担当者が確認してください。</p>
    <label>新規チャネルのシークレット（保存しません）<input aria-label="新規チャネルのシークレット" type="password" autoComplete="off" value={secret} onChange={e => setSecret(e.target.value)} style={{ display: "block", width: "100%", padding: 10, background: "white", color: "black", border: "1px solid #73877d" }} /></label>
    <div style={{ display: "flex", gap: 12, flexWrap: "wrap", margin: "20px 0" }}>
      {[["start", "20分間の試験を開始"], ["status", "状態を更新"], ["drain", "返信案を確認"], ["stop", "試験を停止してデータを削除"]].map(([action, label]) => <button key={action} disabled={busy || !secret || action === "start" && !!report?.active} onClick={() => run(action)} style={{ padding: "10px 15px", background: action === "stop" ? "#973c39" : "#176b50", color: "white", border: 0, borderRadius: 6 }}>{label}</button>)}
    </div>
    <p role="status">{busy ? "処理しています…" : message}</p>
    {report && <>
      <h2>接続状態：{report.active ? "試験中" : "停止中・未開始・期限切れ"}</h2>
      {report.active && <p>試験区分：{labels[activeKind]}</p>}
      {report.expiresAt && <p>終了期限 {jst(report.expiresAt)} JST ／ トーク種別 {report.sourceType ?? "未取得"} ／ 登録 {report.registration} ／ 登録衝突 {report.conflict ? "あり・処理停止" : "なし"}</p>}
      {report.active && <>
        <p>同じ所内トークへ、次の文字列だけを各役から1件ずつ送ってください。先頭や末尾に説明を追加しないでください。</p>
        <p>顧客役（通常LINE）：<code style={{ display: "block", overflowWrap: "anywhere" }}>{report.customerText}</code></p>
        <p>{staffLabel}：<code style={{ display: "block", overflowWrap: "anywhere" }}>{report.staffText}</code></p>
        {receipt("顧客役", report.enrollment?.customer)}{receipt(staffLabel, report.enrollment?.staff)}
        <p>相談受信 {report.received?.customer ?? 0}件 ／ 職員発言 {report.received?.staff ?? 0}件 ／ 処理待ち {report.pending ?? 0}件 ／ 障害 {report.failure ?? "なし"}</p>
        {report.registration === "ready" ? <>
          <h2>架空相談の通し試験</h2><p>顧客役から1件ずつ投稿し、各回の案を確認してから次へ進んでください。メンションは不要です。</p>
          <ol><li>試算表の作成をお願いします。対象は11月分です。</li><li>売上の集計をお願いします。対象は11月分です。</li><li>役員賞与の支給日を変更できますか。</li></ol>
          <p>3回の案を確認後、職員役から「こちらで確認します。少々お待ちください。」と投稿し、既存の案が使用停止になることを確認してください。</p>
        </> : <p>両役の識別ができるまで相談を投稿しないでください。同じアカウントで両役を登録したり、別のトークで登録したりすると処理を停止します。</p>}
      </>}
      <h2>所内通知プレビュー（未送信）</h2>
      {report.previews?.map((p, i) => <article key={i} style={{ border: "1px solid #9fb8ab", padding: 18, marginBottom: 16, background: "white" }}>
        <h3>返信案 {i + 1}・{p.status}・{p.mode ?? "使用停止"}</h3><p>相談：{p.summary ?? "使用停止"}</p><p>返信案：{p.reply ?? "使用停止"}</p><p>所内確認：{p.checks?.join("／")}</p>
        <p>投稿 {jst(p.postedAt)} ／ 受信 {jst(p.receivedAt)} ／ 案作成 {jst(p.createdAt)} JST ／ 所要 {((p.createdAt - p.postedAt) / 1000).toFixed(3)}秒</p>
      </article>)}
    </>}
    <p>顧客向け送信機能はありません。秘密値や実顧客情報をチャット・ソース・成果物に貼り付けないでください。更新すると認証入力は消えます。試験停止後は、運用者がLINEのWebhook停止と専用Previewの保護例外の削除も行います。</p>
  </main>;
}
