// Pure logic shared by UI and tests. No DOM, no Tauri.
export const PLATFORMS = [
  { id: "muse", name: "Muse", short: "M", color: "#1f6feb", url: "https://muse.ai/" },
  { id: "chatgpt", name: "ChatGPT", short: "G", color: "#10a37f", url: "https://chatgpt.com/" },
  { id: "doubao", name: "豆包", short: "豆", color: "#2b6cb0", url: "https://www.doubao.com/chat/", localAvailable: true },
  { id: "workbuddy", name: "WorkBuddy", short: "W", color: "#6b46c1", url: "", localAvailable: true },
  { id: "codex", name: "Codex", short: "</>", color: "#1a202c", url: "", localAvailable: true },
  { id: "antigravity", name: "反重力", short: "反", color: "#805ad5", url: "", localAvailable: true },
  { id: "libtv", name: "LibTV", short: "L", color: "#dd6b20", url: "https://www.liblib.tv/" },
  { id: "keling", name: "可灵", short: "灵", color: "#276749", url: "https://klingai.com/" },
  { id: "jimeng", name: "即梦", short: "梦", color: "#b83280", url: "https://jimeng.jianying.com/" },
  { id: "shumiao-api", name: "数苗API", short: "苗", color: "#2c5282", url: "https://agent.open-ai.cc/usage" },
];
export const CAPABILITIES = ["生视频", "生图", "审查", "代码", "写文", "主控"];
// ---- local Windows apps (v0.4.13) ----
// Some tools connor uses are Windows desktop apps, not web pages
// (WorkBuddy, 豆包 desktop). A local account is a launcher entry:
// click = start the app or bring its window to front; dispatch =
// copy the handoff, open the app, user pastes and confirms send.
// Semi-automatic by design: no window embedding, no injection,
// no cookie reading, no login-state moving. Native apps are usually
// single-instance/single-login, so one local entry per app; switching
// accounts inside the app is the app's own job.
export const LOCAL_PLATFORMS = ["workbuddy", "doubao", "codex", "antigravity"];
// Keywords for auto-detecting the installed app (Start-menu shortcuts,
// uninstall registry, common install folders). Matching only; the
// resolved exe path is whatever detection/picker found on that PC.
export const LOCAL_APP_HINTS = {
  workbuddy: ["workbuddy", "work buddy"],
  doubao: ["doubao", "豆包"],
  codex: ["codex"],
  antigravity: ["antigravity", "反重力"],
};
export function accountKind(a) {
  if (!a) return "web";
  if (a.kind === "local" || a.kind === "web") return a.kind;
  // Legacy state (pre-0.4.13) has no kind: known local platforms with
  // no web url were placeholders for desktop apps -> local. 豆包 legacy
  // accounts keep their web url and stay web until switched by hand.
  if (!a.url && LOCAL_PLATFORMS.includes(a.platform)) return "local";
  return "web";
}
export function isLocalAccount(a) { return accountKind(a) === "local"; }
export function isLocalAppPath(p) {
  return typeof p === "string" && /^[A-Za-z]:\\/.test(p.trim()) &&
    /\.(exe|lnk)$/i.test(p.trim());
}
// One-line label for local accounts. Quota is never grabbed for a
// desktop app, so it stays "未知" -- never a fake 0.
export function localAccountLabel(a, running) {
  const run = running === true ? "运行中" : running === false ? "未运行" : "运行状态未知";
  return "本地版 · 额度未知 · " + run;
}
// Preferred platform order per capability (commander routing).
export const ROUTE_PREF = {
  "生视频": ["muse", "libtv", "keling", "jimeng", "doubao"],
  "生图": ["muse", "chatgpt"],
  "审查": ["chatgpt", "muse"],
  "代码": ["codex", "antigravity"],
  "写文": ["workbuddy", "chatgpt", "muse"],
};
export function defaultAccounts() {
  return [
    { id: "muse-main", platform: "muse", name: "Muse主控", capability: "主控", status: "available", quota: null, quotaAt: "", pinned: true, url: "https://muse.ai/" },
    { id: "muse-hu-zhenghan", platform: "muse", name: "胡政翰", capability: "生视频", status: "available", quota: null, quotaAt: "", pinned: false, url: "https://muse.ai/" },
    { id: "muse-hu-yijun", platform: "muse", name: "胡怡君", capability: "生视频", status: "available", quota: null, quotaAt: "", pinned: false, url: "https://muse.ai/" },
    { id: "muse-gao-zhenghan", platform: "muse", name: "高政翰", capability: "生视频", status: "available", quota: null, quotaAt: "", pinned: false, url: "https://muse.ai/" },
    { id: "chatgpt-review-1", platform: "chatgpt", name: "ChatGPT", capability: "审查", status: "available", quota: null, quotaAt: "", pinned: false, url: "https://chatgpt.com/" },
    { id: "doubao-video-1", platform: "doubao", name: "豆包", capability: "生视频", status: "busy", quota: null, quotaAt: "", pinned: false, kind: "web", url: "https://www.doubao.com/chat/", localPath: "", localName: "" },
    { id: "workbuddy-1", platform: "workbuddy", name: "WorkBuddy", capability: "写文", status: "available", quota: null, quotaAt: "", pinned: false, kind: "local", url: "", localPath: "", localName: "" },
    { id: "codex-local", platform: "codex", name: "Codex", capability: "代码", status: "available", quota: null, quotaAt: "", pinned: false, kind: "local", url: "", localPath: "", localName: "" },
  ].map(a => ({ ...a, identityName: a.name, identityStatus: "unverified", identityVerifiedAt: "" }));
}
// Route: capability match, never the master account, skip offline/quota-empty,
// prefer platform order, then higher remaining quota. Busy accounts are last resort.
export function routeAccount(accounts, capability, tasks = []) {
  const pref = ROUTE_PREF[capability] || [];
  const usable = a => a.id !== "muse-main" && a.status !== "offline" &&
    identityStatusOf(a) !== "mismatch" &&
    a.status !== "quota_empty" &&
    (isLocalAccount(a) || (a.quota ?? 100) > 0 || (a.quotaValue ?? 0) > 0);
  let pool = accounts.filter(a => a.capability === capability && usable(a));
  // Fallback: image/writing/review go to whichever sub account is idle
  // (three Muse sub accounts are video-first, but cover other work when free).
  if (!pool.length && ["生图", "写文", "审查"].includes(capability))
    pool = accounts.filter(a => a.platform === "muse" && usable(a));
  if (!pool.length) return null;
  const running = id => (tasks || []).filter(t => t.accountId === id &&
    (t.status === "running" || t.status === "queued")).length;
  const score = a => {
    const pi = pref.indexOf(a.platform);
    // busy last; then fewest running tasks (round-robin across sub accounts);
    // then platform preference; then higher remaining quota.
    return (a.status === "busy" ? 10000 : 0) + (quotaLevel(a).level === "low" ? 500 : 0) + running(a.id) * 100 +
      (pi < 0 ? 50 : pi * 10) - (a.quota ?? 100) / 100;
  };
  return [...pool].sort((x, y) => score(x) - score(y))[0];
}
// Quota traffic light for the account list + low-quota warning.
// level: ok | low | empty | unknown ; stale = not grabbed in 2h.
export function quotaLevel(a, now = Date.now()) {
  if (isLocalAccount(a)) return { level: "unknown", stale: false, local: true };
  const stale = !a.quotaAt || (now - new Date(a.quotaAt).getTime() > 2 * 3600 * 1000);
  if (a.quotaValue === 0 && !a.quotaZeroConfirmed) return { level: "unknown", stale }; // legacy fake zero
  if (a.status === "quota_empty" || a.quotaValue === 0) return { level: "empty", stale };
  if (a.quotaValue != null && a.quotaUnit === "points")
    return { level: a.quotaValue <= 100 ? "low" : "ok", stale };
  if (a.quota == null) return { level: "unknown", stale };
  if (a.quota <= 0) return { level: a.quotaZeroConfirmed ? "empty" : "unknown", stale };
  return { level: a.quota <= 20 ? "low" : "ok", stale };
}
export function buildHandoff({ task, capability, accountName, constraints, evidence, acceptance }) {
  return [
    "【交接包 · 主号派单 · 00总控回执格式】",
    "门禁: G0需求→G1方案→G2样片(七项验收,connor放行)→G3批量→G4交付;样片未过不批量。",
    "你只执行本交接包的生成/产出动作,不改方向、不另存记忆规矩;有疑问回主号,不自行发挥。",
    "",
    "任务: " + (task || ""),
    "能力: " + (capability || "") + "  执行账号: " + (accountName || ""),
    "约束: " + (constraints || "遵循主号全部内容:记忆、规矩、知识库、项目状态、判断标准以主号为准。") + " 生成默认使用词元,不要使用免费额度。",
    "证据/材料: " + (evidence || "(见任务说明)"),
    "待决项: 无需你判断方向;材料不足直接说明缺什么,不要编造。",
    "验收标准: " + (acceptance || "产出回主号验收;不合格由主号改交接包重派。"),
  ].join("\n");
}
// Local-calendar date string (YYYY-MM-DD). Task timestamps are UTC ISO,
// but "today" for the user is local time (e.g. Asia/Shanghai), so compare
// by local date components, not by UTC string prefix.
export function localDateStr(d) {
  const p = n => String(n).padStart(2, "0");
  return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate());
}
export function todaySummary(tasks, todayStr) {
  const t = (tasks || []).filter(x => {
    const d = new Date(x.createdAt || "");
    return !isNaN(d) && localDateStr(d) === todayStr;
  });
  return {
    total: t.length,
    // queued (Codex queue) counts as in-progress, same as running
    running: t.filter(x => x.status === "running" || x.status === "queued").length,
    done: t.filter(x => x.status === "done").length,
  };
}
export function slugId(name) {
  const s = String(name || "account").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  // time + random: same-millisecond adds must not collide, because the id
  // names the account's isolated profile directory (collision = shared login)
  const rand = Math.random().toString(36).slice(2, 8);
  return (s || "account") + "-" + Date.now().toString(36) + rand;
}
export function isHttpUrl(u) {
  try { const p = new URL(String(u || "").trim()); return p.protocol === "http:" || p.protocol === "https:"; }
  catch { return false; }
}
// Clamp a quota input; empty/invalid keeps the previous value instead of 0.
export function clampQuota(v, prev) {
  if (v === "" || v === null || v === undefined) return prev ?? 100;
  const n = Number(v);
  if (!Number.isFinite(n)) return prev ?? 100;
  return Math.max(0, Math.min(100, Math.round(n)));
}
// Validate/repair persisted state so a corrupt or old state.json can never
// blank the app: bad shapes fall back to defaults, current must exist.
export function normalizeState(raw, fallback) {
  const base = fallback || { accounts: defaultAccounts(), tasks: [], platforms: PLATFORMS, queueDir: "", current: "muse-main" };
  let s = raw;
  if (typeof raw === "string") { try { s = JSON.parse(raw); } catch { return { ...base }; } }
  if (!s || typeof s !== "object") return { ...base };
  const accounts = Array.isArray(s.accounts) && s.accounts.length && s.accounts.every(a => a && a.id && a.name)
    ? s.accounts : base.accounts;
  let platforms = Array.isArray(s.platforms) && s.platforms.length && s.platforms.every(p => p && p.id && p.name)
    ? s.platforms : base.platforms;
  for (const p of PLATFORMS) {
    const ex = platforms.find(x => x.id === p.id);
    if (!ex) platforms = [...platforms, p];
    else if (p.localAvailable && !ex.localAvailable) ex.localAvailable = true;
  }
  for (const a of accounts) {
    // v0.4.13 local-app migration: stamp kind, keep every other field
    // (name/status/url/quota) untouched so existing logins and records
    // survive. WorkBuddy/Codex/反重力 empty-url placeholders become
    // local; 豆包 stays web until switched in account management.
    a.kind = accountKind(a);
    if (typeof a.localPath !== "string") a.localPath = "";
    if (typeof a.localName !== "string") a.localName = "";
    // v0.4.14 identity alignment: label vs actually-logged-in account.
    // Legacy accounts start unverified; nothing else is touched, so
    // profiles/logins/quota survive exactly as they were.
    if (typeof a.identityName !== "string" || !a.identityName.trim()) a.identityName = a.name;
    if (!["unverified", "verified", "mismatch"].includes(a.identityStatus)) a.identityStatus = "unverified";
    if (typeof a.identityVerifiedAt !== "string") a.identityVerifiedAt = "";
    if (a.identityStatus !== "verified") a.identityVerifiedAt = a.identityVerifiedAt || "";
    if (a.kind === "local") {
      a.quotaFail = 0; a.quotaError = ""; a.quotaErrorKind = "";
      if (a.status === "quota_empty") a.status = "available";
    }
    if (a.quotaUrl === undefined) a.quotaUrl = "";
    if (a.quotaText === undefined) a.quotaText = "";
    if (a.quotaSource === undefined) a.quotaSource = "";
    // Repair legacy fake zeros (weak-keyword OCR / API default 0 fields):
    // unconfirmed 0 becomes unknown, never "quota empty". True zero is
    // only kept when applyQuota marked quotaZeroConfirmed.
    if ((a.quotaValue === 0 || a.quota === 0) && !a.quotaZeroConfirmed) {
      if (a.quotaValue === 0) { a.quotaValue = null; a.quotaText = ""; a.quotaUnit = ""; a.quotaAt = ""; a.quotaSource = ""; }
      if (a.quota === 0) a.quota = null;
      if (a.status === "quota_empty") a.status = "available";
    }
  }
  for (const seed of defaultAccounts().filter(a => ["胡政翰", "胡怡君", "高政翰"].includes(a.name)))
    if (!accounts.some(a => a.id === seed.id)) accounts.push(seed);
  const tasks = Array.isArray(s.tasks) ? s.tasks.filter(t => t && t.id && t.title) : [];
  const current = accounts.some(a => a.id === s.current) ? s.current
    : (accounts.find(a => a.id === "muse-main") || accounts[0]).id;
  accounts.forEach((a,i)=>{ if(a.order==null)a.order=i; if(a.group===undefined)a.group=a.capability||"其他";
    if(a.note===undefined)a.note=""; if(!Array.isArray(a.tags))a.tags=[]; if(a.avatar&&!isAvatarDataUrl(a.avatar))delete a.avatar; });
  return {
    accounts, platforms, tasks, current,
    ui: { leftCollapsed: !!(s.ui && s.ui.leftCollapsed), rightCollapsed: !!(s.ui && s.ui.rightCollapsed), dark: !!(s.ui && s.ui.dark) },
    queueDir: typeof s.queueDir === "string" && s.queueDir ? s.queueDir : base.queueDir,
    quotaHistory: Array.isArray(s.quotaHistory)?s.quotaHistory.slice(-500):[],
    relays: Array.isArray(s.relays)?s.relays:[],
    templates: Array.isArray(s.templates)&&s.templates.length?s.templates:defaultTemplates(),
    prompts: Array.isArray(s.prompts)&&s.prompts.length?s.prompts:defaultPrompts(),
    assets: Array.isArray(s.assets)?s.assets:[],
    opLog: Array.isArray(s.opLog)?s.opLog.slice(-300):[],
    alertAck: typeof s.alertAck==="string"?s.alertAck:"",
  };
}

