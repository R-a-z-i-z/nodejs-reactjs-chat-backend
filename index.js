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

if (!PUBNUB_SECRET_KEY) {
  console.warn(
    "[WARN] PUBNUB_SECRET_KEY is not set. DM auto-join and Objects writes may fail."
  );
}

// Create PubNub only if keys exist, so the server still boots without them
let pubnub = null;
try {
  if (PUBNUB_PUBLISH_KEY && PUBNUB_SUBSCRIBE_KEY) {
    pubnub = new PubNub({
      publishKey: PUBNUB_PUBLISH_KEY,
      subscribeKey: PUBNUB_SUBSCRIBE_KEY,
      secretKey: PUBNUB_SECRET_KEY, // needed for Objects writes server-side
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

// ===== Admin token for one-time cleanup =====
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || "";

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
 * Helper: ensure both participants exist as UUIDs (required when referential integrity is ON),
 * then ensure both are members of the DM channel, and set a friendly label.
 * Returns the channel id.
 */
async function ensureDM(a, b) {
  const id = dmChannelId(a, b);
  if (!id) throw new Error("invalid uuids");
  if (!objectsAPI) return id;

  const A = normalizeUUID(a);
  const B = normalizeUUID(b);

  // 1) Upsert both UUIDs so setMemberships won't 400 when referential integrity is enabled
  try {
    if (typeof objectsAPI.setUUIDMetadata === "function") {
      await objectsAPI.setUUIDMetadata({ uuid: A, data: { name: A } });
      await objectsAPI.setUUIDMetadata({ uuid: B, data: { name: B } });
    }
  } catch (e) {
    console.warn("setUUIDMetadata(A/B) failed:", e?.status || e?.message || e);
  }

  // 2) Friendly metadata (optional)
  try {
    if (typeof objectsAPI.setChannelMetadata === "function") {
      await objectsAPI.setChannelMetadata({
        channel: id,
        data: {
          name: `DM: ${A} ↔ ${B}`,
          description: "1:1 direct messages",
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

  // 3) Add both participants (idempotent)
  try {
    await objectsAPI.setMemberships({ uuid: A, channels: [{ id }] });
  } catch (e) {
    console.warn("setMemberships(A) failed:", e?.status || e?.message || e);
  }
  try {
    await objectsAPI.setMemberships({ uuid: B, channels: [{ id }] });
  } catch (e) {
    console.warn("setMemberships(B) failed:", e?.status || e?.message || e);
  }

  return id;
}

/**
 * POST /dm/join  -> ensure both uuids are members of a direct-message channel
 * Body: { a: "<uuidA>", b: "<uuidB>" }
 * Returns: { ok: true, channel: "dm:<A>__<B>" }
 */
app.post("/dm/join", async (req, res) => {
  try {
    const { a, b } = req.body || {};
    if (!a || !b)
      return res.status(400).json({ error: "a and b are required" });
    if (a === b) return res.status(400).json({ error: "cannot DM yourself" });

    const channel = await ensureDM(a, b);
    return res.json({ ok: true, channel });
  } catch (e) {
    console.error("/dm/join error:", e);
    return res.status(500).json({ error: "dm join failed" });
  }
});

/**
 * (Alias) POST /dm/start -> same as /dm/join for backward compatibility.
 */
app.post("/dm/start", async (req, res) => {
  try {
    const { a, b } = req.body || {};
    if (!a || !b)
      return res.status(400).json({ error: "a and b are required" });
    if (a === b) return res.status(400).json({ error: "cannot DM yourself" });

    const channel = await ensureDM(a, b);
    return res.json({ ok: true, channel });
  } catch (e) {
    console.error("/dm/start error:", e);
    return res.status(500).json({ error: "dm start failed" });
  }
});

/**
 * ===== Path A: One-time purge of a channel's members (e.g., "General") =====
 * .env must include: ADMIN_TOKEN=super-secret-one-time-token
 *
 * POST /admin/clear-channel-members
 * Body: { channel: "General" }
 * Header: Authorization: Bearer <ADMIN_TOKEN>
 *
 * Implementation note:
 * We page through members and remove each membership using whatever method
 * the installed SDK supports (removeMemberships → setMemberships({remove}) → setChannelMembers({remove})).
 */
app.post("/admin/clear-channel-members", async (req, res) => {
  try {
    if (!objectsAPI)
      return res.status(501).json({ error: "Objects API disabled" });

    const auth = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
    if (!ADMIN_TOKEN || auth !== ADMIN_TOKEN) {
      return res.status(403).json({ error: "Forbidden" });
    }

    const channel = String(req.body?.channel || "").trim();
    if (!channel) return res.status(400).json({ error: "channel required" });

    let next = undefined;
    let totalRemoved = 0;

    do {
      const resp = await objectsAPI.getChannelMembers({
        channel,
        limit: 100,
        page: next ? { next } : undefined,
        include: { uuidFields: true },
      });

      const pageData = Array.isArray(resp?.data) ? resp.data : [];
      if (!pageData.length) break;

      // Pull UUIDs from the page
      const uuids = pageData
        .map((m) =>
          typeof m?.uuid === "string"
            ? m.uuid
            : m?.uuid?.id || m?.user?.id || m?.id
        )
        .filter(Boolean);

      // Remove membership for each uuid (sequentially, with SDK fallbacks)
      for (const uuid of uuids) {
        try {
          if (typeof objectsAPI.removeMemberships === "function") {
            // Modern SDKs
            await objectsAPI.removeMemberships({
              uuid,
              channels: [{ id: channel }],
            });
          } else if (typeof objectsAPI.setMemberships === "function") {
            // Some older SDKs accept a `remove` array on setMemberships
            await objectsAPI.setMemberships({
              uuid,
              remove: [{ id: channel }],
            });
          } else if (typeof objectsAPI.setChannelMembers === "function") {
            // Channel-centric fallback (remove UUID from channel)
            await objectsAPI.setChannelMembers({
              channel,
              remove: [{ uuid }],
            });
          } else {
            throw new Error(
              "No supported membership removal method on this SDK"
            );
          }

          totalRemoved++;
        } catch (e) {
          console.warn(
            "remove membership failed for",
            uuid,
            e?.status || e?.message || e
          );
        }
      }

      next = resp?.next; // pagination cursor
    } while (next);

    return res.json({ ok: true, removed: totalRemoved, channel });
  } catch (e) {
    console.error(
      "clear-channel-members failed:",
      e?.status || e?.message || e
    );
    return res.status(500).json({ error: "internal error" });
  }
});

// start
const PORT = process.env.PORT || 3001;
app.listen(PORT, () => {
  console.log(`Server is running on port ${PORT}`);
});
