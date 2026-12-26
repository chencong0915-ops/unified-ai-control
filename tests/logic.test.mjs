import assert from "node:assert";
import { PLATFORMS, CAPABILITIES, defaultAccounts, routeAccount, buildHandoff, todaySummary, slugId, isHttpUrl, clampQuota, normalizeState, localDateStr, quotaLevel, encryptBackup, decryptBackup, sortedAccounts, moveAccount, groupAccounts, searchAll, makeRetry, versionChain, parseResultFiles, attachResults, healthIssues, classifyQuotaFailure, grabSummaryText, forecastShots, dailyReport, progressBoard, batchPlan, buildRelayPrompt, logOp, exportConfig, importConfig, isLocalAccount, accountKind, localAccountLabel, isLocalAppPath, LOCAL_APP_HINTS, updateButtonLabel, identityLabel, identityStatusOf, verifyIdentity, markIdentityMismatch, swapAccountIdentity, renameAccountIdentity, pickReviewer, validateDispatch, acceptanceItems, canCloseTask, buildReviewHandoff, parseReturnPack, reworkTask, gateOf, outerState, validateBatch, SAMPLE_SEVEN, renameDisplayName, identityBadge, quotaTimeLabel, alignTargets } from "../src/logic.js";
const acc = defaultAccounts();
let n = 0; const ok = (name, fn) => { fn(); n++; console.log("PASS", name); };
ok("video routes to muse sub accounts first", () => {
  assert.equal(routeAccount(acc, "生视频").id, "muse-hu-zhenghan");
});
ok("video round-robins across three sub accounts by running tasks", () => {
  const tasks = [{ accountId: "muse-hu-zhenghan", status: "running" }];
  assert.equal(routeAccount(acc, "生视频", tasks).id, "muse-hu-yijun");
  tasks.push({ accountId: "muse-hu-yijun", status: "queued" });
  assert.equal(routeAccount(acc, "生视频", tasks).id, "muse-gao-zhenghan");
});
ok("image falls back to idle muse sub account", () => {
  assert.equal(routeAccount(acc, "生图").platform, "muse");
});
ok("review routes to chatgpt", () => assert.equal(routeAccount(acc, "审查").id, "chatgpt-review-1"));
ok("code routes to codex", () => assert.equal(routeAccount(acc, "代码").id, "codex-local"));
ok("writing routes to workbuddy", () => assert.equal(routeAccount(acc, "写文").id, "workbuddy-1"));
ok("master never takes orders", () => assert.equal(routeAccount(acc, "主控"), null));
ok("offline and quota-empty skipped", () => {
  const a = defaultAccounts();
  a.find(x => x.id === "chatgpt-review-1").status = "offline";
  assert.equal(routeAccount(a, "审查").platform, "muse"); // fallback to idle sub account
  const b = defaultAccounts();
  for (const x of b.filter(x => x.platform === "muse" && x.id !== "muse-main")) x.quota = 0;
  assert.equal(routeAccount(b, "生图"), null);
});
ok("handoff carries master-brain rules", () => {
  const h = buildHandoff({ task: "镜5生成", capability: "生视频", accountName: "豆包" });
  assert.ok(h.includes("只执行") && h.includes("验收标准") && h.includes("镜5生成"));
});
ok("today summary counts", () => {
  const s = todaySummary([
    { createdAt: "2026-12-22T10:00", status: "running" },
    { createdAt: "2026-12-22T11:00", status: "done" },
    { createdAt: "2026-12-21T11:00", status: "done" },
  ], "2026-12-22");
  assert.deepEqual(s, { total: 2, running: 1, done: 1 });
});
// ---- expanded white-box coverage ----
ok("busy is last resort, not excluded", () => {
  const a = defaultAccounts();
  for (const x of a.filter(x => x.capability === "生视频" && x.id !== "doubao-video-1")) x.status = "busy";
  a.find(x => x.id === "doubao-video-1").status = "available";
  assert.equal(routeAccount(a, "生视频").id, "doubao-video-1"); // busy muse subs skipped
});
ok("quota_empty status skipped even with quota left", () => {
  const a = defaultAccounts();
  const d = a.find(x => x.id === "doubao-video-1"); d.status = "quota_empty"; d.quota = 90;
  assert.equal(routeAccount(a, "生视频").id, "muse-hu-zhenghan");
});
ok("higher quota wins within same platform pref", () => {
  const a = defaultAccounts();
  a.push({ id: "muse-image-2", platform: "muse", name: "生图2", capability: "生图", status: "available", quota: 95 });
  assert.equal(routeAccount(a, "生图").id, "muse-image-2");
});
ok("unknown capability and empty pool return null", () => {
  assert.equal(routeAccount(acc, "不存在的能力"), null);
  assert.equal(routeAccount([], "生图"), null);
});
ok("master excluded even if capability relabelled", () => {
  const a = defaultAccounts();
  a.find(x => x.id === "muse-main").capability = "生图";
  for (const x of a.filter(x => x.platform === "muse" && x.id !== "muse-main")) x.status = "offline";
  assert.equal(routeAccount(a, "生图"), null);
});
ok("handoff defaults and custom fields", () => {
  const h = buildHandoff({ task: "T", capability: "代码", accountName: "Codex", constraints: "C1", evidence: "E1", acceptance: "A1" });
  assert.ok(h.includes("约束: C1") && h.includes("证据/材料: E1") && h.includes("验收标准: A1") && h.includes("待决项"));
  const d = buildHandoff({});
  assert.ok(d.includes("遵循主号全部内容") && d.includes("回主号验收"));
});
ok("summary counts queued as running, ignores bad dates", () => {
  const now = new Date(); const today = localDateStr(now);
  const s = todaySummary([
    { createdAt: now.toISOString(), status: "queued" },
    { createdAt: now.toISOString(), status: "blocked" },
    { createdAt: "not-a-date", status: "running" },
    { createdAt: "", status: "done" },
  ], today);
  assert.deepEqual(s, { total: 2, running: 1, done: 0 });
  assert.deepEqual(todaySummary(null, today), { total: 0, running: 0, done: 0 });
});
ok("slugId unique in same millisecond and path-safe", () => {
  const ids = new Set(Array.from({ length: 500 }, () => slugId("muse")));
  assert.equal(ids.size, 500);
  assert.ok([...ids].every(id => /^[a-z0-9-]+$/.test(id)));
  assert.ok(/^[a-z0-9-]+$/.test(slugId("../../etc/passwd")));
  assert.ok(slugId("").startsWith("account-"));
  assert.ok(slugId("豆包").startsWith("account-"));
});
ok("isHttpUrl only allows http/https", () => {
  assert.ok(isHttpUrl("https://muse.ai/") && isHttpUrl(" http://x.com "));
  assert.ok(!isHttpUrl("javascript:alert(1)") && !isHttpUrl("file:///etc/passwd") && !isHttpUrl("") && !isHttpUrl("muse.ai"));
});
ok("clampQuota bounds and empty keeps previous", () => {
  assert.equal(clampQuota("150", 50), 100);
  assert.equal(clampQuota("-5", 50), 0);
  assert.equal(clampQuota("", 42), 42);
  assert.equal(clampQuota("abc", 42), 42);
  assert.equal(clampQuota("33.6", 50), 34);
});
ok("normalizeState repairs corrupt/old state", () => {
  const fb = { accounts: defaultAccounts(), tasks: [], platforms: PLATFORMS, queueDir: "Q", current: "muse-main" };
  assert.equal(normalizeState("{broken json", fb).accounts.length, 8);
  assert.equal(normalizeState(null, fb).current, "muse-main");
  assert.equal(normalizeState({ accounts: "x", platforms: 1, tasks: {} }, fb).platforms.length, 10);
  const s = normalizeState({ accounts: defaultAccounts(), platforms: PLATFORMS, tasks: [{ id: "t1", title: "x" }, { bad: 1 }], current: "deleted-acct", queueDir: "" }, fb);
  assert.equal(s.current, "muse-main");
  assert.equal(s.tasks.length, 1);
  assert.equal(s.queueDir, "Q");
  const good = normalizeState(JSON.stringify({ accounts: defaultAccounts(), platforms: PLATFORMS, tasks: [], current: "codex-local", queueDir: "D:\\q" }), fb);
  assert.equal(good.current, "codex-local");
  assert.equal(good.queueDir, "D:\\q");
});
ok("default data integrity", () => {
  const ids = acc.map(a => a.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(acc.filter(a => a.pinned).length, 1);
  assert.ok(acc.every(a => CAPABILITIES.includes(a.capability)));
  assert.ok(acc.every(a => !a.url || isHttpUrl(a.url)));
  assert.ok(acc.every(a => a.quota >= 0 && a.quota <= 100));
  const pids = PLATFORMS.map(p => p.id);
  assert.equal(new Set(pids).size, pids.length);
  assert.ok(acc.every(a => pids.includes(a.platform)));
});
// ---- quota auto-grab + update (2026-12-23) ----
import { parseQuotaText, parseApiQuota, formatQuota, compareVersion, QUOTA_DEFAULTS, acceptQuota } from "../src/logic.js";
ok("ocr parse points balance beats percent and prices", () => {
  const r = parseQuotaText("LibTV 积分余额 剩余积分 856 今日已用144 / 1000 视频额度剩余 72% 会员 569元/年");
  assert.equal(r.value, 856); assert.equal(r.unit, "points");
});
ok("ocr parse percent-only and fraction", () => {
  assert.deepEqual(parseQuotaText("视频额度剩余 72%").value, 72);
  assert.equal(parseQuotaText("本月用量 已用 300 / 1000").value, 70);
  assert.equal(parseQuotaText("剩余积分 1,250").value, 1250);
  assert.equal(parseQuotaText("可用额度 ¥36.50").unit, "yuan");
});
ok("ocr parse rejects login page and years", () => {
  assert.equal(parseQuotaText("欢迎回来 登录您的账户 2026"), null);
  assert.equal(parseQuotaText(""), null);
  assert.equal(parseQuotaText(null), null);
});
ok("api quota shapes", () => {
  assert.equal(parseApiQuota(['{"data":{"quota":123456}}']).value, 123456);
  assert.equal(parseApiQuota(['{"hard_limit_usd":50}']).value, 50);
  assert.equal(parseApiQuota(['not json', '{"total_usage":1234}']).value, 12.34);
  assert.equal(parseApiQuota(['{"error":"unauthorized"}']), null);
});
ok("formatQuota + compareVersion", () => {
  assert.equal(formatQuota({ value: 856, unit: "points" }), "856积分");
  assert.equal(formatQuota({ value: 72, unit: "percent" }), "72%");
  assert.equal(compareVersion("0.2.0", "0.1.9"), 1);
  assert.equal(compareVersion("0.2.0", "0.2.0"), 0);
  assert.equal(compareVersion("0.1.0", "0.2.0"), -1);
});
ok("quota defaults cover video platforms, old state gains new platforms", () => {
  for (const id of ["libtv", "keling", "jimeng", "shumiao-api", "doubao", "muse"]) assert.ok(QUOTA_DEFAULTS[id].startsWith("https://"));
  const fb = { accounts: defaultAccounts(), tasks: [], platforms: PLATFORMS, queueDir: "Q", current: "muse-main" };
  const old = normalizeState({ accounts: defaultAccounts(), platforms: PLATFORMS.slice(0, 6), tasks: [], current: "muse-main", queueDir: "Q" }, fb);
  assert.ok(old.platforms.some(p => p.id === "libtv"));
  assert.ok(old.accounts.every(a => a.quotaUrl !== undefined));
});


ok("quotaLevel traffic light + stale", () => {
  const now = Date.parse("2026-12-23T12:00:00Z");
  assert.equal(quotaLevel({ quota: 80, quotaAt: "2026-12-23T11:30:00Z" }, now).level, "ok");
  assert.equal(quotaLevel({ quota: 15, quotaAt: "2026-12-23T11:30:00Z" }, now).level, "low");
  assert.equal(quotaLevel({ quota: 0, quotaAt: "" }, now).level, "unknown"); // unconfirmed zero
  assert.equal(quotaLevel({ quota: 0, quotaZeroConfirmed: true, quotaAt: "" }, now).level, "empty");
  assert.equal(quotaLevel({ quotaValue: 50, quotaUnit: "points", quotaAt: "2026-12-23T11:00:00Z" }, now).level, "low");
  assert.equal(quotaLevel({ quota: 80, quotaAt: "2026-12-23T08:00:00Z" }, now).stale, true);
});
ok("normalizeState seeds three sub accounts once", () => {
  const old = JSON.stringify({ accounts: [{ id: "muse-main", name: "Muse主控", platform: "muse" }], tasks: [], platforms: [], current: "muse-main" });
  const s1 = normalizeState(old);
  assert.equal(s1.accounts.filter(a => ["胡政翰","胡怡君","高政翰"].includes(a.name)).length, 3);
  const s2 = normalizeState(JSON.stringify(s1));
  assert.equal(s2.accounts.filter(a => a.name === "胡政翰").length, 1);
});
ok("handoff says use tokens not free quota", () => {
  assert.ok(buildHandoff({ task: "T" }).includes("默认使用词元"));
});
ok("sidebar collapsed state persists in normalizeState", () => {
  const s1 = normalizeState(JSON.stringify({ accounts:[{id:"muse-main",name:"Muse主控"}], tasks:[], platforms:[], current:"muse-main", ui:{leftCollapsed:true,rightCollapsed:false} }));
  assert.equal(s1.ui.leftCollapsed, true); assert.equal(s1.ui.rightCollapsed, false);
  assert.equal(normalizeState("{}").ui.leftCollapsed, false);
});
{
  const plain = new TextEncoder().encode("profiles-backup-test");
  const enc = await encryptBackup(plain, "password123");
  assert.ok(!enc.includes("profiles-backup-test"));
  const dec = await decryptBackup(enc, "password123");
  assert.equal(new TextDecoder().decode(dec), "profiles-backup-test");
  await assert.rejects(() => decryptBackup(enc, "wrong-password"));
  await assert.rejects(() => encryptBackup(plain, "short"));
  n++; console.log("PASS encrypted backup roundtrip + wrong password rejected");
}

// ---- batch2 ----
ok("low quota demoted in routing",()=>{const a=defaultAccounts();a.find(x=>x.id==="muse-hu-zhenghan").quota=10;
  assert.equal(routeAccount(a,"生视频").id,"muse-hu-yijun");});
ok("account reorder persists order",()=>{const a=defaultAccounts();moveAccount(a,"doubao-video-1",1);
  assert.equal(sortedAccounts(a)[1].id,"doubao-video-1");assert.equal(a.find(x=>x.id==="doubao-video-1").order,1);});
ok("groups and search",()=>{const a=defaultAccounts();a[1].group="视频组";a[1].tags=["漫剧"];a[1].note="主力";
  assert.ok(groupAccounts(a)["视频组"]);assert.equal(searchAll(a,[],"漫剧").accounts.length,1);});
ok("retry goes to other account + version chain",()=>{const a=defaultAccounts();
  const t={id:"t1",title:"镜1",capability:"生视频",accountId:"muse-hu-zhenghan",version:1};
  const r=makeRetry(t,a,[]);assert.notEqual(r.accountId,t.accountId);assert.equal(r.version,2);
  assert.equal(versionChain([t,r],r).length,2);});
ok("result files parsed and attached",()=>{const t={results:[]};
  attachResults(t,"成片 E:\\out\\ep1.mp4 和 https://x.cn/a.png");
  assert.equal(t.results.length,2);assert.equal(parseResultFiles("no file").length,0);});
ok("health issues + forecast",()=>{const a=defaultAccounts();a[1].quota=5;a[2].quotaFail=3;
  const h=healthIssues(a);assert.ok(h.some(x=>/额度低/.test(x.issue)));assert.ok(h.some(x=>/抓取失败/.test(x.issue)));
  const fresh=new Date().toISOString();assert.equal(forecastShots({quotaValue:700,quotaUnit:"points",quotaAt:fresh}),10);assert.equal(forecastShots({quota:50,quotaAt:fresh}),10);});
ok("daily report + board",()=>{const today=localDateStr(new Date());
  const tasks=[{createdAt:new Date().toISOString(),status:"done",capability:"生视频",accountName:"胡政翰"},
    {createdAt:new Date().toISOString(),status:"blocked",capability:"生图",accountName:"胡怡君"}];
  const r=dailyReport(tasks,[{at:new Date().toISOString(),delta:-30}],today);
  assert.equal(r.total,2);assert.equal(r.quotaConsumed,30);assert.equal(progressBoard(tasks).blocked.length,1);});
ok("batch plan spreads three subs",()=>{const plan=batchPlan(defaultAccounts(),"生视频",6,[]);
  assert.equal(plan.length,6);assert.equal(new Set(plan.map(x=>x.id)).size,3);});
ok("relay prompt + op log + config roundtrip",()=>{assert.ok(buildRelayPrompt("选题","胡政翰","").includes("接力讨论"));
  const st=normalizeState("{}");logOp(st,"派单 镜1");assert.equal(st.opLog.length,1);
  st.accounts[0].apiKey="secret";const cfg=exportConfig(st);assert.ok(!cfg.includes("secret"));
  assert.equal(importConfig(cfg).accounts.length,st.accounts.length);});
import { accountAvatarLabel, isAvatarDataUrl, squareCrop } from "../src/logic.js";
ok("avatar labels distinguish same-platform accounts", () => {
  assert.equal(accountAvatarLabel("胡政翰"), "胡政");
  assert.equal(accountAvatarLabel("胡怡君"), "胡怡");
  assert.equal(accountAvatarLabel("高政翰"), "高政");
  assert.equal(accountAvatarLabel("Muse主控"), "主控");
  assert.equal(accountAvatarLabel("ChatGPT"), "Ch");
  assert.equal(accountAvatarLabel("豆包"), "豆包");
  assert.equal(accountAvatarLabel(""), "?");
});
ok("avatar data url validation rejects remote/oversized", () => {
  assert.ok(isAvatarDataUrl("data:image/png;base64,iVBORw0KGgo="));
  assert.ok(!isAvatarDataUrl("https://example.com/a.png"));
  assert.ok(!isAvatarDataUrl("data:image/png;base64," + "A".repeat(200001)));
  assert.ok(!isAvatarDataUrl(null));
  const s = normalizeState(JSON.stringify({ accounts: [{ id: "x", name: "x", avatar: "https://evil/a.png" }] }), null);
  assert.equal(s.accounts[0].avatar, undefined);
});
ok("square crop clamps to screenshot", () => {
  assert.deepEqual(squareCrop(10, 10, 50, 30, 200, 200), { x: 10, y: 10, side: 30 });
  assert.deepEqual(squareCrop(190, 190, 50, 50, 200, 200), { x: 150, y: 150, side: 50 });
  assert.deepEqual(squareCrop(100, 100, -40, -40, 200, 200), { x: 60, y: 60, side: 40 });
});

ok("quota failure classification never fakes dropped login",()=>{
  assert.equal(classifyQuotaFailure("欢迎使用 请扫码登录后继续").kind,"login");
  assert.equal(classifyQuotaFailure("新建对话 历史记录 设置 模型选择 帮助中心 反馈").kind,"no-number");
  assert.equal(classifyQuotaFailure("").kind,"capture");
  assert.equal(classifyQuotaFailure("登录").kind,"capture"); // bare word != login page
});
ok("health merges per account, old generic error not login",()=>{
  const a=defaultAccounts();
  const hu=a.find(x=>x.id==="muse-hu-zhenghan");
  hu.quotaFail=3; hu.quotaError="页面上没识别到额度数字(可能未登录或额度不在这一页)"; hu.quotaAt="";
  const h=healthIssues(a).filter(x=>x.id===hu.id);
  assert.equal(h.length,1);
  assert.ok(/页面没显示额度数字/.test(h[0].issue));
  assert.ok(!/疑似掉登录/.test(h[0].issue));
  assert.ok(!/超过2小时/.test(h[0].issue));
  hu.quotaErrorKind="login";
  assert.ok(/疑似掉登录/.test(healthIssues(a).find(x=>x.id===hu.id).issue));
});
ok("grab summary names successes and failure reasons",()=>{
  const t=grabSummaryText([
    {name:"LibTV",ok:true,quotaText:"剩余 856 积分"},
    {name:"胡政翰",ok:false,error:"页面没显示额度数字(不等于掉登录)"},
    {name:"豆包",ok:false,error:"抓取超时"},
    {name:"ChatGPT",ok:false,error:"API没返回额度"},
    {name:"高政翰",ok:false,error:"截图异常"},
  ]);
  assert.ok(t.includes("成功 1 个")&&t.includes("LibTV 剩余 856 积分"));
  assert.ok(t.includes("失败 4 个")&&t.includes("胡政翰(页面没显示额度数字")&&t.includes("等"));
  assert.equal(grabSummaryText([]),"额度抓取完成:成功 0 个");
});
ok("fake zero never overwrites: weak keyword/API default 0 rejected, true zero kept",()=>{
  assert.equal(parseQuotaText("积分商城 0 消息 额度入口"),null);
  assert.equal(parseQuotaText("已用 0%").value,100); // used-percent converts to remaining
  assert.equal(parseQuotaText("剩余积分 0").value,0);
  assert.equal(parseQuotaText("剩余积分 0").explicitZero,true);
  assert.equal(parseQuotaText("当前积分 0积分").value,0);
  assert.equal(parseQuotaText("已用 100%").value,0);
  assert.equal(parseQuotaText("剩余 0 / 1000 积分").value,0);
  assert.equal(parseApiQuota(['{"data":{"quota":0,"balance":0}}']),null);
  assert.equal(acceptQuota({value:0,unit:"points"}),null);
  assert.equal(acceptQuota({value:0,unit:"points",explicitZero:true}).value,0);
  assert.equal(acceptQuota({value:856,unit:"points"}).value,856);
});
ok("legacy fake zero repaired to unknown, confirmed zero stays empty",()=>{
  const st=normalizeState({accounts:[{id:"x",name:"胡政翰",platform:"muse",capability:"生视频",status:"quota_empty",quota:0,quotaValue:0,quotaText:"0积分",quotaAt:"2026-12-23T14:00:00",url:"https://muse.ai/"}],current:"x"});
  const a=st.accounts.find(v=>v.id==="x");
  assert.equal(a.quota,null); assert.equal(a.quotaValue,null); assert.equal(a.status,"available");
  assert.equal(quotaLevel(a).level,"unknown");
  const st2=normalizeState({accounts:[{id:"y",name:"LibTV",platform:"libtv",capability:"生视频",status:"quota_empty",quota:0,quotaValue:0,quotaText:"0积分",quotaZeroConfirmed:true,quotaAt:new Date().toISOString(),url:"https://www.liblib.tv/"}],current:"y"});
  assert.equal(quotaLevel(st2.accounts.find(v=>v.id==="y")).level,"empty");
  assert.ok(defaultAccounts().every(v=>v.quota===null));
});

// ---- local Windows apps (v0.4.13) ----
ok("local defaults: workbuddy/codex local, doubao web until switched",()=>{
  const a=defaultAccounts();
  assert.equal(a.find(x=>x.id==="workbuddy-1").kind,"local");
  assert.equal(a.find(x=>x.id==="codex-local").kind,"local");
  assert.equal(a.find(x=>x.id==="doubao-video-1").kind,"web");
  assert.ok(LOCAL_APP_HINTS.workbuddy.includes("workbuddy"));
  assert.ok(LOCAL_APP_HINTS.doubao.includes("豆包"));
});
ok("legacy migration: empty-url workbuddy -> local, doubao web kept, fields preserved",()=>{
  const st=normalizeState({accounts:[
    {id:"wb",name:"WorkBuddy",platform:"workbuddy",capability:"写文",status:"quota_empty",quota:0,quotaFail:5,url:"",note:"keep-me"},
    {id:"db",name:"豆包",platform:"doubao",capability:"生视频",status:"busy",quota:null,url:"https://www.doubao.com/chat/"},
    {id:"muse-main",name:"Muse主控",platform:"muse",capability:"主控",status:"available",quota:null,url:"https://muse.ai/"},
  ],current:"wb"});
  const wb=st.accounts.find(x=>x.id==="wb"), db=st.accounts.find(x=>x.id==="db");
  assert.equal(wb.kind,"local"); assert.equal(wb.note,"keep-me");
  assert.equal(wb.quotaFail,0); assert.equal(wb.status,"available");
  assert.equal(db.kind,"web"); assert.equal(db.url,"https://www.doubao.com/chat/");
  assert.equal(st.current,"wb");
});
ok("doubao switched to local keeps registration, quota unknown never 0",()=>{
  const st=normalizeState({accounts:[
    {id:"db",name:"豆包",platform:"doubao",capability:"生视频",status:"available",quota:null,kind:"local",url:"https://www.doubao.com/chat/",localPath:"C:\\Apps\\Doubao\\Doubao.exe"},
  ],current:"db"});
  const db=st.accounts.find(x=>x.id==="db");
  assert.equal(isLocalAccount(db),true);
  assert.equal(quotaLevel(db).level,"unknown");
  assert.equal(quotaLevel(db).stale,false);
  assert.equal(forecastShots(db),null);
  assert.ok(localAccountLabel(db,true).includes("本地版 · 额度未知 · 运行中"));
  assert.ok(localAccountLabel(db,false).includes("未运行"));
  assert.ok(localAccountLabel(db,null).includes("运行状态未知"));
  assert.ok(!localAccountLabel(db,true).includes("0"));
});
ok("local accounts skip health quota issues, routing ignores unknown quota",()=>{
  const a=defaultAccounts();
  const wb=a.find(x=>x.id==="workbuddy-1");
  wb.quotaFail=9; wb.quotaAt="2020-01-01T00:00:00"; wb.quota=0;
  assert.ok(!healthIssues(a).some(x=>x.id==="workbuddy-1"));
  assert.equal(routeAccount(a,"写文").id,"workbuddy-1");
  const db=a.find(x=>x.id==="doubao-video-1");
  db.kind="local"; db.status="available"; db.quota=0;
  for(const x of a.filter(x=>x.platform==="muse"&&x.id!=="muse-main")) x.status="busy";
  assert.equal(routeAccount(a,"生视频").id,"doubao-video-1");
});
ok("local path validation: exe/lnk absolute only",()=>{
  assert.equal(isLocalAppPath("C:\\Program Files\\WorkBuddy\\WorkBuddy.exe"),true);
  assert.equal(isLocalAppPath("E:\\apps\\豆包.lnk"),true);
  assert.equal(isLocalAppPath("WorkBuddy.exe"),false);
  assert.equal(isLocalAppPath("C:\\apps\\run.bat"),false);
  assert.equal(isLocalAppPath(""),false);
  assert.equal(accountKind({platform:"antigravity",url:""}),"local");
  assert.equal(accountKind({platform:"muse",url:"https://muse.ai/"}),"web");
});
ok("update button labels: progress, ready, error, idle",()=>{
  assert.equal(updateButtonLabel(null),"检查更新");
  assert.equal(updateButtonLabel({phase:"downloading",version:"0.4.14",percent:42}),
               "下载新版 v0.4.14 42%(点取消)");
  assert.match(updateButtonLabel({phase:"ready",version:"0.4.14"}),/重启更新/);
  assert.match(updateButtonLabel({phase:"error",version:"0.4.14"}),/重试/);
});
// ---- identity alignment (v0.4.14) ----
ok("identity migration: legacy crossed labels start unverified, quota kept",()=>{
  const st=normalizeState({accounts:[
    {id:"muse-hu-yijun",name:"胡怡君",platform:"muse",capability:"生视频",status:"available",quota:42,url:"https://muse.ai/",note:"高政翰"},
    {id:"muse-gao-zhenghan",name:"高政翰",platform:"muse",capability:"生视频",status:"available",quota:7,url:"https://muse.ai/",note:"胡怡君"},
    {id:"muse-main",name:"Muse主控",platform:"muse",capability:"主控",status:"available",quota:null,url:"https://muse.ai/"}],
    current:"muse-main",tasks:[]});
  const hy=st.accounts.find(a=>a.id==="muse-hu-yijun");
  assert.equal(hy.identityName,"胡怡君"); assert.equal(hy.identityStatus,"unverified");
  assert.equal(hy.identityVerifiedAt,""); assert.equal(hy.quota,42); assert.equal(hy.note,"高政翰");
  assert.equal(identityLabel(hy).text,"身份未核对");
});
ok("identity swap: labels move, profile id + quota stay, both verified",()=>{
  const a={id:"p1",name:"胡怡君",identityName:"胡怡君",note:"高政翰",quota:42,identityStatus:"mismatch",identityVerifiedAt:""};
  const b={id:"p2",name:"高政翰",identityName:"高政翰",note:"胡怡君",quota:7,identityStatus:"unverified",identityVerifiedAt:""};
  assert.equal(swapAccountIdentity(a,b,"2026-12-25T08:00:00.000Z"),true);
  assert.equal(a.id,"p1"); assert.equal(a.quota,42); assert.equal(a.name,"高政翰");
  assert.equal(a.identityName,"高政翰"); assert.equal(a.note,"胡怡君");
  assert.equal(b.id,"p2"); assert.equal(b.quota,7); assert.equal(b.name,"胡怡君");
  assert.equal(a.identityStatus,"verified"); assert.equal(b.identityStatus,"verified");
  assert.equal(a.identityVerifiedAt,"2026-12-25T08:00:00.000Z");
  assert.match(identityLabel(a).text,/身份已核对 12-25/);
  assert.equal(swapAccountIdentity(a,a),false);
});
ok("identity rename: actual name locks, duplicate refused",()=>{
  const accs=defaultAccounts();
  const hy=accs.find(a=>a.id==="muse-hu-yijun");
  const dup=renameAccountIdentity(accs,hy,"高政翰");
  assert.equal(dup.ok,false); assert.match(dup.error,/交换名字/);
  assert.equal(hy.name,"胡怡君");
  const r=renameAccountIdentity(accs,hy,"胡怡君新号","2026-12-25T08:00:00.000Z");
  assert.equal(r.ok,true); assert.equal(hy.name,"胡怡君新号");
  assert.equal(hy.identityName,"胡怡君新号"); assert.equal(hy.identityStatus,"verified");
});
ok("mismatch excluded from auto routing, unverified still routable",()=>{
  const a=defaultAccounts();
  markIdentityMismatch(a.find(x=>x.id==="muse-hu-zhenghan"));
  assert.equal(identityStatusOf(a[1]),"mismatch");
  assert.match(identityLabel(a[1]).text,/身份对不上/);
  assert.equal(routeAccount(a,"生视频").id,"muse-hu-yijun"); // unverified ok
  for(const x of a.filter(x=>x.platform==="muse"&&x.id!=="muse-main")) markIdentityMismatch(x);
  assert.equal(routeAccount(a,"生图"),null); // fallback pool also blocked
  const h=healthIssues(a);
  assert.ok(h.some(x=>/身份对不上/.test(x.issue)));
});
ok("verify locks identity with date",()=>{
  const a=defaultAccounts()[1];
  verifyIdentity(a,"2026-12-25T08:00:00.000Z");
  assert.equal(a.identityStatus,"verified");
  assert.equal(identityLabel(a).text,"身份已核对 12-25");
});
ok("pipeline: reviewer != producer, chatgpt first, mismatch skipped",()=>{
  const a=defaultAccounts();
  const r=pickReviewer(a,"muse-hu-zhenghan");
  assert.equal(r.id,"chatgpt-review-1"); assert.notEqual(r.id,"muse-hu-zhenghan");
  markIdentityMismatch(a.find(x=>x.id==="chatgpt-review-1"));
  assert.equal(pickReviewer(a,"muse-hu-zhenghan").platform,"muse");
});
ok("dispatch requires acceptance criteria",()=>{
  assert.equal(validateDispatch({title:"x",acceptance:""}).ok,false);
  assert.match(validateDispatch({title:"x",acceptance:" "}).error,/验收标准/);
  assert.equal(validateDispatch({title:"x",acceptance:"5秒竖屏"}).ok,true);
});
ok("no acceptance, no close; checklist + evidence gate",()=>{
  const t={status:"running",acceptance:"脸不漂;台词对"};
  assert.equal(canCloseTask(t,[true,true],true).ok,false);
  t.status="review";
  const full=acceptanceItems(t).map(()=>true);
  assert.equal(canCloseTask(t,[true,false],true).ok,false);
  assert.equal(canCloseTask(t,full,false).ok,false);
  assert.equal(canCloseTask(t,full,true).ok,true);
  assert.ok(acceptanceItems(t).includes("脸不漂"));
});
ok("review handoff + return pack four parts",()=>{
  const t={title:"镜5",accountName:"胡政翰",reviewerName:"ChatGPT",acceptance:"脸不漂",result:"E:/out.mp4"};
  const h=buildReviewHandoff(t);
  assert.ok(h.includes("验收标准")&&h.includes("E:/out.mp4")&&h.includes("谁审")===false);
  assert.deepEqual(parseReturnPack("产出:x 证据:y").missing,["未验证","待定"]);
  assert.equal(parseReturnPack("产出 证据 未验证 待定").ok,true);
});
ok("rework keeps version history + opinion + reviewer",()=>{
  const a=defaultAccounts();
  const t={id:"t1",title:"镜5",capability:"生视频",accountId:"muse-hu-zhenghan",accountName:"胡政翰",
    status:"review",version:1,acceptance:"脸不漂",reviewerId:"chatgpt-review-1",reviewerName:"ChatGPT",result:"v1.mp4"};
  const r=reworkTask(t,"手不对,重做",a,[]);
  assert.equal(r.version,2); assert.equal(r.parentId,"t1");
  assert.equal(r.reviewerName,"ChatGPT"); assert.equal(r.history.length,1);
  assert.equal(r.history[0].opinion,"手不对,重做");
  assert.ok(r.handoff.includes("审查意见"));
});
ok("knowledge gates G0-G4 + seven items + batch gate",()=>{
  assert.equal(SAMPLE_SEVEN.length,7);
  const v={capability:"生视频",acceptance:"脸不漂",status:"review"};
  assert.deepEqual(acceptanceItems(v).slice(0,7),SAMPLE_SEVEN);
  assert.equal(gateOf(v),"G2样片待判"); assert.equal(outerState(v),"进行创作");
  assert.equal(outerState({status:"done"}),"结束创作");
  assert.equal(validateBatch(5,false).ok,false);
  assert.match(validateBatch(5,false).error,/G3批量门禁/);
  assert.equal(validateBatch(5,true).ok,true);
  assert.equal(validateBatch(1,false).ok,true);
});
ok("rename display: identity/quota untouched, badge red on mismatch",()=>{
  const a=defaultAccounts(); const hy=a.find(x=>x.id==="muse-hu-yijun");
  hy.identityName="高政翰"; hy.quotaValue=14; hy.quotaUnit="points";
  assert.equal(identityBadge(hy).status,"mismatch");
  assert.match(identityBadge(hy).text,/实际登录:高政翰/);
  const r=renameDisplayName(a,hy,"视频2号");
  assert.equal(r.ok,true); assert.equal(hy.name,"视频2号");
  assert.equal(hy.identityName,"高政翰"); assert.equal(hy.quotaValue,14);
  assert.equal(renameDisplayName(a,hy,"胡政翰").ok,false); // dup display refused
  assert.equal(renameDisplayName(a,hy,"  ").ok,false);
});
ok("renamed seed account not resurrected by normalizeState",()=>{
  const a=defaultAccounts(); a.find(x=>x.id==="muse-hu-zhenghan").name="视频1号";
  const st=normalizeState(JSON.stringify({accounts:a,tasks:[],current:"muse-main"}));
  assert.equal(st.accounts.filter(x=>x.id==="muse-hu-zhenghan").length,1);
  assert.equal(st.accounts.some(x=>x.name==="胡政翰"),false);
});
ok("stale quota: no forecast, align targets named, local time label",()=>{
  const a=defaultAccounts(); const hz=a.find(x=>x.id==="muse-hu-zhenghan");
  hz.quota=100; hz.quotaAt="2026-12-25T00:02:00.000Z";
  assert.equal(forecastShots(hz),null);
  assert.ok(alignTargets(a).some(x=>x.id==="muse-hu-zhenghan"));
  assert.match(quotaTimeLabel(hz),/^12-25 \d{2}:\d{2}$/);
  assert.equal(quotaTimeLabel({quotaAt:""}),"");
});
console.log("ALL TESTS PASS", n);
// Release gate (version drift / ASCII installer / update+migration safeguards).
// CI already runs this file, so the gate blocks bad builds with no workflow change.
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
// fileURLToPath, not .pathname: pathname yields "/D:/..." on Windows.
execFileSync(process.execPath, [fileURLToPath(new URL("./release-gate.mjs", import.meta.url))], { stdio: "inherit" });

