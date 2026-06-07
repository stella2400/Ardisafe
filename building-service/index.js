// =============================================================
//  building-service/index.js — ArdiSafe v2
//
//  Gestisce la struttura gerarchica:
//    Edificio → Piano → Stanza
//
//  Ogni livello ha:
//    - Informazioni base (nome, descrizione, ecc.)
//    - Upload immagine (planimetria / foto)
//
//  L'accesso è filtrato per scope utente:
//    admin       → vede tutto
//    scope building → vede solo il suo edificio
//    scope floor    → vede solo il suo piano
//    scope room     → vede solo la sua stanza
//
//  Endpoint:
//    BUILDINGS
//      GET    /buildings            → lista edifici
//      POST   /buildings            → crea edificio (admin)
//      GET    /buildings/:id        → dettaglio edificio
//      PATCH  /buildings/:id        → modifica edificio (admin)
//      DELETE /buildings/:id        → elimina edificio (admin)
//      POST   /buildings/:id/image  → carica immagine edificio
//
//    FLOORS
//      GET    /buildings/:bId/floors       → piani di un edificio
//      POST   /buildings/:bId/floors       → crea piano (admin)
//      GET    /floors/:id                  → dettaglio piano
//      PATCH  /floors/:id                  → modifica piano (admin)
//      DELETE /floors/:id                  → elimina piano (admin)
//      POST   /floors/:id/image            → carica immagine piano
//
//    ROOMS
//      GET    /floors/:fId/rooms           → stanze di un piano
//      POST   /floors/:fId/rooms           → crea stanza (admin)
//      GET    /rooms/:id                   → dettaglio stanza
//      PATCH  /rooms/:id                   → modifica stanza (admin)
//      DELETE /rooms/:id                   → elimina stanza (admin)
//      POST   /rooms/:id/image             → carica immagine stanza
//
//    GET  /health
// =============================================================

const express  = require("express");
const mongoose = require("mongoose");
const jwt      = require("jsonwebtoken");
const multer   = require("multer");
const path     = require("path");
const fs       = require("fs");

const PORT       = process.env.PORT       || 3020;
const MONGO_URL  = process.env.MONGO_URL;
const JWT_SECRET = process.env.JWT_SECRET || "changeme";
const UPLOAD_DIR = process.env.UPLOAD_DIR || "/app/uploads";

// Assicura che la cartella uploads esista
if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });

// =============================================================
//  CORS
// =============================================================
const cors = (req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin",  "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,PATCH,DELETE,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type,Authorization");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
};

// =============================================================
//  MULTER — upload immagini
// =============================================================
const storage = multer.diskStorage({
  destination: UPLOAD_DIR,
  filename: (req, file, cb) => {
    const ext  = path.extname(file.originalname);
    const name = `${Date.now()}-${Math.random().toString(36).slice(2)}${ext}`;
    cb(null, name);
  },
});
const upload = multer({
  storage,
  limits: { fileSize: 10 * 1024 * 1024 }, // max 10MB
  fileFilter: (req, file, cb) => {
    const allowed = [".jpg",".jpeg",".png",".gif",".webp",".svg"];
    const ext = path.extname(file.originalname).toLowerCase();
    cb(null, allowed.includes(ext));
  },
});

// =============================================================
//  SCHEMI MONGODB
// =============================================================
const buildingSchema = new mongoose.Schema({
  name:        { type: String, required: true },
  address:     { type: String, default: "" },
  description: { type: String, default: "" },
  floors:      { type: Number, default: 1 },       // numero piani (info)
  surface:     { type: Number, default: 0 },        // mq totali
  year:        { type: Number },                    // anno costruzione
  imageUrl:    { type: String, default: null },
  createdAt:   { type: Date, default: Date.now },
  updatedAt:   { type: Date, default: Date.now },
});

