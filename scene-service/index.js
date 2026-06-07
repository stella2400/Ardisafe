// =============================================================
//  scene-service/index.js — ArdiSafe v3
//
//  Gestione Scene (Automatismi):
//    - Trigger: valore sensore / attuatore  OPPURE  fascia oraria
//    - Action:  comando IR (pulsante), ON/OFF attuatore, nessuna azione
//    - Evaluation: real-time via MQTT + cron ogni minuto
//
//  Schema Scene:
//    name, enabled, trigger (type, device, key, operator, value | time, days),
//    action (type, target, payload), lastTriggered, createdAt
//
//  Endpoints:
//    GET    /scenes              → lista scene
//    POST   /scenes              → crea scena
//    GET    /scenes/:id          → dettaglio
//    PUT    /scenes/:id          → modifica
//    PATCH  /scenes/:id/toggle   → abilita/disabilita
//    DELETE /scenes/:id          → elimina
//    GET    /scenes/:id/log      → log esecuzioni
//    GET    /health
// =============================================================

const express   = require("express");
const mongoose  = require("mongoose");
const mqtt      = require("mqtt");
const jwt       = require("jsonwebtoken");

const PORT       = process.env.PORT       || 3040;
const MONGO_URL  = process.env.MONGO_URL;
const MQTT_URL   = process.env.MQTT_URL   || "mqtt://mqtt-broker:1883";
const JWT_SECRET = process.env.JWT_SECRET || "changeme";

const app = express();
app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin",  "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type,Authorization");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});
app.use(express.json());

// ── AUTH ──────────────────────────────────────────────────────
function auth(req, res, next) {
  const h = req.headers.authorization || "";
  const t = h.startsWith("Bearer ") ? h.slice(7) : null;
  if (!t) return res.status(401).json({ error: "Token mancante" });
  try { req.user = jwt.verify(t, JWT_SECRET); next(); }
  catch { res.status(401).json({ error: "Token non valido" }); }
}

// ── SCHEMAS ───────────────────────────────────────────────────

// Trigger types:
//   "sensor"  → device MQTT value comparison
//   "time"    → time-of-day schedule

// Action types:
//   "ir_button"  → send IR button (remoteId + buttonId)
//   "actuator"   → send ON/OFF to a device
//   "none"       → log only

const sceneSchema = new mongoose.Schema({
  name:        { type: String, required: true },
  description: { type: String, default: "" },
  enabled:     { type: Boolean, default: true },

  // ── TRIGGER ──
  trigger: {
    type:     { type: String, enum: ["sensor", "time"], required: true },
    // sensor trigger fields
    ieeeAddr:     String,           // device IEEE address
    deviceName:   String,           // human label (display, may have spaces)
    friendlyName: String,           // MQTT friendlyName (may have underscores)
    key:          String,           // reading key (e.g. "contact", "temperature")
    operator:     { type: String, enum: ["eq","neq","gt","gte","lt","lte","change"] },
    value:        mongoose.Schema.Types.Mixed, // threshold value
    // time trigger fields
    time:         String,           // "HH:MM"
    days:         { type: [Number], default: [] }, // 0=dom..6=sab, [] = ogni giorno
  },

  // ── ACTION ──
  action: {
    type:       { type: String, enum: ["ir_button","actuator","none"], required: true },
    // ir_button
    remoteId:   String,
    remoteN:    String,             // display name
    buttonId:   String,
    buttonN:    String,             // display name
    ieeeAddr:   String,             // physical IR device
    // actuator
    deviceIeee: String,
    deviceName: String,
    command:    { type: String, enum: ["on","off","toggle"] },
  },

  // ── STATE ──
  lastTriggered: { type: Date, default: null },
  triggerCount:  { type: Number, default: 0 },
  createdAt:     { type: Date, default: Date.now },
  updatedAt:     { type: Date, default: Date.now },
});

const logSchema = new mongoose.Schema({
  sceneId:   { type: mongoose.Schema.Types.ObjectId, ref: "Scene", required: true },
  sceneName: String,
  triggered: { type: Date, default: Date.now },
  result:    { type: String, enum: ["ok","error","skipped"] },
  detail:    String,
});
logSchema.index({ sceneId: 1, triggered: -1 });
logSchema.index({ triggered: -1 });

const Scene    = mongoose.model("Scene",    sceneSchema);
const SceneLog = mongoose.model("SceneLog", logSchema);