// ---- quota auto-grab: OCR text parsing (pure, tested) ----
// Platforms with a quota page worth screenshotting by default. quotaUrl is
// only a starting point the user can override once per account; the grab
// itself is fully automatic (switch -> screenshot -> OCR -> parse -> back).
export const QUOTA_DEFAULTS = {
  muse: "https://muse.ai/",
  chatgpt: "https://chatgpt.com/",
  doubao: "https://www.doubao.com/chat/",
  libtv: "https://www.liblib.tv/",
  keling: "https://klingai.com/",
  jimeng: "https://jimeng.jianying.com/",
  "shumiao-api": "https://agent.open-ai.cc/usage",
};
const NUM = "([0-9][0-9,]*(?:\\.[0-9]+)?)";
// Parse OCR text from a quota page into the most likely remaining balance.
// Returns { value, unit: "points"|"percent"|"yuan", text } or null.
// Scoring prefers numbers next to remaining/balance keywords and explicit
// units, and rejects prices/dates/durations that litter these pages.
export function parseQuotaText(raw) {
  const text = String(raw || "").replace(/[０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/[，]/g, ",").replace(/\s+/g, " ");
  if (!text.trim()) return null;
  const cands = [];
  const push = (value, unit, score, m, explicitZero = false) => {
    const v = Number(String(value).replace(/,/g, ""));
    if (!Number.isFinite(v) || v < 0) return;
    if (unit === "percent" && v > 100) return;
    if (v >= 2020 && v <= 2035 && unit === "points") return; // year
    // A bare 0 near a weak keyword (积分商城/额度入口 + badge 0) is UI noise,
    // not an empty balance. Zero only counts with explicit context.
    if (v === 0 && !explicitZero) return;
    cands.push({ value: v, unit, score, text: m.trim().slice(0, 40), explicitZero: v === 0 && explicitZero });
  };
  let m;
  // keyword ... number [unit]
  const kw = new RegExp("(剩余|可用|余额|积分|额度|点数|灵感值|算力|credits?|balance|remaining|quota)[^0-9%]{0,14}" + NUM + "\\s*(%|积分|点|元)?", "gi");
  while ((m = kw.exec(text))) {
    const unit = m[3] === "%" ? "percent" : (m[3] === "元" || /[¥$]/.test(m[0])) ? "yuan" : "points";
    const strong = /剩余|可用|余额|remaining|balance/.test(m[0]);
    push(m[2], unit, 100 + (unit === "percent" ? 0 : 5) + (strong ? 30 : 0) + (m[3] && unit !== "percent" ? 10 : 0), m[0], strong || !!m[3]);
  }
  // number + explicit points unit
  const pu = new RegExp(NUM + "\\s*(积分|点数|credits?)", "gi");
  while ((m = pu.exec(text))) push(m[1], "points", 80, m[0], true); // explicit unit: 0积分 is a true zero
  // number % near quota words (either side, short window)
  const pc = new RegExp(NUM + "\\s*%", "g");
  while ((m = pc.exec(text))) {
    const around = text.slice(Math.max(0, m.index - 16), m.index + m[0].length + 16);
    const usedCtx = /已用|用量|used/.test(around) && !/剩余|可用|remaining/.test(around);
    if (usedCtx) push(100 - Number(m[1]), "percent", 90, around, true); // 已用100% = true zero left
    else if (/剩余|可用|额度|remaining/.test(around)) push(m[1], "percent", 90, around, /剩余|可用|remaining/.test(around));
  }
  // fraction used/total -> remaining percent (only with quota context)
  const fr = new RegExp(NUM + "\\s*/\\s*" + NUM, "g");
  while ((m = fr.exec(text))) {
    const around = text.slice(Math.max(0, m.index - 16), m.index + m[0].length + 8);
    const used = Number(m[1].replace(/,/g, "")), total = Number(m[2].replace(/,/g, ""));
    if (total > 0 && used <= total && /剩余|可用|remaining/.test(around))
      push(Math.round(used / total * 100), "percent", 70, around, true);
    else if (total > 0 && used <= total && /已用|用量|used/.test(around))
      push(Math.round((1 - used / total) * 100), "percent", 70, around, true);
  }
  if (!cands.length) return null;
  cands.sort((a, b) => b.score - a.score);
  const { value, unit, text: t, explicitZero } = cands[0];
  return { value, unit, text: t, explicitZero: !!explicitZero };
}
// Parse shumiao/OpenAI-compatible gateway responses (several shapes tried).
export function parseApiQuota(bodies) {
  for (const b of bodies || []) {
    let j = b;
    if (typeof b === "string") { try { j = JSON.parse(b); } catch { continue; } }
    if (!j || typeof j !== "object") continue;
    const d = j.data && typeof j.data === "object" ? j.data : j;
    // New-API style: quota in internal units (500000 = $1), show raw quota
    if (Number.isFinite(d.quota) && d.quota > 0) return { value: d.quota, unit: "points", text: "API quota " + d.quota };
    if (Number.isFinite(d.balance) && d.balance > 0) return { value: d.balance, unit: "yuan", text: "API balance " + d.balance };
    if (Number.isFinite(d.remaining) && d.remaining > 0) return { value: d.remaining, unit: "points", text: "API remaining " + d.remaining };
    // OpenAI billing style
    if (Number.isFinite(d.hard_limit_usd)) return { value: d.hard_limit_usd, unit: "yuan", text: "API limit $" + d.hard_limit_usd };
    if (Number.isFinite(d.total_usage)) return { value: Math.round(d.total_usage) / 100, unit: "yuan", text: "API used $" + (Math.round(d.total_usage) / 100) };
  }
  return null;
}
export function formatQuota(q) {
  if (!q) return "";
  const v = Number.isInteger(q.value) ? q.value : Math.round(q.value * 100) / 100;
  return q.unit === "percent" ? v + "%" : q.unit === "yuan" ? "¥" + v : v + "积分";
}
// Gate before writing a grabbed value: unconfirmed zero is "not grabbed",
// keep the old value and mark unknown instead of overwriting with 0.
export function acceptQuota(q){
  if (!q || !Number.isFinite(q.value) || q.value < 0) return null;
  if (q.value === 0 && !q.explicitZero) return null;
  return q;
}
// ---- auto-update version compare (pure, tested) ----
export function compareVersion(a, b) {
  const pa = String(a || "0").split(".").map(x => parseInt(x, 10) || 0);
  const pb = String(b || "0").split(".").map(x => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) < (pb[i] || 0) ? -1 : 1;
  }
  return 0;
}