const floorSchema = new mongoose.Schema({
  buildingId:  { type: mongoose.Schema.Types.ObjectId, ref: "Building", required: true },
  name:        { type: String, required: true },    // es: "Piano Terra", "1° Piano"
  level:       { type: Number, default: 0 },        // 0=PT, 1=1P, -1=interrato
  description: { type: String, default: "" },
  surface:     { type: Number, default: 0 },        // mq del piano
  imageUrl:    { type: String, default: null },     // planimetria
  createdAt:   { type: Date, default: Date.now },
  updatedAt:   { type: Date, default: Date.now },
});

const roomSchema = new mongoose.Schema({
  buildingId:  { type: mongoose.Schema.Types.ObjectId, ref: "Building", required: true },
  floorId:     { type: mongoose.Schema.Types.ObjectId, ref: "Floor",    required: true },
  name:        { type: String, required: true },    // es: "Sala Riunioni A"
  type:        { type: String, default: "generic" }, // office, meeting, storage, corridor...
  description: { type: String, default: "" },
  surface:     { type: Number, default: 0 },        // mq della stanza
  capacity:    { type: Number, default: 0 },        // persone
  imageUrl:    { type: String, default: null },
  createdAt:   { type: Date, default: Date.now },
  updatedAt:   { type: Date, default: Date.now },
});

const Building = mongoose.model("Building", buildingSchema);
const Floor    = mongoose.model("Floor",    floorSchema);
const Room     = mongoose.model("Room",     roomSchema);

// =============================================================
//  HELPER
// =============================================================
const sendErr = (res, status, msg) => res.status(status).json({ error: msg });

// =============================================================
//  MIDDLEWARE AUTH
// =============================================================
function auth(req, res, next) {
  const header = req.headers.authorization || "";
  const token  = header.startsWith("Bearer ") ? header.slice(7) : null;
  if (!token) return sendErr(res, 401, "Token mancante");
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch(e) {
    return sendErr(res, 401, "Token non valido");
  }
}

function adminOnly(req, res, next) {
  if (req.user?.role !== "admin") return sendErr(res, 403, "Solo admin");
  next();
}

// Filtra risorse in base allo scope dell'utente
function scopeFilter(req) {
  if (req.user.role === "admin") return {}; // admin vede tutto
  const s = req.user.scope;
  if (!s) return null; // nessun scope → nessun accesso
  if (s.type === "building") return { _id: s.id };
  if (s.type === "floor")    return { floorId: s.id };
  if (s.type === "room")     return { _id: s.id };
  return null;
}

// =============================================================
//  CONNESSIONE MONGODB
// =============================================================
async function connectDB() {
  console.log("🔌 Connessione a MongoDB...");
  await mongoose.connect(MONGO_URL);
  console.log("✅ MongoDB connesso.");
}

// =============================================================
//  APP EXPRESS
// =============================================================
const app = express();
app.use(cors);
app.use(express.json());

// Serve le immagini caricate
app.use("/uploads", express.static(UPLOAD_DIR));

app.get("/health", (req, res) => {
  res.json({ status: "ok", database: mongoose.connection.readyState === 1 ? "ok" : "error" });
});

// =============================================================
//  BUILDINGS
// =============================================================

// GET /buildings — lista edifici (filtrata per scope)
app.get("/buildings", auth, async (req, res) => {
  try {
    const filter = req.user.role === "admin"
      ? {}
      : (req.user.scope?.type === "building" ? { _id: req.user.scope.id } : {});
    const buildings = await Building.find(filter).sort({ name: 1 });
    res.json(buildings);
  } catch(e) { sendErr(res, 500, e.message); }
});

// POST /buildings — crea edificio (admin)
app.post("/buildings", auth, adminOnly, async (req, res) => {
  try {
    const { name, address, description, floors, surface, year } = req.body;
    if (!name) return sendErr(res, 400, "Nome obbligatorio");
    const b = await Building.create({ name, address, description, floors, surface, year });
    res.status(201).json(b);
  } catch(e) { sendErr(res, 500, e.message); }
});

