// Server/server.js
import express from "express";
import cors from "cors";
import mongoose from "mongoose";
import morgan from "morgan";
import dotenv from "dotenv";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import path from "path";
import fs from "fs";
import { fileURLToPath } from "url";
import OpenAI from "openai";
import nodemailer from "nodemailer";

/* ========================== ENV / BOOTSTRAP ========================== */
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const serverEnv = path.join(__dirname, ".env");
const rootEnv = path.join(__dirname, "../.env");
if (fs.existsSync(serverEnv)) dotenv.config({ path: serverEnv });
else if (fs.existsSync(rootEnv)) dotenv.config({ path: rootEnv });
else dotenv.config();

const MONGO_URI = process.env.MONGO_URI || "mongodb://127.0.0.1:27017/elderlyze";
const JWT_SECRET = process.env.JWT_SECRET || "dev_secret";
const PORT = process.env.PORT || 4000;

function cleanKey(k = "") {
  return String(k).replace(/^\uFEFF/, "").replace(/[^\x20-\x7E]/g, "").trim();
}
const RAW_OPENAI_KEY = process.env.OPENAI_API_KEY || "";
const OPENAI_API_KEY = cleanKey(RAW_OPENAI_KEY);

// Normalize mail envs (strip spaces in app password)
const GMAIL_USER = (process.env.GMAIL_USER || "").trim();
const GMAIL_APP_PASSWORD = (process.env.GMAIL_APP_PASSWORD || "").replace(/\s+/g, "").trim();

function normEmail(e) {
  return String(e || "").trim().toLowerCase();
}
function escapeRegex(s = "") {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
function makeCode(len = 6) {
  const min = 10 ** (len - 1);
  return String(Math.floor(min + Math.random() * (9 * min)));
}
function maskEmail(e = "") {
  const [u, d] = e.split("@");
  if (!u || !d) return e;
  const dom = d.replace(/^(.)(.*)(\..*)$/, (_, a, b, c) => a + "***" + c);
  return (u[0] || "") + "***@" + dom;
}

/* ============================== APP ============================== */
const app = express();
app.use(cors());
app.use(express.json({ limit: "1mb" }));
app.use(morgan("dev"));

/* ============================== MAIL ============================= */
let transporter = null;
let GMAIL_OK = false;
let MAIL_STRATEGY = "";

// Log env presence (masked)
console.log("[mail] GMAIL_USER:", GMAIL_USER ? maskEmail(GMAIL_USER) : "<empty>");
console.log("[mail] GMAIL_APP_PASSWORD length:", GMAIL_APP_PASSWORD.length || 0);

async function initMail() {
  if (!GMAIL_USER || !GMAIL_APP_PASSWORD) {
    console.warn("[mail] Missing GMAIL_USER or GMAIL_APP_PASSWORD in .env");
    return;
  }

  const configs = [
    {
      // Primary: Gmail SMTP SSL (most reliable)
      host: "smtp.gmail.com",
      port: 465,
      secure: true,
      auth: { user: GMAIL_USER, pass: GMAIL_APP_PASSWORD },
    },
    {
      // Fallback: service shortcut
      service: "gmail",
      auth: { user: GMAIL_USER, pass: GMAIL_APP_PASSWORD },
    },
    {
      // Fallback: Gmail TLS
      host: "smtp.gmail.com",
      port: 587,
      secure: false,
      auth: { user: GMAIL_USER, pass: GMAIL_APP_PASSWORD },
    },
  ];

  for (const cfg of configs) {
    try {
      const t = nodemailer.createTransport(cfg);
      await t.verify();
      transporter = t;
      GMAIL_OK = true;
      MAIL_STRATEGY = cfg.service ? "service:gmail" : `smtp:${cfg.host}:${cfg.port}`;
      console.log("[mail] Transport verified via", MAIL_STRATEGY);
      return;
    } catch (err) {
      console.warn("[mail] Transport failed:", cfg.service ? "service:gmail" : `${cfg.host}:${cfg.port}`, "-", err?.message || err);
    }
  }
  console.error("[mail] All mail transports failed. Emails disabled.");
}
await initMail();

async function sendMail({ to, subject, body }) {
  if (!GMAIL_OK || !transporter) throw new Error("Email is not configured on server");
  try {
    await transporter.sendMail({
      from: `"Elderlyze" <${GMAIL_USER}>`,
      to,
      subject,
      text: body,
    });
  } catch (e) {
    console.error("[mail] sendMail failed:", e?.message || e);
    throw new Error("Email send failed");
  }
}

// Mail health + test endpoints
app.get("/api/_health/mail", (_req, res) => {
  res.json({
    ok: GMAIL_OK,
    strategy: MAIL_STRATEGY || null,
    user: GMAIL_USER ? maskEmail(GMAIL_USER) : null,
  });
});
app.post("/api/_mail/test", async (_req, res) => {
  try {
    await sendMail({
      to: GMAIL_USER,
      subject: "Elderlyze test email",
      body: "This is a test email from Elderlyze server.",
    });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ ok: false, message: e.message || "send failed" });
  }
});

