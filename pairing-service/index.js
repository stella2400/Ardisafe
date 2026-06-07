// =============================================================
//  pairing-service/index.js — ArdiSafe v3
// =============================================================

const express    = require("express");
const mongoose   = require("mongoose");
const jwt        = require("jsonwebtoken");
const mqtt       = require("mqtt");

const PORT       = process.env.PORT       || 3001;
const MONGO_URL  = process.env.MONGO_URL;
const MQTT_URL   = process.env.MQTT_URL   || "mqtt://mqtt-broker:1883";
const JWT_SECRET = process.env.JWT_SECRET || "changeme";

const cors = (req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin",  "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,PATCH,DELETE,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type,Authorization");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
};

// ── SCHEMI ────────────────────────────────────────────────
const deviceSchema = new mongoose.Schema({
  ieeeAddr:      { type: String, required: true, unique: true },
  friendlyName:  String,
  displayName:   String,
  kind:          { type: String, enum: ["sensor","actuator","ir_remote","unknown"], default: "unknown" },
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
  exposes:       { type: Array, default: [] },   // zigbee2mqtt exposes definition
  firstSeen:     { type: Date, default: Date.now },
  lastSeen:      { type: Date, default: Date.now },
});

const Device = mongoose.model("Device", deviceSchema);

// ── STATO PAIRING ─────────────────────────────────────────
// foundInThisSession = solo device NUOVI (non ancora in DB prima del pairing)
const state = { pairingActive: false, foundInThisSession: [] };

// ── HELPERS ───────────────────────────────────────────────
const sendErr = (res, s, m) => res.status(s).json({ error: m });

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

// ── MONGODB ───────────────────────────────────────────────
async function connectDB() {
  await mongoose.connect(MONGO_URL);
  console.log("✅ MongoDB connesso.");
}

// ── MQTT ──────────────────────────────────────────────────
let mqttClient;

function connectMQTT() {
  mqttClient = mqtt.connect(MQTT_URL, { clientId: "ardisafe-pairing", reconnectPeriod: 3000 });
  mqttClient.on("connect", () => {
    console.log("✅ MQTT connesso.");
    mqttClient.subscribe("zigbee2mqtt/bridge/event");
    mqttClient.subscribe("zigbee2mqtt/bridge/devices");
  });
  mqttClient.on("message", async (topic, message) => {
    let data; try { data = JSON.parse(message.toString()); } catch { return; }
    if (topic === "zigbee2mqtt/bridge/event")   await handleBridgeEvent(data);
    if (topic === "zigbee2mqtt/bridge/devices")  await syncDevices(data);
  });
  mqttClient.on("error", e => console.error("❌ MQTT:", e.message));
}

async function handleBridgeEvent(event) {
  const { type, data } = event;
  if (type !== "device_interview_successful") return;
  console.log(`✅ Nuovo device: ${data.friendly_name} [${data.ieee_address}]`);

  // Controlla se era già in DB prima di questa sessione di pairing
  const existing = await Device.findOne({ ieeeAddr: data.ieee_address });
  const isNew = !existing; // nuovo = non era in DB

  const deviceInfo = {
    ieeeAddr:     data.ieee_address,
    friendlyName: data.friendly_name,
    displayName:  existing?.displayName || data.friendly_name,
    model:        data.definition?.model,
    vendor:       data.definition?.vendor,
    description:  data.definition?.description,
    type:         data.type,
    supported:    data.supported,
    exposes:      data.definition?.exposes || [],
    lastSeen:     new Date(),
  };

  await Device.findOneAndUpdate(
    { ieeeAddr: data.ieee_address },
    { $set: deviceInfo },
    { upsert: true, new: true }
  );

  // Aggiunge alla sessione SOLO se è veramente nuovo
  if (isNew) {
    state.foundInThisSession.push(deviceInfo);
    console.log(`🆕 Nuovo nella sessione: ${data.friendly_name}`);
  } else {
    console.log(`↩️  Già in DB, non aggiunto alla sessione: ${data.friendly_name}`);
  }
}