// ── MQTT CLIENT ───────────────────────────────────────────────
let mqttClient = null;
// Cache last reading per device: { ieeeAddr: { key: value, ... } }
const _readings = {};
// Store last triggered time per scene to avoid re-triggering in same second
const _lastFired = {};

function connectMQTT() {
  mqttClient = mqtt.connect(MQTT_URL, { clientId: "ardisafe-scenes", reconnectPeriod: 3000 });
  mqttClient.on("connect", () => {
    console.log("📡 Scene engine connected to MQTT");
    mqttClient.subscribe("zigbee2mqtt/#");
    // Request device list for ieeeAddr→friendlyName mapping
    mqttClient.publish("zigbee2mqtt/bridge/request/devices", "");
  });
  mqttClient.on("message", async (topic, payload) => {
    if (!topic.startsWith("zigbee2mqtt/")) return;
    if (topic.endsWith("/set") || topic.endsWith("/get")) return;
    // Handle bridge/devices to build ieeeAddr→friendlyName mapping
    if (topic === "zigbee2mqtt/bridge/devices") {
      try {
        const devices = JSON.parse(payload.toString());
        if (Array.isArray(devices)) {
          devices.forEach(d => { if (d.ieee_address && d.friendly_name) _deviceMap[d.ieee_address] = d.friendly_name; });
        }
      } catch {}
      return;
    }
    if (topic.includes("/bridge")) return;
    const friendlyName = topic.replace("zigbee2mqtt/", "");
    try {
      const parsed = JSON.parse(payload.toString());
      // Snapshot BEFORE updating cache (needed for "change" detection)
      const oldData = { ...(_readings[friendlyName] || {}) };
      // Update reading cache
      updateReadingCache(friendlyName, parsed);
      // Evaluate sensor-type scenes
      await evaluateSensorScenes(friendlyName, parsed, oldData);
    } catch {}
  });
  mqttClient.on("error", e => console.error("❌ MQTT error:", e.message));
}

function updateReadingCache(friendlyName, data) {
  if (!_readings[friendlyName]) _readings[friendlyName] = {};
  Object.assign(_readings[friendlyName], data);
}

// On startup: also subscribe to device list to learn ieeeAddr → friendlyName mappings
const _deviceMap = {}; // ieeeAddr → friendlyName

// ── CONDITION EVALUATION ──────────────────────────────────────
function evaluateCondition(trigger, newData, oldData) {
  const { key, operator, value } = trigger;
  if (!key) return false;
  const current = newData[key];
  if (current === undefined) return false;

  // For action key: skip if action is empty/null (no button press)
  if (key === 'action' && (!current || current === '')) return false;

  // Normalize for comparison: handle boolean true/false vs string "true"/"false"
  function normalize(v) {
    if (v === null || v === undefined || v === '') return '';
    if (v === true  || v === "true")  return "true";
    if (v === false || v === "false") return "false";
    return String(v).toLowerCase().trim();
  }

  switch (operator) {
    case "eq":  return normalize(current) === normalize(value);
    case "neq": return normalize(current) !== normalize(value);
    case "gt":  {
      const c = parseFloat(current), v2 = parseFloat(value);
      return !isNaN(c) && !isNaN(v2) && c > v2;
    }
    case "gte": {
      const c = parseFloat(current), v2 = parseFloat(value);
      return !isNaN(c) && !isNaN(v2) && c >= v2;
    }
    case "lt": {
      const c = parseFloat(current), v2 = parseFloat(value);
      return !isNaN(c) && !isNaN(v2) && c < v2;
    }
    case "lte": {
      const c = parseFloat(current), v2 = parseFloat(value);
      return !isNaN(c) && !isNaN(v2) && c <= v2;
    }
    case "change": {
      const prev = oldData?.[key];
      if (prev === undefined) return false;
      return normalize(prev) !== normalize(current);
    }
    default: return false;
  }
}

// Normalize a name for matching (remove spaces, lowercase)
function normalizeName(n) { return (n||'').toLowerCase().replace(/[_\s-]+/g, ''); }