/* ============================= MODELS ============================ */
// Users
const userSchema = new mongoose.Schema(
  {
    name: String,
    email: { type: String, unique: true, index: true, lowercase: true, trim: true },
    password: String,
  },
  { timestamps: true }
);
userSchema.methods.toSafeJSON = function () {
  const o = this.toObject();
  delete o.password;
  delete o.__v;
  return o;
};
const User = mongoose.model("User", userSchema);

// Profiles
const profileSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", unique: true, index: true },
    phone: String,
    dob: Date,
    address: String,
    emergencyContact: String,
    medicalInfo: String,
  },
  { timestamps: true }
);
const Profile = mongoose.model("Profile", profileSchema);

// Medicines
const medicineSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", index: true, required: true },
    name: { type: String, required: true, trim: true },
    schedule: { type: String, default: "" },
    mealTiming: { type: String, enum: ["Before meal", "After meal"], default: "Before meal" },
    timesPerDay: { type: Number, min: 1, max: 10, default: 1 },
    times: { type: [String], default: [] }, // "HH:mm"
    startDate: { type: Date, default: null },
    endDate: { type: Date, default: null },
    remindersOn: { type: Boolean, default: false },
  },
  { timestamps: true }
);
medicineSchema.pre("save", function (next) {
  if (this.timesPerDay && Array.isArray(this.times) && this.times.length !== this.timesPerDay) {
    return next(new Error("times length must equal timesPerDay"));
  }
  next();
});
const Medicine = mongoose.model("Medicine", medicineSchema);

// Chats
const msgSchema = new mongoose.Schema(
  {
    role: { type: String, enum: ["user", "assistant", "system"], required: true },
    content: { type: String, required: true },
    ts: { type: Date, default: Date.now },
  },
  { _id: false }
);
const chatSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", index: true },
    title: String,
    messages: [msgSchema],
  },
  { timestamps: true }
);
const Chat = mongoose.model("Chat", chatSchema);

// SOS models (used by guardian summary)
const sosSettingsSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", unique: true, index: true },
    autoEnabled: { type: Boolean, default: false },
    inactivityHours: { type: Number, default: 3 },
    lastHeartbeatAt: { type: Date, default: null },
    contacts: [
      {
        name: String,
        relation: String,
        email: String,
        phone: String,
      },
    ],
  },
  { timestamps: true }
);
const SOSSettings = mongoose.model("SOSSettings", sosSettingsSchema);

const sosAlertSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", index: true },
    reason: String,
  },
  { timestamps: true }
);
const SOSAlert = mongoose.model("SOSAlert", sosAlertSchema);

// Guardian pending / links
const guardianPendingSchema = new mongoose.Schema(
  {
    name: String,
    email: { type: String, lowercase: true, trim: true },
    passwordHash: String,
    child: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    codeHash: String,
    expiresAt: Date,
    attempts: { type: Number, default: 0 },
  },
  { timestamps: true }
);
const GuardianPending = mongoose.model("GuardianPending", guardianPendingSchema);

const guardianLinkSchema = new mongoose.Schema(
  {
    guardian: { type: mongoose.Schema.Types.ObjectId, ref: "User", index: true, required: true },
    child: { type: mongoose.Schema.Types.ObjectId, ref: "User", index: true, required: true },
    status: { type: String, enum: ["active", "revoked"], default: "active" },
  },
  { timestamps: true }
);
guardianLinkSchema.index({ guardian: 1, child: 1 }, { unique: true });
const GuardianLink = mongoose.model("GuardianLink", guardianLinkSchema);

