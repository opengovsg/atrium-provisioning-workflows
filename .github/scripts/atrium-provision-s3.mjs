import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const EXPECTED_ACTOR = "atrium-idp[bot]";
const RESULT_PATH = "atrium-provision-result.json";
const BRANCH_PREFIX = "atrium/provision/";

class ProvisionError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

const fail = (code) => {
  throw new ProvisionError(code);
};

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const exactKeys = (value, keys) =>
  isObject(value) &&
  Object.keys(value).length === keys.length &&
  Object.keys(value).every((key) => keys.includes(key));

function decodeUtf8Base64(value) {
  if (typeof value !== "string" || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    fail("invalid_payload");
  }
  const bytes = Buffer.from(value, "base64");
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    fail("invalid_utf8");
  }
}

export function parsePayload(raw) {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 65_535) fail("invalid_payload");
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    fail("invalid_payload");
  }
  const keys = [
    "schemaVersion",
    "requestId",
    "repositoryId",
    "productSlug",
    "blueprint",
    "instanceName",
    "requestedBy",
    "baseSha",
    "changes",
  ];
  if (!exactKeys(payload, keys)) fail("invalid_payload");
  if (
    payload.schemaVersion !== 1 ||
    typeof payload.requestId !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(payload.requestId) ||
    !Number.isSafeInteger(payload.repositoryId) ||
    payload.repositoryId <= 0 ||
    typeof payload.productSlug !== "string" ||
    !/^[a-z0-9][a-z0-9-]{0,62}$/.test(payload.productSlug) ||
    !exactKeys(payload.blueprint, ["name", "version"]) ||
    payload.blueprint.name !== "s3-bucket" ||
    typeof payload.blueprint.version !== "string" ||
    payload.blueprint.version.length === 0 ||
    payload.blueprint.version.length > 64 ||
    typeof payload.instanceName !== "string" ||
    !/^[a-z][a-z0-9-]{0,62}$/.test(payload.instanceName) ||
    typeof payload.requestedBy !== "string" ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(payload.requestedBy) ||
    typeof payload.baseSha !== "string" ||
    !/^[0-9a-f]{40}$/.test(payload.baseSha) ||
    !Array.isArray(payload.changes) ||
    payload.changes.length === 0 ||
    payload.changes.length > 16
  ) {
    fail("invalid_payload");
  }

  const modulePath = `src/idp/${payload.instanceName}.ts`;
  const seen = new Set();
  let hasModule = false;
  payload.changes = payload.changes.map((change) => {
    if (!exactKeys(change, ["path", "beforeBlobSha", "contentBase64"]) || typeof change.path !== "string") {
      fail("invalid_payload");
    }
    const normalized = path.posix.normalize(change.path);
    if (
      change.path !== normalized ||
      path.posix.isAbsolute(change.path) ||
      change.path.split("/").includes("..") ||
      seen.has(change.path)
    ) {
      fail("invalid_path");
    }
    seen.add(change.path);
    const isModule = change.path === modulePath;
    const isFixed = change.path === "src/idp/index.ts" || change.path === "src/index.ts";
    const isStack = /^stacks\/Pulumi\.[A-Za-z0-9][A-Za-z0-9-]*\.ya?ml$/.test(change.path);
    if (!isModule && !isFixed && !isStack) fail("invalid_path");
    if (isModule) {
      if (hasModule || change.beforeBlobSha !== null) fail("invalid_payload");
      hasModule = true;
    } else if (typeof change.beforeBlobSha !== "string" || !/^[0-9a-f]{40}$/.test(change.beforeBlobSha)) {
      fail("invalid_payload");
    }
    return { ...change, content: decodeUtf8Base64(change.contentBase64) };
  });
  if (!hasModule) fail("invalid_payload");
  return payload;
}

export function payloadFromEvent(raw) {
  try {
    const event = JSON.parse(raw);
    return typeof event?.inputs?.payload === "string" ? event.inputs.payload : "";
  } catch {
    return "";
  }
}