async function evaluateSensorScenes(friendlyName, newData, oldData) {
  try {
    const scenes = await Scene.find({ enabled: true, "trigger.type": "sensor" });
    for (const scene of scenes) {
      const t = scene.trigger;
      // Match by ieeeAddr (most reliable) OR normalized friendlyName
      const matchByIeee = t.ieeeAddr && (t.ieeeAddr === friendlyName);
      const matchByName = normalizeName(t.deviceName) === normalizeName(friendlyName)
                       || normalizeName(t.friendlyName) === normalizeName(friendlyName);
      if (!matchByIeee && !matchByName) continue;
      // For action/event keys: shorter debounce (1s) to allow repeated presses
      // For state keys: 5s debounce to avoid double-triggering on noisy sensors
      const isEventKey = t.key === 'action' || t.key === 'single' || t.key === 'double';
      const debounceMs = isEventKey ? 1000 : 5000;
      const now = Date.now();
      if (_lastFired[scene._id] && now - _lastFired[scene._id] < debounceMs) continue;
      if (evaluateCondition(t, newData, oldData || {})) {
        _lastFired[scene._id] = now;
        console.log(`🎯 Scene "${scene.name}" triggered by ${friendlyName}.${t.key}=${newData[t.key]}`);
        await executeAction(scene);
      }
    }
  } catch(e) { console.error("evaluateSensorScenes error:", e.message); }
}

// ── TIME-BASED EVALUATION ─────────────────────────────────────
// Called every minute
async function evaluateTimeScenes() {
  try {
    const now   = new Date();
    const hhmm  = now.toTimeString().slice(0, 5); // "HH:MM"
    const dow   = now.getDay(); // 0=Sun..6=Sat

    const scenes = await Scene.find({ enabled: true, "trigger.type": "time" });
    for (const scene of scenes) {
      const t = scene.trigger;
      if (t.time !== hhmm) continue;
      // Check days: empty array = every day
      if (t.days && t.days.length > 0 && !t.days.includes(dow)) continue;
      // Deduplicate: don't fire same minute twice
      const key = scene._id + "_" + hhmm;
      if (_lastFired[key]) continue;
      _lastFired[key] = Date.now();
      // Clean up old keys after 2 minutes
      setTimeout(() => delete _lastFired[key], 120000);
      await executeAction(scene);
    }
  } catch(e) { console.error("evaluateTimeScenes error:", e.message); }
}

// ── ACTION EXECUTOR ───────────────────────────────────────────
async function executeAction(scene) {
  const action = scene.action;
  let result = "ok", detail = "";
  try {
    switch (action.type) {
      case "ir_button": {
        if (!action.buttonId || !action.ieeeAddr) throw new Error("ir_button: missing buttonId or ieeeAddr");
        // Fetch button code from DB
        const db = mongoose.connection.db;
        const btn = await db.collection("irbuttons").findOne({ _id: new mongoose.Types.ObjectId(action.buttonId) });
        if (!btn) throw new Error("IR button not found: " + action.buttonId);
        // Publish IR code via MQTT
        // Find device friendlyName
        const dev = await db.collection("devices").findOne({ ieeeAddr: action.ieeeAddr });
        const topic = `zigbee2mqtt/${dev?.friendlyName || action.ieeeAddr}/set`;
        mqttClient.publish(topic, JSON.stringify({ ir_code_to_send: btn.code }));
        detail = `IR sent: ${action.remoteN} → ${action.buttonN}`;
        break;
      }
      case "actuator": {
        if (!action.deviceIeee || !action.command) throw new Error("actuator: missing deviceIeee or command");
        const db = mongoose.connection.db;
        const dev = await db.collection("devices").findOne({ ieeeAddr: action.deviceIeee });
        const topic = `zigbee2mqtt/${dev?.friendlyName || action.deviceIeee}/set`;
        mqttClient.publish(topic, JSON.stringify({ state: action.command.toUpperCase() }));
        detail = `Actuator ${action.deviceName}: ${action.command}`;
        break;
      }
      case "none": {
        detail = "Log only — no action";
        break;
      }
      default: throw new Error("Unknown action type: " + action.type);
    }

    // Update scene stats
    await Scene.updateOne({ _id: scene._id }, {
      $set: { lastTriggered: new Date(), updatedAt: new Date() },
      $inc: { triggerCount: 1 }
    });
    console.log(`✅ Scene "${scene.name}" triggered: ${detail}`);
  } catch(e) {
    result  = "error";
    detail  = e.message;
    console.error(`❌ Scene "${scene.name}" action error:`, e.message);
  }

  // Log execution
  await SceneLog.create({
    sceneId:   scene._id,
    sceneName: scene.name,
    result,
    detail,
  });
}

