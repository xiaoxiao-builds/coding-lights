import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// Matches `crates/core/src/hosts.rs::is_valid_antigravity_process_task_id`.
const ANTIGRAVITY_APP_TASK_ID =
  /^antigravity-app-process-[1-9][0-9]*-[A-Za-z]{3} [A-Za-z]{3} [1-9][0-9]? [0-9]{2}:[0-9]{2}:[0-9]{2} [0-9]{4}$/u;

const root = fileURLToPath(new URL("../", import.meta.url));
const identityFixture = JSON.parse(fs.readFileSync(path.join(root, "tests/fixtures/identity-compat.json"), "utf8"));
const oracleFixture = JSON.parse(fs.readFileSync(path.join(root, "tests/fixtures/protocol-oracle.json"), "utf8"));

test("identity compatibility fixture vectors match canonical hash and format rules", () => {
  assert.equal(identityFixture.schema_version, 1);
  for (const row of identityFixture.claude_process_ids) {
    const token = createHash("sha256").update(`claude-process-start-v1:${row.started_at_ms}`, "ascii").digest("hex").slice(0, 32);
    assert.equal(`claude-${row.family}-process-${row.pid}-${token}`, row.task_id);
  }
  for (const row of identityFixture.codex_started_at_floor) {
    assert.equal(Math.floor(row.raw_ms / 1000) * 1000, row.floored_ms);
  }
  for (const row of identityFixture.antigravity_process_task_ids) {
    assert.equal(ANTIGRAVITY_APP_TASK_ID.test(row.task_id), row.valid);
  }
  for (const row of identityFixture.connector_hashes) {
    const taskId = createHash("sha256").update(JSON.stringify([row.id, row.project_id, row.session])).digest("hex");
    const completionId = createHash("sha256").update(JSON.stringify([taskId, row.completion])).digest("hex");
    assert.equal(taskId, row.task_id);
    assert.equal(completionId, row.completion_id);
  }
  const grok = identityFixture.helper_http_compat.grok_build_handshake;
  assert.equal(grok.method, "HEAD");
  assert.equal(grok.path, "/projects");
  assert.equal(grok.receipt_deadline_ms, 100);
  assert.equal(grok.transport_ttl_ms, 90000);
  assert.equal(grok.forbids_transfer_encoding, true);
  assert.equal(grok.requires_keep_alive, true);
});

test("frozen synthetic protocol oracle corpus remains intact for Rust per-commit verification", () => {
  assert.equal(oracleFixture.schema_version, 1);
  assert.ok(Array.isArray(oracleFixture.ingress_cases) && oracleFixture.ingress_cases.length > 0);
  assert.ok(Array.isArray(oracleFixture.traces) && oracleFixture.traces.length > 0);
  for (const trace of oracleFixture.traces) {
    assert.equal(trace.steps.length, trace.commits.length, `step/commit mismatch in ${trace.name}`);
  }
  let totalPermutations = 0;
  for (const suite of oracleFixture.permutation_suites) {
    assert.equal(suite.permutations.length, suite.permutation_count);
    totalPermutations += suite.permutations.length;
  }
  assert.equal(totalPermutations, 158);
});
