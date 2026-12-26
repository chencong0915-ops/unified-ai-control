// Blackbox: headless Chromium (CDP) real clicks on src/index.html.
// Usage: CHROME_BIN=/path/to/chrome node tests/blackbox.mjs [screenshot.png]
import { spawn } from "node:child_process";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const chrome = process.env.CHROME_BIN
  || `${process.env.HOME}/.cache/ms-playwright/chromium-1260/chrome-linux64/chrome`;
const shot = process.argv[2] || "/tmp/uac-blackbox.png";
const port = 9333;
// ES modules are CORS-blocked on file://; serve src/ over localhost like Tauri does.
const server = http.createServer((req,res)=>{
  const f = path.join(root,"src", req.url==="/"?"index.html":decodeURIComponent(req.url.split("?")[0]));
  fs.readFile(f,(e,d)=>{ if(e){res.writeHead(404);res.end();return;}
    res.writeHead(200,{"Content-Type":f.endsWith(".js")?"text/javascript":"text/html"});res.end(d); });
});
await new Promise(r=>server.listen(0,"127.0.0.1",r));
const httpPort = server.address().port;
const proc = spawn(chrome, ["--headless=new", "--no-sandbox", "--disable-gpu",
  `--remote-debugging-port=${port}`, "--window-size=1440,900", "about:blank"],
  { stdio: "ignore" });