async function syncDevices(devices) {
  const real = devices.filter(d => d.type !== "Coordinator");
  for (const d of real) {
    const existing = await Device.findOne({ ieeeAddr: d.ieee_address });
    await Device.findOneAndUpdate(
      { ieeeAddr: d.ieee_address },
      {
        $set: {
          ieeeAddr:     d.ieee_address,
          friendlyName: d.friendly_name,
          model:        d.definition?.model,
          vendor:       d.definition?.vendor,
          description:  d.definition?.description,
          type:         d.type,
          supported:    d.supported,
          exposes:      d.definition?.exposes || [],
          lastSeen:     new Date(),
        },
        $setOnInsert: {
          firstSeen:   new Date(),
          displayName: d.friendly_name,
          kind:        "unknown",
        },
      },
      { upsert: true }
    );
  }
  console.log(`🔄 Sincronizzati ${real.length} device`);
}

function setPairingMode(enable) {
  return new Promise((resolve, reject) => {
    mqttClient.publish(
      "zigbee2mqtt/bridge/request/permit_join",
      JSON.stringify({ time: enable ? 254 : 0 }),
      { qos: 1 },
      err => { if (err) return reject(err); state.pairingActive = enable; resolve(); }
    );
  });
}

// ── APP ───────────────────────────────────────────────────
const app = express();
app.use(cors);
app.use(express.json());

app.get("/health", (req, res) => {
  res.json({ status: "ok", database: mongoose.connection.readyState === 1 ? "ok" : "error", mqtt: mqttClient?.connected ? "ok" : "error", pairing: state.pairingActive });
});

// ── PAIRING ──────────────────────────────────────────────
app.get("/pairing/status", auth, (req, res) => {
  res.json({ pairingActive: state.pairingActive, foundInThisSession: state.foundInThisSession, count: state.foundInThisSession.length });
});

app.post("/pairing/start", auth, adminOnly, async (req, res) => {
  if (!mqttClient?.connected) return sendErr(res, 503, "MQTT non disponibile");
  state.foundInThisSession = [];
  await setPairingMode(true);
  res.json({ success: true, pairingActive: true });
});

app.post("/pairing/stop", auth, adminOnly, async (req, res) => {
  if (!mqttClient?.connected) return sendErr(res, 503, "MQTT non disponibile");
  await setPairingMode(false);
  res.json({ success: true, pairingActive: false, foundInThisSession: state.foundInThisSession });
});

// ── DEVICES ──────────────────────────────────────────────
app.get("/pairing/devices", auth, async (req, res) => {
  try {
    const devices = await Device.find().sort({ firstSeen: -1 });
    res.json(devices);
  } catch(e) { sendErr(res, 500, e.message); }
});

app.get("/pairing/devices/:ieeeAddr", auth, async (req, res) => {
  try {
    const d = await Device.findOne({ ieeeAddr: req.params.ieeeAddr });
    if (!d) return sendErr(res, 404, "Device non trovato");
    res.json(d);
  } catch(e) { sendErr(res, 500, e.message); }
});

// Rinomina su z2m + MongoDB
app.patch("/pairing/devices/:ieeeAddr/rename", auth, async (req, res) => {
  if (!mqttClient?.connected) return sendErr(res, 503, "MQTT non disponibile");
  const { friendlyName } = req.body;
  if (!friendlyName?.trim()) return sendErr(res, 400, "Nome obbligatorio");
  const safeName = friendlyName.trim().replace(/\s+/g, "_");
  try {
    const device = await Device.findOne({ ieeeAddr: req.params.ieeeAddr });
    if (!device) return sendErr(res, 404, "Device non trovato");
    const oldName = device.friendlyName || req.params.ieeeAddr;
    await new Promise((resolve, reject) => {
      mqttClient.publish("zigbee2mqtt/bridge/request/device/rename", JSON.stringify({ from: oldName, to: safeName }), { qos: 1 }, err => err ? reject(err) : resolve());
    });
    const updated = await Device.findOneAndUpdate(
      { ieeeAddr: req.params.ieeeAddr },
      { $set: { friendlyName: safeName, displayName: safeName } },
      { new: true }
    );
    res.json(updated);
  } catch(e) { sendErr(res, 500, e.message); }
});

