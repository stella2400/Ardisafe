// =============================================================
//  mongo-init/init.js — ArdiSafe v2
//
//  Crea il database "ardisafe" con tutte le collezioni
//  e gli indici necessari al primo avvio.
// =============================================================

db = db.getSiblingDB("ardisafe");

// Utente app con accesso in lettura/scrittura
db.createUser({
  user: "ardisafe_user",
  pwd:  "ardisafe_pass",
  roles: [{ role: "readWrite", db: "ardisafe" }],
});

// ── USERS ──────────────────────────────────────────────────
// Ruoli: "admin" (unico) | "user"
// scope: null = tutti | { type: "building"|"floor"|"room", id }
db.createCollection("users");
db.users.createIndex({ username: 1 }, { unique: true });
db.users.createIndex({ email: 1 },    { unique: true });

// ── BUILDINGS ──────────────────────────────────────────────
db.createCollection("buildings");
db.buildings.createIndex({ name: 1 });

// ── FLOORS ─────────────────────────────────────────────────
db.createCollection("floors");
db.floors.createIndex({ buildingId: 1 });

// ── ROOMS ──────────────────────────────────────────────────
db.createCollection("rooms");
db.rooms.createIndex({ floorId: 1 });
db.rooms.createIndex({ buildingId: 1 });

// ── DEVICES ────────────────────────────────────────────────
// kind: "sensor" | "actuator"
// placement: { buildingId, floorId, roomId, x, y } (per la mappa)
db.createCollection("devices");
db.devices.createIndex({ ieeeAddr: 1 }, { unique: true });
db.devices.createIndex({ "placement.roomId": 1 });
db.devices.createIndex({ "placement.floorId": 1 });
db.devices.createIndex({ "placement.buildingId": 1 });

// ── READINGS ───────────────────────────────────────────────
db.createCollection("readings");
db.readings.createIndex({ deviceId: 1, timestamp: -1 });

// ── AUDIT LOGS ─────────────────────────────────────────────
// Traccia le operazioni degli utenti (admin può visualizzarle)
db.createCollection("auditlogs");
db.auditlogs.createIndex({ userId: 1 });
db.auditlogs.createIndex({ timestamp: -1 });

// ── USER DASHBOARD CONFIG ──────────────────────────────────
// Configurazione personalizzata della home per ogni utente
db.createCollection("dashboardconfigs");
db.dashboardconfigs.createIndex({ userId: 1 }, { unique: true });

// ── SYSTEM CONFIG ──────────────────────────────────────────
// Configurazioni globali (es: soglia ore sensore down)
db.createCollection("systemconfig");
db.systemconfig.insertOne({
  key: "sensor_timeout_hours",
  value: 2,
  description: "Ore senza dati dopo cui un sensore è considerato down",
});

print("✅ ArdiSafe v2 — Database inizializzato correttamente.");