/* ============================ MIDDLEWARE =========================== */
function requireAuth(req, res, next) {
  const auth = req.headers.authorization || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : null;
  if (!token) return res.status(401).json({ message: "Unauthorized" });
  try {
    const payload = jwt.verify(token, JWT_SECRET);
    req.userId = payload.id;
    next();
  } catch {
    return res.status(401).json({ message: "Unauthorized" });
  }
}

/* =============================== AUTH ============================== */
app.post("/api/auth/signup", async (req, res) => {
  try {
    const { name, email, password } = req.body || {};
    if (!name || !email || !password || password.length < 6) {
      return res.status(400).json({ message: "Invalid details" });
    }
    const e = normEmail(email);

    const existing = await User.findOne({ email: { $regex: `^${escapeRegex(e)}$`, $options: "i" } });
    if (existing) return res.status(409).json({ message: "Email already exists" });

    const hash = await bcrypt.hash(password, 10);
    await User.create({ name, email: e, password: hash });
    return res.status(201).json({ message: "Account created" });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ message: "Server error" });
  }
});

app.post("/api/auth/login", async (req, res) => {
  try {
    const { email, password } = req.body || {};
    if (!email || !password || typeof password !== "string") {
      return res.status(400).json({ message: "Email and password are required" });
    }
    const e = normEmail(email);
    const user = await User.findOne({ email: { $regex: `^${escapeRegex(e)}$`, $options: "i" } });
    if (!user || !user.password) return res.status(401).json({ message: "Invalid credentials" });

    const ok = await bcrypt.compare(password, user.password);
    if (!ok) return res.status(401).json({ message: "Invalid credentials" });

    const token = jwt.sign({ id: user._id }, JWT_SECRET, { expiresIn: "7d" });
    return res.json({ token, user: user.toSafeJSON() });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ message: "Server error" });
  }
});

app.post("/api/auth/change-password", requireAuth, async (req, res) => {
  const { currentPassword, newPassword } = req.body || {};
  if (!currentPassword || !newPassword || newPassword.length < 6) {
    return res.status(400).json({ message: "Invalid password data" });
  }
  const user = await User.findById(req.userId);
  if (!user) return res.status(404).json({ message: "Not found" });
  const ok = await bcrypt.compare(currentPassword, user.password);
  if (!ok) return res.status(401).json({ message: "Current password is incorrect" });
  user.password = await bcrypt.hash(newPassword, 10);
  await user.save();
  return res.json({ message: "Password updated" });
});

/* ============================== PROFILE ============================= */
app.get("/api/profile", requireAuth, async (req, res) => {
  const u = await User.findById(req.userId).select("name email");
  if (!u) return res.status(404).json({ message: "Not found" });
  const p = await Profile.findOne({ user: req.userId });
  res.json({
    name: u.name,
    email: u.email,
    phone: p?.phone || "",
    dob: p?.dob || null,
    address: p?.address || "",
    emergencyContact: p?.emergencyContact || "",
    medicalInfo: p?.medicalInfo || "",
  });
});

app.put("/api/profile", requireAuth, async (req, res) => {
  const { name, phone, address, emergencyContact, medicalInfo, dob } = req.body || {};
  if (name !== undefined) await User.findByIdAndUpdate(req.userId, { $set: { name } });

  const update = {};
  if (phone !== undefined) update.phone = phone;
  if (address !== undefined) update.address = address;
  if (emergencyContact !== undefined) update.emergencyContact = emergencyContact;
  if (medicalInfo !== undefined) update.medicalInfo = medicalInfo;
  if (dob !== undefined) update.dob = dob ? new Date(dob) : null;

  const prof = await Profile.findOneAndUpdate(
    { user: req.userId },
    { $set: update, $setOnInsert: { user: req.userId } },
    { new: true, upsert: true }
  );

  const u = await User.findById(req.userId).select("name email");
  res.json({
    name: u?.name || "",
    email: u?.email || "",
    phone: prof?.phone || "",
    dob: prof?.dob || null,
    address: prof?.address || "",
    emergencyContact: prof?.emergencyContact || "",
    medicalInfo: prof?.medicalInfo || "",
  });
});

