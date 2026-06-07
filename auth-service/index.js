// =============================================================
//  auth-service/index.js — ArdiSafe v2
//
//  Gestisce:
//    - Login e generazione JWT
//    - Creazione/modifica/cancellazione utenti (solo admin)
//    - Assegnazione scope (edificio/piano/stanza)
//    - Verifica token (usata dagli altri servizi)
//    - Audit log delle operazioni
//
//  Ruoli:
//    "admin" → accesso completo, unico nel sistema
//    "user"  → accesso limitato allo scope assegnato
//
//  Scope utente:
//    null                           → nessun accesso (non ancora assegnato)
//    { type:"building", id:"..." }  → vede tutto l'edificio
//    { type:"floor",    id:"..." }  → vede solo quel piano
//    { type:"room",     id:"..." }  → vede solo quella stanza
//
//  Endpoint:
//    POST /auth/login               → login, ritorna JWT
//    GET  /auth/me                  → profilo utente corrente
//    POST /auth/verify              → verifica token (per altri servizi)
//    GET  /auth/users               → lista utenti (admin)
//    POST /auth/users               → crea utente (admin)
//    PATCH /auth/users/:id          → modifica utente (admin)
//    PATCH /auth/users/:id/scope    → assegna scope (admin)
//    PATCH /auth/users/:id/password → cambia password
//    DELETE /auth/users/:id         → elimina utente (admin)
//    GET  /auth/audit               → log operazioni (admin)
//    GET  /auth/config              → config sistema (admin)
//    PATCH /auth/config             → aggiorna config (admin)
//    GET  /health
// =============================================================

const express  = require("express");
const mongoose = require("mongoose");
const bcrypt   = require("bcryptjs");
const jwt      = require("jsonwebtoken");

const PORT         = process.env.PORT         || 3010;
const MONGO_URL    = process.env.MONGO_URL;
const JWT_SECRET   = process.env.JWT_SECRET   || "changeme";
const ADMIN_USER   = process.env.ADMIN_USERNAME || "admin";
const ADMIN_PASS   = process.env.ADMIN_PASSWORD || "admin123";
const ADMIN_EMAIL  = process.env.ADMIN_EMAIL    || "admin@ardisafe.local";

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
//  SCHEMI MONGODB
// =============================================================
const userSchema = new mongoose.Schema({
  username:  { type: String, required: true, unique: true },
  email:     { type: String, required: true, unique: true },
  password:  { type: String, required: true },             // hash bcrypt
  role:      { type: String, enum: ["admin","user"], default: "user" },
  firstName: { type: String, default: "" },
  lastName:  { type: String, default: "" },
  // scope determina cosa vede l'utente:
  // null = nessun accesso | { type, id } = edificio/piano/stanza
  scope:     { type: Object, default: null },
  active:    { type: Boolean, default: true },
  createdAt: { type: Date, default: Date.now },
  lastLogin: { type: Date },
});

