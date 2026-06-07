// mqtt-broker/index.js — ArdiSafe v3
// Storicizza ogni lettura in historyvalues + aggiorna lastSeen device

const aedes    = require("aedes");
const net      = require("net");
const mongoose = require("mongoose");

const MQTT_PORT = process.env.MQTT_PORT || 1883;
const MONGO_URL = process.env.MONGO_URL;

// Lettura raw (compatibilità)
const readingSchema = new mongoose.Schema({
  deviceId:  { type: String, required: true },
  topic:     { type: String, required: true },
  payload:   { type: Object, required: true },
  timestamp: { type: Date, default: Date.now },
});
readingSchema.index({ deviceId: 1, timestamp: -1 });

// Storico valori — una riga per ogni chiave numerica/booleana
const historySchema = new mongoose.Schema({
  ieeeAddr:     { type: String, required: true },
  friendlyName: String,
  key:          { type: String, required: true },
  value:        mongoose.Schema.Types.Mixed,
  timestamp:    { type: Date, default: Date.now },
});
historySchema.index({ ieeeAddr: 1, key: 1, timestamp: -1 });
historySchema.index({ timestamp: -1 });

const deviceSchema = new mongoose.Schema({
  ieeeAddr:      { type: String, required: true, unique: true },
  friendlyName:  String,
  displayName:   String,
  kind:          { type: String, default: "unknown" },
  model: String, vendor: String, description: String, type: String, supported: Boolean,
  placement: {
    buildingId: mongoose.Schema.Types.ObjectId,
    floorId:    mongoose.Schema.Types.ObjectId,
    roomId:     mongoose.Schema.Types.ObjectId,
    x: Number, y: Number
  },
  buttons:       { type: Array, default: [] },
  mapDisplayKey: String,
  firstSeen:     { type: Date, default: Date.now },
  lastSeen:      { type: Date, default: Date.now },
});

const Reading     = mongoose.model("Reading",     readingSchema);
const HistoryValue = mongoose.model("HistoryValue", historySchema);
const Device      = mongoose.model("Device",      deviceSchema);

const SKIP_KEYS = [
  // Zigbee meta
  "linkquality","update","update_available","power_outage_count","voltage","temperature_unit",
  "color_temp_startup","color_mode",
  // Presence sensor: keep only occupancy, target_distance, illuminance, sensor
  "cline","debug_countdown","debug_distance","debug_mode",
  "block_time","shield_range","distance_report_mode","status_indication",
  "scene_preset","entry_filter_time","entry_distance","entry_sensitivity",
  "departure_delay","detection_range","radar_sensitivity","equipment_status",
  "battery_low","tamper"   // presence sensor is mains-powered, no battery
];

async function connectDB() {
  console.log("🔌 Connessione a MongoDB...");
  await mongoose.connect(MONGO_URL);
  console.log("✅ MongoDB connesso.");
}

const broker = aedes();
broker.on("client",           c => console.log(`📡 Client: ${c.id}`));
broker.on("clientDisconnect", c => console.log(`🔌 Disconnesso: ${c.id}`));

broker.on("publish", async (packet, client) => {
  if (packet.topic.startsWith("$")) return;
  const topic   = packet.topic;
  const payload = packet.payload.toString();
  if (!topic.startsWith("zigbee2mqtt/") || topic.includes("/bridge")) return;

  const deviceId = topic.replace("zigbee2mqtt/", "");
  let parsed;
  try   { parsed = JSON.parse(payload); }
  catch { parsed = { raw: payload }; }

  console.log(`📨 [${deviceId}]:`, JSON.stringify(parsed).slice(0, 120));

  try {
    const now = new Date();

    // 1. Salva lettura raw
    await Reading.create({ deviceId, topic, payload: parsed });

    // 2. Trova il device — cerca per friendlyName, displayName O ieeeAddr diretto
    const device = await Device.findOne({
      $or: [
        { friendlyName: deviceId },
        { displayName: deviceId },
        { ieeeAddr: deviceId },
      ]
    });

    if (device) {
      // 3. Aggiorna lastSeen
      await Device.updateOne({ _id: device._id }, { $set: { lastSeen: now } });

      // 4. Storicizza ogni campo numerico/booleano in HistoryValue
      const historyDocs = [];
      for (const [key, value] of Object.entries(parsed)) {
        if (SKIP_KEYS.includes(key)) continue;
        // "action" is an event key (single/double press) — store but don't treat as persistent state
        // Other string fields that are events should also be stored
        if (typeof value === "number" || typeof value === "boolean" || typeof value === "string") {
          historyDocs.push({
            ieeeAddr:     device.ieeeAddr,
            friendlyName: device.friendlyName || device.displayName,
            key,
            value,
            timestamp: now,
          });
        }
      }
      if (historyDocs.length > 0) {
        await HistoryValue.insertMany(historyDocs);
        console.log(`📊 Storicizzati ${historyDocs.length} valori per ${device.displayName || deviceId}`);
      }
    } else {
      console.warn(`⚠️  Device non trovato in DB per: ${deviceId}`);
    }

    console.log(`💾 Salvato: ${deviceId}`);
  } catch (err) {
    console.error("❌ Errore:", err.message);
  }
});

async function start() {
  await connectDB();
  const server = net.createServer(broker.handle);
  server.listen(MQTT_PORT, () => console.log(`🚀 Broker MQTT porta ${MQTT_PORT}`));
}
start().catch(err => { console.error("❌", err); process.exit(1); });
