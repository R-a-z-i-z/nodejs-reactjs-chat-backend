// BackEnd/index.js
require("dotenv").config();
const express = require("express");
const cors = require("cors");
const PubNub = require("pubnub");

const app = express();
app.use(express.json());

// Build the CORS allowlist from env, with local dev as a fallback
const corsFromEnv = (process.env.CORS_ORIGIN || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

app.use(
  cors({
    origin: function (origin, cb) {
      // allow health checks and curl
      if (!origin) return cb(null, true);

      // allowlist from env, or default to Vite dev
      const allowlist = corsFromEnv.length
        ? corsFromEnv
        : ["http://localhost:5173"];

      if (allowlist.includes(origin)) return cb(null, true);
      return cb(new Error("Not allowed by CORS: " + origin));
    },
    credentials: true,
  })
);

const {
  PUBNUB_PUBLISH_KEY,
  PUBNUB_SUBSCRIBE_KEY,
  PUBNUB_SECRET_KEY, // server only
} = process.env;

if (!PUBNUB_PUBLISH_KEY || !PUBNUB_SUBSCRIBE_KEY) {
  console.warn("Missing PubNub publish or subscribe key. Check your env vars.");
}

// Create server PubNub client
const pubnub = new PubNub({
  publishKey: PUBNUB_PUBLISH_KEY,
  subscribeKey: PUBNUB_SUBSCRIBE_KEY,
  secretKey: PUBNUB_SECRET_KEY, // required for Objects writes
  uuid: "server",
});

const CHANNEL_ID = "General";

// PubNub safe UUID helper
function normalizeUUID(s) {
  const cleaned = String(s || "")
    .trim()
    .replace(/\s+/g, "_")
    .replace(/[^A-Za-z0-9._-]/g, "-")
    .slice(0, 64);
  return cleaned || null;
}

// v7 exposed objects on client, v9 under `.objects`
const objectsAPI = pubnub.objects || pubnub;

// routes
app.get("/health", (_req, res) => res.status(200).send("ok"));

app.post("/authenticate", async (req, res) => {
  const { username, name, avatar, custom } = req.body || {};
  const uuid = normalizeUUID(username);

  if (!uuid) {
    return res.status(400).json({ error: "username is required" });
  }

  const displayName =
    String(name || username || uuid)
      .trim()
      .slice(0, 128) || uuid;

  // Upsert user metadata
  try {
    await objectsAPI.setUUIDMetadata({
      uuid,
      data: {
        name: displayName,
        profileUrl: avatar || null,
        custom: custom || {},
        email: `${uuid}@chat.local`,
      },
    });
  } catch (e) {
    console.warn("setUUIDMetadata failed:", e?.status || e?.message || e);
  }

  // Upsert channel metadata
  try {
    await objectsAPI.setChannelMetadata({
      channel: CHANNEL_ID,
      data: { name: CHANNEL_ID, description: "General chat room" },
    });
  } catch (e) {
    console.warn("setChannelMetadata failed:", e?.status || e?.message || e);
  }

  // Ensure membership
  try {
    await objectsAPI.setMemberships({
      uuid,
      channels: [{ id: CHANNEL_ID }],
    });
  } catch (e) {
    console.warn("setMemberships failed:", e?.status || e?.message || e);
  }

  return res.status(200).json({
    message: "ok",
    user: {
      id: uuid,
      name: displayName,
      email: `${uuid}@chat.local`,
      pubnubUUID: uuid,
    },
  });
});

// start the server on Render's port
const PORT = process.env.PORT || 3001;
app.listen(PORT, () => {
  console.log(`Server is running on port ${PORT}`);
});
