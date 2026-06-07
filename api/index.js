// =============================================================
//  api/index.js — ArdiSafe v3
// =============================================================

const express    = require("express");
const mongoose   = require("mongoose");
const jwt        = require("jsonwebtoken");
const mqtt       = require("mqtt");

const PORT       = process.env.PORT       || 3000;
const MONGO_URL  = process.env.MONGO_URL;
const MQTT_URL   = process.env.MQTT_URL   || "mqtt://mqtt-broker:1883";
const JWT_SECRET = process.env.JWT_SECRET || "changeme";

const cors = (req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin",  "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,PATCH,PUT,DELETE,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type,Authorization");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
};

// ── SCHEMI ────────────────────────────────────────────────
const deviceSchema = new mongoose.Schema({
  ieeeAddr:      { type: String, required: true, unique: true },
  friendlyName:  String,
  displayName:   String,
  kind:          { type: String, default: "unknown" },
  model: String, vendor: String, description: String, type: String, supported: Boolean,
  placement: {
    buildingId: { type: mongoose.Schema.Types.ObjectId, default: null },
    floorId:    { type: mongoose.Schema.Types.ObjectId, default: null },
    roomId:     { type: mongoose.Schema.Types.ObjectId, default: null },
    x: { type: Number, default: 50 },
    y: { type: Number, default: 50 },
  },
  buttons:       { type: Array, default: [] },
  mapDisplayKey: String,
  firstSeen:  { type: Date, default: Date.now },
  lastSeen:   { type: Date, default: Date.now },
});

const readingSchema = new mongoose.Schema({
  deviceId:  { type: String, required: true },
  topic:     String,
  payload:   Object,
  timestamp: { type: Date, default: Date.now },
});
readingSchema.index({ deviceId: 1, timestamp: -1 });

const dashboardSchema = new mongoose.Schema({
  userId:    { type: String, required: true, unique: true },
  cards:     { type: Array, default: [] },
  updatedAt: { type: Date,  default: Date.now },
});

const auditSchema = new mongoose.Schema({
  userId: String, username: String, action: String, target: String, detail: Object,
  timestamp: { type: Date, default: Date.now },
});

const historySchema = new mongoose.Schema({
  ieeeAddr:     { type: String, required: true },
  friendlyName: String,
  key:          { type: String, required: true },
  value:        mongoose.Schema.Types.Mixed,
  timestamp:    { type: Date, default: Date.now },
});
historySchema.index({ ieeeAddr: 1, key: 1, timestamp: -1 });

// IrRemote = telecomando virtuale (es: "TV Ufficio") legato a un device IR fisico
const irRemoteSchema = new mongoose.Schema({
  irDeviceId:  { type: mongoose.Schema.Types.ObjectId, required: true, ref: "Device" }, // device fisico iH-F8260
  ieeeAddr:    { type: String, required: true },   // ieeeAddr device fisico
  name:        { type: String, required: true },   // "TV Ufficio"
  icon:        { type: String, default: "📺" },    // emoji
  category:    { type: String, default: "tv" },    // tv | ac | audio | fan | light | generic
  color:       { type: String, default: "#12b886" },
  placement: {                                     // posizione nella mappa (come device normale)
    buildingId: { type: mongoose.Schema.Types.ObjectId, default: null },
    floorId:    { type: mongoose.Schema.Types.ObjectId, default: null },
    roomId:     { type: mongoose.Schema.Types.ObjectId, default: null },
    x: { type: Number, default: 50 },
    y: { type: Number, default: 50 },
  },
  createdAt:   { type: Date, default: Date.now },
});
irRemoteSchema.index({ ieeeAddr: 1 });

// IrButton = pulsante del telecomando virtuale con codice IR
const irButtonSchema = new mongoose.Schema({
  remoteId:    { type: mongoose.Schema.Types.ObjectId, required: true, ref: "IrRemote" },
  irDeviceId:  { type: mongoose.Schema.Types.ObjectId, required: true },
  ieeeAddr:    { type: String, required: true },
  name:        { type: String, required: true },   // "Accendi", "Spegni", "Vol+"
  icon:        { type: String, default: "▶" },
  code:        { type: String, required: true },   // codice IR base64
  order:       { type: Number, default: 0 },
  createdAt:   { type: Date, default: Date.now },
});
irButtonSchema.index({ remoteId: 1, order: 1 });

// IrCode: alias semplificato per compatibilità
const irCodeSchema = irButtonSchema;

const Device       = mongoose.model("Device",       deviceSchema);
const Reading      = mongoose.model("Reading",      readingSchema);
const HistoryValue = mongoose.model("HistoryValue", historySchema);
const Dashboard    = mongoose.model("Dashboard",    dashboardSchema);
const Audit        = mongoose.model("Audit",        auditSchema);
const IrRemote     = mongoose.model("IrRemote",     irRemoteSchema);
const IrButton     = mongoose.model("IrButton",     irButtonSchema);
const IrCode       = IrButton; // alias

