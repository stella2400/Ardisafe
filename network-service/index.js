// network-service/index.js — ArdiSafe v3
// Speed test usando Ookla speedtest CLI (ufficiale) con fallback HTTP parallelo

const express = require("express");
const os      = require("os");
const fs      = require("fs");
const http    = require("http");
const https   = require("https");
const { execSync, exec, execFile } = require("child_process");
const jwt     = require("jsonwebtoken");

const PORT       = process.env.PORT       || 3030;
const JWT_SECRET = process.env.JWT_SECRET || "changeme";
const app = express();

app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin",  "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type,Authorization");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});
app.use(express.json());

function auth(req, res, next) {
  const h = req.headers.authorization || "";
  const t = h.startsWith("Bearer ") ? h.slice(7) : null;
  if (!t) return res.status(401).json({ error: "Token mancante" });
  try { req.user = jwt.verify(t, JWT_SECRET); next(); }
  catch { res.status(401).json({ error: "Token non valido" }); }
}

let _cache = {
  status: "unknown", public_ip: null, isp: null, country: null, city: null,
  download_mbps: null, upload_mbps: null, ping_ms: null, gateway_ping_ms: null, jitter_ms: null,
  server_name: null, server_location: null, result_url: null,
  connected_devices: [], local_ip: null, gateway: null, iface: null,
  test_running: false, test_progress: 0, test_phase: "", last_test: null, error: null,
  method: null, // "ookla" | "http"
};

function run(cmd, timeout) { try { return execSync(cmd, { timeout: timeout||5000 }).toString().trim(); } catch { return ""; } }
function runAsync(cmd, timeout) { return new Promise(r => exec(cmd, { timeout: timeout||15000 }, (e,o) => r(e ? "" : o.trim()))); }

function getActiveInterface() {
  for (const [name, addrs] of Object.entries(os.networkInterfaces() || {})) {
    const ip4 = (addrs||[]).find(a => a.family==="IPv4" && !a.internal);
    if (ip4) return { name, address: ip4.address, netmask: ip4.netmask, mac: ip4.mac };
  }
  return null;
}
function getGateway() { const m = run("ip route show default 2>/dev/null").match(/via\s+(\d+\.\d+\.\d+\.\d+)/); return m?m[1]:null; }

// ── CHECK: speedtest binary available ────────────────────────
function hasOokla() {
  try { execSync("speedtest --version 2>/dev/null", { timeout: 3000 }); return true; } catch { return false; }
}

// ── OOKLA speedtest ───────────────────────────────────────────
// Uses official Speedtest CLI with --accept-license --accept-gdpr
// Returns { download_mbps, upload_mbps, ping_ms, jitter_ms, server_name, server_location, result_url, isp }
async function runOoklaTest() {
  return new Promise((resolve, reject) => {
    // First accept license silently
    exec("speedtest --accept-license --accept-gdpr --format=json --progress=no", 
      { timeout: 90000 },
      (err, stdout, stderr) => {
        if (err) { reject(new Error("Ookla error: " + (stderr||err.message).slice(0,200))); return; }
        try {
          const j = JSON.parse(stdout);
          // Ookla JSON format
          resolve({
            download_mbps:    +(j.download?.bandwidth * 8 / 1_000_000).toFixed(2),
            upload_mbps:      +(j.upload?.bandwidth   * 8 / 1_000_000).toFixed(2),
            ping_ms:          j.ping?.latency   != null ? +j.ping.latency.toFixed(2)   : null,
            jitter_ms:        j.ping?.jitter    != null ? +j.ping.jitter.toFixed(2)    : null,
            server_name:      j.server?.name    || null,
            server_location:  j.server?.location|| null,
            server_host:      j.server?.host    || null,
            isp:              j.isp             || null,
            result_url:       j.result?.url     || null,
          });
        } catch(e) { reject(new Error("Ookla parse error: " + e.message)); }
      }
    );
  });
}

// ── HTTP FALLBACK: parallel streams ──────────────────────────
function downloadStream(url, durationMs) {
  return new Promise(resolve => {
    const lib = url.startsWith("https") ? https : http;
    let bytes = 0; let done = false;
    const finish = () => { if (!done) { done = true; resolve(bytes); } };
    const timer = setTimeout(() => { try { req.destroy(); } catch {} finish(); }, durationMs + 1000);
    const req = lib.get(url, { timeout: durationMs + 3000, headers: { "User-Agent":"ArdiSafe/3.0","Cache-Control":"no-cache,no-store" } }, res => {
      if (res.statusCode !== 200) { clearTimeout(timer); finish(); return; }
      setTimeout(() => { try { req.destroy(); } catch {} clearTimeout(timer); finish(); }, durationMs);
      res.on("data", c => bytes += c.length);
      res.on("end",  () => { clearTimeout(timer); finish(); });
      res.on("error", () => { clearTimeout(timer); finish(); });
    });
    req.on("error", () => { clearTimeout(timer); finish(); });
    req.on("timeout", () => { try { req.destroy(); } catch {} clearTimeout(timer); finish(); });
  });
}

