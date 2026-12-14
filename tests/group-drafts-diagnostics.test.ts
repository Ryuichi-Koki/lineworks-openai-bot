import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import { diagnoseDraftWebhook, formatDiagnostic, type DiagnosticOptions } from "../lib/lineDrafts/diagnostics.ts";

const secret = randomBytes(32).toString("hex");
const empty = '{"events":[]}';
const validSignature = createHmac("sha256", secret).update(empty).digest("base64");
async function withServer(handler: (req: IncomingMessage, res: ServerResponse) => void, run: (url: string) => Promise<void>) {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  try { await run(`http://127.0.0.1:${address.port}/api/line/drafts/callback`); }
  finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
}

test("diagnostic sends only signed empty events, then checks signature rejection", async () => {
  const calls: string[] = [];
  await withServer((req, res) => {
    let body = "";
    req.on("data", chunk => { body += chunk; });
    req.on("end", () => {
      assert.equal(req.url, "/api/line/drafts/callback");
      assert.equal(req.method, "POST");
      assert.equal(body, empty);
      assert.equal(req.headers.authorization, undefined);
      assert.equal(req.headers.cookie, undefined);
      assert.equal(req.headers["content-type"], "application/json");
      const signature = String(req.headers["x-line-signature"]);
      calls.push(signature);
      res.writeHead(signature === validSignature ? 200 : 401).end();
    });
  }, async url => {
    assert.deepEqual(await diagnoseDraftWebhook({ url, secret }), {
      category: "ok", phase: "invalid-signature", signedStatus: 200, invalidSignatureStatus: 401,
    });
    assert.deepEqual(calls, [validSignature, "invalid"]);
  });
});

for (const status of [301, 302, 303, 307, 308, 401, 503, 404, 403, 500, 204]) {
  test(`diagnostic classifies HTTP ${status} and stops before the rejection probe`, async () => {
    let calls = 0;
    await withServer((_req, res) => {
      calls++;
      res.writeHead(status, { Location: "/private-login?token=FAKE_LOCATION_SECRET" }).end("FAKE_ERROR_BODY");
    }, async url => {
      const report = await diagnoseDraftWebhook({ url, secret });
      assert.equal(report.category, status >= 300 && status < 400 ? "redirect" :
        status === 401 ? "unauthorized" : status === 503 ? "unavailable" : "unexpected-status");
      assert.equal(report.phase, "signed");
      assert.equal(report.signedStatus, status);
      assert.equal(report.invalidSignatureStatus, null);
      assert.equal(calls, 1);
      const output = JSON.stringify(report) + formatDiagnostic(report);
      for (const hidden of [url, secret, validSignature, "FAKE_LOCATION_SECRET", "FAKE_ERROR_BODY"]) {
        assert.ok(!output.includes(hidden));
      }
    });
  });
}

test("redirect cannot forward signature to a different host or port", async () => {
  let forwarded = 0;
  await withServer((_req, res) => { forwarded++; res.writeHead(200).end(); }, async other => {
    await withServer((_req, res) => { res.writeHead(307, { Location: other }).end(); }, async url => {
      assert.equal((await diagnoseDraftWebhook({ url, secret })).category, "redirect");
      assert.equal(forwarded, 0);
    });
  });
});

for (const status of [200, 204, 307, 503]) {
  test(`diagnostic does not pass when an invalid signature returns ${status}`, async () => {
    await withServer((req, res) => {
      res.writeHead(req.headers["x-line-signature"] === validSignature ? 200 : status).end();
    }, async url => {
      const report = await diagnoseDraftWebhook({ url, secret });
      assert.equal(report.signedStatus, 200);
      assert.equal(report.invalidSignatureStatus, status);
      assert.equal(report.category, status < 300 ? "unsafe-acceptance" : status === 307 ? "redirect" : "unavailable");
      assert.equal(report.phase, "invalid-signature");
    });
  });
}

test("configuration refuses production, arbitrary remote destinations and decorated URLs before sending", async () => {
  let calls = 0;
  await withServer((_req, res) => { calls++; res.writeHead(200).end(); }, async url => {
    const base: DiagnosticOptions = { url, secret };
    const preview = "https://lineworks-openai-bot-mfrs-git-codex-ap-b82a74-ryuich-s-projects.vercel.app/api/line/drafts/callback";
    for (const options of [
      { ...base, url: undefined }, { ...base, secret: undefined },
      { ...base, url: url + "?token=FAKE_SECRET" }, { ...base, url: url + "#fragment" },
      { ...base, url: url.replace("127.0.0.1", "user:password@127.0.0.1") },
      { ...base, url: url.replace("127.0.0.1", "localhost") },
      { ...base, url: url.replace("/drafts/", "/") },
      { ...base, url: "https://bot.abtax.jp/api/line/drafts/callback", allowPreview: true },
      { ...base, url: "https://unapproved.invalid/api/line/drafts/callback", allowPreview: true },
      { ...base, url: preview },
      { ...base, url: preview.replace("https:", "http:"), allowPreview: true },
      { ...base, url: preview.replace(".app/", ".app:444/"), allowPreview: true },
      { ...base, timeoutMs: 0 }, { ...base, timeoutMs: 15001 }, { ...base, timeoutMs: NaN },
    ]) {
      assert.equal((await diagnoseDraftWebhook(options)).category, "configuration");
    }
    assert.equal(calls, 0);
  });
});

test("timeout ends the probe and hides transport error details", async () => {
  await withServer(() => {}, async url => {
    const report = await diagnoseDraftWebhook({ url, secret, timeoutMs: 100 });
    assert.equal(report.category, "network");
    assert.equal(report.signedStatus, null);
    assert.ok(!formatDiagnostic(report).includes(url));
  });
});

test("CLI exits zero only on both checks and never prints request or response details", async () => {
  const command = fileURLToPath(new URL("../scripts/diagnose-group-drafts-webhook.mjs", import.meta.url));
  await withServer((req, res) => {
    res.writeHead(req.headers["x-line-signature"] === validSignature ? 200 : 401).end("FAKE_BODY");
  }, async url => {
    const { stdout, stderr } = await promisify(execFile)(process.execPath, [command], {
      windowsHide: true, env: { ...process.env, LINE_DRAFT_DIAGNOSTIC_URL: url, LINE_DRAFT_CHANNEL_SECRET: secret, LINE_DRAFT_DIAGNOSTIC_ALLOW_PREVIEW: "false" },
    });
    assert.match(stdout, /Webhook診断: ok/);
    for (const hidden of [url, secret, validSignature, empty, "FAKE_BODY"]) assert.ok(!(stdout + stderr).includes(hidden));
  });
  await assert.rejects(promisify(execFile)(process.execPath, [command], {
    windowsHide: true, env: { ...process.env, LINE_DRAFT_DIAGNOSTIC_URL: "INVALID_PRIVATE_URL", LINE_DRAFT_CHANNEL_SECRET: secret },
  }), (error: unknown) => {
    const result = error as { code: number; stdout: string; stderr: string };
    assert.equal(result.code, 1);
    assert.match(result.stdout, /Webhook診断: configuration/);
    assert.equal(result.stderr, "");
    assert.ok(!(result.stdout + result.stderr).includes("INVALID_PRIVATE_URL"));
    return true;
  });
});