const sleep = ms => new Promise(r => setTimeout(r, ms));
let fails = 0, n = 0;
const check = (name, cond, detail = "") => {
  if (cond) { n++; console.log("PASS blackbox:", name); }
  else { fails++; console.log("FAIL blackbox:", name, detail); }
};
try {
  let targets;
  for (let i = 0; i < 50; i++) {
    try { targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json(); break; }
    catch { await sleep(200); }
  }
  const ws = new WebSocket(targets[0].webSocketDebuggerUrl);
  await new Promise(r => ws.onopen = r);
  let id = 0; const pending = new Map(); const errors = [];
  ws.onmessage = e => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
    if (m.method === "Runtime.exceptionThrown")
      errors.push(m.params.exceptionDetails?.exception?.description || "exception");
  };
  const send = (method, params = {}) => new Promise(r => {
    pending.set(++id, r); ws.send(JSON.stringify({ id, method, params }));
  });
  const ev = async expr => {
    const m = await send("Runtime.evaluate",
      { expression: expr, returnByValue: true, awaitPromise: true });
    if (m.result?.exceptionDetails) throw new Error(JSON.stringify(m.result.exceptionDetails));
    return m.result?.result?.value;
  };
  await send("Runtime.enable"); await send("Page.enable");
  await send("Page.navigate", { url: `http://127.0.0.1:${httpPort}/index.html` });
  await sleep(1500);

  check("page loads, brand + version tag", await ev(
    `document.title.includes("山水相逢") && document.getElementById("verTag").textContent.includes("v")`),
    await ev(`document.title + " / " + document.getElementById("verTag")?.textContent`));
  check("accounts rendered incl 3 sub accounts", await ev(
    `["胡政翰","胡怡君","高政翰"].every(x=>document.getElementById("accounts").textContent.includes(x))`));
  check("quota bars + forecast rendered", await ev(
    `document.getElementById("accounts").textContent.includes("额度")`));
  check("avatars are two-char labels, not all M", await ev(
    `[...document.querySelectorAll("#accounts .avatar")].some(a=>a.textContent.trim().length>=2)`));

  check("expanded rail toggle is fixed-size, right-aligned", await ev(
    `(()=>{const b=document.getElementById("toggleLeft").getBoundingClientRect(),l=document.getElementById("leftBar").getBoundingClientRect();return b.width===42&&Math.abs(b.right-(l.left+document.getElementById("leftBar").clientWidth-12))<2})()`));
  const w0 = await ev(`document.getElementById("leftBar").offsetWidth`);
  await ev(`document.getElementById("toggleLeft").click()`);
  await sleep(300);
  const w1 = await ev(`document.getElementById("leftBar").offsetWidth`);
  check("left rail collapses narrower", w1 < w0, `${w0}->${w1}`);
  check("collapsed rail keeps clickable accounts", await ev(
    `document.querySelectorAll("#leftBar [data-acct]").length >= 3`));
  check("collapsed avatars fully inside rail, uniform radius, no double ring", await ev(
    `(()=>{const l=document.getElementById("leftBar"),lr=l.getBoundingClientRect();
      const avs=[...document.querySelectorAll("#leftBar .avatar")];
      if(!avs.length)return false;
      return avs.every(a=>{const r=a.getBoundingClientRect(),cs=getComputedStyle(a);
        return r.left>=lr.left+2&&r.right<=lr.left+l.clientWidth-2&&
          cs.borderTopLeftRadius===cs.borderTopRightRadius&&
          cs.borderTopRightRadius===cs.borderBottomRightRadius&&
          cs.boxShadow==="none"})})()`),
    await ev(`(()=>{const l=document.getElementById("leftBar");return l.clientWidth+" "+[...document.querySelectorAll("#leftBar .avatar")].map(a=>Math.round(a.getBoundingClientRect().right-l.getBoundingClientRect().left)).join(",")})()`));
  check("collapsed hub is single AI平台整合 entry, no platform icons", await ev(
    `(()=>{const e=document.getElementById("hubEntry"),ps=document.getElementById("plats");
      return e&&e.offsetParent!==null&&e.textContent.includes("平台")&&
        getComputedStyle(ps).display==="none"})()`));
  await ev(`document.getElementById("hubEntry").click()`);
  await sleep(300);
  check("clicking hub entry expands rail with platforms", await ev(
    `!document.getElementById("leftBar").classList.contains("collapsed")&&document.getElementById("plats").offsetParent!==null`));
  await ev(`document.getElementById("toggleLeft").click()`);
  await sleep(300);
  check("collapsed rail toggle fixed-size and centered", await ev(
    `(()=>{const b=document.getElementById("toggleLeft").getBoundingClientRect(),l=document.getElementById("leftBar").getBoundingClientRect();
      return b.width===42&&Math.abs((b.left+b.width/2)-(l.left+document.getElementById("leftBar").clientWidth/2))<2})()`));
  const sc = await send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(shot.replace(/\.png$/, "-collapsed.png"), Buffer.from(sc.result.data, "base64"));
  await ev(`document.getElementById("toggleRight").click()`);
  await sleep(300);
  check("right rail collapses", await ev(
    `document.getElementById("rightBar").classList.contains("collapsed")`));
  await ev(`document.getElementById("toggleLeft").click();document.getElementById("toggleRight").click()`);
  await sleep(300);
  check("rails expand back", await ev(
    `!document.getElementById("leftBar").classList.contains("collapsed")`));


  // Local Windows apps (v0.4.13): WorkBuddy local by default, quota unknown
  check("workbuddy shown as Windows local, quota unknown not 0", await ev(
    `(()=>{const t=document.querySelector('[data-acct="workbuddy-1"]')?.textContent||"";
      return t.includes("Windows本地版")&&t.includes("本地版 · 额度未知")&&!t.includes("额度 0")})()`),
    await ev(`document.querySelector('[data-acct="workbuddy-1"]')?.textContent`));
  await ev(`document.querySelector('[data-acct="workbuddy-1"]').click()`);
  await sleep(400);
  check("clicking local account shows launcher panel", await ev(
    `(()=>{const t=document.getElementById("placeholder").textContent;
      return t.includes("Windows 本地版")&&t.includes("半自动")&&t.includes("单实例单登录")
        &&!!document.getElementById("localOpen")&&!!document.getElementById("localDetect")
        &&!!document.getElementById("localPick")})()`),
    await ev(`document.getElementById("placeholder").textContent.slice(0,160)`));
  await ev(`document.getElementById("btnAddAcct").click()`);
  await sleep(300);
  check("add account offers web/local kind", await ev(
    `(()=>{const k=document.getElementById("fKind");
      return !!k&&[...k.options].some(o=>o.value==="local")&&!!document.getElementById("fDetect")})()`));
  await ev(`document.getElementById("fPlat").value="doubao";document.getElementById("fPlat").dispatchEvent(new Event("change"))`);
  await sleep(200);
  check("doubao add defaults to local kind", await ev(
    `document.getElementById("fKind").value==="local"&&document.getElementById("fLocalRow").style.display!=="none"`));
  await ev(`document.getElementById("fCancel").click()`);
  await sleep(200);
  await ev(`document.getElementById("btnManage").click()`);
  await sleep(300);
  check("manage modal can switch doubao web/local + bind exe", await ev(
    `(()=>{const k=document.querySelector('[data-kind="doubao-video-1"]');
      return !!k&&k.value==="web"&&!!document.querySelector('[data-localpath="doubao-video-1"]')
        &&!!document.querySelector('[data-localdetect="workbuddy-1"]')
        &&!!document.querySelector('[data-localpick="workbuddy-1"]')})()`));
  await ev(`document.getElementById("mCancel").click()`);
  await sleep(200);

  // Dispatch: open new-task, preview routing, create task
  await ev(`document.getElementById("newTask")?.click() || [...document.querySelectorAll("button")].find(b=>b.textContent.includes("派单"))?.click()`);
  await sleep(400);
  check("dispatch dialog opens with route preview", await ev(
    `!!document.getElementById("tTitle")`),
    await ev(`document.getElementById("modal")?.textContent.slice(0,80)`));
  await ev(`(()=>{const t=document.getElementById("tTitle");t.value="门禁黑盒派单";t.dispatchEvent(new Event("input",{bubbles:true}));document.getElementById("tAcc").value="产出回主号验收";})()`);
  await sleep(300);
  check("route preview names an account", await ev(
    `(document.getElementById("routePreview")?.textContent||"").length>0`),
    await ev(`document.getElementById("routePreview")?.textContent`));
  await ev(`document.getElementById("tOk").click()`);
  await sleep(500);
  check("task created in pipeline board with reviewer", await ev(
    `(()=>{const t=document.getElementById("tasks").textContent;
      return t.includes("门禁黑盒派单")&&t.includes("进行中")&&t.includes("谁干:")&&t.includes("谁审:")})()`),
    await ev(`document.getElementById("tasks").textContent.slice(0,200)`));
  await ev(`document.querySelector('[data-act="done"]').click()`);
  await sleep(300);
  await ev(`document.getElementById("rBody").value="产出:/tmp/x.mp4 证据:截图 未验证:真机 待定:无";document.getElementById("rOk").click()`);
  await sleep(400);
  check("return pack moves task to review column", await ev(
    `(()=>{const t=document.getElementById("tasks").textContent;
      return t.includes("待验收")&&!!document.querySelector('[data-act="accept"]')})()`));
  await ev(`document.querySelector('[data-act="accept"]').click()`);
  await sleep(300);
  await ev(`document.getElementById("accOk").click()`);
  await sleep(300);
  check("unchecked acceptance cannot close (modal stays)", await ev(
    `!!document.getElementById("accOk")`));
  await ev(`document.querySelectorAll('[data-acc]').forEach(c=>c.checked=true);document.getElementById("accEvidence").checked=true;document.getElementById("accOk").click()`);
  await sleep(400);
  check("checked acceptance closes task to done column", await ev(
    `document.getElementById("tasks").textContent.includes("已完成")`));

  const s = await send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(shot, Buffer.from(s.result.data, "base64"));

  // v0.4.11-shape saved state migrates: WorkBuddy empty-url -> local,
  // doubao web kept, no fake zero quota.
  await ev(`localStorage.setItem("uac-state", JSON.stringify({accounts:[
    {id:"wb",name:"WorkBuddy",platform:"workbuddy",capability:"写文",status:"quota_empty",quota:0,quotaFail:5,url:"",note:"keep-me"},
    {id:"db",name:"豆包",platform:"doubao",capability:"生视频",status:"busy",quota:null,url:"https://www.doubao.com/chat/"},
    {id:"muse-main",name:"Muse主控",platform:"muse",capability:"主控",status:"available",quota:null,url:"https://muse.ai/"}
  ],current:"wb",tasks:[]}))`);
  await send("Page.reload");
  await sleep(1500);
  check("v0.4.11 state migrates in UI (wb local, doubao web, no fake 0)", await ev(
    `(()=>{const t=document.getElementById("accounts").textContent;
      return t.includes("Windows本地版")&&t.includes("本地版 · 额度未知")&&!t.includes("额度 0")})()`),
    await ev(`document.getElementById("accounts").textContent.slice(0,200)`));
  check("identity badge unverified + note labelled separately", await ev(
    `(()=>{const t=document.querySelector('[data-acct="muse-hu-yijun"]')?.textContent||"";
      return t.includes("身份未核对")})()`),
    await ev(`document.querySelector('[data-acct="muse-hu-yijun"]')?.textContent`));
  await ev(`document.getElementById("btnManage").click()`);
  await sleep(300);
  check("manage offers identity check per account", await ev(
    `!!document.querySelector('[data-idcheck="muse-hu-yijun"]')&&!!document.querySelector('[data-idcheck="muse-main"]')`));
  await ev(`document.querySelector('[data-idcheck="muse-hu-yijun"]').click()`);
  await sleep(400);
  check("identity check bar shows expected name + lock/mismatch", await ev(
    `(()=>{const t=document.getElementById("identityBar").textContent;
      return t.includes("应该是【胡怡君】")&&!!document.getElementById("idOk")&&!!document.getElementById("idBad")})()`),
    await ev(`document.getElementById("identityBar").textContent.slice(0,160)`));
  await ev(`document.getElementById("idBad").click()`);
  await sleep(300);
  check("mismatch offers swap + rename, badge turns mismatch", await ev(
    `(()=>{const t=document.querySelector('[data-acct="muse-hu-yijun"]').textContent;
      return t.includes("身份对不上")&&!!document.getElementById("idSwap")&&!!document.getElementById("idRenameBtn")})()`));
  await ev(`document.getElementById("idSwapSel").value="muse-gao-zhenghan";document.getElementById("idSwap").click()`);
  await sleep(300);
  check("swap aligns both labels, verified badges", await ev(
    `(()=>{const t=document.getElementById("accounts").textContent;
      const hy=document.querySelector('[data-acct="muse-hu-yijun"]').textContent;
      return hy.includes("高政翰")&&hy.includes("身份已核对")&&t.includes("胡怡君")})()`),
    await ev(`document.querySelector('[data-acct="muse-hu-yijun"]').textContent`));
  await ev(`document.getElementById("idClose").click()`);
  await sleep(200);
  check("align button present in left rail", await ev(
    `document.getElementById("btnAlign")?.textContent==="数据拉齐"`));
  await ev(`document.querySelector('[data-rename="muse-hu-zhenghan"]').click()`);
  await sleep(300);
  await ev(`document.getElementById("rnName").value="视频1号";document.getElementById("rnOk").click()`);
  await sleep(300);
  check("left-rail rename saves display, identity shown red separately", await ev(
    `(()=>{const t=document.querySelector('[data-acct="muse-hu-zhenghan"]').textContent;
      return t.includes("视频1号")&&t.includes("实际登录:胡政翰")})()`),
    await ev(`document.querySelector('[data-acct="muse-hu-zhenghan"]').textContent`));
  check("update button present, idle label", await ev(
    `document.getElementById("btnUpdate").textContent==="检查更新"`));

  check("no page JS exceptions", errors.length === 0, errors.join(" | ").slice(0, 200));
  ws.close();
} finally { proc.kill(); server.close(); }
console.log(fails ? `BLACKBOX FAILED ${fails}` : `BLACKBOX PASS ${n}`, "shot:", shot);
process.exit(fails ? 1 : 0);
