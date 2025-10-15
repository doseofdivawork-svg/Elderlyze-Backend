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

// --- load .env robustly (Server/.env or project root .env) ---
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const serverEnv = path.join(__dirname, ".env");
const rootEnv = path.join(__dirname, "../.env");
if (fs.existsSync(serverEnv)) dotenv.config({ path: serverEnv });
else if (fs.existsSync(rootEnv)) dotenv.config({ path: rootEnv });
else dotenv.config();

const MONGO_URI = process.env.MONGO_URI || "mongodb://127.0.0.1:27017/elderlyze";
const JWT_SECRET = process.env.JWT_SECRET || "dev_secret";

// --- sanitize OPENAI key (handles BOM/CRLF/zero-width, etc.) ---
function cleanKey(k = "") {
  return String(k).replace(/^\uFEFF/, "").replace(/[^\x20-\x7E]/g, "").trim();
}
const RAW_OPENAI_KEY = process.env.OPENAI_API_KEY || "";
const OPENAI_API_KEY = cleanKey(RAW_OPENAI_KEY);

const PORT = process.env.PORT || 4000;

const app = express();
app.use(cors());
app.use(express.json({ limit: "1mb" }));
app.use(morgan("dev"));

/* ============================= MODELS ============================= */

// Users
const userSchema = new mongoose.Schema(
  {
    name: String,
    email: { type: String, unique: true, index: true },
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

// Profiles (separate doc)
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

    // ✅ matches client key exactly
    schedule: { type: String, default: "" }, // e.g., "twice daily"

    mealTiming: { type: String, enum: ["Before meal", "After meal"], default: "Before meal" },

    // ✅ allow up to 10 like the UI
    timesPerDay: { type: Number, min: 1, max: 10, default: 1 },

    // Array of "HH:mm" 24h strings (e.g., "08:00", "16:30")
    times: { type: [String], default: [] },

    startDate: { type: Date, default: null },
    endDate: { type: Date, default: null },

    remindersOn: { type: Boolean, default: false },
  },
  { timestamps: true }
);

// keep server-side sanity check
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

/* ========================== MIDDLEWARE =========================== */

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

/* ============================= AUTH ============================== */

app.post("/api/auth/signup", async (req, res) => {
  try {
    const { name, email, password } = req.body || {};
    if (!name || !email || !password || password.length < 6) {
      return res.status(400).json({ message: "Invalid details" });
    }
    const existing = await User.findOne({ email });
    if (existing) return res.status(409).json({ message: "Email already exists" });
    const hash = await bcrypt.hash(password, 10);
    await User.create({ name, email, password: hash });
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
    const user = await User.findOne({ email });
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

/* ============================ PROFILE ============================ */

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
  if (name !== undefined) {
    await User.findByIdAndUpdate(req.userId, { $set: { name } });
  }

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

/* ====================== OPENAI (robust setup) ===================== */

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
  await openai.models.list(); // lightweight verification
  OPENAI_OK = true;
  console.log("[boot] OpenAI verification: OK");
} catch (err) {
  console.warn("[boot] OpenAI verification failed:", err.status, err.message);
}

// quick health probe
app.get("/api/_health/openai", async (_req, res) => {
  try {
    const models = await openai.models.list();
    res.json({ ok: true, count: models.data.length });
  } catch (err) {
    res.status(err.status || 500).json({ ok: false, status: err.status, message: err.message });
  }
});

/* ============================== CHATS ============================ */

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

/* ============================ MEDICINES =========================== */

function parseDateOnly(d) {
  if (!d) return null;
  const dt = new Date(d);
  if (isNaN(dt.getTime())) return null;
  dt.setHours(0, 0, 0, 0); // normalize to date-only
  return dt;
}

// List medicines (with backwards-compat for legacy scheduleText)
app.get("/api/medicines", requireAuth, async (req, res) => {
  const raw = await Medicine.find({ user: req.userId }).sort({ updatedAt: -1 }).lean();
  // Fallback: if some old docs still have scheduleText (from previous schema), surface it as schedule
  const meds = raw.map((m) => {
    if (!m.schedule && m.scheduleText) {
      m.schedule = m.scheduleText;
    }
    if (m.scheduleText !== undefined) delete m.scheduleText;
    return m;
  });
  res.json(meds);
});

// Create medicine
app.post("/api/medicines", requireAuth, async (req, res) => {
  try {
    const {
      name,
      schedule = "",           // ✅ now matches client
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

// Update medicine
app.put("/api/medicines/:id", requireAuth, async (req, res) => {
  try {
    const id = req.params.id;
    const update = {};
    const allowed = [
      "name",
      "schedule",       // ✅ allow updating schedule
      "mealTiming",
      "timesPerDay",
      "times",
      "startDate",
      "endDate",
      "remindersOn",
    ];
    for (const k of allowed) {
      if (req.body[k] !== undefined) {
        update[k] = k === "schedule" ? String(req.body[k] || "").trim() : req.body[k];
      }
    }

    // quick validations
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

    const doc = await Medicine.findOneAndUpdate(
      { _id: id, user: req.userId },
      { $set: update },
      { new: true }
    );
    if (!doc) return res.status(404).json({ message: "Not found" });
    res.json(doc);
  } catch (e) {
    console.error(e);
    res.status(500).json({ message: "Failed to update medicine" });
  }
});

// Delete medicine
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

/* ============================= HEALTH ============================ */

app.get("/", (_req, res) => res.send("ok"));

/* ============================== BOOT ============================= */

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
