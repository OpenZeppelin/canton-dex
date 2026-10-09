import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

// Filter console output after shutdown while the private actor state still exists.
const secrets = new Set();
function collect(value, key = "") {
  if (
    typeof value === "string" &&
    /password|secret|private|token/i.test(key) &&
    value.length >= 8
  )
    secrets.add(value);
  else if (Array.isArray(value)) value.forEach((child) => collect(child, key));
  else if (value && typeof value === "object")
    Object.entries(value).forEach(([name, child]) => collect(child, name));
}
for (const [key, value] of Object.entries(process.env)) collect(value, key);
async function files(root) {
  const result = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) result.push(...(await files(path)));
    else if (entry.isFile()) result.push(path);
  }
  return result;
}
for (const path of await files("/state")) {
  const content = await readFile(path, "utf8");
  try {
    collect(JSON.parse(content));
  } catch {
    /* env files are scanned below */
  }
  for (const line of content.split("\n")) {
    const equals = line.indexOf("=");
    if (equals > 0) collect(line.slice(equals + 1), line.slice(0, equals));
  }
}
function redact(content) {
  for (const secret of [...secrets].sort(
    (left, right) => right.length - left.length,
  ))
    content = content.split(secret).join("[REDACTED]");
  return content
    .replace(
      /-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/g,
      "[REDACTED PRIVATE KEY]",
    )
    .replace(
      /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g,
      "[REDACTED TOKEN]",
    )
    .replace(
      /((?:access_token|refresh_token|id_token|client_secret|password|privateKey|private_key)\s*["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,}\]]+)/gi,
      "$1[REDACTED]",
    );
}
const logs = (await files("/logs"))
  .filter((path) => path.endsWith(".log"))
  .sort();
const isTestLog = (path) => /\/(test|verify)\.log$/.test(path);
const failed = process.env.INTEGRATION_EXIT_CODE !== "0";
if (failed) {
  for (const path of logs.filter(isTestLog))
    process.stdout.write(redact(await readFile(path, "utf8")));
  const grouped = process.env.GITHUB_ACTIONS === "true";
  console.log(
    grouped
      ? "::group::Infrastructure diagnostics"
      : "\nInfrastructure diagnostics",
  );
  for (const path of logs.filter((path) => !isTestLog(path))) {
    const content = redact(await readFile(path, "utf8"));
    process.stdout.write(
      `${path.slice(6)}:\n${content.split("\n").slice(-60).join("\n")}\n`,
    );
  }
  if (grouped) console.log("::endgroup::");
}
