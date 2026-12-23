// Release gate: run before every push and in CI (imported by logic.test.mjs,
// which CI already runs, so the gate works even before build.yml is updated).
// Hard-fails the build on: version drift across 5 files, non-ASCII installer
// name without a workflow rename step, missing update/migration safeguards.
// Usage: node tests/release-gate.mjs [--online]
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { compareVersion } from "../src/logic.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = p => fs.readFileSync(path.join(root, p), "utf8");
let n = 0; const fails = [];
const check = (name, cond, detail = "") => {
  if (cond) { n++; console.log("PASS gate:", name); }
  else { fails.push(name + (detail ? " — " + detail : "")); console.log("FAIL gate:", name, detail); }
};

// ---- 1. Version in 5 places must be identical (0.4.0 lockfile incident) ----
const pkg = JSON.parse(read("package.json"));
const tauri = JSON.parse(read("src-tauri/tauri.conf.json"));
const cargoToml = read("src-tauri/Cargo.toml");
const cargoLock = read("src-tauri/Cargo.lock");
const indexHtml = read("src/index.html");
const versions = {
  "package.json": pkg.version,
  "tauri.conf.json": tauri.version,
  "Cargo.toml": (cargoToml.match(/^version\s*=\s*"([^"]+)"/m) || [])[1],
  // \r?\n: Windows checkout (autocrlf) gives Cargo.lock CRLF endings (build #11).
  "Cargo.lock root": (cargoLock.match(/name = "unified-ai-control"\r?\nversion = "([^"]+)"/) || [])[1],
  "index.html APP_VERSION": (indexHtml.match(/APP_VERSION\s*=\s*"([^"]+)"/) || [])[1],
};
const uniq = [...new Set(Object.values(versions))];
check("version identical in 5 files", uniq.length === 1 && /^\d+\.\d+\.\d+$/.test(uniq[0] || ""),
  JSON.stringify(versions));
const VERSION = uniq[0];

// ---- 2. Installer filename must be pure ASCII (GitHub strips non-ASCII
// from release asset names; latest.json then 404s — 0.4.0 update incident).
// productName is Chinese, so the workflow MUST rename the installer to an
// ASCII name before hashing/uploading, and latest.json must use that name.
const installerName = `${tauri.productName}_${VERSION}_x64-setup.exe`;
const asciiName = /^[\x20-\x7e]+$/.test(installerName);
let workflow = "";
try { workflow = read(".github/workflows/build.yml"); } catch {}
const workflowRenames = /ShanshuiDispatch_\$ver|ShanshuiDispatch_.*x64-setup/.test(workflow)
  && /Rename-Item|Move-Item/.test(workflow);
check("installer asset name pure ASCII (or workflow renames to ASCII)",
  asciiName || workflowRenames,
  `installer=${installerName} workflowRenames=${workflowRenames}; paste the new build.yml`);
check("workflow runs release gate", /release-gate\.mjs|logic\.test\.mjs/.test(workflow));
check("workflow verifies published update feed",
  /Verify published update feed/.test(workflow) || workflowRenames === false,
  "post-publish latest.json/asset/sha check missing");

// ---- 3. Update chain safeguards in code ----
const mainRs = read("src-tauri/src/main.rs");
check("update manifest URL pinned to own repo",
  mainRs.includes("chencong0915-ops/unified-ai-control/releases/latest/download/latest.json"));
check("install_update rejects non-repo URLs",
  mainRs.includes("releases/download/") && mainRs.includes("update url not trusted"));
check("install_update sanitized-name fallback present",
  mainRs.includes("percent_decode") && mainRs.includes("is_ascii_alphanumeric"));
check("install_update verifies sha256 before launch",
  mainRs.includes("sha256 mismatch, update aborted"));
check("compareVersion orders releases",
  compareVersion("0.4.0", "0.4.1") < 0 && compareVersion("0.4.10", "0.4.9") > 0
  && compareVersion("0.4.3", "0.4.3") === 0 && compareVersion("1.0.0", "0.9.9") > 0);
// Sanitized fallback algorithm mirrors main.rs; prove it on the real incident name.
const sanitize = name => [...decodeURIComponent(name)]
  .filter(c => /[A-Za-z0-9._-]/.test(c)).join("");