async function httpDownloadTest() {
  const URLS = [
    "https://speed.hetzner.de/100MB.bin",
    "https://proof.ovh.net/files/100Mb.dat",
    "http://speedtest.tele2.net/100MB.zip",
    "http://ipv4.download.thinkbroadband.com/100MB.zip",
  ];
  const PARALLEL = 6, DURATION = 10000, WARMUP = 2000;
  let workingUrl = null;
  for (const url of URLS) {
    const b = await downloadStream(url, 1500);
    if (b > 5000) { workingUrl = url; break; }
  }
  if (!workingUrl) return null;
  const t0 = Date.now();
  const counts = await Promise.all(Array.from({length:PARALLEL}, (_, i) =>
    new Promise(r => setTimeout(() => downloadStream(workingUrl, DURATION - i*100).then(r), i*80))
  ));
  const elapsed = (Date.now() - t0) / 1000;
  const total   = counts.reduce((a,b) => a+b, 0);
  const net     = Math.max(0, total * (1 - WARMUP/DURATION));
  const sec     = Math.max(1, elapsed - WARMUP/1000);
  const mbps    = (net * 8) / sec / 1_000_000;
  return mbps > 0.5 ? +mbps.toFixed(2) : null;
}

function uploadOne(host, path, ssl, data) {
  return new Promise(resolve => {
    const lib = ssl ? https : http;
    const req = lib.request({ hostname:host, path, method:"POST", timeout:10000,
      headers:{"Content-Type":"application/octet-stream","Content-Length":data.length,"User-Agent":"ArdiSafe/3.0"} },
      res => { res.resume(); resolve(res.statusCode < 500); });
    req.on("timeout", () => { req.destroy(); resolve(false); });
    req.on("error",   () => resolve(false));
    req.write(data); req.end();
  });
}

async function httpUploadTest() {
  const PARALLEL = 4, DURATION = 8000, CHUNK = 1.5 * 1024 * 1024;
  const eps = [["httpbin.org","/post",true],["ptsv3.com","/t/ardisafe/post",false]];
  let ep = null;
  for (const e of eps) { if (await uploadOne(e[0],e[1],e[2],Buffer.alloc(8000,"x"))) { ep=e; break; } }
  if (!ep) return null;
  const data = Buffer.alloc(CHUNK,"x");
  const t0 = Date.now(); let total = 0;
  async function stream() {
    while (Date.now() - t0 < DURATION) {
      if (!await uploadOne(ep[0],ep[1],ep[2],data)) break;
      total += data.length;
    }
  }
  await Promise.all(Array.from({length:PARALLEL}, stream));
  const sec = (Date.now()-t0)/1000;
  const mbps = total > 0 ? (total*8)/sec/1_000_000 : null;
  return mbps && mbps > 0.1 ? +mbps.toFixed(2) : null;
}

// ── Ping ──────────────────────────────────────────────────────
async function measurePing(host, count=8) {
  const out = await runAsync("ping -c "+count+" -i 0.2 -W 2 "+host+" 2>/dev/null", 20000);
  const m = out.match(/min\/avg\/max(?:\/mdev)?\s*=\s*([\d.]+)\/([\d.]+)\/([\d.]+)(?:\/([\d.]+))?/);
  if (!m) return { avg:null, jitter:null };
  return { avg:+parseFloat(m[2]).toFixed(2), jitter: m[4] ? +parseFloat(m[4]).toFixed(2) : +(parseFloat(m[3])-parseFloat(m[2])).toFixed(2) };
}

function checkOnline() {
  return new Promise(resolve => {
    const req = https.get("https://dns.google", { timeout:4000 }, () => { resolve(true); req.destroy(); });
    req.on("timeout", () => { resolve(false); req.destroy(); });
    req.on("error",   () => resolve(false));
  });
}

function getPublicIpInfo() {
  return new Promise(resolve => {
    const req = https.get("https://ipapi.co/json/", { timeout:6000, headers:{"User-Agent":"ArdiSafe/3.0"} }, res => {
      let d=""; res.on("data",c=>d+=c);
      res.on("end",()=>{ try{ const j=JSON.parse(d); resolve({ip:j.ip,isp:j.org,country:j.country_name,city:j.city}); }catch{ resolve(null); } });
    });
    req.on("timeout",()=>{ resolve(null); req.destroy(); });
    req.on("error",()=>resolve(null));
  });
}

async function getConnectedDevices() {
  const devs = [];
  try {
    const arp = fs.readFileSync("/proc/net/arp","utf8");
    for (const line of arp.split("\n").slice(1)) {
      const p = line.trim().split(/\s+/);
      if (p.length<4) continue;
      const ip=p[0], mac=p[3];
      if (!ip || mac==="00:00:00:00:00:00" || ip.startsWith("169.")) continue;
      devs.push({ ip, mac:mac.toUpperCase(), hostname:null });
    }
    for (const d of devs.slice(0,6)) {
      const out = await runAsync("host "+d.ip+" 2>/dev/null | head -1", 3000);
      if (out && out.includes("pointer")) d.hostname = out.split("pointer ").pop()?.replace(/\.$/, "")||null;
    }
  } catch {}
  return devs;
}

