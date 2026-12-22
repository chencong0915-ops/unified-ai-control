// Pure logic shared by UI and tests. No DOM, no Tauri.
export const PLATFORMS = [
  { id: "muse", name: "Muse", short: "M", color: "#1f6feb", url: "https://muse.ai/" },
  { id: "chatgpt", name: "ChatGPT", short: "G", color: "#10a37f", url: "https://chatgpt.com/" },
  { id: "doubao", name: "豆包", short: "豆", color: "#2b6cb0", url: "https://www.doubao.com/chat/" },
  { id: "workbuddy", name: "WorkBuddy", short: "W", color: "#6b46c1", url: "" },
  { id: "codex", name: "Codex", short: "</>", color: "#1a202c", url: "" },
  { id: "antigravity", name: "反重力", short: "反", color: "#805ad5", url: "" },
];
export const CAPABILITIES = ["生视频", "生图", "审查", "代码", "写文", "主控"];
// Preferred platform order per capability (commander routing).
export const ROUTE_PREF = {
  "生视频": ["doubao", "muse"],
  "生图": ["muse", "chatgpt"],
  "审查": ["chatgpt", "muse"],
  "代码": ["codex", "antigravity"],
  "写文": ["workbuddy", "chatgpt", "muse"],
};
export function defaultAccounts() {
  return [
    { id: "muse-main", platform: "muse", name: "Muse主控", capability: "主控", status: "available", quota: 100, quotaAt: "", pinned: true, url: "https://muse.ai/" },
    { id: "muse-video-1", platform: "muse", name: "Muse视频号", capability: "生视频", status: "available", quota: 72, quotaAt: "", pinned: false, url: "https://muse.ai/" },
    { id: "muse-image-1", platform: "muse", name: "Muse生图号", capability: "生图", status: "available", quota: 58, quotaAt: "", pinned: false, url: "https://muse.ai/" },
    { id: "chatgpt-review-1", platform: "chatgpt", name: "ChatGPT", capability: "审查", status: "available", quota: 86, quotaAt: "", pinned: false, url: "https://chatgpt.com/" },
    { id: "doubao-video-1", platform: "doubao", name: "豆包", capability: "生视频", status: "busy", quota: 30, quotaAt: "", pinned: false, url: "https://www.doubao.com/chat/" },
    { id: "workbuddy-1", platform: "workbuddy", name: "WorkBuddy", capability: "写文", status: "available", quota: 64, quotaAt: "", pinned: false, url: "" },
    { id: "codex-local", platform: "codex", name: "Codex", capability: "代码", status: "available", quota: 41, quotaAt: "", pinned: false, url: "" },
  ];
}
// Route: capability match, never the master account, skip offline/quota-empty,
// prefer platform order, then higher remaining quota. Busy accounts are last resort.
export function routeAccount(accounts, capability) {
  const pref = ROUTE_PREF[capability] || [];
  const pool = accounts.filter(a =>
    a.capability === capability && a.id !== "muse-main" &&
    a.status !== "offline" && a.status !== "quota_empty" && (a.quota ?? 100) > 0);
  if (!pool.length) return null;
  const score = a => {
    const pi = pref.indexOf(a.platform);
    return (a.status === "busy" ? 1000 : 0) + (pi < 0 ? 100 : pi * 10) - (a.quota ?? 100) / 100;
  };
  return [...pool].sort((x, y) => score(x) - score(y))[0];
}
export function buildHandoff({ task, capability, accountName, constraints, evidence, acceptance }) {
  return [
    "【交接包 · 主号派单】",
    "你只执行本交接包的生成/产出动作,不改方向、不另存记忆规矩;有疑问回主号,不自行发挥。",
    "",
    "任务: " + (task || ""),
    "能力: " + (capability || "") + "  执行账号: " + (accountName || ""),
    "约束: " + (constraints || "遵循主号全部内容:记忆、规矩、知识库、项目状态、判断标准以主号为准。"),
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
  const platforms = Array.isArray(s.platforms) && s.platforms.length && s.platforms.every(p => p && p.id && p.name)
    ? s.platforms : base.platforms;
  const tasks = Array.isArray(s.tasks) ? s.tasks.filter(t => t && t.id && t.title) : [];
  const current = accounts.some(a => a.id === s.current) ? s.current
    : (accounts.find(a => a.id === "muse-main") || accounts[0]).id;
  return {
    accounts, platforms, tasks, current,
    queueDir: typeof s.queueDir === "string" && s.queueDir ? s.queueDir : base.queueDir,
  };
}