check("sanitize(Chinese installer) == GitHub asset name",
  sanitize("%E5%B1%B1%E6%B0%B4%E7%9B%B8%E9%80%A2%E8%B0%83%E5%BA%A6%E5%8F%B0_0.4.1_x64-setup.exe")
    === "_0.4.1_x64-setup.exe");

// ---- 4. Data migration safeguards (login-loss incident) ----
check("data home fixed outside install dir",
  mainRs.includes(String.raw`E:\muse\shanshui-dispatch`) && mainRs.includes("ShanshuiDispatch"));
for (const [name, needle] of [
  ["migration scans LOCALAPPDATA siblings", "LOCALAPPDATA"],
  ["migration scans E:\\muse siblings", String.raw`E:\muse`],
  ["migration copies profiles wholesale", 'copy_tree(&src.join("profiles")'],
  ["migration copies state+vault", '"state.json", "vault.json"'],
  ["migration backs up fresh home first", "backup-pre-migrate"],
  ["migration one-time marker", ".migrated-v2"],
  ["migration never deletes source", "Never deletes the"],
]) check(name, mainRs.includes(needle));

// Migration decision simulation (mirrors migrate_legacy richer/else branches).
function migrateDecision(home, src) {
  if (!src || (src.profilesBytes === 0 && src.accounts === 0)) return "none";
  const richer = src.profilesBytes > home.profilesBytes
    && (src.accounts >= home.accounts || !home.hasState);
  return richer ? "wholesale+backup" : "fill-missing-only";
}
check("migration sim: fresh empty home + rich legacy -> wholesale+backup",
  migrateDecision({ profilesBytes: 0, accounts: 0, hasState: true },
                  { profilesBytes: 5000, accounts: 6 }) === "wholesale+backup");
check("migration sim: rich home + poorer legacy -> fill missing only",
  migrateDecision({ profilesBytes: 9000, accounts: 6, hasState: true },
                  { profilesBytes: 5000, accounts: 6 }) === "fill-missing-only");
check("migration sim: empty legacy -> none",
  migrateDecision({ profilesBytes: 0, accounts: 0, hasState: false },
                  { profilesBytes: 0, accounts: 0 }) === "none");
check("migration sim: no legacy -> none",
  migrateDecision({ profilesBytes: 10, accounts: 1, hasState: true }, null) === "none");

// ---- 5. Optional live update-chain check (--online) ----
if (process.argv.includes("--online")) {
  const { createHash } = await import("node:crypto");
  const manUrl = "https://github.com/chencong0915-ops/unified-ai-control/releases/latest/download/latest.json";
  const man = await (await fetch(manUrl, { headers: { "User-Agent": "ShanshuiDispatch" } })).json();
  check("online latest.json readable + complete",
    !!man.version && !!man.url && /^[0-9a-f]{64}$/.test(man.sha256 || ""), JSON.stringify(man));
  let resp = await fetch(man.url, { headers: { "User-Agent": "ShanshuiDispatch" } });
  let used = "manifest-url";
  if (!resp.ok) {
    const dir = man.url.rsplit ? "" : man.url.slice(0, man.url.lastIndexOf("/"));
    const name = man.url.slice(man.url.lastIndexOf("/") + 1);
    resp = await fetch(`${dir}/${sanitize(name)}`, { headers: { "User-Agent": "ShanshuiDispatch" } });
    used = "sanitized-fallback";
  }
  check(`online asset downloadable (${used})`, resp.ok, `status=${resp.status}`);
  if (resp.ok) {
    const buf = Buffer.from(await resp.arrayBuffer());
    check("online asset sha256 matches latest.json",
      createHash("sha256").update(buf).digest("hex") === man.sha256, `bytes=${buf.length}`);
  }
  console.log(`online manifest version=${man.version} local=${VERSION}`);
}

if (fails.length) {
  console.error(`\nRELEASE GATE FAILED (${fails.length}):\n- ` + fails.join("\n- "));
  process.exit(1);
}
console.log(`RELEASE GATE PASS ${n} (version ${VERSION})`);