// ── REST API ──────────────────────────────────────────────────
app.get("/health", (req, res) => res.json({ status: "ok", service: "scene-service", uptime: process.uptime() }));

// List all scenes
app.get("/scenes", auth, async (req, res) => {
  try {
    const scenes = await Scene.find().sort({ createdAt: -1 });
    res.json(scenes);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Create scene
app.post("/scenes", auth, async (req, res) => {
  try {
    const scene = await Scene.create(req.body);
    res.status(201).json(scene);
  } catch(e) { res.status(400).json({ error: e.message }); }
});

// Get single scene
app.get("/scenes/:id", auth, async (req, res) => {
  try {
    const s = await Scene.findById(req.params.id);
    if (!s) return res.status(404).json({ error: "Scena non trovata" });
    res.json(s);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Update scene
app.put("/scenes/:id", auth, async (req, res) => {
  try {
    const s = await Scene.findByIdAndUpdate(
      req.params.id,
      { ...req.body, updatedAt: new Date() },
      { new: true, runValidators: true }
    );
    if (!s) return res.status(404).json({ error: "Scena non trovata" });
    res.json(s);
  } catch(e) { res.status(400).json({ error: e.message }); }
});

// Toggle enable/disable
app.patch("/scenes/:id/toggle", auth, async (req, res) => {
  try {
    const s = await Scene.findById(req.params.id);
    if (!s) return res.status(404).json({ error: "Scena non trovata" });
    s.enabled = !s.enabled;
    s.updatedAt = new Date();
    await s.save();
    res.json(s);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Delete scene
app.delete("/scenes/:id", auth, async (req, res) => {
  try {
    await Scene.findByIdAndDelete(req.params.id);
    await SceneLog.deleteMany({ sceneId: req.params.id });
    res.json({ success: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Scene execution log
app.get("/scenes/:id/log", auth, async (req, res) => {
  try {
    const logs = await SceneLog.find({ sceneId: req.params.id })
      .sort({ triggered: -1 }).limit(50);
    res.json(logs);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// All recent logs
app.get("/logs", auth, async (req, res) => {
  try {
    const logs = await SceneLog.find()
      .sort({ triggered: -1 }).limit(100);
    res.json(logs);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Debug: manually test a trigger condition
app.post("/scenes/test-trigger", auth, async (req, res) => {
  try {
    const { friendlyName, ieeeAddr, key, value } = req.body;
    const fName = friendlyName || ieeeAddr;
    if (!fName || !key) return res.status(400).json({ error: "friendlyName/ieeeAddr and key required" });
    const fakeData = { [key]: value };
    const scenes = await Scene.find({ enabled: true, "trigger.type": "sensor" });
    const matches = [];
    for (const s of scenes) {
      const t = s.trigger;
      const matchByIeee = t.ieeeAddr && (t.ieeeAddr === fName || t.ieeeAddr === ieeeAddr);
      const matchByName = normalizeName(t.deviceName) === normalizeName(fName)
                       || normalizeName(t.friendlyName) === normalizeName(fName);
      const matched = matchByIeee || matchByName;
      const condResult = matched ? evaluateCondition(t, fakeData, {}) : false;
      matches.push({ scene: s.name, matched, condResult, t_ieeeAddr: t.ieeeAddr, t_deviceName: t.deviceName, t_friendlyName: t.friendlyName });
    }
    res.json({ input: { fName, key, value }, scenes_checked: scenes.length, results: matches });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── STARTUP ───────────────────────────────────────────────────
async function start() {
  await mongoose.connect(MONGO_URL);
  console.log("✅ MongoDB connesso");

  connectMQTT();

  // Cron: evaluate time-based scenes every minute
  // Align to the top of each minute
  const now = new Date();
  const msToNext = (60 - now.getSeconds()) * 1000 - now.getMilliseconds();
  setTimeout(() => {
    evaluateTimeScenes();
    setInterval(evaluateTimeScenes, 60000);
  }, msToNext);
  console.log(`⏰ Time scheduler attivo (prossima valutazione in ${Math.round(msToNext/1000)}s)`);

  app.listen(PORT, () => console.log(`🚀 Scene Service porta ${PORT}`));
}

start().catch(e => { console.error("❌ Startup error:", e); process.exit(1); });