const auditSchema = new mongoose.Schema({
  userId:    { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  username:  String,
  action:    String,   // es: "login", "create_user", "rename_device"
  target:    String,   // es: nome risorsa coinvolta
  detail:    Object,   // dati extra
  ip:        String,
  timestamp: { type: Date, default: Date.now },
});

const configSchema = new mongoose.Schema({
  key:         { type: String, unique: true },
  value:       mongoose.Schema.Types.Mixed,
  description: String,
});

const User    = mongoose.model("User",    userSchema);
const Audit   = mongoose.model("Audit",   auditSchema);
const Config  = mongoose.model("Config",  configSchema);

// =============================================================
//  HELPER: salva audit log
// =============================================================
async function audit(userId, username, action, target, detail, ip) {
  try {
    await Audit.create({ userId, username, action, target, detail, ip });
  } catch(e) {
    console.error("Audit error:", e.message);
  }
}

// =============================================================
//  HELPER: risposta errore
// =============================================================
const err = (res, status, msg) => res.status(status).json({ error: msg });

// =============================================================
//  MIDDLEWARE: verifica JWT
// =============================================================
function authMiddleware(req, res, next) {
  const header = req.headers.authorization || "";
  const token  = header.startsWith("Bearer ") ? header.slice(7) : null;
  if (!token) return err(res, 401, "Token mancante");
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch(e) {
    return err(res, 401, "Token non valido o scaduto");
  }
}

// Solo admin
function adminOnly(req, res, next) {
  if (req.user?.role !== "admin") return err(res, 403, "Accesso riservato agli amministratori");
  next();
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
//  CREAZIONE ADMIN AL PRIMO AVVIO
// =============================================================
async function ensureAdmin() {
  const existing = await User.findOne({ role: "admin" });
  if (existing) {
    console.log(`✅ Admin già presente: ${existing.username}`);
    return;
  }
  const hash = await bcrypt.hash(ADMIN_PASS, 12);
  await User.create({
    username:  ADMIN_USER,
    email:     ADMIN_EMAIL,
    password:  hash,
    role:      "admin",
    firstName: "Admin",
    lastName:  "ArdiSafe",
    scope:     null,
    active:    true,
  });
  console.log(`✅ Admin creato: ${ADMIN_USER} / ${ADMIN_PASS}`);
}

// =============================================================
//  APP EXPRESS
// =============================================================
const app = express();
app.use(cors);
app.use(express.json());

// ── HEALTH ──────────────────────────────────────────────────
app.get("/health", (req, res) => {
  res.json({
    status:   "ok",
    database: mongoose.connection.readyState === 1 ? "ok" : "error",
  });
});

// ── LOGIN ───────────────────────────────────────────────────
app.post("/auth/login", async (req, res) => {
  const { username, password } = req.body;
  if (!username || !password) return err(res, 400, "Username e password obbligatori");

  const user = await User.findOne({
    $or: [{ username }, { email: username }],
    active: true,
  });
  if (!user) return err(res, 401, "Credenziali non valide");

  const ok = await bcrypt.compare(password, user.password);
  if (!ok)  return err(res, 401, "Credenziali non valide");

  // Aggiorna ultimo accesso
  user.lastLogin = new Date();
  await user.save();

  // Genera JWT (scadenza 8 ore)
  const token = jwt.sign(
    {
      id:       user._id,
      username: user.username,
      role:     user.role,
      scope:    user.scope,
    },
    JWT_SECRET,
    { expiresIn: "8h" }
  );

  await audit(user._id, user.username, "login", "sistema", null, req.ip);

  res.json({
    token,
    user: {
      id:        user._id,
      username:  user.username,
      email:     user.email,
      role:      user.role,
      firstName: user.firstName,
      lastName:  user.lastName,
      scope:     user.scope,
    },
  });
});

// ── PROFILO CORRENTE ─────────────────────────────────────────
app.get("/auth/me", authMiddleware, async (req, res) => {
  const user = await User.findById(req.user.id).select("-password");
  if (!user) return err(res, 404, "Utente non trovato");
  res.json(user);
});

// ── VERIFICA TOKEN (usata da altri servizi) ──────────────────
app.post("/auth/verify", (req, res) => {
  const { token } = req.body;
  if (!token) return err(res, 400, "Token mancante");
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    res.json({ valid: true, user: decoded });
  } catch(e) {
    res.json({ valid: false, error: e.message });
  }
});

// ── LISTA UTENTI (admin) ─────────────────────────────────────
app.get("/auth/users", authMiddleware, adminOnly, async (req, res) => {
  const users = await User.find().select("-password").sort({ createdAt: -1 });
  res.json(users);
});

// ── CREA UTENTE (admin) ──────────────────────────────────────
app.post("/auth/users", authMiddleware, adminOnly, async (req, res) => {
  const { username, email, password, firstName, lastName } = req.body;
  if (!username || !email || !password) return err(res, 400, "Username, email e password obbligatori");

  // Controlla che non esista già un admin
  const adminExists = await User.findOne({ role: "admin" });
  if (adminExists && req.body.role === "admin") {
    return err(res, 409, "Esiste già un amministratore. Non è possibile crearne altri.");
  }

  const existingUser = await User.findOne({ $or: [{ username }, { email }] });
  if (existingUser) return err(res, 409, "Username o email già in uso");

  const hash = await bcrypt.hash(password, 12);
  const user = await User.create({
    username, email,
    password:  hash,
    role:      "user",
    firstName: firstName || "",
    lastName:  lastName  || "",
    scope:     null,
    active:    true,
  });

  await audit(req.user.id, req.user.username, "create_user", username, { email }, req.ip);

  res.status(201).json({
    id:        user._id,
    username:  user.username,
    email:     user.email,
    role:      user.role,
    firstName: user.firstName,
    lastName:  user.lastName,
    scope:     user.scope,
    active:    user.active,
  });
});

// ── MODIFICA UTENTE (admin) ──────────────────────────────────
app.patch("/auth/users/:id", authMiddleware, adminOnly, async (req, res) => {
  const { firstName, lastName, email, active } = req.body;
  const update = {};
  if (firstName !== undefined) update.firstName = firstName;
  if (lastName  !== undefined) update.lastName  = lastName;
  if (email     !== undefined) update.email     = email;
  if (active    !== undefined) update.active    = active;

  const user = await User.findByIdAndUpdate(req.params.id, { $set: update }, { new: true }).select("-password");
  if (!user) return err(res, 404, "Utente non trovato");

  await audit(req.user.id, req.user.username, "edit_user", user.username, update, req.ip);
  res.json(user);
});

// ── ASSEGNA SCOPE (admin) ────────────────────────────────────
// scope: null | { type: "building"|"floor"|"room", id: "..." }
app.patch("/auth/users/:id/scope", authMiddleware, adminOnly, async (req, res) => {
  const { scope } = req.body;

  // Validazione scope
  if (scope !== null) {
    if (!scope.type || !scope.id) return err(res, 400, "scope deve avere type e id");
    if (!["building","floor","room"].includes(scope.type)) {
      return err(res, 400, "scope.type deve essere building, floor o room");
    }
  }

  const user = await User.findByIdAndUpdate(
    req.params.id,
    { $set: { scope } },
    { new: true }
  ).select("-password");
  if (!user) return err(res, 404, "Utente non trovato");
  if (user.role === "admin") return err(res, 400, "Non puoi modificare lo scope dell'admin");

  await audit(req.user.id, req.user.username, "assign_scope", user.username, { scope }, req.ip);
  res.json(user);
});

// ── CAMBIA PASSWORD ──────────────────────────────────────────
app.patch("/auth/users/:id/password", authMiddleware, async (req, res) => {
  // Solo admin o l'utente stesso
  if (req.user.role !== "admin" && req.user.id !== req.params.id) {
    return err(res, 403, "Non autorizzato");
  }
  const { newPassword } = req.body;
  if (!newPassword || newPassword.length < 6) return err(res, 400, "Password minimo 6 caratteri");

  const hash = await bcrypt.hash(newPassword, 12);
  const user = await User.findByIdAndUpdate(req.params.id, { $set: { password: hash } }, { new: true });
  if (!user) return err(res, 404, "Utente non trovato");

  await audit(req.user.id, req.user.username, "change_password", user.username, null, req.ip);
  res.json({ success: true });
});

// ── ELIMINA UTENTE (admin) ───────────────────────────────────
app.delete("/auth/users/:id", authMiddleware, adminOnly, async (req, res) => {
  const user = await User.findById(req.params.id);
  if (!user)               return err(res, 404, "Utente non trovato");
  if (user.role === "admin") return err(res, 400, "Non puoi eliminare l'admin");

  await User.findByIdAndDelete(req.params.id);
  await audit(req.user.id, req.user.username, "delete_user", user.username, null, req.ip);
  res.json({ success: true });
});

// ── AUDIT LOG (admin) ────────────────────────────────────────
app.get("/auth/audit", authMiddleware, adminOnly, async (req, res) => {
  const limit  = Math.min(parseInt(req.query.limit) || 100, 500);
  const userId = req.query.userId;
  const filter = userId ? { userId } : {};
  const logs   = await Audit.find(filter).sort({ timestamp: -1 }).limit(limit);
  res.json(logs);
});

// ── CONFIG SISTEMA (admin) ───────────────────────────────────
// Public config endpoint — no auth required, returns only safe public settings
app.get("/auth/config/public", async (req, res) => {
  try {
    const idleDoc = await Config.findOne({ key: "idle_timeout_min" });
    res.json({
      idle_timeout_min: idleDoc ? parseInt(idleDoc.value) : 30,
    });
  } catch(e) { res.json({ idle_timeout_min: 30 }); }
});

app.get("/auth/config", authMiddleware, adminOnly, async (req, res) => {
  const configs = await Config.find();
  // Restituisce come oggetto chiave→valore
  const result = {};
  configs.forEach(c => result[c.key] = { value: c.value, description: c.description });
  res.json(result);
});

app.patch("/auth/config", authMiddleware, adminOnly, async (req, res) => {
  const updates = req.body; // { key: value, ... }
  const results = {};
  for (const [key, value] of Object.entries(updates)) {
    const doc = await Config.findOneAndUpdate(
      { key },
      { $set: { value } },
      { upsert: true, new: true }
    );
    results[key] = doc.value;
  }
  await audit(req.user.id, req.user.username, "update_config", "systemconfig", updates, req.ip);
  res.json(results);
});

// =============================================================
//  AVVIO
// =============================================================
async function start() {
  await connectDB();
  await ensureAdmin();

  app.listen(PORT, () => {
    console.log(`🚀 Auth Service attivo sulla porta ${PORT}`);
    console.log(`   POST /auth/login`);
    console.log(`   GET  /auth/users  (admin)`);
    console.log(`   GET  /auth/audit  (admin)`);
  });
}

start().catch(e => { console.error("❌", e); process.exit(1); });
