import assert from "node:assert/strict";
import test from "node:test";

import { parsePayload, payloadFromEvent } from "./atrium-provision-s3.mjs";

const sha = "a".repeat(40);
const payload = {
  schemaVersion: 1,
  requestId: "123e4567-e89b-42d3-a456-426614174000",
  repositoryId: 1,
  productSlug: "devex",
  blueprint: { name: "s3-bucket", version: "1.0.0" },
  instanceName: "proof",
  requestedBy: "person@open.gov.sg",
  baseSha: sha,
  changes: [
    { path: "src/idp/proof.ts", beforeBlobSha: null, contentBase64: Buffer.from("export {};\n").toString("base64") },
    { path: "stacks/Pulumi.dev.yaml", beforeBlobSha: sha, contentBase64: Buffer.from("config: {}\n").toString("base64") },
  ],
};

test("accepts only the S3 walking-skeleton boundary", () => {
  assert.equal(parsePayload(JSON.stringify(payload)).changes[0].content, "export {};\n");
  assert.throws(
    () => parsePayload(JSON.stringify({ ...payload, changes: [{ ...payload.changes[0], path: "package.json" }] })),
    /invalid_path/,
  );
  assert.throws(
    () => parsePayload(JSON.stringify({ ...payload, changes: [{ ...payload.changes[0], contentBase64: "/w==" }] })),
    /invalid_utf8/,
  );
});

test("reads the payload only from the inherited dispatch event", () => {
  const raw = JSON.stringify(payload);
  assert.equal(payloadFromEvent(JSON.stringify({ inputs: { payload: raw } })), raw);
  assert.equal(payloadFromEvent(JSON.stringify({ inputs: {} })), "");
  assert.equal(payloadFromEvent("not json"), "");
});
