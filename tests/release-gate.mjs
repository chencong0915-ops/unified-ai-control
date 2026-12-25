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

// ---- 4. Data migration safeguards (login-loss incidents) ----
check("data home fixed outside install dir",
  mainRs.includes(String.raw`E:\muse\shanshui-dispatch`) && mainRs.includes("ShanshuiDispatch"));
for (const [name, needle] of [
  ["migration scans LOCALAPPDATA siblings", "LOCALAPPDATA"],
  ["migration scans E:\\muse siblings", String.raw`E:\muse`],
  ["migration scans ALL legacy homes (not one richest)", "legacy_candidates"],
  ["migration backfills per account every startup", ".migrated-v3"],
  ["migration has no one-time early-return marker",
    "if marker.exists() { return; }"],
  ["migration remaps slug-id drift by account name", "slug-id drift"],
  ["migration backs up skeleton before replacing", "backup-pre-migrate"],
  ["migration never deletes source", "Never deletes the"],
]) check(name, name.includes("no one-time")
    ? !mainRs.includes(needle) : mainRs.includes(needle));

// Incremental backfill decision simulation (mirrors profile_needs_fill):
// copy legacy profile only when current is missing or an empty skeleton;
// never overwrite a profile that already holds a real login.
const MB = 1024 * 1024;
function needsFill(srcBytes, srcCookies, dstExists, dstBytes, dstCookies) {
  if (srcBytes === 0) return false;
  if (!dstExists) return true;
  if (srcCookies && !dstCookies) return true;
  return srcCookies && dstCookies && srcBytes > 5 * MB && srcBytes > dstBytes * 4;
}
check("backfill sim: missing dst -> copy",
  needsFill(40 * MB, true, false, 0, false) === true);
check("backfill sim: skeleton dst (no cookies) -> copy",
  needsFill(40 * MB, true, true, 1 * MB, false) === true);
check("backfill sim: clicked-login-page skeleton (cookies, tiny) -> copy",
  needsFill(40 * MB, true, true, 2 * MB, true) === true);
check("backfill sim: real login in dst -> never overwrite",
  needsFill(40 * MB, true, true, 30 * MB, true) === false);
check("backfill sim: re-logged dst comparable size -> keep",
  needsFill(40 * MB, true, true, 15 * MB, true) === false);
check("backfill sim: empty legacy -> none",
  needsFill(0, false, false, 0, false) === false);
check("backfill sim: legacy without cookies vs dst login -> keep",
  needsFill(40 * MB, false, true, 2 * MB, true) === false);
// Split-accounts scenario (connor v0.4.4): main in legacy A already home,
// sub-accounts only in legacy B; per-account scan of ALL homes recovers
// them, where the old one-richest-home pick dropped B entirely.
function backfillAll(home, legacies) {
  const out = { ...home };
  for (const legacy of legacies)
    for (const [id, prof] of Object.entries(legacy)) {
      const dst = out[id];
      if (needsFill(prof.bytes, prof.cookies, !!dst, dst?.bytes ?? 0, dst?.cookies ?? false))
        out[id] = prof;
    }
  return out;
}
const recovered = backfillAll(
  { main: { bytes: 30 * MB, cookies: true },
    hu: { bytes: 1 * MB, cookies: false },
    gao: { bytes: 2 * MB, cookies: true } },
  [{ main: { bytes: 32 * MB, cookies: true } },
   { hu: { bytes: 25 * MB, cookies: true },
     gao: { bytes: 28 * MB, cookies: true } }]);
check("backfill sim: split legacy homes recover sub-accounts, keep main",
  recovered.hu.bytes === 25 * MB && recovered.gao.bytes === 28 * MB
  && recovered.main.bytes === 30 * MB);

// ---- 6. Silent background quota grab (connor: foreground switching
// interrupts work). Grab must use the off-screen quota view + WebView2
// CapturePreview, and must never select/navigate the foreground account.
check("background quota view command present",
  mainRs.includes("open_quota_view") && mainRs.includes("capture_quota_view")
  && mainRs.includes("CapturePreview") && mainRs.includes("quota-"));
check("quota view parked off-screen, never focused",
  mainRs.includes("LogicalPosition::new(-10000.0, -10000.0), LogicalSize::new(1280.0, 900.0)"));
check("frontend grabs via background quota view",
  indexHtml.includes('invoke("open_quota_view"')
  && indexHtml.includes('invoke("capture_quota_view"'));
check("grab never switches foreground account",
  !indexHtml.includes("selectAccount(a.id, false)")
  && !indexHtml.includes("selectAccount(original")
  && !indexHtml.includes('invoke("navigate_account", { id: a.id, url: quotaUrl })'));
