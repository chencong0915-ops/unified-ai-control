import assert from "node:assert";
import { defaultAccounts, routeAccount, buildHandoff, todaySummary } from "../src/logic.js";
const acc = defaultAccounts();
let n = 0; const ok = (name, fn) => { fn(); n++; console.log("PASS", name); };
ok("video routes to doubao first (busy last resort still chosen if only busy video? muse-video available wins)", () => {
  // doubao busy, muse-video-1 available -> available wins despite platform pref
  assert.equal(routeAccount(acc, "生视频").id, "muse-video-1");
});
ok("video routes to doubao when available", () => {
  const a = defaultAccounts(); a.find(x => x.id === "doubao-video-1").status = "available";
  assert.equal(routeAccount(a, "生视频").id, "doubao-video-1");
});
ok("image routes to muse-image", () => assert.equal(routeAccount(acc, "生图").id, "muse-image-1"));
ok("review routes to chatgpt", () => assert.equal(routeAccount(acc, "审查").id, "chatgpt-review-1"));
ok("code routes to codex", () => assert.equal(routeAccount(acc, "代码").id, "codex-local"));
ok("writing routes to workbuddy", () => assert.equal(routeAccount(acc, "写文").id, "workbuddy-1"));
ok("master never takes orders", () => assert.equal(routeAccount(acc, "主控"), null));
ok("offline and quota-empty skipped", () => {
  const a = defaultAccounts();
  a.find(x => x.id === "chatgpt-review-1").status = "offline";
  assert.equal(routeAccount(a, "审查"), null);
  const b = defaultAccounts();
  b.find(x => x.id === "muse-image-1").quota = 0;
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
console.log("ALL TESTS PASS", n);