function git(args, { allowFailure = false, cwd = process.cwd() } = {}) {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http.extraHeader",
      GIT_CONFIG_VALUE_0: `AUTHORIZATION: bearer ${process.env.GITHUB_TOKEN ?? ""}`,
    },
  });
  if (result.status !== 0 && !allowFailure) fail("git_failed");
  return result;
}

async function api(route, options = {}) {
  const response = await fetch(`https://api.github.com${route}`, {
    ...options,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
      "X-GitHub-Api-Version": "2026-03-10",
      ...(options.body ? { "Content-Type": "application/json" } : {}),
    },
  });
  if (!response.ok) {
    if (options.allowStatuses?.includes(response.status)) return { status: response.status, data: null };
    fail("github_api_failed");
  }
  return { status: response.status, data: response.status === 204 ? null : await response.json() };
}

function assertNoSymlink(baseSha, filePath, cwd) {
  const parts = filePath.split("/");
  for (let index = 1; index <= parts.length; index += 1) {
    const candidate = parts.slice(0, index).join("/");
    const tree = git(["ls-tree", baseSha, "--", candidate], { cwd }).stdout;
    if (tree.startsWith("120000 ")) fail("symlink_path");
  }
}

async function findPullRequest(owner, repo, branch) {
  const query = new URLSearchParams({ state: "open", head: `${owner}:${branch}` });
  const { data } = await api(`/repos/${owner}/${repo}/pulls?${query}`);
  return data[0] ?? null;
}

async function ensurePullRequest({ owner, repo, branch, baseBranch, payload, commitSha }) {
  const existing = await findPullRequest(owner, repo, branch);
  if (existing) return { outcome: "pr_reused", pull: existing, commitSha };
  const body = [
    "Provisioned by Atrium.",
    "",
    `Requested by: ${payload.requestedBy}`,
    "",
    `<!-- atrium-request-id: ${payload.requestId} -->`,
  ].join("\n");
  const created = await api(`/repos/${owner}/${repo}/pulls`, {
    method: "POST",
    body: JSON.stringify({
      title: `feat: provision ${payload.instanceName} S3 bucket`,
      head: branch,
      base: baseBranch,
      body,
    }),
    allowStatuses: [422],
  });
  if (created.status === 422) {
    const raced = await findPullRequest(owner, repo, branch);
    if (!raced) fail("pull_request_failed");
    return { outcome: "pr_reused", pull: raced, commitSha };
  }
  return { outcome: "pr_created", pull: created.data, commitSha };
}

