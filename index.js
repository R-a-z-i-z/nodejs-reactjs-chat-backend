// BackEnd/index.js
require("dotenv").config();
const express = require("express");
const cors = require("cors");
const PubNub = require("pubnub");

const app = express();
app.use(express.json());

// Read comma separated origins from env, default to local dev
const corsFromEnv = (process.env.CORS_ORIGIN || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

app.use(
  cors({
    origin: function (origin, cb) {
      if (!origin) return cb(null, true); // allow health checks and curl
      const allowlist = corsFromEnv.length
        ? corsFromEnv
        : ["http://localhost:5173"];
      if (allowlist.includes(origin)) return cb(null, true);
      return cb(new Error("Not allowed by CORS: " + origin));
    },
    credentials: true,
  })
);

const { PUBNUB_PUBLISH_KEY, PUBNUB_SUBSCRIBE_KEY, PUBNUB_SECRET_KEY } =
  process.env;

// Create PubNub only if keys exist, so the server still boots without them
let pubnub = null;
try {
  if (PUBNUB_PUBLISH_KEY && PUBNUB_SUBSCRIBE_KEY) {
    pubnub = new PubNub({
      publishKey: PUBNUB_PUBLISH_KEY,
      subscribeKey: PUBNUB_SUBSCRIBE_KEY,
      secretKey: PUBNUB_SECRET_KEY,
      uuid: "server",
    });
  } else {
    console.warn(
      "PubNub keys missing. API will respond, but Objects writes are skipped."
    );
  }
} catch (e) {
  console.error("PubNub init failed:", e?.message || e);
}

const CHANNEL_ID = "General";

// PubNub-safe UUID
function normalizeUUID(s) {
  const cleaned = String(s || "")
    .trim()
    .replace(/\s+/g, "_")
    .replace(/[^A-Za-z0-9._-]/g, "-")
    .slice(0, 64);
  return cleaned || null;
}

// Deterministic DM channel id: dm:<uuidA>__<uuidB> (sorted)
function dmChannelId(a, b) {
  const A = normalizeUUID(a);
  const B = normalizeUUID(b);
  if (!A || !B) return null;
  return `dm:${[A, B].sort().join("__")}`;
}

const objectsAPI = pubnub?.objects || pubnub;

// routes
app.get("/health", (_req, res) => res.status(200).send("ok"));

app.post("/authenticate", async (req, res) => {
  const { username, name, avatar, custom } = req.body || {};
  const uuid = normalizeUUID(username);
  if (!uuid) return res.status(400).json({ error: "username is required" });

  const displayName =
    String(name || username || uuid)
      .trim()
      .slice(0, 128) || uuid;

  if (objectsAPI) {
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

    try {
      await objectsAPI.setChannelMetadata({
        channel: CHANNEL_ID,
        data: { name: CHANNEL_ID, description: "General chat room" },
      });
    } catch (e) {
      console.warn("setChannelMetadata failed:", e?.status || e?.message || e);
    }

    try {
      await objectsAPI.setMemberships({ uuid, channels: [{ id: CHANNEL_ID }] });
    } catch (e) {
      console.warn("setMemberships failed:", e?.status || e?.message || e);
    }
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

/**
 * Start a direct-message channel and add BOTH participants as members.
 * Body: { a: "<uuidA>", b: "<uuidB>" }
 * Returns: { ok: true, channel: "dm:<A>__<B>" }
 */
app.post("/dm/start", async (req, res) => {
  try {
    const { a, b } = req.body || {};
    if (!a || !b)
      return res.status(400).json({ error: "a and b (uuids) required" });
    if (a === b) return res.status(400).json({ error: "cannot DM yourself" });

    const id = dmChannelId(a, b);
    if (!id) return res.status(400).json({ error: "invalid uuids" });

    if (!objectsAPI) {
      // We can still return the channel id so the client can proceed.
      console.warn(
        "Objects API unavailable; /dm/start will not persist objects."
      );
      return res.json({ ok: true, channel: id, warning: "objects-disabled" });
    }

    // Friendly metadata (optional, helps ChannelList show a name)
    try {
      if (typeof objectsAPI.setChannelMetadata === "function") {
        await objectsAPI.setChannelMetadata({
          channel: id,
          data: {
            name: `DM: ${a} & ${b}`,
            description: "1:1 direct message",
            type: "direct",
          },
        });
      }
    } catch (e) {
      console.warn(
        "setChannelMetadata(dm) failed:",
        e?.status || e?.message || e
      );
    }

    // Add both participants to the DM
    try {
      if (typeof objectsAPI.setMemberships === "function") {
        await objectsAPI.setMemberships({
          uuid: normalizeUUID(a),
          channels: [{ id }],
        });
        await objectsAPI.setMemberships({
          uuid: normalizeUUID(b),
          channels: [{ id }],
        });
      }
    } catch (e) {
      console.warn("setMemberships(dm) failed:", e?.status || e?.message || e);
    }

    res.json({ ok: true, channel: id });
  } catch (e) {
    console.error("/dm/start error:", e);
    res.status(500).json({ error: "dm start failed" });
  }
});

// start
const PORT = process.env.PORT || 3001;
app.listen(PORT, () => {
  console.log(`Server is running on port ${PORT}`);
});
