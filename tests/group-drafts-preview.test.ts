import assert from "node:assert/strict";
import test from "node:test";
import { previewAvailable, runSyntheticPreview } from "../lib/lineDrafts/preview.ts";

test("synthetic preview is limited to Vercel preview deployments", () => {
  assert.equal(previewAvailable("preview"),true);
  assert.equal(previewAvailable("production"),false);
  assert.equal(previewAvailable("development"),false);
});
test("browser preview scenarios use only fake data and never call external services",async()=>{
  const original=globalThis.fetch;
  globalThis.fetch=async()=>{throw new Error("External network is forbidden in synthetic preview");};
  try {
    const report=await runSyntheticPreview();
    assert.equal(report.mode,"synthetic-mock-preview");assert.equal(report.externalCalls,0);
    assert.equal(report.previews.length,3);assert.ok(report.checks.length>=15);
    assert.ok(report.checks.every(c=>c.passed));
    assert.ok(report.previews.every(p=>p.elapsedSeconds>=2.5));
  }finally{globalThis.fetch=original;}
});