// ── MQTT ──────────────────────────────────────────────────
let mqttClient;
function connectMQTT() {
  mqttClient = mqtt.connect(MQTT_URL, { clientId: "ardisafe-api", reconnectPeriod: 3000 });
  mqttClient.on("connect", () => {
    console.log("✅ MQTT connesso — API in ascolto su zigbee2mqtt/#");
    mqttClient.subscribe("zigbee2mqtt/#", err => {
      if (err) console.error("❌ MQTT subscribe:", err.message);
    });
  });
  mqttClient.on("error", e => console.error("❌ MQTT:", e.message));
  mqttClient.on("message", async (topic, payload) => {
    try {
      if (!topic.startsWith("zigbee2mqtt/")) return;
      if (topic.includes("/bridge")) return;
      if (topic.endsWith("/set") || topic.endsWith("/get")) return;
      const parsed = JSON.parse(payload.toString());
      if (!parsed.learned_ir_code || parsed.learned_ir_code === "N/A") return;
      // Il topic è zigbee2mqtt/<friendlyName>
      const friendlyName = topic.replace("zigbee2mqtt/", "");
      // Trova ieeeAddr reale dal DB per normalizzare la chiave
      const device = await Device.findOne({
        $or: [{ friendlyName }, { displayName: friendlyName }, { ieeeAddr: friendlyName }]
      });
      const key = device ? device.ieeeAddr : friendlyName;
      const db = mongoose.connection.db;
      await db.collection("ir_pending").replaceOne(
        { ieeeAddr: key },
        { ieeeAddr: key, friendlyName, code: parsed.learned_ir_code, timestamp: new Date() },
        { upsert: true }
      );
      console.log(`🎯 IR code learned [${friendlyName}] ieeeAddr=${key}: ${String(parsed.learned_ir_code).slice(0, 50)}...`);
    } catch(e) {
      console.error("❌ IR message handler:", e.message);
    }
  });
}

function publish(friendlyName, payload) {
  return new Promise((resolve, reject) => {
    mqttClient.publish(`zigbee2mqtt/${friendlyName}/set`, JSON.stringify(payload), { qos: 1 }, err => {
      if (err) return reject(err);
      resolve({ topic: `zigbee2mqtt/${friendlyName}/set`, payload });
    });
  });
}

// ── HELPERS ───────────────────────────────────────────────
const sendErr = (res, status, msg) => res.status(status).json({ error: msg });

function auth(req, res, next) {
  const h = req.headers.authorization || "";
  const t = h.startsWith("Bearer ") ? h.slice(7) : null;
  if (!t) return sendErr(res, 401, "Token mancante");
  try { req.user = jwt.verify(t, JWT_SECRET); next(); }
  catch(e) { sendErr(res, 401, "Token non valido"); }
}

function adminOnly(req, res, next) {
  if (req.user?.role !== "admin") return sendErr(res, 403, "Solo admin");
  next();
}

// Costruisce filtro MongoDB per scope utente
function scopeFilter(user) {
  if (user.role === "admin") return {};
  const s = user.scope;
  if (!s) return {}; // utente senza scope vede tutti i device (scope visivo gestito lato app)
  if (s.type === "building") return { "placement.buildingId": new mongoose.Types.ObjectId(s.id) };
  if (s.type === "floor")    return { "placement.floorId":    new mongoose.Types.ObjectId(s.id) };
  if (s.type === "room")     return { "placement.roomId":     new mongoose.Types.ObjectId(s.id) };
  return {};
}

// ── APP ───────────────────────────────────────────────────
const app = express();
app.use(cors);
app.use(express.json());

app.get("/health", (req, res) => {
  res.json({ status: "ok", database: mongoose.connection.readyState === 1 ? "ok" : "error", mqtt: mqttClient?.connected ? "ok" : "error" });
});

// ── DEVICES ──────────────────────────────────────────────
app.get("/devices", auth, async (req, res) => {
  try {
    const filter = scopeFilter(req.user);
    const devices = await Device.find(filter).sort({ displayName: 1 });
    res.json(devices);
  } catch(e) { sendErr(res, 500, e.message); }
});

app.get("/devices/:id", auth, async (req, res) => {
  try {
    const d = await Device.findById(req.params.id);
    if (!d) return sendErr(res, 404, "Device non trovato");
    res.json(d);
  } catch(e) { sendErr(res, 500, e.message); }
});

app.patch("/devices/:id", auth, async (req, res) => {
  try {
    const allowed = ["displayName","kind","buttons","mapDisplayKey","placement"];
    const update = {};
    allowed.forEach(k => { if (req.body[k] !== undefined) update[k] = req.body[k]; });
    const d = await Device.findByIdAndUpdate(req.params.id, { $set: update }, { new: true });
    if (!d) return sendErr(res, 404, "Device non trovato");
    res.json(d);
  } catch(e) { sendErr(res, 500, e.message); }
});

app.patch("/devices/:id/placement", auth, async (req, res) => {
  try {
    const { buildingId, floorId, roomId, x, y } = req.body;
    const update = {};
    if (buildingId !== undefined) update["placement.buildingId"] = buildingId || null;
    if (floorId    !== undefined) update["placement.floorId"]    = floorId    || null;
    if (roomId     !== undefined) update["placement.roomId"]     = roomId     || null;
    if (x          !== undefined) update["placement.x"]          = x;
    if (y          !== undefined) update["placement.y"]          = y;
    const d = await Device.findByIdAndUpdate(req.params.id, { $set: update }, { new: true });
    if (!d) return sendErr(res, 404, "Device non trovato");
    res.json(d);
  } catch(e) { sendErr(res, 500, e.message); }
});