const cargoTomlText = read("src-tauri/Cargo.toml");
check("webview2-com/windows pinned to lockfile versions",
  cargoTomlText.includes('webview2-com = "=0.39.1"')
  && cargoTomlText.includes('version = "=0.62.2"')
  && cargoLock.includes('"webview2-com",') && cargoLock.includes('"windows",'));


// ---- 7. Anti-freeze (v0.4.4 freeze: sync commands on main thread ran
// curl/PowerShell with no deadline; window went "not responding").
for (const cmd of ["capture_region","fetch_api_quota","check_update","install_update","vault_set","vault_get","backup_archive","restore_archive"])
  check(`blocking command ${cmd} is async off main thread`,
    mainRs.includes(`async fn ${cmd}(`) && mainRs.includes(`${cmd}_impl`));
check("subprocess hard timeout kills hung child",
  mainRs.includes("run_out_t") && mainRs.includes("command timeout after") && mainRs.includes("child.kill()"));
check("no unbounded wait_with_output",
  !mainRs.includes(".wait_with_output("));
check("update download bounded under 300s",
  mainRs.includes('"--max-time", "280"'));
check("frontend update check has timeout + background download guard",
  indexHtml.includes("start_update_download") && indexHtml.includes("updatePhase")
  && indexHtml.includes("检查更新超时"));
check("auto update check every 30min not 6h",
  indexHtml.includes("30 * 60 * 1000") && !indexHtml.includes("6 * 60 * 60 * 1000"));


// ---- 8. Local Windows apps (v0.4.13: WorkBuddy/豆包 desktop) ----
// Commands must be async off main thread with hard timeouts (same
// anti-freeze rule), detection read-only, no embedding/injection.
const logicJs = read("src/logic.js");
for (const cmd of ["detect_local_apps","pick_local_app","open_local_app","local_app_status"])
  check(`local command ${cmd} is async off main thread`,
    mainRs.includes(`async fn ${cmd}(`) && mainRs.includes(`${cmd}_impl`)
    && new RegExp(cmd + "\\s*[,\\n\\r]").test(mainRs));
check("local detection scans start menu + uninstall registry read-only",
  mainRs.includes("Start Menu") && mainRs.includes("CurrentVersion\\Uninstall")
  && mainRs.includes("WScript.Shell"));
check("local open foregrounds running app, launches otherwise",
  mainRs.includes("AppActivate") && mainRs.includes("Start-Process")
  && mainRs.includes("launched-existing"));
check("local picker is native file dialog for exe/lnk",
  mainRs.includes("OpenFileDialog") && mainRs.includes("*.exe;*.lnk"));
check("local paths passed via env, not script string building",
  mainRs.includes("UAC_LOCAL_PATH") && mainRs.includes("UAC_LOCAL_KEYWORDS"));
check("no window embedding / injection for local apps",
  !mainRs.includes("SetParent(") && !indexHtml.includes("SetParent("));
check("frontend local kind + semi-auto wording present",
  indexHtml.includes("Windows 本地版") && indexHtml.includes("半自动")
  && indexHtml.includes('invoke("open_local_app"')
  && indexHtml.includes('invoke("detect_local_apps"')
  && indexHtml.includes('invoke("pick_local_app"'));
check("quota grab skips local accounts",
  indexHtml.includes("!isLocalAccount(a) && (a.url || a.apiKey)")
  && logicJs.includes('isLocalAccount(a)) return { level: "unknown"'));
check("local migration: workbuddy local, doubao switchable",
  logicJs.includes("LOCAL_PLATFORMS") && logicJs.includes("localAccountLabel")
  && indexHtml.includes("data-kind") && indexHtml.includes("data-localpath"));
check("single-instance limit stated in UI",
  indexHtml.includes("单实例单登录"));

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

// 9. Background auto-update + virtual-run hooks (v0.4.13 hard gate)
check("auto-update commands async + registered",
  ["update_status","start_update_download","cancel_update_download","install_downloaded_update"]
    .every(c => mainRs.includes("async fn "+c) && mainRs.includes(c+",")));
check("update download background thread w/ progress+cancel+sha",
  mainRs.includes("download_update_thread") && mainRs.includes("percent") &&
  mainRs.includes("cancel") && mainRs.includes("sha256_of") && mainRs.includes("旧版继续可用"));
check("install relaunches app, logs outcome, failure keeps old",
  mainRs.includes("UAC_UPDATE_LOG") && mainRs.includes("Start-Process $target") &&
  mainRs.includes("ALWAYS relaunches"));