// ---- encrypted backup package (AES-GCM + PBKDF2, user password) ----
// Used for manual, encrypted transfer of account config/login profiles.
// Never plaintext, never auto-uploaded, no relay sync.
const b64enc = buf => { let s = ""; const b = new Uint8Array(buf);
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s); };
const b64dec = str => { const s = atob(str); const b = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i); return b; };
async function backupKey(password, salt) {
  const km = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "PBKDF2", salt, iterations: 210000, hash: "SHA-256" },
    km, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}
export async function encryptBackup(bytes, password) {
  if (!password || password.length < 8) throw new Error("备份密码至少8位");
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await backupKey(password, salt);
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, bytes);
  return JSON.stringify({ magic: "SSXF-BACKUP-1", salt: b64enc(salt), iv: b64enc(iv), data: b64enc(ct) });
}
export async function decryptBackup(text, password) {
  const j = JSON.parse(text);
  if (j.magic !== "SSXF-BACKUP-1") throw new Error("不是山水相逢加密备份包");
  const key = await backupKey(password, b64dec(j.salt));
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: b64dec(j.iv) }, key, b64dec(j.data));
  return new Uint8Array(pt);
}
export { b64enc as bytesToB64, b64dec as b64ToBytes };

// ---- batch2: ordering / groups / search ----
export function sortedAccounts(accounts){
  return accounts.map((a,i)=>[a,i]).sort((x,y)=>((x[0].order??x[1])-(y[0].order??y[1]))||(x[1]-y[1])).map(x=>x[0]);
}
export function moveAccount(accounts, id, toIndex){
  const list = sortedAccounts(accounts);
  const from = list.findIndex(a=>a.id===id); if(from<0) return accounts;
  const [it]=list.splice(from,1);
  list.splice(Math.max(0,Math.min(list.length,toIndex)),0,it);
  list.forEach((a,i)=>a.order=i);
  return list;
}
export function groupAccounts(accounts){
  const out={};
  for(const a of sortedAccounts(accounts)){ const g=a.group||a.capability||"其他"; (out[g]=out[g]||[]).push(a); }
  return out;
}
export function searchAll(accounts, tasks, q){
  q=String(q||"").trim().toLowerCase(); if(!q) return {accounts, tasks};
  const hit=x=>JSON.stringify(x).toLowerCase().includes(q);
  return { accounts: accounts.filter(hit), tasks: tasks.filter(hit) };
}
// ---- retry + version chain ----
export function makeRetry(task, accounts, tasks=[]){
  const others = accounts.map(a=> a.id===task.accountId ? {...a,status:"offline"} : a);
  const acct = routeAccount(others, task.capability, tasks) || routeAccount(accounts, task.capability, tasks);
  if(!acct) return null;
  const version=(task.version||1)+1;
  return { id: slugId("task"), title: task.title, capability: task.capability,
    accountId: acct.id, accountName: acct.name, status: acct.platform==="codex"?"queued":"running",
    createdAt: new Date().toISOString(), version, parentId: task.id,
    acceptance: task.acceptance || "", reviewerId: task.reviewerId || "",
    reviewerName: task.reviewerName || "", history: task.history || [],
    handoff: buildHandoff({task: task.title+"\n(第"+version+"版重派,上一版卡住/不合格,按原任务重做)", capability: task.capability, accountName: acct.name}),
    result:"", results:[] };
}
export function versionChain(tasks, task){
  const byId=new Map(tasks.map(t=>[t.id,t])); let root=task;
  while(root.parentId && byId.has(root.parentId)) root=byId.get(root.parentId);
  const chain=[root]; let cur=root;
  for(;;){ const next=tasks.find(t=>t.parentId===cur.id); if(!next) break; chain.push(next); cur=next; }
  return chain;
}
// ---- result files ----
export function parseResultFiles(text){
  const s=String(text||""); const out=[];
  const re=/([A-Za-z]:\\[^\s"']+|\/[^\s"']+\.[a-z0-9]{2,5}|https?:\/\/[^\s"']+)/gi; let m;
  while((m=re.exec(s))) out.push(m[1]);
  return [...new Set(out)];
}
export function attachResults(task, text){
  task.results = task.results||[];
  for(const f of parseResultFiles(text))
    if(!task.results.some(r=>r.path===f)) task.results.push({path:f, at:new Date().toISOString()});
  return task.results;
}
// ---- health + alerts + forecast ----
// Classify a failed quota grab from the OCR text actually seen on screen.
// Only explicit login-page wording counts as login trouble; a page that
// simply shows no quota number (most platform homepages) must never be
// reported as "dropped login". Near-empty OCR means the screenshot region
// or rendering was wrong, not the account.
export function classifyQuotaFailure(ocrText){
  const t=String(ocrText||"").replace(/\s+/g," ").trim();
  if(/(请登录|扫码登录|登录后|重新登录|sign in to|log in to|login to continue)/i.test(t))
    return {kind:"login",label:"页面停在登录页(疑似掉登录)"};
  if(t.length<20) return {kind:"capture",label:"截图几乎没识别到文字(页面未加载完或截图区域不对)"};
  return {kind:"no-number",label:"页面没显示额度数字(不等于掉登录,多半是额度不在这一页)"};
}
export function quotaFailLabel(a){
  const kind=a.quotaErrorKind||"no-number"; // old generic errors: never login
  if(kind==="login") return "页面停在登录页(疑似掉登录)";
  if(kind==="capture") return "截图/识别异常(页面未加载完或截图区域不对)";
  if(kind==="api") return "API没返回额度";
  return "页面没显示额度数字(不等于掉登录)";
}
// One merged entry per account: fail count + stale + low/empty together.
export function healthIssues(accounts, now=Date.now()){
  const out=[];
  for(const a of accounts){
    if(identityStatusOf(a)==="mismatch"){
      out.push({id:a.id,name:a.name,issue:"身份对不上:左栏标签与实际登录账号不一致,已暂停自动派单,去账号管理对齐"});
      if(a.id==="muse-main") continue;
    }
    if(a.id==="muse-main") continue;
    const parts=[];
    if(a.status==="offline") parts.push("离线");
    if(isLocalAccount(a)){ if(parts.length) out.push({id:a.id,name:a.name,issue:parts.join(";")}); continue; }
    if((a.quotaFail||0)>=2) parts.push("额度连续抓取失败"+a.quotaFail+"次:"+quotaFailLabel(a));
    const q=quotaLevel(a,now);
    if(q.level==="empty") parts.push("额度已完");
    else if(q.level==="low") parts.push("额度低");
    else if(q.stale && a.url && (a.quotaFail||0)<2) parts.push("额度数据超过2小时未更新");
    if(parts.length) out.push({id:a.id,name:a.name,issue:parts.join(";")});
  }
  return out;
}
export function quotaAlerts(accounts){ return healthIssues(accounts).filter(x=>/额度/.test(x.issue)); }
// Final one-line summary of a quota grab round, failures named with reasons
// (max 3 listed) so a manual refresh always ends with visible feedback.
export function grabSummaryText(results){
  const ok=results.filter(r=>r.ok), bad=results.filter(r=>!r.ok);
  let s="额度抓取完成:成功 "+ok.length+" 个"+(ok.length?"("+ok.map(r=>r.name+(r.quotaText?" "+r.quotaText:"")).join("、")+")":"");
  if(bad.length) s+=";失败 "+bad.length+" 个:"+bad.slice(0,3).map(r=>r.name+"("+r.error+")").join("、")+(bad.length>3?" 等":"");
  return s;
}
// per-shot cost estimate: points accounts use costPerShot, percent accounts
// assume 1 shot ~= 5% unless history says otherwise (labelled estimate in UI)
export function forecastShots(a, costPerShot=70){
  if(isLocalAccount(a)) return null;
  if(quotaLevel(a).stale) return null; // old data: no forecast, refresh first
  if(a.quotaValue!=null && a.quotaUnit==="points") return Math.floor(a.quotaValue/Math.max(1,costPerShot));
  if(a.quota!=null) return Math.floor(a.quota/5);
  return null;
}
// ---- daily summary + progress board ----
export function dailyReport(tasks, quotaHistory, dateStr){
  const day=(tasks||[]).filter(t=>{const d=new Date(t.createdAt||"");return !isNaN(d)&&localDateStr(d)===dateStr;});
  const byCap={}, byAcct={};
  for(const t of day){ byCap[t.capability]=(byCap[t.capability]||0)+1; byAcct[t.accountName]=(byAcct[t.accountName]||0)+1; }
  let consumed=0; const hist=(quotaHistory||[]).filter(h=>h.at&&localDateStr(new Date(h.at))===dateStr);
  for(const h of hist) if(h.delta<0) consumed+=-h.delta;
  return { date:dateStr, total:day.length, done:day.filter(t=>t.status==="done").length,
    running:day.filter(t=>["running","queued"].includes(t.status)).length,
    blocked:day.filter(t=>t.status==="blocked").length, byCap, byAcct, quotaConsumed:Math.round(consumed*100)/100 };
}
export function progressBoard(tasks){
  const cols={pending:[],queued:[],running:[],blocked:[],review:[],done:[]};
  for(const t of tasks||[]) if(cols[t.status]) cols[t.status].push(t);
  return cols;
}
// ---- task pipeline + peer review (v0.4.14) ----
// 待派单(pending/queued) -> 进行中(running) -> 待验收(review) ->
// 返工(running, version+1) -> 已完成(done). No acceptance, no close.
export const TASK_STAGES = { pending:"待派单", queued:"待派单", running:"进行中",
  blocked:"卡住", review:"待验收", done:"已完成" };
