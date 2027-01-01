// Public fixtures, exported decision records, and source files must pass hygiene checks.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

function filesUnder(directory) {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const name = path.join(directory, entry.name);
    return entry.isDirectory() ? filesUnder(name) : entry.isFile() ? [name] : [];
  });
}

const evidencePaths = [
  ...filesUnder("adapters"),
  ...filesUnder("test/fixtures"),
  ...filesUnder("docs/decisions").filter((name) => /\.(?:answers|export)\.json$/.test(name)),
];
const cli = path.resolve(process.env.UTP_BUILD_DIR || "dist", "src", "cli", "main.js");
const evidence = spawnSync(process.execPath, [cli, "leak-check", "--generic", ...evidencePaths], { stdio: "inherit" });
if ((evidence.status ?? 1) !== 0) process.exit(evidence.status ?? 1);

const SOURCE_PATTERNS = [
  { kind: "user home path", pattern: /(?:[A-Za-z]:[\\/]+Users[\\/]+|\/Users\/|\/home\/)(?!example\b|alice\b|bob\b|user\b)[A-Za-z0-9._-]+/gi },
  { kind: "private network IP", pattern: /(?<![\w.])(?:10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])(?:\.\d{1,3}){2})(?![\w.])/g },
  { kind: "live credential", pattern: /\b(?:gh[pousr]_|github_pat_|sk-proj-|xox[baprs]-|AKIA)[A-Za-z0-9_-]{12,}\b/g },
  { kind: "private key", pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/g },
  { kind: "non-example email", pattern: /\b(?!git@github\.com\b|reader@github\.com\b)[\w.+-]+@(?!example\.(?:com|org|net|test|invalid)\b|[a-z0-9.-]+\.example\.(?:com|org|net|test|invalid)\b)[\w.-]+\.[a-z]{2,}\b/gi },
];

const denyFile = process.env.UTP_DENY_LIST_FILE
  || (process.argv.includes("--with-deny-list") ? path.join(process.env.UTP_HOME || path.join(os.homedir(), ".utp"), "deny-list.json") : "");
let denyEntries = [];
if (denyFile && existsSync(denyFile)) {
  const parsed = JSON.parse(readFileSync(denyFile, "utf8").replace(/^\uFEFF/, ""));
  if (Array.isArray(parsed)) denyEntries = parsed.filter((x) => typeof x === "string" && x.trim());
}

const sourcePaths = [
  ...filesUnder("src"),
  ...filesUnder("scripts"),
  ...filesUnder("test").filter((name) => !name.includes(`${path.sep}fixtures${path.sep}`) && !name.endsWith(".pyc")),
  ...evidencePaths,
];

const sourceFindings = [];
for (const file of sourcePaths) {
  if (path.resolve(file) === path.resolve("scripts/check-public-evidence.mjs")) continue;
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    continue;
  }
  const hits = new Set();
  for (const { kind, pattern } of SOURCE_PATTERNS) {
    pattern.lastIndex = 0;
    if (pattern.test(text)) hits.add(kind);
  }
  for (const entry of denyEntries) {
    if (text.toLowerCase().includes(entry.toLowerCase())) hits.add("private deny-list entry");
  }
  if (hits.size) sourceFindings.push(`${file}: ${[...hits].join(", ")}`);
}

if (sourceFindings.length) {
  console.error(sourceFindings.join("\n"));
  process.exit(20);
}
console.log(`Public evidence and source hygiene checks passed (${sourcePaths.length} files).`);
