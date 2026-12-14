import { createHmac } from "node:crypto";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";

const CALLBACK_PATH = "/api/line/drafts/callback";
// Only the existing dedicated test branch is eligible for an explicit remote probe.
const PREVIEW_HOST = "lineworks-openai-bot-mfrs-git-codex-ap-b82a74-ryuich-s-projects.vercel.app";
const EMPTY_EVENTS = '{"events":[]}';

export type DiagnosticCategory = "ok" | "configuration" | "network" | "redirect" |
  "unauthorized" | "unavailable" | "unexpected-status" | "unsafe-acceptance";
export type DiagnosticReport = {
  category: DiagnosticCategory;
  phase: "configuration" | "signed" | "invalid-signature";
  signedStatus: number | null;
  invalidSignatureStatus: number | null;
};
export type DiagnosticOptions = {
  url?: string;
  secret?: string;
  allowPreview?: boolean;
  timeoutMs?: number;
};

function target(options: DiagnosticOptions): URL {
  const url = new URL(options.url ?? "");
  const local = ["127.0.0.1", "[::1]"].includes(url.hostname);
  if (!options.secret || url.username || url.password || url.search || url.hash ||
    url.pathname !== CALLBACK_PATH ||
    !(local && url.protocol === "http:" || options.allowPreview === true &&
      url.protocol === "https:" && url.hostname === PREVIEW_HOST && !url.port)) {
    throw new Error("Invalid diagnostic configuration");
  }
  return url;
}

// Native HTTP does not follow redirects, retain cookies, or inherit browser login.
// Response bodies, Location headers and error text are never returned or logged.
function post(url: URL, signature: string, timeoutMs: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const request = url.protocol === "https:" ? httpsRequest : httpRequest;
    const req = request(url, {
      method: "POST", agent: false,
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(EMPTY_EVENTS), "x-line-signature": signature },
      signal: AbortSignal.timeout(timeoutMs),
    }, response => {
      const status = response.statusCode ?? 0;
      response.destroy(); // Do not download arbitrary error or login pages.
      resolve(status);
    });
    req.on("error", reject);
    req.end(EMPTY_EVENTS);
  });
}

function category(status: number): DiagnosticCategory {
  if (status >= 300 && status < 400) return "redirect";
  if (status === 401) return "unauthorized";
  if (status === 503) return "unavailable";
  return "unexpected-status";
}

export async function diagnoseDraftWebhook(options: DiagnosticOptions): Promise<DiagnosticReport> {
  const report: DiagnosticReport = { category: "configuration", phase: "configuration", signedStatus: null, invalidSignatureStatus: null };
  let url: URL;
  const timeout = options.timeoutMs ?? 5000;
  try {
    if (!Number.isInteger(timeout) || timeout < 1 || timeout > 15000) return report;
    url = target(options);
  } catch { return report; }
  report.phase = "signed";
  try {
    const signature = createHmac("sha256", options.secret!).update(EMPTY_EVENTS).digest("base64");
    report.signedStatus = await post(url, signature, timeout);
    if (report.signedStatus !== 200) {
      report.category = category(report.signedStatus);
      return report;
    }
    report.phase = "invalid-signature";
    report.invalidSignatureStatus = await post(url, "invalid", timeout);
    report.category = report.invalidSignatureStatus === 401 ? "ok" :
      report.invalidSignatureStatus >= 200 && report.invalidSignatureStatus < 300 ? "unsafe-acceptance" :
        category(report.invalidSignatureStatus);
  } catch { report.category = "network"; }
  return report;
}

const guidance: Record<DiagnosticCategory, string> = {
  ok: "署名付き空イベント200・不正署名401。投稿受信・役割識別・返信案生成は別途確認が必要です。",
  configuration: "診断設定を確認してください。専用パス・秘密値・接続先制限が必須です。外部診断は既存の専用Previewだけを明示指定できます。",
  network: "接続・TLS・時間制限を確認してください。詳細エラーは秘密情報保護のため表示しません。",
  redirect: "3xx転送を検出したため追跡を停止しました。前段のログイン保護や共有リンクを確認してください。署名検証の変更では解決しない場合があります。",
  unauthorized: "401です。署名の不一致と前段のアクセス保護はHTTPコードだけでは区別できません。対象環境の設定と到達ログを照合してください。",
  unavailable: "503です。受信フラグ・専用スコープ・専用シークレットと前段の稼働状態を確認してください。空イベントの検証にはRedis接続は不要です。",
  "unexpected-status": "想定外のHTTPステータスです。専用パスと対象環境を確認してください。",
  "unsafe-acceptance": "不正署名にも成功を返しました。受信口または前段の応答を調べ、実投稿の試験を停止してください。",
};

export function formatDiagnostic(report: DiagnosticReport): string {
  return [
    `Webhook診断: ${report.category}`,
    `署名付き空イベント: ${report.signedStatus ?? "未確認"}`,
    `不正署名: ${report.invalidSignatureStatus ?? "未確認"}`,
    guidance[report.category],
  ].join("\n");
}