export function pickReviewer(accounts, producerId) {
  const ok = a => a && a.id !== producerId && a.id !== "muse-main" &&
    a.status !== "offline" && identityStatusOf(a) !== "mismatch";
  return (accounts || []).find(a => a.platform === "chatgpt" && ok(a))
    || (accounts || []).find(a => a.platform === "muse" && ok(a))
    || (accounts || []).find(ok) || null;
}
export function validateDispatch({ title, acceptance } = {}) {
  if (!String(title || "").trim()) return { ok: false, error: "先填任务标题" };
  if (!String(acceptance || "").trim())
    return { ok: false, error: "缺验收标准不许派单:先写清做到什么样算过" };
  return { ok: true };
}
// Knowledge-base gates (00总控 G0-G4 / 部门01-J01五道门禁 / J02三态 /
// J06样片七项): video tasks judged on the seven sample items, other
// tasks on the equivalent list; custom acceptance lines append.
export const SAMPLE_SEVEN = ["主体身份","关键动作","空间关系","连续性","商业信息","技术质量","声音口型"];
export const EQUIV_FIVE = ["需求对齐","方案成立","样例质量","批量一致性","交付完整"];
export function acceptanceItems(task) {
  const base = task?.capability === "生视频" ? SAMPLE_SEVEN : EQUIV_FIVE;
  const custom = String(task?.acceptance || "").split(/[\n;；]/).map(x => x.trim()).filter(Boolean);
  return [...base, ...custom.filter(x => !base.includes(x))];
}
export function gateOf(task) {
  if (!task) return "G0需求";
  if (task.gate) return task.gate;
  return { pending:"G0需求", queued:"G1方案", running:"G2样片", blocked:"G2样片",
    review:"G2样片待判", done:"G4交付" }[task.status] || "G2样片";
}
export function outerState(task) {
  if (!task || task.status === "pending") return "开始创作";
  return task.status === "done" ? "结束创作" : "进行创作";
}
export function validateBatch(batchN, samplePassed) {
  if (batchN > 1 && !samplePassed)
    return { ok: false, error: "G3批量门禁:样片未过七项验收(connor放行)不许批量,先单发样片" };
  return { ok: true };
}
export function canCloseTask(task, checked, evidenceSeen) {
  if (!task || task.status !== "review")
    return { ok: false, error: "还没到待验收:先回填产出,再验收关单" };
  const items = acceptanceItems(task);
  if (!Array.isArray(checked) || checked.length < items.length || !checked.every(Boolean))
    return { ok: false, error: "验收清单没勾完,不能标完成" };
  if (!evidenceSeen) return { ok: false, error: "证据还没看,不能标完成" };
  return { ok: true };
}
export function buildReviewHandoff(task) {
  return ["【审查交接包 · 分工互审】",
    "你是验收号,只审不改方向;不合格写清改哪几处,回主号。",
    "", "任务: " + (task.title || ""),
    "产出号: " + (task.accountName || "") + "  验收号: " + (task.reviewerName || ""),
    "验收标准: " + (task.acceptance || ""),
    "产出/证据位置: " + (task.result || "(见任务卡回填)"),
    "回包四样: 产出/证据/未验证/待定,结论写通过或返工+意见。"].join("\n");
}
export function parseReturnPack(text) {
  const t = String(text || "");
  const missing = ["产出", "证据", "未验证", "待定"].filter(k => !t.includes(k));
  return { ok: missing.length === 0, missing };
}
export function reworkTask(task, opinion, accounts, tasks = []) {
  const r = makeRetry(task, accounts, tasks);
  if (!r) return null;
  r.acceptance = task.acceptance || "";
  r.reviewerId = task.reviewerId || ""; r.reviewerName = task.reviewerName || "";
  r.reviewOpinion = String(opinion || "");
  r.history = [...(task.history || []),
    { version: task.version || 1, accountName: task.accountName, result: task.result || "",
      opinion: String(opinion || ""), at: new Date().toISOString() }];
  r.handoff = buildHandoff({ task: task.title + "\n(返工 v" + r.version + ",审查意见:" +
    String(opinion || "按验收标准重做") + ")", capability: task.capability,
    accountName: r.accountName, acceptance: task.acceptance });
  return r;
}
// ---- templates / prompts / batch ----
export function defaultTemplates(){ return [
  {id:"tpl-manju",name:"漫剧单镜",capability:"生视频",title:"漫剧镜{n}生成",body:"按剧本生成5秒竖屏镜,锁角色资产,台词动作写死,尾帧清晰。",acceptance:"5秒竖屏,脸不漂,回主号验收"},
  {id:"tpl-ad",name:"广告短片",capability:"生视频",title:"广告镜{n}",body:"产品主体突出一眼认出,卖点前3秒出现,落版留白后期叠字。",acceptance:"主体完整不裁切,回主号验收"},
  {id:"tpl-img",name:"关键帧生图",capability:"生图",title:"关键帧{n}",body:"按资产库角色/场景图生成关键帧,构图焦点明确。",acceptance:"像不像由connor判,回主号验收"},
];}
export function defaultPrompts(){ return [
  {id:"pr-1",name:"视频镜头十项",text:"画面内容/动作链(起始→目标→反应→末态)/构图焦点/灯光色彩/相机/连续性/时长尾帧/声音/负面项/参考图职责,逐项写可见事实。"},
  {id:"pr-2",name:"真人锁脸",text:"身份靠参考图锁,不写详细面部;动作空间光线台词写具体;真照最小编辑。"},
];}
export function batchPlan(accounts, capability, count, tasks=[]){
  // simulate round-robin with low-quota demotion by feeding virtual tasks
  const virtual=[...tasks]; const plan=[];
  for(let i=0;i<count;i++){
    const a=routeAccount(accounts, capability, virtual);
    if(!a) break;
    plan.push(a); virtual.push({accountId:a.id,status:"running"});
  }
  return plan;
}
// ---- relay (semi-auto group discussion) ----
export function buildRelayPrompt(topic, accountName, previous){
  return ["【接力讨论 · 主号汇总】","话题: "+topic,"你是 "+accountName+",只给你的判断与依据,不改方向。",
    previous?("上一位观点:\n"+previous):"你是第一位,先给方案。","回包格式: 共识/分歧/建议/风险。"].join("\n");
}
// ---- op log / config ----
export function logOp(state, action){
  state.opLog=state.opLog||[];
  state.opLog.push({at:new Date().toISOString(), action:String(action).slice(0,200)});
  if(state.opLog.length>300) state.opLog=state.opLog.slice(-300);
}
export function exportConfig(state){
  const {accounts,platforms,tasks,ui,queueDir,templates,prompts,assets,current}=state;
  return JSON.stringify({magic:"SSXF-CONFIG-1",exportedAt:new Date().toISOString(),
    accounts:(accounts||[]).map(a=>({...a,apiKey:""})),platforms,tasks,ui,queueDir,templates,prompts,assets,current},null,2);
}
export function importConfig(text, fallback){
  const j=JSON.parse(text);
  if(j.magic!=="SSXF-CONFIG-1") throw new Error("不是调度台配置文件");
  return normalizeState(j, fallback);
}