async function provision(raw) {
  if (process.env.GITHUB_ACTOR !== EXPECTED_ACTOR) fail("invalid_actor");
  if (!process.env.GITHUB_TOKEN || !process.env.GITHUB_REPOSITORY || !process.env.GITHUB_RUN_ID) fail("invalid_context");
  const payload = parsePayload(raw);
  const [owner, repo] = process.env.GITHUB_REPOSITORY.split("/");
  const { data: repository } = await api(`/repos/${owner}/${repo}`);
  if (repository.id !== payload.repositoryId) fail("repository_mismatch");

  const { data: properties } = await api(`/repos/${owner}/${repo}/properties/values`);
  const product = properties.find((property) => property.property_name === "product")?.value;
  if (typeof product !== "string" || product !== payload.productSlug) fail("product_mismatch");

  const baseBranch = repository.default_branch;
  const { data: currentRef } = await api(`/repos/${owner}/${repo}/git/ref/heads/${encodeURIComponent(baseBranch)}`);
  if (currentRef.object.sha !== payload.baseSha) fail("stale_base");

  const target = path.join(process.cwd(), ".atrium-target");
  await rm(target, { recursive: true, force: true });
  await mkdir(target, { recursive: true });
  git(["init", "--quiet"], { cwd: target });
  git(["remote", "add", "origin", `https://github.com/${owner}/${repo}.git`], { cwd: target });
  git(["fetch", "--quiet", "--depth=1", "origin", payload.baseSha], { cwd: target });

  for (const change of payload.changes) {
    assertNoSymlink(payload.baseSha, change.path, target);
    const exists = git(["cat-file", "-e", `${payload.baseSha}:${change.path}`], {
      allowFailure: true,
      cwd: target,
    }).status === 0;
    if (change.beforeBlobSha === null) {
      if (exists) fail("instance_conflict");
    } else {
      if (!exists) fail("blob_mismatch");
      const actual = git(["rev-parse", `${payload.baseSha}:${change.path}`], { cwd: target }).stdout.trim();
      if (actual !== change.beforeBlobSha) fail("blob_mismatch");
    }
  }

  const branch = `${BRANCH_PREFIX}${payload.instanceName}`;
  const branchRef = await api(`/repos/${owner}/${repo}/git/ref/heads/${encodeURIComponent(branch)}`, {
    allowStatuses: [404],
  });
  if (branchRef.status !== 404) {
    const { data: branchCommit } = await api(`/repos/${owner}/${repo}/git/commits/${branchRef.data.object.sha}`);
    if (!branchCommit.message.includes(`atrium-request-id: ${payload.requestId}`)) fail("instance_conflict");
    return ensurePullRequest({
      owner,
      repo,
      branch,
      baseBranch,
      payload,
      commitSha: branchRef.data.object.sha,
    });
  }

  git(["checkout", "--quiet", "--detach", payload.baseSha], { cwd: target });
  git(["switch", "--quiet", "-c", branch], { cwd: target });
  for (const change of payload.changes) {
    const destination = path.join(target, ...change.path.split("/"));
    await mkdir(path.dirname(destination), { recursive: true });
    await writeFile(destination, change.content, "utf8");
  }
  git(["add", "--", ...payload.changes.map((change) => change.path)], { cwd: target });
  git(["-c", "user.name=atrium-provisioner[bot]", "-c", "user.email=atrium-provisioner[bot]@users.noreply.github.com", "commit", "--quiet", "-m", `feat: provision ${payload.instanceName}\n\natrium-request-id: ${payload.requestId}`], { cwd: target });
  const commitSha = git(["rev-parse", "HEAD"], { cwd: target }).stdout.trim();
  const pushed = git(["push", "--quiet", "origin", `HEAD:refs/heads/${branch}`], {
    allowFailure: true,
    cwd: target,
  });
  if (pushed.status !== 0) {
    const racedRef = await api(`/repos/${owner}/${repo}/git/ref/heads/${encodeURIComponent(branch)}`, {
      allowStatuses: [404],
    });
    if (racedRef.status === 404) fail("push_failed");
    const { data: racedCommit } = await api(`/repos/${owner}/${repo}/git/commits/${racedRef.data.object.sha}`);
    if (!racedCommit.message.includes(`atrium-request-id: ${payload.requestId}`)) fail("instance_conflict");
    return ensurePullRequest({
      owner,
      repo,
      branch,
      baseBranch,
      payload,
      commitSha: racedRef.data.object.sha,
    });
  }
  return ensurePullRequest({ owner, repo, branch, baseBranch, payload, commitSha });
}

async function main() {
  const raw = payloadFromEvent(
    await readFile(process.env.GITHUB_EVENT_PATH ?? "", "utf8").catch(() => ""),
  );
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = null;
  }
  const baseResult = {
    schemaVersion: 1,
    requestId: typeof parsed?.requestId === "string" ? parsed.requestId : null,
    repositoryId: Number.isSafeInteger(parsed?.repositoryId) ? parsed.repositoryId : null,
    workflowRunId: process.env.GITHUB_RUN_ID ?? null,
    payloadSha256: createHash("sha256").update(raw).digest("hex"),
  };
  let result;
  try {
    const success = await provision(raw);
    result = {
      ...baseResult,
      outcome: success.outcome,
      branch: `${BRANCH_PREFIX}${parsed.instanceName}`,
      commitSha: success.commitSha,
      pullRequest: { number: success.pull.number, url: success.pull.html_url },
    };
  } catch (error) {
    const errorCode = error instanceof ProvisionError ? error.code : "internal_error";
    result = { ...baseResult, outcome: "failed", errorCode };
    process.exitCode = 1;
    console.error(`Atrium provisioning failed: ${errorCode}`);
  }
  await writeFile(RESULT_PATH, `${JSON.stringify(result, null, 2)}\n`, "utf8");
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) await main();