// ── MAIN TEST ─────────────────────────────────────────────────
async function runInternetTest() {
  if (_cache.test_running) return;
  _cache.test_running=true; _cache.error=null;
  const t0 = Date.now();
  try {
    _cache.test_phase="connectivity"; _cache.test_progress=3;
    const active=getActiveInterface(); const gw=getGateway();
    _cache.local_ip=active?.address; _cache.gateway=gw; _cache.iface=active?.name;
    const online = await checkOnline();
    _cache.status = online ? "online" : "offline"; _cache.test_progress=10;
    if (!online) { _cache.download_mbps=0; _cache.upload_mbps=0; _cache.ping_ms=null; _cache.error="Nessuna connessione internet"; _cache.last_test=new Date().toISOString(); return; }

    _cache.test_phase="ipinfo"; _cache.test_progress=12;
    const [ipInfo, pingGW] = await Promise.all([
      getPublicIpInfo(),
      gw ? measurePing(gw,4) : Promise.resolve({avg:null}),
    ]);
    if (ipInfo) { _cache.public_ip=ipInfo.ip; _cache.isp=ipInfo.isp; _cache.country=ipInfo.country; _cache.city=ipInfo.city; }
    _cache.gateway_ping_ms = pingGW.avg;
    _cache.test_progress=20;

    // Try Ookla first (most accurate)
    const ooklaAvail = hasOokla();
    console.log("🔧 Speedtest method:", ooklaAvail ? "Ookla CLI" : "HTTP parallel");

    if (ooklaAvail) {
      _cache.test_phase="speedtest_ookla"; _cache.test_progress=22;
      try {
        const res = await runOoklaTest();
        _cache.download_mbps  = res.download_mbps;
        _cache.upload_mbps    = res.upload_mbps;
        _cache.ping_ms        = res.ping_ms;
        _cache.jitter_ms      = res.jitter_ms;
        _cache.server_name    = res.server_name;
        _cache.server_location= res.server_location;
        _cache.result_url     = res.result_url;
        _cache.method         = "ookla";
        if (!_cache.isp && res.isp) _cache.isp = res.isp;
        _cache.test_progress  = 92;
      } catch(e) {
        console.warn("⚠️  Ookla failed:", e.message, "— falling back to HTTP");
        ooklaAvail && await httpFallback();
      }
    } else {
      await httpFallback();
    }

    async function httpFallback() {
      _cache.method = "http";
      _cache.test_phase="ping"; _cache.test_progress=22;
      const ping = await measurePing("8.8.8.8",8);
      _cache.ping_ms=ping.avg; _cache.jitter_ms=ping.jitter;
      _cache.test_progress=35;

      _cache.test_phase="download"; _cache.test_progress=37;
      _cache.download_mbps = await httpDownloadTest();
      _cache.test_progress=72;

      _cache.test_phase="upload"; _cache.test_progress=74;
      _cache.upload_mbps = await httpUploadTest();
      _cache.test_progress=92;
    }

    _cache.test_phase="devices"; _cache.test_progress=94;
    _cache.connected_devices = await getConnectedDevices();
    _cache.test_progress=100; _cache.test_phase="done";
    _cache.last_test=new Date().toISOString();
    console.log("✅ Test ("+(_cache.method||"?")+") in "+Math.round((Date.now()-t0)/1000)+"s — DL:"+_cache.download_mbps+" UL:"+_cache.upload_mbps+" Ping:"+_cache.ping_ms+"ms");
  } catch(e) {
    _cache.error=e.message; console.error("❌ Error:", e.message);
  } finally {
    _cache.test_running=false;
  }
}

// ── ENDPOINTS ─────────────────────────────────────────────────
app.get("/health", (req,res) => res.json({status:"ok",service:"network-service",uptime:process.uptime(),ookla:hasOokla()}));
app.get("/internet/status",      auth, (req,res) => res.json({..._cache}));
app.post("/internet/test",       auth, (req,res) => { if (!_cache.test_running) runInternetTest(); res.json({running:true,progress:_cache.test_progress,phase:_cache.test_phase}); });
app.get("/internet/test/status", auth, (req,res) => res.json({running:_cache.test_running,progress:_cache.test_progress,phase:_cache.test_phase,done:!_cache.test_running&&!!_cache.last_test}));
app.get("/network/info", auth, (req,res) => {
  let dns=[];
  try { const rc=fs.readFileSync("/etc/resolv.conf","utf8"); dns=rc.match(/^nameserver\s+(.+)$/gm)?.map(s=>s.replace("nameserver ","").trim())||[]; } catch {}
  res.json({active_interface:getActiveInterface(),gateway:getGateway(),dns_servers:dns,hostname:os.hostname(),platform:os.platform(),uptime:Math.floor(os.uptime())});
});

app.listen(PORT, "0.0.0.0", () => {
  console.log("🚀 Network Service porta "+PORT+" | Ookla:"+hasOokla());
  setTimeout(() => { console.log("🔄 Test iniziale..."); runInternetTest(); }, 5000);
});