app.delete("/devices/:id", auth, adminOnly, async (req, res) => {
  try { await Device.findByIdAndDelete(req.params.id); res.json({ success: true }); }
  catch(e) { sendErr(res, 500, e.message); }
});

// ── READINGS ────────────────────────────────────────────
// Cerca per friendlyName O displayName (il broker salva per friendlyName)
app.get("/devices/:id/latest", auth, async (req, res) => {
  try {
    const d = await Device.findById(req.params.id);
    if (!d) return sendErr(res, 404, "Device non trovato");
    const names = [d.friendlyName, d.displayName].filter(Boolean);
    const r = await Reading.findOne({ deviceId: { $in: names } }).sort({ timestamp: -1 });
    res.json(r || null);
  } catch(e) { sendErr(res, 500, e.message); }
});

app.get("/devices/:id/readings", auth, async (req, res) => {
  try {
    const d = await Device.findById(req.params.id);
    if (!d) return sendErr(res, 404, "Device non trovato");
    const limit = Math.min(parseInt(req.query.limit)||50, 500);
    const names = [d.friendlyName, d.displayName].filter(Boolean);
    const filter = { deviceId: { $in: names } };
    if (req.query.from) filter.timestamp = { $gte: new Date(req.query.from) };
    if (req.query.to)   filter.timestamp = { ...filter.timestamp, $lte: new Date(req.query.to) };
    const readings = await Reading.find(filter).sort({ timestamp: -1 }).limit(limit);
    res.json(readings);
  } catch(e) { sendErr(res, 500, e.message); }
});

// ── STORICO VALORI ─────────────────────────────────────
// GET /devices/:id/history?key=temperature&groupBy=hour|day|month&from=ISO&to=ISO&limit=200
app.get("/devices/:id/history", auth, async (req, res) => {
  try {
    const d = await Device.findById(req.params.id);
    if (!d) return sendErr(res, 404, "Device non trovato");
    const key     = req.query.key;
    const groupBy = req.query.groupBy || "raw"; // raw | hour | day | month
    const limit   = Math.min(parseInt(req.query.limit) || 200, 2000);
    // Default: giornata odierna
    const now   = new Date();
    const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0);
    const from  = req.query.from ? new Date(req.query.from) : dayStart;
    const to    = req.query.to   ? new Date(req.query.to)   : new Date();
    const filter = { ieeeAddr: d.ieeeAddr, timestamp: { $gte: from, $lte: to } };
    if (key) filter.key = key;

    if (groupBy === "raw") {
      const history = await HistoryValue.find(filter).sort({ timestamp: 1 }).limit(limit);
      return res.json(history);
    }

    // Aggregazione per periodo
    const groupFormats = {
      hour:  { year: { $year: "$timestamp" }, month: { $month: "$timestamp" }, day: { $dayOfMonth: "$timestamp" }, hour: { $hour: "$timestamp" } },
      day:   { year: { $year: "$timestamp" }, month: { $month: "$timestamp" }, day: { $dayOfMonth: "$timestamp" } },
      month: { year: { $year: "$timestamp" }, month: { $month: "$timestamp" } },
    };
    const gf = groupFormats[groupBy] || groupFormats.hour;
    const pipeline = [
      { $match: filter },
      { $group: {
          _id: { key: "$key", period: gf },
          value: { $avg: "$value" },
          min:   { $min: "$value" },
          max:   { $max: "$value" },
          timestamp: { $first: "$timestamp" },
          count: { $sum: 1 },
      }},
      { $sort: { "timestamp": 1 } },
      { $limit: limit },
    ];
    const agg = await HistoryValue.aggregate(pipeline);
    res.json(agg.map(r => ({
      key: r._id.key,
      value: Math.round(r.value * 100) / 100,
      min: r.min, max: r.max,
      timestamp: r.timestamp,
      count: r.count,
    })));
  } catch(e) { sendErr(res, 500, e.message); }
});

// Tabella storico paginata
app.get("/devices/:id/history-table", auth, async (req, res) => {
  try {
    const d = await Device.findById(req.params.id);
    if (!d) return sendErr(res, 404, "Device non trovato");
    const page  = Math.max(1, parseInt(req.query.page) || 1);
    const size  = Math.min(parseInt(req.query.size) || 50, 200);
    const from  = req.query.from ? new Date(req.query.from) : new Date(Date.now() - 7*24*3600000);
    const to    = req.query.to   ? new Date(req.query.to)   : new Date();
    // Raggruppa per timestamp: restituisce una riga per ogni istante con tutti i valori
    const pipeline = [
      { $match: { ieeeAddr: d.ieeeAddr, timestamp: { $gte: from, $lte: to } } },
      { $sort: { timestamp: -1 } },
      { $group: {
          _id: { $dateToString: { format: "%Y-%m-%dT%H:%M:%S", date: "$timestamp" } },
          values: { $push: { key: "$key", value: "$value" } },
          timestamp: { $first: "$timestamp" },
      }},
      { $sort: { timestamp: -1 } },
      { $skip: (page-1)*size },
      { $limit: size },
    ];
    const rows = await HistoryValue.aggregate(pipeline);
    const total = await HistoryValue.countDocuments({ ieeeAddr: d.ieeeAddr, timestamp: { $gte: from, $lte: to } });
    res.json({ rows, total, page, size });
  } catch(e) { sendErr(res, 500, e.message); }
});