/* ============================== OPENAI ============================== */
console.log(
  "[boot] OPENAI key prefix:",
  OPENAI_API_KEY ? OPENAI_API_KEY.slice(0, 10) + "..." : "<empty>",
  "len:",
  OPENAI_API_KEY.length
);
if (!OPENAI_API_KEY || !OPENAI_API_KEY.startsWith("sk-")) {
  console.error("OPENAI_API_KEY is missing or malformed. Fix Server/.env");
}
const openai = new OpenAI({ apiKey: OPENAI_API_KEY });
let OPENAI_OK = false;
try {
  await openai.models.list();
  OPENAI_OK = true;
  console.log("[boot] OpenAI verification: OK");
} catch (err) {
  console.warn("[boot] OpenAI verification failed:", err.status, err.message);
}

app.get("/api/_health/openai", async (_req, res) => {
  try {
    const models = await openai.models.list();
    res.json({ ok: true, count: models.data.length });
  } catch (err) {
    res.status(err.status || 500).json({ ok: false, status: err.status, message: err.message });
  }
});

/* ================================ CHATS =============================== */
app.get("/api/chats", requireAuth, async (req, res) => {
  const chats = await Chat.find({ user: req.userId })
    .select("_id title updatedAt")
    .sort({ updatedAt: -1 })
    .lean();
  res.json(chats);
});

app.post("/api/chats", requireAuth, async (req, res) => {
  const { title } = req.body || {};
  const chat = await Chat.create({
    user: req.userId,
    title: title || "New chat",
    messages: [],
  });
  res.status(201).json(chat);
});

app.get("/api/chats/:id", requireAuth, async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    return res.status(400).json({ message: "Invalid chat id" });
  }
  const chat = await Chat.findOne({ _id: req.params.id, user: req.userId }).lean();
  if (!chat) return res.status(404).json({ message: "Not found" });
  res.json(chat);
});

app.post("/api/chats/:id/messages", requireAuth, async (req, res) => {
  try {
    if (!OPENAI_API_KEY) return res.status(500).json({ message: "Missing OPENAI_API_KEY" });

    const { id } = req.params;
    const { content } = req.body || {};
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ message: "Invalid chat id" });
    }
    if (!content) return res.status(400).json({ message: "Message content required" });

    const chat = await Chat.findOne({ _id: id, user: req.userId });
    if (!chat) return res.status(404).json({ message: "Not found" });

    chat.messages.push({ role: "user", content });

    if (!chat.title || chat.title === "New chat") {
      chat.title = content.length > 40 ? content.slice(0, 40) + "…" : content;
    }

    let assistant = "I'm here with you. (AI temporarily unavailable.)";
    if (OPENAI_OK) {
      try {
        const resp = await openai.chat.completions.create({
          model: "gpt-4o-mini",
          messages: [
            {
              role: "system",
              content:
                "You are Elderlyze Companion, a gentle, supportive assistant. Keep replies short, warm, practical.",
            },
            ...chat.messages.map((m) => ({ role: m.role, content: m.content })),
          ],
          temperature: 0.7,
        });
        assistant = (resp?.choices?.[0]?.message?.content || "").trim() || assistant;
      } catch (err) {
        console.error("OpenAI error:", err.status, err.message);
      }
    }

    chat.messages.push({ role: "assistant", content: assistant });
    await chat.save();

    res.json({ reply: assistant, chatId: chat._id });
  } catch (e) {
    console.error(e);
    res.status(500).json({ message: "Server error" });
  }
});

/* =============================== MEDICINES ============================ */
function parseDateOnly(d) {
  if (!d) return null;
  const dt = new Date(d);
  if (isNaN(dt.getTime())) return null;
  dt.setHours(0, 0, 0, 0);
  return dt;
}

app.get("/api/medicines", requireAuth, async (req, res) => {
  const raw = await Medicine.find({ user: req.userId }).sort({ updatedAt: -1 }).lean();
  const meds = raw.map((m) => {
    if (!m.schedule && m.scheduleText) m.schedule = m.scheduleText;
    if (m.scheduleText !== undefined) delete m.scheduleText;
    return m;
  });
  res.json(meds);
});