app.patch("/pairing/devices/:ieeeAddr/kind", auth, async (req, res) => {
  const { kind } = req.body;
  if (!["sensor","actuator","unknown"].includes(kind)) return sendErr(res, 400, "kind non valido");
  try {
    const d = await Device.findOneAndUpdate({ ieeeAddr: req.params.ieeeAddr }, { $set: { kind } }, { new: true });
    if (!d) return sendErr(res, 404, "Device non trovato");
    res.json(d);
  } catch(e) { sendErr(res, 500, e.message); }
});

// SOLO ADMIN può assegnare device a struttura
app.patch("/pairing/devices/:ieeeAddr/assign", auth, adminOnly, async (req, res) => {
  const { buildingId, floorId, roomId } = req.body;
  try {
    const update = {};
    if (buildingId !== undefined) update["placement.buildingId"] = buildingId || null;
    if (floorId    !== undefined) update["placement.floorId"]    = floorId    || null;
    if (roomId     !== undefined) update["placement.roomId"]     = roomId     || null;
    const d = await Device.findOneAndUpdate({ ieeeAddr: req.params.ieeeAddr }, { $set: update }, { new: true });
    if (!d) return sendErr(res, 404, "Device non trovato");
    res.json(d);
  } catch(e) { sendErr(res, 500, e.message); }
});

app.patch("/pairing/devices/:ieeeAddr/placement", auth, async (req, res) => {
  const { x, y, buildingId, floorId, roomId, mapDisplayKey, remove } = req.body;
  try {
    const update = {};
    // Coordinate pin
    if (x !== undefined) update["placement.x"] = x !== null ? +x : null;
    if (y !== undefined) update["placement.y"] = y !== null ? +y : null;
    // Struttura di appartenenza — null = rimuovi dalla mappa
    if (buildingId !== undefined) update["placement.buildingId"] = buildingId || null;
    if (floorId    !== undefined) update["placement.floorId"]    = floorId    || null;
    if (roomId     !== undefined) update["placement.roomId"]     = roomId     || null;
    // Valore da mostrare sul pin
    if (mapDisplayKey !== undefined) update["mapDisplayKey"] = mapDisplayKey || null;
    // remove=true: rimuovi completamente dalla mappa
    if (remove === true) {
      update["placement.buildingId"] = null;
      update["placement.floorId"]    = null;
      update["placement.roomId"]     = null;
      update["placement.x"]          = null;
      update["placement.y"]          = null;
    }
    const d = await Device.findOneAndUpdate(
      { $or: [{ ieeeAddr: req.params.ieeeAddr }, { friendlyName: req.params.ieeeAddr }] },
      { $set: update },
      { new: true }
    );
    if (!d) return sendErr(res, 404, "Device non trovato");
    res.json(d);
  } catch(e) { sendErr(res, 500, e.message); }
});

app.patch("/pairing/devices/:ieeeAddr/buttons", auth, async (req, res) => {
  const { buttons } = req.body;
  if (!Array.isArray(buttons)) return sendErr(res, 400, "buttons deve essere array");
  try {
    const d = await Device.findOneAndUpdate({ ieeeAddr: req.params.ieeeAddr }, { $set: { buttons } }, { new: true });
    if (!d) return sendErr(res, 404, "Device non trovato");
    res.json(d);
  } catch(e) { sendErr(res, 500, e.message); }
});

app.patch("/pairing/devices/:ieeeAddr/display", auth, async (req, res) => {
  const { displayName, mapDisplayKey } = req.body;
  try {
    const update = {};
    if (displayName   !== undefined) update.displayName   = displayName;
    if (mapDisplayKey !== undefined) update.mapDisplayKey = mapDisplayKey;
    const d = await Device.findOneAndUpdate({ ieeeAddr: req.params.ieeeAddr }, { $set: update }, { new: true });
    if (!d) return sendErr(res, 404, "Device non trovato");
    res.json(d);
  } catch(e) { sendErr(res, 500, e.message); }
});