// Restituisce ultime letture aggregate per device (tutti i tasti, valore più recente per ciascuno)
app.get("/devices/:id/latest-values", auth, async (req, res) => {
  try {
    const d = await Device.findById(req.params.id);
    if (!d) return sendErr(res, 404, "Device non trovato");
    const agg = await HistoryValue.aggregate([
      { $match: { ieeeAddr: d.ieeeAddr } },
      { $sort: { timestamp: -1 } },
      { $group: { _id: "$key", value: { $first: "$value" }, timestamp: { $first: "$timestamp" } } },
    ]);
    const result = {};
    for (const row of agg) result[row._id] = { value: row.value, timestamp: row.timestamp };
    res.json(result);
  } catch(e) { sendErr(res, 500, e.message); }
});

// Endpoint legacy per friendlyName diretto
app.get("/readings/:name/latest", auth, async (req, res) => {
  try {
    const r = await Reading.findOne({ deviceId: req.params.name }).sort({ timestamp: -1 });
    res.json(r || null);
  } catch(e) { sendErr(res, 500, e.message); }
});

// ── COMANDI ATTUATORI ───────────────────────────────────
async function execCommand(req, res, payload) {
  if (!mqttClient?.connected) return sendErr(res, 503, "MQTT non disponibile");
  const d = await Device.findById(req.params.id);
  if (!d) return sendErr(res, 404, "Device non trovato");
  if (d.kind !== "actuator") return sendErr(res, 400, "Non è un attuatore");
  try {
    const result = await publish(d.friendlyName, payload);
    await Audit.create({ userId: req.user.id, username: req.user.username, action: "command", target: d.displayName || d.friendlyName, detail: payload });
    res.json({ success: true, ...result });
  } catch(e) { sendErr(res, 500, e.message); }
}

app.post("/devices/:id/on",      auth, (req, res) => execCommand(req, res, { state: "ON" }));
app.post("/devices/:id/off",     auth, (req, res) => execCommand(req, res, { state: "OFF" }));
app.post("/devices/:id/toggle",  auth, (req, res) => execCommand(req, res, { state: "TOGGLE" }));
app.post("/devices/:id/command", auth, async (req, res) => {
  if (!req.body || !Object.keys(req.body).length) return sendErr(res, 400, "Payload vuoto");
  execCommand(req, res, req.body);
});

// ── STATUS SENSORI ──────────────────────────────────────
// Usa friendlyName o displayName per trovare le letture
app.get("/status/sensors", auth, async (req, res) => {
  try {
    const hours   = parseInt(req.query.hours) || 2;
    const cutoff  = new Date(Date.now() - hours * 3600000);
    const filter  = scopeFilter(req.user);
    const devices = await Device.find(filter);

    const result = await Promise.all(devices.map(async d => {
      const names = [d.friendlyName, d.displayName].filter(Boolean);
      const last  = await Reading.findOne({ deviceId: { $in: names } }).sort({ timestamp: -1 });
      const isDown = !last || new Date(last.timestamp) < cutoff;
      return {
        id:           d._id,
        ieeeAddr:     d.ieeeAddr,
        displayName:  d.displayName || d.friendlyName,
        friendlyName: d.friendlyName,
        kind:         d.kind,
        model:        d.model,
        vendor:       d.vendor,
        description:  d.description,
        status:       isDown ? "down" : "online",
        lastSeen:     last?.timestamp || d.lastSeen || null,
        payload:      last?.payload   || null,
      };
    }));

    res.json(result);
  } catch(e) { sendErr(res, 500, e.message); }
});

app.get("/status/services", auth, adminOnly, async (req, res) => {
  res.json({ database: mongoose.connection.readyState === 1 ? "ok" : "error", mqtt: mqttClient?.connected ? "ok" : "error" });
});

// ── DASHBOARD CONFIG ────────────────────────────────────
app.get("/dashboard/config", auth, async (req, res) => {
  try {
    const cfg = await Dashboard.findOne({ userId: req.user.id });
    res.json(cfg || { userId: req.user.id, cards: [] });
  } catch(e) { sendErr(res, 500, e.message); }
});

app.put("/dashboard/config", auth, async (req, res) => {
  try {
    const { cards } = req.body;
    const cfg = await Dashboard.findOneAndUpdate(
      { userId: req.user.id },
      { $set: { cards, updatedAt: new Date() } },
      { upsert: true, new: true }
    );
    res.json(cfg);
  } catch(e) { sendErr(res, 500, e.message); }
});

