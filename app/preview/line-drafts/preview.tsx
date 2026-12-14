"use client";
import { useState } from "react";
import type { SyntheticReport } from "@/lib/lineDrafts/preview";
import styles from "./preview.module.css";

export default function DraftPreview() {
  const [report,setReport] = useState<SyntheticReport | null>(null);
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState("");
  const [receiver,setReceiver] = useState<number | null>(null);
  const [internal,setInternal] = useState<number | null>(null);
  async function run() {
    setBusy(true); setError("");
    try {
      const [demo,callback,protectedApi] = await Promise.all([
        fetch("/api/internal/line-drafts/demo",{cache:"no-store"}),
        fetch("/api/line/drafts/callback",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({events:[]})}),
        fetch("/api/internal/line-drafts",{cache:"no-store"}),
      ]);
      if(!demo.ok) throw new Error("試験結果を取得できませんでした。");
      setReport(await demo.json());setReceiver(callback.status);setInternal(protectedApi.status);
    } catch { setError("試験を完了できませんでした。接続状態を確認して、もう一度お試しください。"); }
    finally { setBusy(false); }
  }
  const passed = report?.checks.filter(c=>c.passed).length ?? 0;
  return <main className={styles.shell}>
    <span className={styles.badge}>所内テスト・プレビュー環境</span>
    <h1>相談から、担当者の返信案へ。</h1>
    <p className={styles.muted}>ApexBrain顧問先連携｜架空データによる接続前の確認</p>
    <div className={styles.notice}>模擬AIとテスト用メモリ保存で確認します。実際のLINE受信、外部AI、Upstash、LINE WORKS通知の試験ではありません。実データの入力欄や顧客への送信機能はありません。</div>
    <button className={styles.run} disabled={busy} onClick={run}>{busy?"所内試験を実行しています…":"架空データで所内試験を実行"}</button>
    <p className={styles.muted} role="status">{error || (busy?"約3秒で返信案と試験結果を表示します。":report?"試験が完了しました。返信案は未送信です。":"3回の案作成と、再送・取消等をまとめて確認できます。")}</p>
    <div className={styles.metrics}>
      <div>合格した模擬試験<strong>{passed}{report?` / ${report.checks.length}`:""}</strong></div>
      <div>外部サービス呼出し<strong>{report?report.externalCalls:"—"}</strong></div>
      <div>LINE受信口<strong>{receiver===null?"未確認":receiver===503?"停止中":"要確認"}</strong></div>
      <div>内部APIの認証<strong>{internal===null?"未確認":internal===401?"必須":"要確認"}</strong></div>
    </div>
    {report && <>
      <h2>試験結果</h2>
      <ul className={styles.checks}>{report.checks.map(c=><li key={c.name}><span>{c.passed?"合格":"要確認"}</span>{c.name}</li>)}</ul>
      <h2>所内通知プレビュー</h2>
      {report.previews.map(p=><article className={styles.card} key={p.label}>
        <header><h3>{p.label}</h3><span className={styles.badge}>模擬AI・担当者確認待ち</span></header>
        <dl><dt>相談</dt><dd>{p.summary}</dd><dt>顧客向け返信案（未送信）</dt><dd>{p.reply}</dd><dt>所内確認</dt><dd>{p.checks.join("／")}</dd></dl>
        <p className={styles.muted}>架空投稿 {p.postedJst} JST<br/>模擬受信 {p.receivedJst} JST<br/>案作成 {p.previewJst} JST<br/>クラウド内の模擬所要 {p.elapsedSeconds.toFixed(3)} 秒</p>
      </article>)}
      <p className={styles.muted}>表示の所要時間は実LINEや実通知の遅延ではありません。自動受信口の確認結果：HTTP {receiver}。内部API：HTTP {internal}。この画面はプレビュー環境でのみ提供します。</p>
    </>}
  </main>;
}