// GET /buildings/:id — dettaglio edificio
app.get("/buildings/:id", auth, async (req, res) => {
  try {
    const b = await Building.findById(req.params.id);
    if (!b) return sendErr(res, 404, "Edificio non trovato");
    res.json(b);
  } catch(e) { sendErr(res, 500, e.message); }
});

// PATCH /buildings/:id — modifica edificio (admin)
app.patch("/buildings/:id", auth, adminOnly, async (req, res) => {
  try {
    const allowed = ["name","address","description","floors","surface","year"];
    const update  = { updatedAt: new Date() };
    allowed.forEach(k => { if (req.body[k] !== undefined) update[k] = req.body[k]; });
    const b = await Building.findByIdAndUpdate(req.params.id, { $set: update }, { new: true });
    if (!b) return sendErr(res, 404, "Edificio non trovato");
    res.json(b);
  } catch(e) { sendErr(res, 500, e.message); }
});

// DELETE /buildings/:id (admin)
app.delete("/buildings/:id", auth, adminOnly, async (req, res) => {
  try {
    await Building.findByIdAndDelete(req.params.id);
    // Elimina anche piani e stanze associate
    const floors = await Floor.find({ buildingId: req.params.id });
    for (const f of floors) await Room.deleteMany({ floorId: f._id });
    await Floor.deleteMany({ buildingId: req.params.id });
    res.json({ success: true });
  } catch(e) { sendErr(res, 500, e.message); }
});

// POST /buildings/:id/image — carica immagine
app.post("/buildings/:id/image", auth, adminOnly, upload.single("image"), async (req, res) => {
  try {
    if (!req.file) return sendErr(res, 400, "Nessun file caricato");
    const imageUrl = `/uploads/${req.file.filename}`;
    const b = await Building.findByIdAndUpdate(
      req.params.id,
      { $set: { imageUrl, updatedAt: new Date() } },
      { new: true }
    );
    if (!b) return sendErr(res, 404, "Edificio non trovato");
    res.json({ imageUrl, building: b });
  } catch(e) { sendErr(res, 500, e.message); }
});

// =============================================================
//  FLOORS
// =============================================================

// GET /buildings/:bId/floors
app.get("/buildings/:bId/floors", auth, async (req, res) => {
  try {
    const floors = await Floor.find({ buildingId: req.params.bId }).sort({ level: 1 });
    res.json(floors);
  } catch(e) { sendErr(res, 500, e.message); }
});

// POST /buildings/:bId/floors
app.post("/buildings/:bId/floors", auth, adminOnly, async (req, res) => {
  try {
    const { name, level, description, surface } = req.body;
    if (!name) return sendErr(res, 400, "Nome piano obbligatorio");
    const f = await Floor.create({ buildingId: req.params.bId, name, level: level||0, description, surface });
    res.status(201).json(f);
  } catch(e) { sendErr(res, 500, e.message); }
});

// GET /floors/:id
app.get("/floors/:id", auth, async (req, res) => {
  try {
    const f = await Floor.findById(req.params.id);
    if (!f) return sendErr(res, 404, "Piano non trovato");
    res.json(f);
  } catch(e) { sendErr(res, 500, e.message); }
});

// PATCH /floors/:id
app.patch("/floors/:id", auth, adminOnly, async (req, res) => {
  try {
    const allowed = ["name","level","description","surface"];
    const update  = { updatedAt: new Date() };
    allowed.forEach(k => { if (req.body[k] !== undefined) update[k] = req.body[k]; });
    const f = await Floor.findByIdAndUpdate(req.params.id, { $set: update }, { new: true });
    if (!f) return sendErr(res, 404, "Piano non trovato");
    res.json(f);
  } catch(e) { sendErr(res, 500, e.message); }
});

