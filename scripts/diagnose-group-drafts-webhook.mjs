import { diagnoseDraftWebhook, formatDiagnostic } from '../lib/lineDrafts/diagnostics.ts';

// Read only from the environment: no credentials in argv, dotenv files or output.
const report = await diagnoseDraftWebhook({
  url: process.env.LINE_DRAFT_DIAGNOSTIC_URL,
  secret: process.env.LINE_DRAFT_CHANNEL_SECRET,
  allowPreview: process.env.LINE_DRAFT_DIAGNOSTIC_ALLOW_PREVIEW === 'true',
});
console.log(formatDiagnostic(report));
process.exitCode = report.category === 'ok' ? 0 : 1;
