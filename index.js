// BackEnd/index.js
require("dotenv").config();
const express = require("express");
const cors = require("cors");
const PubNub = require("pubnub");

const app = express();
app.use(express.json());
app.use(cors({ origin: "http://localhost:5173" })); // Vite dev origin

const {
  PUBNUB_PUBLISH_KEY,
  PUBNUB_SUBSCRIBE_KEY,
  PUBNUB_SECRET_KEY, // server-only
  PORT = 3001,
} = process.env;

if (!PUBNUB_PUBLISH_KEY || !PUBNUB_SUBSCRIBE_KEY) {
  console.warn("⚠️ Missing PubNub keys in .env");
}

// Create server PubNub client
const pubnub = new PubNub({
  publishKey: PUBNUB_PUBLISH_KEY,
  subscribeKey: PUBNUB_SUBSCRIBE_KEY,
  secretKey: PUBNUB_SECRET_KEY, // required for Objects writes
  uuid: "server",
});

const CHANNEL_ID = "General";

// ---- helpers ---------------------------------------------------------------

// PubNub-safe UUID: no spaces, only [A-Za-z0-9._-], max 64 chars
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

// ---- routes ----------------------------------------------------------------

app.get("/health", (_req, res) => res.status(200).send("ok"));

app.post("/authenticate", async (req, res) => {
  const { username, name, avatar, custom } = req.body || {};

  const uuid = normalizeUUID(username);
  if (!uuid) {
    return res.status(400).json({ error: "username is required" });
  }

  // Friendly display name (keep raw input but constrain length)
  const displayName =
    String(name || username || uuid)
      .trim()
      .slice(0, 128) || uuid;

  // 1) Upsert user metadata (non-fatal if it fails)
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
    console.warn(
      "setUUIDMetadata failed (non-fatal):",
      e?.status || e?.message || e
    );
  }

  // 2) Upsert channel metadata (non-fatal)
  try {
    await objectsAPI.setChannelMetadata({
      channel: CHANNEL_ID,
      data: { name: CHANNEL_ID, description: "General chat room" },
    });
  } catch (e) {
    console.warn(
      "setChannelMetadata failed (non-fatal):",
      e?.status || e?.message || e
    );
  }

  // 3) Ensure membership (requires App Context ON)
  try {
    await objectsAPI.setMemberships({
      uuid,
      channels: [{ id: CHANNEL_ID }],
    });
  } catch (e) {
    // Common causes:
    // - App Context disabled for this keyset
    // - UUID invalid (unsanitized) — we sanitize above to avoid this
    // - Free plan limits / transient network issues
    console.warn(
      "setMemberships failed (non-fatal):",
      e?.status || e?.message || e
    );
  }

  // Respond with the canonical id the frontend should use as PubNub uuid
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

// ---- start -----------------------------------------------------------------

app.listen(PORT, () => {
  console.log(`Server is running on http://localhost:${PORT}`);
});