app.post("/api/medicines", requireAuth, async (req, res) => {
  try {
    const {
      name,
      schedule = "",
      mealTiming = "Before meal",
      timesPerDay = 1,
      times = [],
      startDate = null,
      endDate = null,
      remindersOn = false,
    } = req.body || {};

    if (!name) return res.status(400).json({ message: "Name is required" });
    if (!["Before meal", "After meal"].includes(mealTiming)) {
      return res.status(400).json({ message: "Invalid mealTiming" });
    }
    if (!Number.isInteger(timesPerDay) || timesPerDay < 1 || timesPerDay > 10) {
      return res.status(400).json({ message: "timesPerDay must be 1..10" });
    }
    if (!Array.isArray(times) || times.length !== timesPerDay) {
      return res.status(400).json({ message: "times length must equal timesPerDay" });
    }

    const doc = await Medicine.create({
      user: req.userId,
      name: String(name).trim(),
      schedule: String(schedule || "").trim(),
      mealTiming,
      timesPerDay,
      times,
      startDate: parseDateOnly(startDate),
      endDate: parseDateOnly(endDate),
      remindersOn: !!remindersOn,
    });

    res.status(201).json(doc);
  } catch (e) {
    console.error(e);
    res.status(500).json({ message: "Failed to create medicine" });
  }
});

app.put("/api/medicines/:id", requireAuth, async (req, res) => {
  try {
    const id = req.params.id;
    const update = {};
    const allowed = ["name", "schedule", "mealTiming", "timesPerDay", "times", "startDate", "endDate", "remindersOn"];
    for (const k of allowed) {
      if (req.body[k] !== undefined) {
        update[k] = k === "schedule" ? String(req.body[k] || "").trim() : req.body[k];
      }
    }

    if (update.mealTiming && !["Before meal", "After meal"].includes(update.mealTiming)) {
      return res.status(400).json({ message: "Invalid mealTiming" });
    }
    if (update.timesPerDay !== undefined) {
      if (!Number.isInteger(update.timesPerDay) || update.timesPerDay < 1 || update.timesPerDay > 10) {
        return res.status(400).json({ message: "timesPerDay must be 1..10" });
      }
    }
    if (update.startDate !== undefined) update.startDate = parseDateOnly(update.startDate);
    if (update.endDate !== undefined) update.endDate = parseDateOnly(update.endDate);

    const tpd = update.timesPerDay;
    const tms = update.times;
    if (tpd !== undefined && tms !== undefined && Array.isArray(tms) && tms.length !== tpd) {
      return res.status(400).json({ message: "times length must equal timesPerDay" });
    }

    const doc = await Medicine.findOneAndUpdate({ _id: id, user: req.userId }, { $set: update }, { new: true });
    if (!doc) return res.status(404).json({ message: "Not found" });
    res.json(doc);
  } catch (e) {
    console.error(e);
    res.status(500).json({ message: "Failed to update medicine" });
  }
});

app.delete("/api/medicines/:id", requireAuth, async (req, res) => {
  try {
    const id = req.params.id;
    const del = await Medicine.findOneAndDelete({ _id: id, user: req.userId });
  if (!del) return res.status(404).json({ message: "Not found" });
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ message: "Failed to delete medicine" });
  }
});

/* =========================== GUARDIAN FLOWS ========================== */
// Start: parent submits name, email, password, childEmail
app.post("/api/guardian/start", async (req, res) => {
  try {
    const { name, email, password, childEmail } = req.body || {};
    if (!name || !email || !password || !childEmail)
      return res.status(400).json({ message: "All fields are required" });

    const parentEmail = normEmail(email);
    const childEmailNorm = normEmail(childEmail);

    const child = await User.findOne({
      email: { $regex: `^${escapeRegex(childEmailNorm)}$`, $options: "i" },
    });
    if (!child) return res.status(404).json({ message: "Child account not found" });

    const passwordHash = await bcrypt.hash(password, 10);
    const code = makeCode();
    const codeHash = await bcrypt.hash(code, 10);
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000);

    await GuardianPending.deleteMany({ email: parentEmail });

    const pending = await GuardianPending.create({
      name: String(name).trim(),
      email: parentEmail,
      passwordHash,
      child: child._id,
      codeHash,
      expiresAt,
    });

    // send email to child
    const subject = "Elderlyze: Approve parent/guardian access";
    const body =
      `Hello ${child.name || ""},\n\n` +
      `Someone is requesting guardian access to your Elderlyze account.\n\n` +
      `Parent name: ${name}\nParent email: ${parentEmail}\n\n` +
      `If you approve, share this code with them:\n\n` +
      `    ${code}\n\n` +
      `This code expires in 15 minutes.\n\n— Elderlyze`;

    await sendMail({ to: child.email, subject, body });

    res.status(201).json({ pendingId: pending._id, expiresAt });
  } catch (e) {
    console.error("guardian/start", e);
    res.status(500).json({ message: e.message || "Failed to start guardian registration" });
  }
});