// DELETE /floors/:id
app.delete("/floors/:id", auth, adminOnly, async (req, res) => {
  try {
    await Floor.findByIdAndDelete(req.params.id);
    await Room.deleteMany({ floorId: req.params.id });
    res.json({ success: true });
  } catch(e) { sendErr(res, 500, e.message); }
});

// POST /floors/:id/image
app.post("/floors/:id/image", auth, adminOnly, upload.single("image"), async (req, res) => {
  try {
    if (!req.file) return sendErr(res, 400, "Nessun file caricato");
    const imageUrl = `/uploads/${req.file.filename}`;
    const f = await Floor.findByIdAndUpdate(req.params.id, { $set: { imageUrl, updatedAt: new Date() } }, { new: true });
    if (!f) return sendErr(res, 404, "Piano non trovato");
    res.json({ imageUrl, floor: f });
  } catch(e) { sendErr(res, 500, e.message); }
});

// =============================================================
//  ROOMS
// =============================================================

// GET /floors/:fId/rooms
app.get("/floors/:fId/rooms", auth, async (req, res) => {
  try {
    const rooms = await Room.find({ floorId: req.params.fId }).sort({ name: 1 });
    res.json(rooms);
  } catch(e) { sendErr(res, 500, e.message); }
});

// POST /floors/:fId/rooms
app.post("/floors/:fId/rooms", auth, adminOnly, async (req, res) => {
  try {
    const { name, type, description, surface, capacity } = req.body;
    if (!name) return sendErr(res, 400, "Nome stanza obbligatorio");
    const floor = await Floor.findById(req.params.fId);
    if (!floor) return sendErr(res, 404, "Piano non trovato");
    const r = await Room.create({
      buildingId: floor.buildingId,
      floorId:    floor._id,
      name, type: type||"generic", description, surface, capacity,
    });
    res.status(201).json(r);
  } catch(e) { sendErr(res, 500, e.message); }
});

// GET /rooms/:id
app.get("/rooms/:id", auth, async (req, res) => {
  try {
    const r = await Room.findById(req.params.id);
    if (!r) return sendErr(res, 404, "Stanza non trovata");
    res.json(r);
  } catch(e) { sendErr(res, 500, e.message); }
});

// PATCH /rooms/:id
app.patch("/rooms/:id", auth, adminOnly, async (req, res) => {
  try {
    const allowed = ["name","type","description","surface","capacity"];
    const update  = { updatedAt: new Date() };
    allowed.forEach(k => { if (req.body[k] !== undefined) update[k] = req.body[k]; });
    const r = await Room.findByIdAndUpdate(req.params.id, { $set: update }, { new: true });
    if (!r) return sendErr(res, 404, "Stanza non trovata");
    res.json(r);
  } catch(e) { sendErr(res, 500, e.message); }
});

// DELETE /rooms/:id
app.delete("/rooms/:id", auth, adminOnly, async (req, res) => {
  try {
    await Room.findByIdAndDelete(req.params.id);
    res.json({ success: true });
  } catch(e) { sendErr(res, 500, e.message); }
});

// POST /rooms/:id/image
app.post("/rooms/:id/image", auth, adminOnly, upload.single("image"), async (req, res) => {
  try {
    if (!req.file) return sendErr(res, 400, "Nessun file caricato");
    const imageUrl = `/uploads/${req.file.filename}`;
    const r = await Room.findByIdAndUpdate(req.params.id, { $set: { imageUrl, updatedAt: new Date() } }, { new: true });
    if (!r) return sendErr(res, 404, "Stanza non trovata");
    res.json({ imageUrl, room: r });
  } catch(e) { sendErr(res, 500, e.message); }
});

// =============================================================
//  AVVIO
// =============================================================
async function start() {
  await connectDB();
  app.listen(PORT, () => {
    console.log(`🚀 Building Service attivo sulla porta ${PORT}`);
  });
}

start().catch(e => { console.error("❌", e); process.exit(1); });