// ── AVVIO ────────────────────────────────────────────────
async function start() {
  await mongoose.connect(MONGO_URL);
  console.log("✅ MongoDB connesso.");
  connectMQTT();

  // ══════════════════════════════════════════════════════════════
  //  IR REMOTE — Telecomandi virtuali
  //  IrRemote = device virtuale (TV Ufficio, AC, ...)
  //  IrButton = pulsante con codice IR
  // ══════════════════════════════════════════════════════════════

  // ── LEARN / PENDING ─────────────────────────────────────────
  app.get("/ir/devices/:ieeeAddr/learn/pending", auth, async (req, res) => {
    try {
      const dev = await Device.findOne({ $or: [{ ieeeAddr: req.params.ieeeAddr },{ friendlyName: req.params.ieeeAddr },{ displayName: req.params.ieeeAddr }] });
      const db = mongoose.connection.db;
      const pending = dev
        ? await db.collection("ir_pending").findOne({ $or: [{ ieeeAddr: dev.ieeeAddr },{ friendlyName: dev.friendlyName }] })
        : await db.collection("ir_pending").findOne({ $or: [{ ieeeAddr: req.params.ieeeAddr },{ friendlyName: req.params.ieeeAddr }] });
      res.json(pending?.code ? { ready: true, code: pending.code, timestamp: pending.timestamp } : { ready: false });
    } catch(e) { sendErr(res, 500, e.message); }
  });

  app.delete("/ir/devices/:ieeeAddr/learn/pending", auth, async (req, res) => {
    try {
      const dev = await Device.findOne({ $or: [{ ieeeAddr: req.params.ieeeAddr },{ friendlyName: req.params.ieeeAddr },{ displayName: req.params.ieeeAddr }] });
      const db = mongoose.connection.db;
      await db.collection("ir_pending").deleteMany(dev
        ? { $or: [{ ieeeAddr: dev.ieeeAddr },{ friendlyName: dev.friendlyName }] }
        : { $or: [{ ieeeAddr: req.params.ieeeAddr },{ friendlyName: req.params.ieeeAddr }] });
      res.json({ success: true });
    } catch(e) { sendErr(res, 500, e.message); }
  });

  app.post("/ir/devices/:ieeeAddr/learn/start", auth, async (req, res) => {
    try {
      const d = await Device.findOne({ $or: [{ ieeeAddr: req.params.ieeeAddr },{ friendlyName: req.params.ieeeAddr }] });
      if (!d) return sendErr(res, 404, "Device non trovato");
      mqttClient.publish(`zigbee2mqtt/${d.friendlyName || d.ieeeAddr}/set`, JSON.stringify({ learn_ir_code: "ON" }));
      res.json({ success: true });
    } catch(e) { sendErr(res, 500, e.message); }
  });

  app.post("/ir/devices/:ieeeAddr/learn/stop", auth, async (req, res) => {
    try {
      const d = await Device.findOne({ $or: [{ ieeeAddr: req.params.ieeeAddr },{ friendlyName: req.params.ieeeAddr }] });
      if (!d) return sendErr(res, 404, "Device non trovato");
      mqttClient.publish(`zigbee2mqtt/${d.friendlyName || d.ieeeAddr}/set`, JSON.stringify({ learn_ir_code: "OFF" }));
      res.json({ success: true });
    } catch(e) { sendErr(res, 500, e.message); }
  });

  // ── TELECOMANDI VIRTUALI (IrRemote) ─────────────────────────
  // GET  /ir/devices/:ieeeAddr/remotes         — lista telecomandi del device fisico
  // POST /ir/devices/:ieeeAddr/remotes         — crea nuovo telecomando virtuale
  // GET  /ir/remotes                           — tutti i telecomandi (per mappa/lista)
  // GET  /ir/remotes/:remoteId                 — dettaglio telecomando
  // PUT  /ir/remotes/:remoteId                 — modifica telecomando
  // DELETE /ir/remotes/:remoteId               — elimina telecomando
  // PATCH /ir/remotes/:remoteId/placement      — salva posizione mappa
  // GET  /ir/remotes/:remoteId/buttons         — lista pulsanti
  // POST /ir/remotes/:remoteId/buttons         — aggiungi pulsante
  // PUT  /ir/buttons/:btnId                    — modifica pulsante
  // DELETE /ir/buttons/:btnId                  — elimina pulsante
  // POST /ir/buttons/:btnId/send               — invia comando IR

  app.get("/ir/devices/:ieeeAddr/remotes", auth, async (req, res) => {
    try {
      const d = await Device.findOne({ $or: [{ ieeeAddr: req.params.ieeeAddr },{ friendlyName: req.params.ieeeAddr }] });
      if (!d) return sendErr(res, 404, "Device non trovato");
      const remotes = await IrRemote.find({ ieeeAddr: d.ieeeAddr }).sort({ name: 1 });
      // Aggiungi conteggio pulsanti per ogni remote
      const result = await Promise.all(remotes.map(async r => {
        const btnCount = await IrButton.countDocuments({ remoteId: r._id });
        return { ...r.toObject(), btnCount };
      }));
      res.json(result);
    } catch(e) { sendErr(res, 500, e.message); }
  });

  app.post("/ir/devices/:ieeeAddr/remotes", auth, async (req, res) => {
    try {
      const d = await Device.findOne({ $or: [{ ieeeAddr: req.params.ieeeAddr },{ friendlyName: req.params.ieeeAddr }] });
      if (!d) return sendErr(res, 404, "Device non trovato");
      const { name, icon, category, color } = req.body;
      if (!name?.trim()) return sendErr(res, 400, "name obbligatorio");
      const remote = await IrRemote.create({
        irDeviceId: d._id,
        ieeeAddr: d.ieeeAddr,
        name: name.trim(),
        icon: icon || categoryDefaultIcon(category),
        category: category || "generic",
        color: color || "#12b886",
      });
      res.status(201).json(remote);
    } catch(e) { sendErr(res, 500, e.message); }
  });

  app.get("/ir/remotes", auth, async (req, res) => {
    try {
      const remotes = await IrRemote.find().sort({ category: 1, name: 1 });
      const result = await Promise.all(remotes.map(async r => {
        const buttons = await IrButton.find({ remoteId: r._id }).sort({ order: 1 });
        // Carica info device fisico
        const phys = await Device.findOne({ ieeeAddr: r.ieeeAddr });
        return { ...r.toObject(), buttons, physicalDevice: phys ? { _id: phys._id, displayName: phys.displayName, friendlyName: phys.friendlyName, ieeeAddr: phys.ieeeAddr } : null };
      }));
      res.json(result);
    } catch(e) { sendErr(res, 500, e.message); }
  });

  app.get("/ir/remotes/:remoteId", auth, async (req, res) => {
    try {
      const r = await IrRemote.findById(req.params.remoteId);
      if (!r) return sendErr(res, 404, "Telecomando non trovato");
      const buttons = await IrButton.find({ remoteId: r._id }).sort({ order: 1 });
      const phys = await Device.findOne({ ieeeAddr: r.ieeeAddr });
      res.json({ ...r.toObject(), buttons, physicalDevice: phys || null });
    } catch(e) { sendErr(res, 500, e.message); }
  });

  app.put("/ir/remotes/:remoteId", auth, async (req, res) => {
    try {
      const { name, icon, category, color } = req.body;
      const r = await IrRemote.findByIdAndUpdate(req.params.remoteId,
        { $set: { name, icon, category, color } }, { new: true });
      if (!r) return sendErr(res, 404, "Telecomando non trovato");
      res.json(r);
    } catch(e) { sendErr(res, 500, e.message); }
  });

  app.delete("/ir/remotes/:remoteId", auth, async (req, res) => {
    try {
      await IrButton.deleteMany({ remoteId: req.params.remoteId });
      await IrRemote.findByIdAndDelete(req.params.remoteId);
      res.json({ success: true });
    } catch(e) { sendErr(res, 500, e.message); }
  });

  app.patch("/ir/remotes/:remoteId/placement", auth, async (req, res) => {
    try {
      const { buildingId, floorId, roomId, x, y } = req.body;
      const update = {};
      if (buildingId !== undefined) update["placement.buildingId"] = buildingId || null;
      if (floorId    !== undefined) update["placement.floorId"]    = floorId    || null;
      if (roomId     !== undefined) update["placement.roomId"]     = roomId     || null;
      if (x !== undefined) update["placement.x"] = x;
      if (y !== undefined) update["placement.y"] = y;
      const r = await IrRemote.findByIdAndUpdate(req.params.remoteId, { $set: update }, { new: true });
      if (!r) return sendErr(res, 404, "Telecomando non trovato");
      res.json(r);
    } catch(e) { sendErr(res, 500, e.message); }
  });

  // ── PULSANTI ─────────────────────────────────────────────────
  app.get("/ir/remotes/:remoteId/buttons", auth, async (req, res) => {
    try {
      const btns = await IrButton.find({ remoteId: req.params.remoteId }).sort({ order: 1 });
      res.json(btns);
    } catch(e) { sendErr(res, 500, e.message); }
  });

  app.post("/ir/remotes/:remoteId/buttons", auth, async (req, res) => {
    try {
      const remote = await IrRemote.findById(req.params.remoteId);
      if (!remote) return sendErr(res, 404, "Telecomando non trovato");
      const { name, icon, code, order } = req.body;
      if (!name?.trim() || !code) return sendErr(res, 400, "name e code obbligatori");
      const maxOrder = await IrButton.findOne({ remoteId: req.params.remoteId }).sort({ order: -1 });
      const btn = await IrButton.create({
        remoteId: req.params.remoteId,
        irDeviceId: remote.irDeviceId,
        ieeeAddr: remote.ieeeAddr,
        name: name.trim(),
        icon: icon || "▶",
        code,
        order: order !== undefined ? order : (maxOrder?.order ?? -1) + 1,
      });
      res.status(201).json(btn);
    } catch(e) { sendErr(res, 500, e.message); }
  });

  app.put("/ir/buttons/:btnId", auth, async (req, res) => {
    try {
      const { name, icon, order } = req.body;
      const btn = await IrButton.findByIdAndUpdate(req.params.btnId,
        { $set: { name, icon, order } }, { new: true });
      if (!btn) return sendErr(res, 404, "Pulsante non trovato");
      res.json(btn);
    } catch(e) { sendErr(res, 500, e.message); }
  });

  app.delete("/ir/buttons/:btnId", auth, async (req, res) => {
    try {
      await IrButton.findByIdAndDelete(req.params.btnId);
      res.json({ success: true });
    } catch(e) { sendErr(res, 500, e.message); }
  });

  app.post("/ir/buttons/:btnId/send", auth, async (req, res) => {
    try {
      const btn = await IrButton.findById(req.params.btnId);
      if (!btn) return sendErr(res, 404, "Pulsante non trovato");
      const d = await Device.findOne({ ieeeAddr: btn.ieeeAddr });
      if (!d) return sendErr(res, 404, "Device fisico non trovato");
      mqttClient.publish(`zigbee2mqtt/${d.friendlyName || d.ieeeAddr}/set`, JSON.stringify({ ir_code_to_send: btn.code }));
      console.log(`📡 IR send [${btn.name}] via ${d.friendlyName}`);
      res.json({ success: true, sent: btn.name });
    } catch(e) { sendErr(res, 500, e.message); }
  });

  // Send raw IR code (for testing)
  app.post("/ir/devices/:ieeeAddr/send-raw", auth, async (req, res) => {
    try {
      const { code } = req.body;
      if (!code) return sendErr(res, 400, "code obbligatorio");
      const d = await Device.findOne({ $or: [{ ieeeAddr: req.params.ieeeAddr },{ friendlyName: req.params.ieeeAddr }] });
      if (!d) return sendErr(res, 404, "Device non trovato");
      mqttClient.publish(`zigbee2mqtt/${d.friendlyName || d.ieeeAddr}/set`, JSON.stringify({ ir_code_to_send: code }));
      res.json({ success: true });
    } catch(e) { sendErr(res, 500, e.message); }
  });


  // ── CONFIG UI ─────────────────────────────────────────────────
  // Fornisce al frontend tutti i dati di configurazione che non
  // devono essere hardcoded. Chiamato una sola volta all'avvio.
  app.get("/config/ui", async (req, res) => {
    res.json({
      // Chiavi da ignorare nel processing/display
      skip:      [
        "linkquality","update","update_available","power_outage_count","temperature_unit",
        "color_temp_startup","color_mode",
        "cline","debug_countdown","debug_distance","debug_mode",
        "block_time","shield_range","distance_report_mode","status_indication",
        "scene_preset","entry_filter_time","entry_distance","entry_sensitivity",
        "departure_delay","detection_range","radar_sensitivity","equipment_status",
        "battery_low","tamper"
      ],
      skip_ir:   ["learned_ir_code","learn_ir_code","ir_code_to_send"],
      skip_card: ["voltage","voltage_mv"],

      // Categorie telecomandi IR
      ir_categories: [
        {id:"tv",      l:"TV",      i:"📺"},
        {id:"ac",      l:"Clima",   i:"❄️"},
        {id:"audio",   l:"Audio",   i:"🔊"},
        {id:"fan",     l:"Ventola", i:"🌀"},
        {id:"light",   l:"Luci",    i:"💡"},
        {id:"generic", l:"Altro",   i:"📡"},
      ],

      // Label dispositivi Zigbee
      device_labels: {
        temperature:  {l:"Temperatura",    u:"°C",  i:"🌡", numeric:true},
        humidity:     {l:"Umidità",        u:"%",   i:"💧", numeric:true},
        temperature_unit:{l:"Unità temp.",  u:"",    i:"🌡",  skip:true},
        illuminance:  {l:"Luminosità",      u:"lx",  i:"☀️",  numeric:true},
        target_distance:{l:"Distanza target",u:"m",   i:"📏",  numeric:true},
        sensor:        {l:"Sensore",        u:"",    i:"🔌",  on_label:"Attivo", off_label:"Inattivo"},
        sensor:        {l:"Sensore",         u:"",    i:"📡",  binary:false},
        battery:      {l:"Batteria",       u:"%",   i:"🔋", numeric:true},
        co2:          {l:"CO₂",            u:"ppm", i:"🍃", numeric:true},
        state:        {l:"Stato",          u:"",    i:"⚡", binary:true},
        power:        {l:"Potenza",        u:"W",   i:"⚡", numeric:true},
        contact:      {l:"Porta/Finestra", u:"",    i:"🚪", binary:true, on_label:"Chiusa", off_label:"Aperta", invert_alert:true},
        tamper:       {l:"Manomissione",   u:"",    i:"⚠️", binary:true, on_label:"Rilevata", off_label:"No"},
        occupancy:    {l:"Presenza",       u:"",    i:"🧑", binary:true, on_label:"Rilevata",  off_label:"Assente"},
        motion:       {l:"Movimento",      u:"",    i:"🏃", binary:true, on_label:"Sì", off_label:"No"},
        battery_low:  {l:"Batteria scarica",u:"",   i:"🪫", binary:true, on_label:"Sì", off_label:"No"},
        vibration:    {l:"Vibrazione",     u:"",    i:"📳", binary:true, on_label:"Sì", off_label:"No"},
        water_leak:   {l:"Perdita acqua",  u:"",    i:"💧", binary:true, on_label:"Sì", off_label:"No"},
        smoke:        {l:"Fumo",           u:"",    i:"🔥", binary:true, on_label:"Rilevato", off_label:"No"},
        gas:          {l:"Gas",            u:"",    i:"⛽", binary:true, on_label:"Rilevato", off_label:"No"},
        action:       {l:"Azione",         u:"",    i:"👆", is_event:true, action_values:["single","double","hold","triple","quadruple","release"]},
        energy:       {l:"Energia",        u:"kWh", i:"⚡", numeric:true},
        current:      {l:"Corrente",       u:"A",   i:"⚡", numeric:true},
        voltage:      {l:"Tensione",       u:"V",   i:"🔌", numeric:true},
        pressure:     {l:"Pressione",      u:"hPa", i:"🌡", numeric:true},
        pm25:         {l:"PM2.5",          u:"μg/m³",i:"🌫",numeric:true},
        voc:          {l:"VOC",            u:"ppb", i:"🌬", numeric:true},
        linkquality:  {l:"Segnale",        u:"lqi", i:"📶", numeric:true, skip:true},
      },

      // Set emoji per il picker
      emoji_sets: {
        "📺 Media":     ["📺","📻","📡","🖥","📽","🎬","🎥","📹","📷","📸","📼","🎙","🎚","🎛","🔊","🔉","🔈","🔇","🎵","🎶","🎼","🎤","🎧","🎷","🎸","🥁","🎹","🎺","🪕","🎻","🪗"],
        "💡 Luci":      ["💡","🔦","🕯","🪔","🔆","🔅","🌟","⭐","✨","💫","🌙","☀️","🌤","🌈","🎆","🎇","🏮","🪩"],
        "❄️ Clima":     ["❄️","🌡","🔥","💨","🌬","☁️","🌧","⛈","🌨","🌩","🌪","🌫","☀️","🌤","⛅","🌥","🌦","☔","⛱","🌂","☂️","💧","🫧"],
        "⚡ Energia":   ["⚡","🔋","🪫","🔌","💡","☀️","🌬","💧","🔆","📊","📈","⚙️","🔧","🛠","🔩","🪛","🔨","⛏","🪚"],
        "🎮 Gaming":    ["🎮","🕹","👾","🎯","🎲","♟","🃏","🀄","🎰","🎳","🎪","🎨","🖼","🖌","🎭","🤿","🛹","🛷","🏆","🥇","🥈","🥉","🏅","🎖"],
        "📱 Tech":      ["📱","💻","🖥","🖨","⌨️","🖱","💾","💿","📀","📲","☎️","📞","📟","📠","🔭","🔬","🧪","🧫","🧬","🤖","👾","🖲"],
        "🏠 Casa":      ["🏠","🏡","🏢","🏣","🏪","🏫","🏬","🚪","🪟","🛋","🛏","🪑","🚿","🛁","🪴","🌿","🌱","🌺","🌸","🌼","🌻","🌹","🍀","🪵","🧹","🧺","🧻","🪣","🧴","🧽"],
        "🔧 Strumenti": ["🔧","🔨","⛏","🪚","🔩","🪛","🛠","⚙️","🗜","🔗","⛓","🪝","🧲","🪤","🔑","🗝","🔐","🔒","🔓","🚪","🪤"],
        "🚗 Trasporti": ["🚗","🚕","🚙","🚌","🚎","🚐","🚑","🚒","🚓","🚔","🚖","🚗","🚘","🚍","🚜","🏎","🚲","🛴","🛵","🏍","🚤","⛵","🛥","🚀","✈️","🚁","🛸","🚂","🚃"],
        "🎯 Azioni":    ["▶️","⏸","⏹","⏺","⏭","⏮","⏯","🔀","🔁","🔂","⬆️","⬇️","⬅️","➡️","↗️","↘️","↙️","↖️","↕️","↔️","🔼","🔽","⏫","⏬","🔛","🔝","🔙","🔚","🔜","✅","❌","⭕","🔴","🟠","🟡","🟢","🔵","🟣"],
        "⚠️ Segnali":   ["✅","❌","⚠️","🚨","🚧","⛔","🚫","🔞","📵","🔕","🔇","🔔","🔊","📢","📣","💬","💭","🗯","❗","❓","❕","❔","‼️","⁉️","🆘","🆗","🆙","🆕","🆒","🆓","🔤","🔡","🔢"],
        "😀 Faccine":   ["😀","😃","😄","😁","😆","😅","😂","🤣","😊","😇","🙂","🙃","😉","😌","😍","🥰","😘","😗","😙","😚","😋","😛","😝","😜","🤪","🤨","🧐","🤓","😎","🥸","🤩","🥳","😏","😒","😞","😔","😟","😕","🙁","☹️","😣","😖","😫","😩","🥺","😢","😭","😤","😠","😡","🤬","🤯","😳","🥵","🥶","😱","😨","😰","😥","😓"],
        "❤️ Cuori":     ["❤️","🧡","💛","💚","💙","💜","🖤","🤍","🤎","💔","❣️","💕","💞","💓","💗","💖","💘","💝","💟","☮️"],
        "🦁 Animali":   ["🐶","🐱","🐭","🐹","🐰","🦊","🐻","🐼","🐨","🐯","🦁","🐮","🐷","🐸","🐵","🙈","🙉","🙊","🐧","🐦","🐤","🦆","🦅","🦉","🦇","🐺","🐗","🐴","🦄","🐝","🐛","🦋","🐌","🐞","🐜"],
        "⚽ Sport":     ["⚽","🏀","🏈","⚾","🥎","🏐","🏉","🎾","🥏","🎳","🏏","🏑","🏒","🥍","🏓","🏸","🥊","🥋","🎽","🛹","🛼","🛷","⛸","🥅","⛳","🎿","🎯","🎱"],
      },
    });
  });

    app.listen(PORT, () => console.log(`🚀 API v3 porta ${PORT}`));
}
start().catch(e => { console.error("❌", e); process.exit(1); });