// Verify: parent submits pendingId + code
app.post("/api/guardian/verify", async (req, res) => {
  try {
    const { pendingId, code } = req.body || {};
    if (!pendingId || !code) return res.status(400).json({ message: "pendingId and code required" });

    const p = await GuardianPending.findById(pendingId);
    if (!p) return res.status(404).json({ message: "Request not found or expired" });
    if (p.expiresAt < new Date()) {
      await p.deleteOne();
      return res.status(400).json({ message: "Code expired" });
    }
    if (p.attempts >= 5) {
      await p.deleteOne();
      return res.status(429).json({ message: "Too many attempts" });
    }

    const ok = await bcrypt.compare(String(code).trim(), p.codeHash);
    if (!ok) {
      p.attempts += 1;
      await p.save();
      return res.status(400).json({ message: "Invalid code" });
    }

    // create or fetch parent user (email already normalized in pending)
    let parent = await User.findOne({ email: { $regex: `^${escapeRegex(p.email)}$`, $options: "i" } });
    if (!parent) {
      parent = await User.create({ name: p.name, email: p.email, password: p.passwordHash });
    }

    await GuardianLink.updateOne(
      { guardian: parent._id, child: p.child },
      { $setOnInsert: { guardian: parent._id, child: p.child, status: "active" } },
      { upsert: true }
    );

    await p.deleteOne();
    res.json({ ok: true });
  } catch (e) {
    console.error("guardian/verify", e);
    res.status(500).json({ message: "Failed to verify code" });
  }
});

// List children a parent can view
app.get("/api/guardian/children", requireAuth, async (req, res) => {
  const links = await GuardianLink.find({ guardian: req.userId, status: "active" }).lean();
  const childIds = links.map((l) => l.child);
  const children = await User.find({ _id: { $in: childIds } }).select("name email").lean();
  res.json(children);
});

async function ensureGuardianOfChild(req, res, next) {
  const { id } = req.params;
  if (!mongoose.isValidObjectId(id)) return res.status(400).json({ message: "Invalid child id" });
  const link = await GuardianLink.findOne({ guardian: req.userId, child: id, status: "active" });
  if (!link) return res.status(403).json({ message: "Not authorized for this child" });
  next();
}

// Compact activity summary for a child
app.get("/api/guardian/child/:id/summary", requireAuth, ensureGuardianOfChild, async (req, res) => {
  const childId = req.params.id;
  const [user, profile, meds, settings, lastAlert] = await Promise.all([
    User.findById(childId).select("name email").lean(),
    Profile.findOne({ user: childId }).lean(),
    Medicine.find({ user: childId }).select("name timesPerDay times startDate endDate remindersOn updatedAt").lean(),
    SOSSettings.findOne({ user: childId }).lean(),
    SOSAlert.findOne({ user: childId }).sort({ createdAt: -1 }).lean(),
  ]);

  res.json({
    child: user,
    profile: profile
      ? {
          phone: profile.phone || "",
          address: profile.address || "",
          emergencyContact: profile.emergencyContact || "",
          medicalInfo: profile.medicalInfo || "",
          dob: profile.dob || null,
        }
      : null,
    medicines: meds,
    sos: {
      autoEnabled: settings?.autoEnabled ?? false,
      inactivityHours: settings?.inactivityHours ?? 3,
      lastHeartbeatAt: settings?.lastHeartbeatAt || null,
      lastAlertAt: lastAlert?.createdAt || null,
    },
  });
});

/* =============================== HEALTH ============================== */
app.get("/", (_req, res) => res.send("ok"));

/* ================================= BOOT =============================== */
(async () => {
  try {
    if (!MONGO_URI) throw new Error("MONGO_URI is empty");
    await mongoose.connect(MONGO_URI, { serverSelectionTimeoutMS: 5000 });
    console.log("MongoDB connected");
    app.listen(PORT, () => console.log(`API listening on http://localhost:${PORT}`));
  } catch (err) {
    console.error("Mongo error", err);
    process.exit(1);
  }
})();