check("frontend auto check+download, ready prompt, cancel",
  indexHtml.includes("start_update_download") && indexHtml.includes("cancel_update_download") &&
  indexHtml.includes("install_downloaded_update") && indexHtml.includes("updateButtonLabel"));
check("CI virtual hooks env-gated",
  mainRs.includes("UAC_SMOKE_FILE") && mainRs.includes("UAC_UPDATE_AUTO") &&
  mainRs.includes("UAC_UPDATE_MANIFEST"));
check("rust unit tests: fake local app + slow feed timeout",
  mainRs.includes("local_app_detect_open_status") && mainRs.includes("slow_manifest_times_out"));
const wf = read(".github/workflows/build.yml");
check("CI virtual script present (workflow order enforced in CI)",
  read("tests/ci-virtual.ps1").includes("VIRTUAL ALL PASS"));
check("latest.json size for progress (workflow or feed)",
  wf.includes("size = $exe.Length") || read("tests/ci-virtual.ps1").includes("size = $size"));


// 10. Identity alignment (v0.4.14: labels crossed vs actual login)
check("identity model + migration in logic",
  logicJs.includes("identityName") && logicJs.includes("identityStatus")
  && logicJs.includes("identityVerifiedAt") && logicJs.includes("swapAccountIdentity")
  && logicJs.includes("renameAccountIdentity"));
check("mismatch excluded from auto routing",
  logicJs.includes('identityStatusOf(a) !== "mismatch"'));
check("identity UI: badge, check bar, swap/rename, note separated",
  indexHtml.includes("idbadge") && indexHtml.includes("identityBar")
  && indexHtml.includes("打开核对") && indexHtml.includes("交换名字")
  && indexHtml.includes("改成实际账号名") && indexHtml.includes("备注:"));
check("dispatch preview warns unverified + mismatch paused",
  indexHtml.includes("身份未核对,左栏标签可能") && indexHtml.includes("已暂停自动派单"));
check("no OCR identity guessing (manual confirm only)",
  logicJs.includes("quota OCR text is NOT used to guess identity"));
check("ci-virtual asserts identity migration + dynamic next version",
  read("tests/ci-virtual.ps1").includes("identity migration")
  && read("tests/ci-virtual.ps1").includes("[int]$vp[2] + 1"));

// 11. Updater installs to CURRENT exe dir (v0.4.14 real-machine root
// cause: /S alone landed on C: default while E: exe relaunched old).
check("silent update uses /D=current dir, raw unquoted, verified mtime",
  mainRs.includes("spawn_silent_update") && mainRs.includes("'/S /D='")
  && mainRs.includes("UAC_INSTALL_DIR") && mainRs.includes("updated=")
  && !mainRs.includes("ArgumentList '/S'"));
check("both update paths share the fixed updater",
  (mainRs.match(/spawn_silent_update\(&/g) || []).length >= 2);
check("fallback relaunches new dir exe + result surfaced in UI",
  mainRs.includes("UAC_FALLBACK_DIR") && mainRs.includes("last_update_result")
  && indexHtml.includes('invoke("last_update_result")'));
check("manual installer prefers existing E: location (NSIS hook)",
  read("src-tauri/installer-hooks.nsh").includes("E:\\muse\\ShanshuiDispatch-windows")
  && read("src-tauri/tauri.conf.json").includes("installer-hooks.nsh"));
check("downloaded installer cleaned up, not left on C:",
  mainRs.includes("Remove-Item $env:UAC_SETUP")
  && !mainRs.includes('temp_dir().join("shanshui-dispatch-update.exe")'));
check("ci-virtual non-default-dir update case (E: shape)",
  read("tests/ci-virtual.ps1").includes("old-place")
  && read("tests/ci-virtual.ps1").includes("non-default dir exe overwritten"));

check("C: copy cleanup guarded, exact path, verified contents, logged",
  mainRs.includes("cleanup_c_copy") && mainRs.includes("cleanup C copy removed")
  && mainRs.includes('cdir.join("uninstall.exe")')
  && read("tests/ci-virtual.ps1").includes("C: old copy cleaned"));

check("pipeline + peer review + acceptance gate in UI/logic",
  logicJs.includes("pickReviewer") && logicJs.includes("canCloseTask")
  && indexHtml.includes("谁审:") && indexHtml.includes("待验收")
  && indexHtml.includes("缺验收标准不许派单") === false
  && logicJs.includes("缺验收标准不许派单"));

if (fails.length) {
  console.error(`\nRELEASE GATE FAILED (${fails.length}):\n- ` + fails.join("\n- "));
  process.exit(1);
}

console.log(`RELEASE GATE PASS ${n} (version ${VERSION})`);