// ---- account avatars (collapsed rail distinguishability) ----
// Avatar label: platform colour is the background, label is the account's
// own first two characters so same-platform accounts differ at a glance
// (胡政翰->胡政, 胡怡君->胡怡, 高政翰->高政, Muse主控->主控, ChatGPT->Ch).
export function accountAvatarLabel(name) {
  let s = String(name || "").trim();
  s = s.replace(/^(Muse|ChatGPT|WorkBuddy|Codex|LibTV)\s*/i, m =>
    /[\u4e00-\u9fff]/.test(s.slice(m.length)) ? "" : m);
  if (!s) return "?";
  if (/[\u4e00-\u9fff]/.test(s[0])) return s.slice(0, 2);
  const letters = s.replace(/[^A-Za-z0-9]/g, "");
  if (letters) return letters.slice(0, 2).replace(/^./, c => c.toUpperCase());
  return s.slice(0, 2);
}
// Real avatar images are stored locally as small data URLs (96x96 crop).
// Anything else (remote URL, oversized blob) is rejected so state.json
// stays small and no external image is ever loaded for an avatar.
export function isAvatarDataUrl(v) {
  return typeof v === "string" && v.length <= 200000 &&
    /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(v);
}
// Clamp a drag selection to a square inside the screenshot (natural px).
export function squareCrop(x, y, w, h, imgW, imgH) {
  let side = Math.max(8, Math.min(Math.abs(w), Math.abs(h), imgW, imgH));
  let cx = w < 0 ? x + w : x, cy = h < 0 ? y + h : y;
  cx = Math.max(0, Math.min(cx, imgW - side));
  cy = Math.max(0, Math.min(cy, imgH - side));
  return { x: Math.round(cx), y: Math.round(cy), side: Math.round(side) };
}