// Salva configurazione completa del device (nome + kind + assign + display)
app.post("/pairing/devices/:ieeeAddr/save", auth, adminOnly, async (req, res) => {
  const { displayName, kind, buildingId, floorId, roomId, mapDisplayKey, buttons } = req.body;
  if (!displayName?.trim()) return sendErr(res, 400, "Nome obbligatorio");
  const safeName = displayName.trim().replace(/\s+/g, "_");
  try {
    const device = await Device.findOne({ ieeeAddr: req.params.ieeeAddr });
    if (!device) return sendErr(res, 404, "Device non trovato");
    const oldName = device.friendlyName || req.params.ieeeAddr;
    // Rinomina su z2m se il nome è cambiato
    if (safeName !== oldName && mqttClient?.connected) {
      await new Promise((resolve, reject) => {
        mqttClient.publish("zigbee2mqtt/bridge/request/device/rename", JSON.stringify({ from: oldName, to: safeName }), { qos: 1 }, err => err ? reject(err) : resolve());
      });
    }
    const updated = await Device.findOneAndUpdate(
      { ieeeAddr: req.params.ieeeAddr },
      { $set: {
        friendlyName: safeName,
        displayName:  safeName,
        kind:         kind || "sensor",
        mapDisplayKey:mapDisplayKey || null,
        buttons:      buttons || [],
        "placement.buildingId": buildingId || null,
        "placement.floorId":    floorId    || null,
        "placement.roomId":     roomId     || null,
      }},
      { new: true }
    );
    // Rimuovi dalla sessione (è stato salvato)
    state.foundInThisSession = state.foundInThisSession.filter(d => d.ieeeAddr !== req.params.ieeeAddr);
    res.json(updated);
  } catch(e) { sendErr(res, 500, e.message); }
});

// Ultima lettura
app.get("/pairing/devices/:ieeeAddr/data", auth, async (req, res) => {
  try {
    const device = await Device.findOne({ ieeeAddr: req.params.ieeeAddr });
    if (!device) return sendErr(res, 404, "Device non trovato");
    // Cerca lettura per friendlyName, displayName O ieeeAddr (se non ancora rinominato)
    const names = [device.friendlyName, device.displayName, device.ieeeAddr].filter(Boolean);
    const Reading = mongoose.connection.db.collection("readings");
    const reading = await Reading.findOne({ deviceId: { $in: names } }, { sort: { timestamp: -1 } });
    res.json({
      device: {
        _id: device._id,
        ieeeAddr: device.ieeeAddr,
        friendlyName: device.friendlyName,
        displayName: device.displayName,
        model: device.model,
        vendor: device.vendor,
        description: device.description,
        kind: device.kind,
        buttons: device.buttons,
        mapDisplayKey: device.mapDisplayKey,
        placement: device.placement,
        exposes: device.exposes || [],   // <-- Include exposes per label dinamiche
      },
      lastReading: reading ? reading.payload   : null,
      timestamp:   reading ? reading.timestamp : null,
    });
  } catch(e) { sendErr(res, 500, e.message); }
});

// Salva posizione pin di navigazione per piano/stanza sulla mappa padre
// Es: PATCH /pairing/map-nav/floor/:floorId {x, y, parentBldgId}
app.patch("/pairing/map-nav/:type/:id", auth, async (req, res) => {
  try {
    const { type, id } = req.params; // type: floor | room
    const { x, y } = req.body;
    if (type === "floor") {
      const Floor = mongoose.connection.db.collection("floors");
      await Floor.updateOne({ _id: new (require("mongoose").Types.ObjectId)(id) }, { $set: { mapNavX: x, mapNavY: y } });
    } else if (type === "room") {
      const Room = mongoose.connection.db.collection("rooms");
      await Room.updateOne({ _id: new (require("mongoose").Types.ObjectId)(id) }, { $set: { mapNavX: x, mapNavY: y } });
    }
    res.json({ success: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.delete("/pairing/devices/:ieeeAddr", auth, adminOnly, async (req, res) => {
  try {
    await Device.findOneAndDelete({ ieeeAddr: req.params.ieeeAddr });
    res.json({ success: true });
  } catch(e) { sendErr(res, 500, e.message); }
});

// ── AVVIO ─────────────────────────────────────────────────
async function start() {
  await connectDB();
  connectMQTT();
  app.listen(PORT, () => console.log(`🚀 Pairing Service v3 porta ${PORT}`));
}
start().catch(e => { console.error("❌", e); process.exit(1); });