// ---- account identity alignment (v0.4.14) ----
// The left-rail label is hand-typed text; the profile behind it may be
// logged in as a different account (login order drift). Identity is
// only ever confirmed by the user looking at the account page --
// quota OCR text is NOT used to guess identity (a name in chat history
// is not a fixed identity field, and a false mismatch would wrongly
// block dispatch). mismatch accounts are excluded from auto-routing.
export function identityStatusOf(a) {
  return a && ["verified", "mismatch"].includes(a.identityStatus) ? a.identityStatus : "unverified";
}
export function identityLabel(a) {
  const st = identityStatusOf(a);
  if (st === "verified") {
    const d = String(a.identityVerifiedAt || "").slice(5, 10);
    return { status: st, text: "身份已核对" + (d ? " " + d : "") };
  }
  if (st === "mismatch")
    return { status: st, text: "身份对不上 · 应为「" + (a.identityName || a.name) + "」" };
  return { status: st, text: "身份未核对" };
}
export function verifyIdentity(a, at = new Date().toISOString()) {
  a.identityName = a.identityName || a.name;
  a.identityStatus = "verified";
  a.identityVerifiedAt = at;
  return a;
}
export function markIdentityMismatch(a) {
  a.identityStatus = "mismatch";
  a.identityVerifiedAt = "";
  return a;
}
// Swap the labels of two entries whose profiles were logged in crossed.
// Only name/identityName/note move: id (profile dir, login), quota and
// every other field stay put, because the quota belongs to whichever
// account is actually logged in behind that profile.
export function swapAccountIdentity(a, b, at = new Date().toISOString()) {
  if (!a || !b || a.id === b.id) return false;
  for (const k of ["name", "identityName", "note"]) {
    const t = a[k]; a[k] = b[k]; b[k] = t;
  }
  verifyIdentity(a, at); verifyIdentity(b, at);
  return true;
}
// Rename an entry to the account actually logged in. Duplicate names
// are refused (that case is a crossed pair -> use swap instead).
export function renameAccountIdentity(accounts, a, newName, at = new Date().toISOString()) {
  const name = String(newName || "").trim();
  if (!name) return { ok: false, error: "先填实际账号名" };
  const dup = (accounts || []).find(x => x.id !== a.id && (x.name === name || x.identityName === name));
  if (dup) return { ok: false, error: "已有条目叫「" + name + "」,两个号串了请用「与另一条目交换名字」" };
  a.name = name; a.identityName = name;
  verifyIdentity(a, at);
  return { ok: true };
}

// ---- left-rail rename + data alignment (v0.4.15) ----
// name = editable display label; identityName = actual logged-in
// account (only set by identity check). Renaming the label never
// changes identity, profile or quota. Label != identity is shown
// red in the rail so a nickname can never impersonate the real login.
export function renameDisplayName(accounts, a, newName) {
  const name = String(newName || "").trim().slice(0, 24);
  if (!name) return { ok: false, error: "显示名不能为空" };
  const dup = (accounts || []).find(x => x.id !== a.id && x.name === name);
  if (dup) return { ok: false, error: "已有账号显示名叫「" + name + "」,换一个能区分的" };
  a.name = name;
  return { ok: true, labelMismatch: labelIdentityMismatch(a) };
}
export function labelIdentityMismatch(a) {
  return !!(a && a.identityName && a.name !== a.identityName);
}
export function identityBadge(a) {
  if (labelIdentityMismatch(a))
    return { status: "mismatch", text: "实际登录:" + a.identityName + "(显示名不同)" };
  return identityLabel(a);
}
// Local-time quota timestamp (quotaAt is UTC ISO; slicing it showed
// UTC clock, 8h off for connor). Returns MM-DD HH:mm local or "".
export function quotaTimeLabel(a) {
  const d = new Date(a?.quotaAt || "");
  if (isNaN(d)) return "";
  const p = n => String(n).padStart(2, "0");
  return p(d.getMonth() + 1) + "-" + p(d.getDate()) + " " + p(d.getHours()) + ":" + p(d.getMinutes());
}
// Accounts whose data needs alignment: stale quota or unverified identity.
export function alignTargets(accounts, now = Date.now()) {
  return (accounts || []).filter(a => !isLocalAccount(a) && (a.url || a.apiKey) &&
    (quotaLevel(a, now).stale || identityStatusOf(a) !== "verified"));
}

// Background auto-update button label (v0.4.13): download happens in the
// background with progress; user only clicks once to restart-install.
export function updateButtonLabel(st){
  if (!st || st.phase === "idle") return "检查更新";
  if (st.phase === "downloading")
    return "下载新版 v" + st.version + " " + (st.percent || 0) + "%(点取消)";
  if (st.phase === "ready") return "新版 v" + st.version + " 已下载 · 点重启更新";
  if (st.phase === "error") return "更新失败 · 点重试";
  return "检查更新";
}
