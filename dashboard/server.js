const express = require("express");
const session = require("express-session");
const { Pool } = require("pg");
const PgSession = require("connect-pg-simple")(session);
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { getGuildSettings, updateGuildSettingsAtomic } = require("../storage");
const {
  readAnnouncements,
  writeAnnouncements,
  withAnnouncementLock
} = require("../announcements-store");
require("dotenv").config({ path: path.join(__dirname, "../.env") });

if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL missing");
let databaseHost = "INVALID_URL";
try {
  databaseHost = new URL(process.env.DATABASE_URL).hostname;
} catch {}
console.log("DASHBOARD DATABASE HOST:", databaseHost);

const pgPool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
const sessionStore = new PgSession({ pool: pgPool, tableName: "user_sessions", createTableIfMissing: true });

const app = express();
app.set("trust proxy", 1);
const PORT = process.env.PORT || 3000;
const SETTINGS_FILE = path.join(__dirname, "../settings.json");
const UPLOAD_DIR = path.join(__dirname, "uploads");
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
const BOT_TOKEN = process.env.DISCORD_TOKEN;

function readSettings() {
  try {
    return JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf8"));
  } catch {
    return {};
  }
}


function allowedGuild(req, guildId) {
  return req.session.user &&
    (req.session.guilds || []).some(g => g.id === guildId);
}

function hasActivePremium(guildId) {
  const config = readSettings()[guildId] || {};
  return config.premiumActive === true &&
    Number(config.premiumExpiresAt) > Date.now();
}

function isPremiumAdmin(req) {
  const adminIds = String(process.env.PREMIUM_ADMIN_IDS || "")
    .split(",")
    .map(id => id.trim())
    .filter(Boolean);

  return Boolean(
    req.session.user &&
    adminIds.includes(String(req.session.user.id))
  );
}

async function discordRequest(url) {
  const response = await fetch("https://discord.com/api/v10" + url, {
    headers: { Authorization: "Bot " + BOT_TOKEN }
  });
  if (!response.ok) {
    console.error("Discord API error:", response.status, url, (await response.clone().text()).slice(0, 500));
  }
  return response;
}

async function verifyAnnouncementPermissions(guildId, channelId, everyone) {
  const [channelsResponse, rolesResponse, botUserResponse, channelResponse] =
    await Promise.all([
      discordRequest(`/guilds/${guildId}/channels`),
      discordRequest(`/guilds/${guildId}/roles`),
      discordRequest("/users/@me"),
      discordRequest(`/channels/${channelId}`)
    ]);

  if (!channelsResponse.ok || !rolesResponse.ok ||
      !botUserResponse.ok || !channelResponse.ok) {
    return {
      status: 400,
      error: "Could not verify the bot's channel permissions."
    };
  }

  const [channels, roles, botUser, channelData] = await Promise.all([
    channelsResponse.json(),
    rolesResponse.json(),
    botUserResponse.json(),
    channelResponse.json()
  ]);

  const channel = channels.find(c =>
    c.id === channelId && (c.type === 0 || c.type === 5)
  );

  if (!channel || channelData.guild_id !== guildId) {
    return {
      status: 400,
      error: "Choose a text or announcement channel from this server."
    };
  }

  const memberResponse = await discordRequest(
    `/guilds/${guildId}/members/${botUser.id}`
  );

  if (!memberResponse.ok) {
    return {
      status: 400,
      error: "Could not verify the bot's server membership."
    };
  }

  const botMember = await memberResponse.json();
  const everyoneRole = roles.find(role => role.id === guildId);

  if (!everyoneRole) {
    return { status: 400, error: "Server @everyone role could not be found." };
  }

  const botRoleIds = new Set([guildId, ...(botMember.roles || [])]);
  let permissions = 0n;

  for (const role of roles) {
    if (botRoleIds.has(role.id)) {
      permissions |= BigInt(role.permissions || "0");
    }
  }

  const ADMINISTRATOR = 1n << 3n;
  const SEND_MESSAGES = 1n << 11n;
  const EMBED_LINKS = 1n << 14n;
  const MENTION_EVERYONE = 1n << 17n;

  if ((permissions & ADMINISTRATOR) !== 0n) {
    permissions = (1n << 53n) - 1n;
  } else {
    const overwrites = channelData.permission_overwrites || [];

    const everyoneOverwrite = overwrites.find(
      o => o.id === guildId && o.type === 0
    );

    if (everyoneOverwrite) {
      permissions &= ~BigInt(everyoneOverwrite.deny || "0");
      permissions |= BigInt(everyoneOverwrite.allow || "0");
    }

    let roleDeny = 0n;
    let roleAllow = 0n;

    for (const overwrite of overwrites) {
      if (overwrite.type === 0 && overwrite.id !== guildId && botRoleIds.has(overwrite.id)) {
        roleDeny |= BigInt(overwrite.deny || "0");
        roleAllow |= BigInt(overwrite.allow || "0");
      }
    }

    permissions &= ~roleDeny;
    permissions |= roleAllow;

    const memberOverwrite = overwrites.find(
      o => o.id === botUser.id && o.type === 1
    );

    if (memberOverwrite) {
      permissions &= ~BigInt(memberOverwrite.deny || "0");
      permissions |= BigInt(memberOverwrite.allow || "0");
    }
  }

  if ((permissions & SEND_MESSAGES) === 0n ||
      (permissions & EMBED_LINKS) === 0n) {
    return {
      status: 403,
      error: "Bot needs Send Messages and Embed Links permissions in this channel."
    };
  }

  if (everyone && (permissions & MENTION_EVERYONE) === 0n) {
    return {
      status: 403,
      error: "Bot needs Mention Everyone permission to send an @everyone announcement."
    };
  }

  return { status: 200, error: null };
}

const {
  DISCORD_CLIENT_ID,
  DISCORD_CLIENT_SECRET,
  DISCORD_REDIRECT_URI,
  SESSION_SECRET
} = process.env;

if (!DISCORD_CLIENT_ID || !DISCORD_CLIENT_SECRET ||
    !DISCORD_REDIRECT_URI || !SESSION_SECRET) {
  console.error("Missing Discord credentials in .env");
  process.exit(1);
}

app.use(session({
  store: sessionStore,
  secret: SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    sameSite: "lax",
    secure: "auto",
    maxAge: 24 * 60 * 60 * 1000
  }
}));

app.use(express.json({ limit: "3mb" }));

app.get("/", (req, res) => res.sendFile(path.join(__dirname, "index.html")));

app.get("/home", (req, res) => {
  res.sendFile(path.join(__dirname, "home.html"));
});

app.use("/uploads", express.static(UPLOAD_DIR));

app.get("/auth/discord", (req, res) => {
  const state = crypto.randomBytes(24).toString("hex");
  req.session.oauthState = state;

  const params = new URLSearchParams({
    client_id: DISCORD_CLIENT_ID,
    redirect_uri: DISCORD_REDIRECT_URI,
    response_type: "code",
    scope: "identify guilds",
    state
  });

  req.session.save(err => {
    if (err) {
      console.error("OAuth session save failed:", err.message);
      return res.status(500).send("Could not start login. Please try again.");
    }

    res.redirect("https://discord.com/oauth2/authorize?" + params);
  });
});

app.get("/auth/discord/callback", async (req, res) => {
  try {
    const { code, state } = req.query;

    if (!code || !state || state !== req.session.oauthState) {
      return res.status(400).send("Invalid login request. Please try again.");
    }

    delete req.session.oauthState;

    const tokenResponse = await fetch("https://discord.com/api/oauth2/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: DISCORD_CLIENT_ID,
        client_secret: DISCORD_CLIENT_SECRET,
        grant_type: "authorization_code",
        code,
        redirect_uri: DISCORD_REDIRECT_URI
      })
    });

    const tokenData = await tokenResponse.json();

    if (!tokenResponse.ok) {
      console.error("Discord token exchange failed:", JSON.stringify({ status: tokenResponse.status, error: tokenData.error, description: tokenData.error_description, message: tokenData.message, code: tokenData.code }));
      return res.status(400).send("Discord login failed. Please try again.");
    }

    const headers = {
      Authorization: `Bearer ${tokenData.access_token}`
    };

    const [userResponse, guildResponse] = await Promise.all([
      fetch("https://discord.com/api/users/@me", { headers }),
      fetch("https://discord.com/api/users/@me/guilds", { headers })
    ]);

    if (!userResponse.ok || !guildResponse.ok) {
      return res.status(400).send("Could not load your Discord account.");
    }

    const user = await userResponse.json();
    const guilds = await guildResponse.json();

    req.session.user = {
      id: user.id,
      username: user.username,
      avatar: user.avatar
    };

    req.session.guilds = guilds.filter(guild => {
      const permissions = BigInt(guild.permissions);
      return guild.owner || (permissions & 0x28n) !== 0n;
    }).map(guild => ({
      id: guild.id,
      name: guild.name,
      icon: guild.icon,
      owner: guild.owner === true
    }));

    res.redirect("/");
  } catch (error) {
    console.error("Login error:", error.message);
    res.status(500).send("Something went wrong during login.");
  }
});


app.get("/api/bot-profile", async (req, res) => {
  try {
    if (!BOT_TOKEN) return res.status(500).json({ error: "Bot token missing" });

    const response = await discordRequest("/users/@me");
    if (!response.ok) return res.status(502).json({ error: "Discord profile unavailable" });

    const bot = await response.json();
    const avatar = bot.avatar
      ? `https://cdn.discordapp.com/avatars/${bot.id}/${bot.avatar}.${bot.avatar.startsWith("a_") ? "gif" : "png"}?size=128`
      : `https://cdn.discordapp.com/embed/avatars/${Number((BigInt(bot.id) >> 22n) % 6n)}.png`;

    res.json({ username: bot.username, avatarUrl: avatar });
  } catch (error) {
    console.error("Bot profile error:", error.message);
    res.status(500).json({ error: "Could not load bot profile" });
  }
});

app.get("/api/me", (req, res) => {
  res.json({ user: req.session.user || null });
});

app.get("/api/guilds", (req, res) => {
  if (!req.session.user) {
    return res.status(401).json({ error: "Login required" });
  }
  res.json({ guilds: req.session.guilds || [] });
});


app.get("/api/server-overview", async (req, res) => {
  try {
    const guildId = String(req.query.guildId || "");
    if (!req.session.user || !allowedGuild(req, guildId)) {
      return res.status(403).json({ error: "Access denied" });
    }
    if (!BOT_TOKEN) return res.status(500).json({ error: "Bot token missing" });

    const response = await discordRequest(`/guilds/${guildId}?with_counts=true`);
    if (!response.ok) {
      return res.status(400).json({ error: "Bot cannot access this server." });
    }

    const g = await response.json();
    const iconUrl = g.icon
      ? `https://cdn.discordapp.com/icons/${g.id}/${g.icon}.${g.icon.startsWith("a_") ? "gif" : "png"}?size=128`
      : "";

    res.json({
      name: g.name,
      iconUrl,
      memberCount: g.approximate_member_count ?? null,
      onlineCount: g.approximate_presence_count ?? null
    });
  } catch (error) {
    console.error("Server overview error:", error.message);
    res.status(500).json({ error: "Could not load server overview" });
  }
});



app.get("/api/server-stats", async (req, res) => {
  try {
    const guildId = String(req.query.guildId || "");
    if (!allowedGuild(req, guildId)) {
      return res.status(403).json({ error: "Access denied" });
    }

    const config = (await getGuildSettings(guildId) || {}).serverStats || {};

    res.json({
      enabled: config.enabled !== false,
      categoryName: config.categoryName || "📊 SERVER STATS",
      memberLabel: config.memberLabel || "Members",
      botLabel: config.botLabel || "Bots",
      onlineLabel: config.onlineLabel || "Online",
      voiceLabel: config.voiceLabel || "In Voice",
      updateInterval: config.updateInterval || 5
    });
  } catch (error) {
    console.error("Server Stats load:", error.message);
    res.status(500).json({ error: "Could not load Server Stats settings" });
  }
});

app.post("/api/server-stats", async (req, res) => {
  try {
    const guildId = String(req.body.guildId || "");
    if (!allowedGuild(req, guildId)) {
      return res.status(403).json({ error: "Access denied" });
    }

    const body = req.body;
    const interval = Number(body.updateInterval);
    const fields = ["categoryName", "memberLabel", "botLabel", "onlineLabel", "voiceLabel"];
    const values = {};

    for (const key of fields) {
      if (typeof body[key] !== "string" || !body[key].trim() || body[key].length > 80) {
        return res.status(400).json({
          error: "Each label must be 1 to 80 characters."
        });
      }
      values[key] = body[key].trim();
    }

    if (
      typeof body.enabled !== "boolean" ||
      !Number.isInteger(interval) ||
      interval < 1 ||
      interval > 60
    ) {
      return res.status(400).json({
        error: "Check enabled setting and update interval (1–60 minutes)."
      });
    }

    await updateGuildSettingsAtomic(guildId, settings => {
      settings.serverStats = {
        enabled: body.enabled,
        ...values,
        updateInterval: interval
      };
      return settings;
    });

    res.json({
      success: true,
      message: "Server Stats settings saved successfully."
    });
  } catch (error) {
    console.error("Server Stats save:", error.message);
    res.status(500).json({ error: "Could not save Server Stats settings" });
  }
});

app.get("/api/moderation", async (req, res) => {
  try {
    const guildId = String(req.query.guildId || "");
    if (!allowedGuild(req, guildId)) {
      return res.status(403).json({ error: "Access denied" });
    }

    const response = await discordRequest(`/guilds/${guildId}/channels`);
    if (!response.ok) {
      return res.status(400).json({ error: "Could not load server channels." });
    }

    const channels = (await response.json())
      .filter(c => c.type === 0 || c.type === 5)
      .map(c => ({ id: c.id, name: c.name }));

    const config = readSettings()[guildId] || {};

    res.json({
      channels,
      modlogs: config.modlogs || "",
      automodEnabled: config.automodEnabled !== false,
      spamLimit: Number(config.spamLimit) || 6,
            moderationCommands: Object.fromEntries(
              ["warn","warnings","clearwarns","mute","unmute","kick","ban","unban"]
                .map(name => [name, config.moderationCommands?.[name] !== false])
            )
    });
  } catch (error) {
    console.error("Moderation load error:", error.message);
    res.status(500).json({ error: "Could not load moderation settings." });
  }
});

app.post("/api/moderation", async (req, res) => {
  try {
    const guildId = String(req.body.guildId || "");
    if (!allowedGuild(req, guildId)) {
      return res.status(403).json({ error: "Access denied" });
    }

    const { modlogs, automodEnabled, spamLimit, moderationCommands } = req.body;
    const commandNames = ["warn","warnings","clearwarns","mute","unmute","kick","ban","unban"];
    if (!moderationCommands || typeof moderationCommands !== "object" ||
        commandNames.some(name => typeof moderationCommands[name] !== "boolean")) {
      return res.status(400).json({ error: "Invalid moderation command settings." });
    }

    if (typeof automodEnabled !== "boolean") {
      return res.status(400).json({ error: "Invalid AutoMod setting." });
    }

    const limit = Number(spamLimit);
    if (!Number.isInteger(limit) || limit < 3 || limit > 20) {
      return res.status(400).json({ error: "Spam limit must be between 3 and 20." });
    }

    const response = await discordRequest(`/guilds/${guildId}/channels`);
    if (!response.ok) {
      return res.status(400).json({ error: "Could not verify server channels." });
    }

    const channels = await response.json();
    const channelId = String(modlogs || "");

    if (channelId && !channels.some(c => c.id === channelId && (c.type === 0 || c.type === 5))) {
      return res.status(400).json({ error: "Choose a valid moderation log channel." });
    }

    const leaveBannerUrl = String(req.body.leaveBannerUrl || "").trim();
    if (leaveBannerUrl && (
      leaveBannerUrl.length > 1000 ||
      !leaveBannerUrl.startsWith("https://")
    )) {
      return res.status(400).json({ error: "Leave banner URL must start with https://." });
    }

    const settings = readSettings();
    settings[guildId] = settings[guildId] || {};
    Object.assign(settings[guildId], {
      modlogs: channelId,
      automodEnabled,
      spamLimit: limit,
      moderationCommands
    });

    settings[guildId].autoMod = settings[guildId].autoMod || {};
    settings[guildId].autoMod.enabled = automodEnabled;

    const tempFile = SETTINGS_FILE + ".tmp";
    fs.writeFileSync(tempFile, JSON.stringify(settings, null, 2));
    fs.renameSync(tempFile, SETTINGS_FILE);

    res.json({ success: true, message: "Moderation settings saved." });
  } catch (error) {
    console.error("Moderation save error:", error.message);
    res.status(500).json({ error: "Could not save moderation settings." });
  }
});



// Independent AutoMod settings API
app.get("/api/automod", async (req, res) => {
  try {
    const guildId = String(req.query.guildId || "");
    if (!allowedGuild(req, guildId)) {
      return res.status(403).json({ error: "Access denied" });
    }

    const channelResponse = await discordRequest(`/guilds/${guildId}/channels`);
    if (!channelResponse.ok) {
      return res.status(400).json({ error: "Could not load server channels." });
    }

    const channels = (await channelResponse.json())
      .filter(c => c.type === 0 || c.type === 5)
      .map(c => ({ id: c.id, name: c.name }));

    const config = readSettings()[guildId] || {};
    const saved = config.autoMod || {};

    res.json({
      enabled: typeof saved.enabled === "boolean"
        ? saved.enabled : config.automodEnabled !== false,
      inviteSpamEnabled: saved.inviteSpamEnabled === true,
      blockUntrustedLinksEnabled: saved.blockUntrustedLinksEnabled === true,
      trustedDomains: Array.isArray(saved.trustedDomains) ? saved.trustedDomains : [],
      linkSpamEnabled: saved.linkSpamEnabled === true,
      mentionSpamEnabled: saved.mentionSpamEnabled === true,
      attachmentSpamEnabled: saved.attachmentSpamEnabled === true,
      capsProtectionEnabled: saved.capsProtectionEnabled === true,
      honeypotEnabled: saved.honeypotEnabled === true,
      warnSystemEnabled: saved.warnSystemEnabled === true,
      slowmodeEnabled: saved.slowmodeEnabled === true,
      spamLimit: Math.min(20, Math.max(3, Number(saved.spamLimit) || Number(config.spamLimit) || 6)),
      maxMentions: Math.min(10, Math.max(2, Number(saved.maxMentions) || 5)),
      maxAttachments: Math.min(10, Math.max(1, Number(saved.maxAttachments) || 3)),
      maxCapsPercent: Math.min(100, Math.max(50, Number(saved.maxCapsPercent) || 75)),
      minCapsLength: Math.min(50, Math.max(5, Number(saved.minCapsLength) || 12)),
      slowmodeSeconds: Math.min(300, Math.max(5, Number(saved.slowmodeSeconds) || 5)),
      honeypotChannelId: saved.honeypotChannelId || "",
      slowmodeChannelId: saved.slowmodeChannelId || "",
      channels
    });
  } catch (error) {
    console.error("AutoMod load error:", error.message);
    res.status(500).json({ error: "Could not load AutoMod settings." });
  }
});

app.post("/api/automod", async (req, res) => {
  try {
    const guildId = String(req.body.guildId || "");
    if (!allowedGuild(req, guildId)) {
      return res.status(403).json({ error: "Access denied" });
    }

    const body = req.body || {};
    if (typeof body.enabled !== "boolean") {
      return res.status(400).json({ error: "Invalid AutoMod protection setting." });
    }

    const booleanFields = [
      "inviteSpamEnabled", "linkSpamEnabled", "blockUntrustedLinksEnabled", "mentionSpamEnabled",
      "attachmentSpamEnabled", "capsProtectionEnabled",
      "honeypotEnabled", "warnSystemEnabled", "slowmodeEnabled"
    ];

    for (const field of booleanFields) {
      if (body[field] !== undefined && typeof body[field] !== "boolean") {
        return res.status(400).json({ error: `Invalid ${field} setting.` });
      }
    }

    const previousSettings = readSettings();
    const previous = previousSettings[guildId]?.autoMod || {};

    const numberFields = {
      spamLimit: [3, 20, 6],
      maxMentions: [2, 10, 5],
      maxAttachments: [1, 10, 3],
      maxCapsPercent: [50, 100, 75],
      minCapsLength: [5, 50, 12],
      slowmodeSeconds: [5, 300, 5]
    };

    const values = {};
    for (const [field, [min, max, fallback]] of Object.entries(numberFields)) {
      const raw = body[field] !== undefined
        ? body[field]
        : (previous[field] ?? fallback);
      const value = Number(raw);

      if (!Number.isInteger(value) || value < min || value > max) {
        return res.status(400).json({
          error: `${field} must be between ${min} and ${max}.`
        });
      }
      values[field] = value;
    }

    const channelFields = ["honeypotChannelId", "slowmodeChannelId"];
    for (const field of channelFields) {
      if (body[field] !== undefined && typeof body[field] !== "string") {
        return res.status(400).json({ error: `Invalid ${field}.` });
      }
    }

    const channelResponse = await discordRequest(`/guilds/${guildId}/channels`);
    if (!channelResponse.ok) {
      return res.status(400).json({ error: "Could not verify server channels." });
    }

    const channels = (await channelResponse.json())
      .filter(c => c.type === 0 || c.type === 5);

    const channelIds = new Set(channels.map(c => c.id));
    const channelValues = {};

    for (const field of channelFields) {
      const value = body[field] !== undefined
        ? body[field]
        : (previous[field] || "");

      if (value && (!/^\d{17,20}$/.test(value) || !channelIds.has(value))) {
        return res.status(400).json({ error: `Please select a valid ${field} channel.` });
      }
      channelValues[field] = value;
    }

    const trustedDomainsRaw = body.trustedDomains !== undefined
      ? body.trustedDomains
      : (Array.isArray(previous.trustedDomains) ? previous.trustedDomains.join("\n") : "");

    if (typeof trustedDomainsRaw !== "string" || trustedDomainsRaw.length > 4000) {
      return res.status(400).json({ error: "Trusted domains must be text under 4000 characters." });
    }

    const trustedDomains = [...new Set(
      trustedDomainsRaw.split(/[,\n]+/)
        .map(domain => domain.trim().toLowerCase()
          .replace(/^https?:\/\//, "")
          .replace(/^www\./, "")
          .replace(/\/+$/, ""))
        .filter(Boolean)
    )];

    const validDomainPattern = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/i;
    if (trustedDomains.length > 100 || trustedDomains.some(domain => !validDomainPattern.test(domain))) {
      return res.status(400).json({
        error: "Invalid trusted domain. Enter domain names only, e.g. youtube.com."
      });
    }

    const honeypotEnabled = body.honeypotEnabled !== undefined
      ? body.honeypotEnabled
      : previous.honeypotEnabled === true;

    const slowmodeEnabled = body.slowmodeEnabled !== undefined
      ? body.slowmodeEnabled
      : previous.slowmodeEnabled === true;

    if (honeypotEnabled && !channelValues.honeypotChannelId) {
      return res.status(400).json({
        error: "Select a Honeypot channel before enabling Honeypot."
      });
    }

    if (slowmodeEnabled && !channelValues.slowmodeChannelId) {
      return res.status(400).json({
        error: "Select a Slowmode channel before enabling Slowmode."
      });
    }

    const settings = readSettings();
    settings[guildId] = settings[guildId] || {};
    const old = settings[guildId].autoMod || {};

    const saved = {
      ...old,
      enabled: body.enabled,
      ...values,
      ...channelValues,
      trustedDomains,
      updatedAt: Date.now()
    };

    for (const field of booleanFields) {
      saved[field] = body[field] !== undefined
        ? body[field]
        : old[field] === true;
    }

    settings[guildId].autoMod = saved;

    // Keep existing basic spam protection settings synchronized.
    settings[guildId].automodEnabled = body.enabled;
    settings[guildId].spamLimit = values.spamLimit;

    const tempFile = SETTINGS_FILE + ".automod.tmp";
    fs.writeFileSync(tempFile, JSON.stringify(settings, null, 2));
    fs.renameSync(tempFile, SETTINGS_FILE);

    res.json({
      success: true,
      message: "AutoMod settings saved successfully."
    });
  } catch (error) {
    console.error("AutoMod save error:", error.message);
    res.status(500).json({ error: "Could not save AutoMod settings." });
  }
});

app.get("/api/premium-moderation", async (req, res) => {
  try {
    const guildId = String(req.query.guildId || "");
    if (!allowedGuild(req, guildId)) {
      return res.status(403).json({ error: "Access denied" });
    }

    const [channelResponse, roleResponse] = await Promise.all([
      discordRequest(`/guilds/${guildId}/channels`),
      discordRequest(`/guilds/${guildId}/roles`)
    ]);

    if (!channelResponse.ok || !roleResponse.ok) {
      return res.status(400).json({ error: "Could not load server channels and roles." });
    }

    const [rawChannels, rawRoles] = await Promise.all([
      channelResponse.json(),
      roleResponse.json()
    ]);

    const config = readSettings()[guildId] || {};
    const saved = config.premiumModeration || {};

    res.json({
      premiumActive: hasActivePremium(guildId),
      settings: {
        enabled: saved.enabled === true,
        antiSpam: saved.antiSpam !== false,
        spamLimit: Number.isInteger(Number(saved.spamLimit))
          ? Math.min(20, Math.max(3, Number(saved.spamLimit))) : 6,
        antiInvite: saved.antiInvite === true,
        antiLinks: saved.antiLinks === true,
        capsProtection: saved.capsProtection === true,
        maxCapsPercent: Number.isInteger(Number(saved.maxCapsPercent))
          ? Math.min(100, Math.max(50, Number(saved.maxCapsPercent))) : 75,
        mentionProtection: saved.mentionProtection === true,
        maxMentions: Number.isInteger(Number(saved.maxMentions))
          ? Math.min(10, Math.max(2, Number(saved.maxMentions))) : 5,
        logChannelId: saved.logChannelId || "",
        exemptRoleIds: Array.isArray(saved.exemptRoleIds) ? saved.exemptRoleIds : [],
        exemptChannelIds: Array.isArray(saved.exemptChannelIds) ? saved.exemptChannelIds : []
      },
      channels: rawChannels
        .filter(c => c.type === 0 || c.type === 5)
        .map(c => ({ id: c.id, name: c.name, type: c.type })),
      roles: rawRoles
        .filter(r => !r.managed && r.name !== "@everyone")
        .map(r => ({ id: r.id, name: r.name }))
    });
  } catch (error) {
    console.error("Premium Moderation load error:", error.message);
    res.status(500).json({ error: "Could not load Premium Moderation settings." });
  }
});

app.post("/api/premium-moderation", async (req, res) => {
  try {
    const guildId = String(req.body.guildId || "");
    if (!allowedGuild(req, guildId)) {
      return res.status(403).json({ error: "Access denied" });
    }

    if (!hasActivePremium(guildId)) {
      return res.status(403).json({ error: "Active Premium is required to save these settings." });
    }

    const b = req.body.settings;
    if (!b || typeof b !== "object" || Array.isArray(b)) {
      return res.status(400).json({ error: "Invalid Premium Moderation settings." });
    }

    const booleanFields = [
      "enabled", "antiSpam", "antiInvite", "antiLinks",
      "capsProtection", "mentionProtection"
    ];
    if (booleanFields.some(key => typeof b[key] !== "boolean")) {
      return res.status(400).json({ error: "Invalid protection toggle settings." });
    }

    const spamLimit = Number(b.spamLimit);
    const maxCapsPercent = Number(b.maxCapsPercent);
    const maxMentions = Number(b.maxMentions);

    if (!Number.isInteger(spamLimit) || spamLimit < 3 || spamLimit > 20 ||
        !Number.isInteger(maxCapsPercent) || maxCapsPercent < 50 || maxCapsPercent > 100 ||
        !Number.isInteger(maxMentions) || maxMentions < 2 || maxMentions > 10) {
      return res.status(400).json({ error: "Protection limits are outside the allowed range." });
    }

    const logChannelId = String(b.logChannelId || "");
    const exemptRoleIds = b.exemptRoleIds;
    const exemptChannelIds = b.exemptChannelIds;
    const idPattern = /^\d{17,20}$/;

    if (logChannelId && !idPattern.test(logChannelId)) {
      return res.status(400).json({ error: "Invalid moderation log channel." });
    }
    if (!Array.isArray(exemptRoleIds) || exemptRoleIds.length > 20 ||
        exemptRoleIds.some(id => typeof id !== "string" || !idPattern.test(id)) ||
        !Array.isArray(exemptChannelIds) || exemptChannelIds.length > 20 ||
        exemptChannelIds.some(id => typeof id !== "string" || !idPattern.test(id))) {
      return res.status(400).json({ error: "Invalid exemption selections." });
    }

    const [channelResponse, roleResponse] = await Promise.all([
      discordRequest(`/guilds/${guildId}/channels`),
      discordRequest(`/guilds/${guildId}/roles`)
    ]);

    if (!channelResponse.ok || !roleResponse.ok) {
      return res.status(400).json({ error: "Could not verify server channels and roles." });
    }

    const [channels, roles] = await Promise.all([
      channelResponse.json(),
      roleResponse.json()
    ]);

    const validChannels = channels.filter(c => c.type === 0 || c.type === 5);
    if (logChannelId && !validChannels.some(c => c.id === logChannelId)) {
      return res.status(400).json({ error: "Choose a valid moderation log channel." });
    }
    if (exemptChannelIds.some(id => !validChannels.some(c => c.id === id))) {
      return res.status(400).json({ error: "One or more exempt channels are invalid." });
    }
    if (exemptRoleIds.some(id => !roles.some(r => r.id === id && !r.managed))) {
      return res.status(400).json({ error: "One or more exempt roles are invalid." });
    }

    const settings = readSettings();
    settings[guildId] = settings[guildId] || {};
    settings[guildId].premiumModeration = {
      enabled: b.enabled,
      antiSpam: b.antiSpam,
      spamLimit,
      antiInvite: b.antiInvite,
      antiLinks: b.antiLinks,
      capsProtection: b.capsProtection,
      maxCapsPercent,
      mentionProtection: b.mentionProtection,
      maxMentions,
      logChannelId,
      exemptRoleIds: [...new Set(exemptRoleIds)],
      exemptChannelIds: [...new Set(exemptChannelIds)],
      updatedAt: Date.now()
    };

    const tempFile = SETTINGS_FILE + ".tmp";
    fs.writeFileSync(tempFile, JSON.stringify(settings, null, 2));
    fs.renameSync(tempFile, SETTINGS_FILE);

    res.json({ success: true, message: "Premium Moderation settings saved successfully." });
  } catch (error) {
    console.error("Premium Moderation save error:", error.message);
    res.status(500).json({ error: "Could not save Premium Moderation settings." });
  }
});


app.get("/api/bad-words", (req, res) => {
  try {
    const guildId = String(req.query.guildId || "");
    if (!allowedGuild(req, guildId)) {
      return res.status(403).json({ error: "Access denied" });
    }

    const config = readSettings()[guildId] || {};
    const saved = config.badWords || {};

    res.json({
      enabled: saved.enabled === true,
      words: Array.isArray(saved.words) ? saved.words : []
    });
  } catch (error) {
    console.error("Bad Words load error:", error.message);
    res.status(500).json({ error: "Could not load Bad Words settings." });
  }
});

app.post("/api/bad-words", (req, res) => {
  try {
    const guildId = String(req.body.guildId || "");
    if (!allowedGuild(req, guildId)) {
      return res.status(403).json({ error: "Access denied" });
    }

    if (typeof req.body.enabled !== "boolean" || !Array.isArray(req.body.words)) {
      return res.status(400).json({ error: "Invalid Bad Words settings." });
    }

    if (req.body.words.length > 100) {
      return res.status(400).json({ error: "Maximum 100 blocked words allowed." });
    }

    const cleaned = [];
    for (const item of req.body.words) {
      if (typeof item !== "string") {
        return res.status(400).json({ error: "Each blocked word must be text." });
      }

      const word = item.normalize("NFKC").trim();
      if (!word) continue;

      if (word.length > 60 || /[\u0000-\u001F\u007F]/.test(word)) {
        return res.status(400).json({ error: "Each word must be 1–60 characters." });
      }

      if (!cleaned.some(existing =>
        existing.toLocaleLowerCase() === word.toLocaleLowerCase()
      )) {
        cleaned.push(word);
      }
    }

    const settings = readSettings();
    if (!settings[guildId]) settings[guildId] = {};

    settings[guildId].badWords = {
      enabled: req.body.enabled,
      words: cleaned,
      updatedAt: Date.now()
    };

    const tempFile = SETTINGS_FILE + ".badwords.tmp";
    fs.writeFileSync(tempFile, JSON.stringify(settings, null, 2));
    fs.renameSync(tempFile, SETTINGS_FILE);

    res.json({ success: true, message: "Bad Words settings saved.", words: cleaned });
  } catch (error) {
    console.error("Bad Words save error:", error.message);
    res.status(500).json({ error: "Could not save Bad Words settings." });
  }
});

app.get("/api/welcome", async (req, res) => {
  try {
    const guildId = String(req.query.guildId || "");
    if (!allowedGuild(req, guildId)) {
      return res.status(403).json({ error: "You cannot manage this server." });
    }
    if (!BOT_TOKEN) return res.status(500).json({ error: "Bot token is not configured." });

    const response = await discordRequest(`/guilds/${guildId}/channels`);
    if (!response.ok) {
      return res.status(400).json({ error: "Bot is not in this server or cannot load channels." });
    }

    const channels = (await response.json())
      .filter(c => c.type === 0 || c.type === 5)
      .map(c => ({ id: c.id, name: c.name }));

    const config = await getGuildSettings(guildId) || {};
    res.json({
      channels,
      welcome: config.welcome || "",
      leave: config.leave || "",
      welcomeMessage: config.welcomeMessage || "👋 Welcome {user} to **{server}**! ❤️",
      leaveMessage: config.leaveMessage || "👋 **{username}** has left **{server}**.",
      leaveBannerUrl: config.leaveBannerUrl || "",
      leaveBannerFile: config.leaveBannerFile || "",
      premiumActive: hasActivePremium(guildId),
      welcomeBanner: config.welcomeBanner || "",
      inviteTrackerEnabled: config.inviteTrackerEnabled === true,
      trackTotalInvites: config.trackTotalInvites !== false,
      trackActiveInvites: config.trackActiveInvites !== false,
      showInviterName: config.showInviterName !== false,
      bannerColor: config.bannerColor || "#171722",
      bannerTextColor: config.bannerTextColor || "#ffffff"
    });
  } catch (error) {
    console.error("Welcome settings error:", error.message);
    res.status(500).json({ error: "Could not load Welcome settings." });
  }
});



app.post("/api/premium-banner", async (req, res) => {
  try {
    const guildId = String(req.body.guildId || "");
    const type = String(req.body.type || "");
    if (!allowedGuild(req, guildId)) {
      return res.status(403).json({ error: "You cannot manage this server." });
    }
    if (type === "ban" && !hasActivePremium(guildId)) {
      return res.status(403).json({ error: "Active Premium is required for ban banners." });
    }
    if (!["leave", "ban"].includes(type)) {
      return res.status(400).json({ error: "Invalid banner type." });
    }

    const data = String(req.body.image || "");
    const match = data.match(/^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/);
    if (!match) {
      return res.status(400).json({ error: "Choose a PNG, JPG or WEBP image." });
    }

    const imageBuffer = Buffer.from(match[2], "base64");
    if (!imageBuffer.length || imageBuffer.length > 2 * 1024 * 1024) {
      return res.status(400).json({ error: "Image must be under 2 MB." });
    }

    const extension = match[1] === "jpeg" ? "jpg" : match[1];
    const filename = crypto.randomBytes(16).toString("hex") + "." + extension;
    fs.writeFileSync(path.join(UPLOAD_DIR, filename), imageBuffer);

    const settings = readSettings();
    settings[guildId] = settings[guildId] || {};

    if (type === "leave") {
      settings[guildId].leaveBannerFile = filename;
    } else {
      settings[guildId].logs = settings[guildId].logs || {};
      settings[guildId].logs.banAnnouncement = settings[guildId].logs.banAnnouncement || {};
      settings[guildId].logs.banAnnouncement.bannerFile = filename;
    }

    const tempFile = SETTINGS_FILE + ".tmp";
    fs.writeFileSync(tempFile, JSON.stringify(settings, null, 2));
    fs.renameSync(tempFile, SETTINGS_FILE);

    res.json({ success: true, filename, preview: "/uploads/" + filename });
  } catch (error) {
    console.error("Premium banner upload error:", error.message);
    res.status(500).json({ error: "Could not upload Premium banner." });
  }
});

app.post("/api/welcome/banner", async (req, res) => {
  try {
    const guildId = String(req.body.guildId || "");
    if (!allowedGuild(req, guildId)) {
      return res.status(403).json({ error: "You cannot manage this server." });
    }

    const data = String(req.body.image || "");
    const match = data.match(/^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/);
    if (!match) {
      return res.status(400).json({ error: "Choose a PNG, JPG or WEBP image." });
    }

    const imageBuffer = Buffer.from(match[2], "base64");
    if (!imageBuffer.length || imageBuffer.length > 2 * 1024 * 1024) {
      return res.status(400).json({ error: "Image must be under 2 MB." });
    }

    const extension = match[1] === "jpeg" ? "jpg" : match[1];
    const filename = crypto.randomBytes(16).toString("hex") + "." + extension;
    fs.writeFileSync(path.join(UPLOAD_DIR, filename), imageBuffer);

    const settings = readSettings();
    settings[guildId] = settings[guildId] || {};
    settings[guildId].welcomeBanner = "/uploads/" + filename;

    const tempFile = SETTINGS_FILE + ".tmp";
    fs.writeFileSync(tempFile, JSON.stringify(settings, null, 2));
    fs.renameSync(tempFile, SETTINGS_FILE);

    res.json({ success: true, banner: settings[guildId].welcomeBanner });
  } catch (error) {
    console.error("Banner upload error:", error.message);
    res.status(500).json({ error: "Could not upload banner." });
  }
});

app.post("/api/welcome", async (req, res) => {
  try {
    const guildId = String(req.body.guildId || "");
    if (!allowedGuild(req, guildId)) {
      return res.status(403).json({ error: "You cannot manage this server." });
    }
    if (!BOT_TOKEN) return res.status(500).json({ error: "Bot token is not configured." });

    const { welcome, leave, welcomeMessage, leaveMessage } = req.body;
    const inviteTrackerEnabled = req.body.inviteTrackerEnabled === true;
    const trackTotalInvites = req.body.trackTotalInvites !== false;
    const trackActiveInvites = req.body.trackActiveInvites !== false;
    const showInviterName = req.body.showInviterName !== false;
    const leaveBannerUrl = String(req.body.leaveBannerUrl || "").trim();

    if (leaveBannerUrl && (leaveBannerUrl.length > 1000 || !leaveBannerUrl.startsWith("https://"))) {
      return res.status(400).json({ error: "Leave banner must be a valid HTTPS URL under 1000 characters." });
    }

    if (typeof welcomeMessage !== "string" || welcomeMessage.length > 1000 ||
        typeof leaveMessage !== "string" || leaveMessage.length > 1000) {
      return res.status(400).json({ error: "Messages must be text under 1000 characters." });
    }

    const response = await discordRequest(`/guilds/${guildId}/channels`);
    if (!response.ok) {
      return res.status(400).json({ error: "Bot is not in this server or cannot load channels." });
    }

    const channels = await response.json();
    const valid = id => !id || channels.some(c =>
      c.id === id && (c.type === 0 || c.type === 5)
    );

    if (!valid(welcome) || !valid(leave)) {
      return res.status(400).json({ error: "Choose valid text channels for this server." });
    }

    await updateGuildSettingsAtomic(guildId, current => {
      const settings = current || {};
      Object.assign(settings, {
        welcome: welcome || "",
        leave: leave || "",
        welcomeMessage,
        leaveMessage,
        ...(leaveBannerUrl ? { leaveBannerUrl } : {}),
        inviteTrackerEnabled,
        trackTotalInvites,
        trackActiveInvites,
        showInviterName,
        bannerColor: /^#[0-9a-fA-F]{6}$/.test(req.body.bannerColor) ? req.body.bannerColor : "#171722",
        bannerTextColor: /^#[0-9a-fA-F]{6}$/.test(req.body.bannerTextColor) ? req.body.bannerTextColor : "#ffffff"
      });
      return settings;
    });

    res.json({ success: true, message: "Welcome and Leave settings saved." });
  } catch (error) {
    console.error("Save Welcome settings error:", error.message);
    res.status(500).json({ error: "Could not save settings." });
  }
});






const LOG_EVENT_DEFAULTS = {
  memberJoin: true,
  memberLeave: true,
  messageDelete: true,
  messageEdit: true,
  ban: true,
  unban: true,
  roleCreate: true,
  roleDelete: true,
  roleUpdate: true,
  channelCreate: true,
  channelDelete: true,
  voiceJoin: true,
  usernameChange: true,
  avatarChange: true,
  nicknameChange: true,
  voiceLeave: true
};

app.get("/api/logs", async (req, res) => {
  try {
    const guildId = String(req.query.guildId || "");
    if (!allowedGuild(req, guildId)) {
      return res.status(403).json({ error: "You cannot manage this server." });
    }
    if (!BOT_TOKEN) {
      return res.status(500).json({ error: "Bot token is not configured." });
    }

    const response = await discordRequest(`/guilds/${guildId}/channels`);
    if (!response.ok) {
      return res.status(400).json({ error: "Bot cannot load this server's channels." });
    }

    const channels = (await response.json())
      .filter(c => c.type === 0 || c.type === 5)
      .map(c => ({ id: c.id, name: c.name }));

    const config = readSettings()[guildId] || {};
    const saved = config.logs || {};

    res.json({
      channels,
      channelId: saved.channelId || "",
      premiumActive: hasActivePremium(guildId),
      events: { ...LOG_EVENT_DEFAULTS, ...(saved.events || {}) },
      banAnnouncement: {
        bannerUrl: saved.banAnnouncement?.bannerUrl || "",
        bannerFile: saved.banAnnouncement?.bannerFile || "",
        channelId: saved.banAnnouncement?.channelId || "",
        title: saved.banAnnouncement?.title || "Member Banned",
        message: saved.banAnnouncement?.message || "A member has been banned from the server."
      }
    });
  } catch (error) {
    console.error("Logs load error:", error.message);
    res.status(500).json({ error: "Could not load Logs settings." });
  }
});

app.post("/api/logs", async (req, res) => {
  try {
    const guildId = String(req.body.guildId || "");
    const channelId = String(req.body.channelId || "");
    const events = req.body.events;
    const banInput = req.body.banAnnouncement || {};
    const banChannelId = String(banInput.channelId || "");

    if (!allowedGuild(req, guildId)) {
      return res.status(403).json({ error: "You cannot manage this server." });
    }
    if (!BOT_TOKEN) {
      return res.status(500).json({ error: "Bot token is not configured." });
    }
    if (!events || typeof events !== "object" || Array.isArray(events)) {
      return res.status(400).json({ error: "Invalid log event settings." });
    }
    const normalizedEvents = { ...LOG_EVENT_DEFAULTS };
    for (const [key, value] of Object.entries(events)) {
      if (!Object.hasOwn(LOG_EVENT_DEFAULTS, key)) continue;
      if (typeof value === "boolean") {
        normalizedEvents[key] = value;
      } else if (value === "true" || value === "false") {
        normalizedEvents[key] = value === "true";
      }
    }
    if (channelId && !/^\d{17,20}$/.test(channelId)) {
      return res.status(400).json({ error: "Choose a valid log channel." });
    }

    const response = await discordRequest(`/guilds/${guildId}/channels`);
    if (!response.ok) {
      return res.status(400).json({ error: "Bot cannot verify this server's channels." });
    }

    const channels = await response.json();
    if (channelId && !channels.some(c =>
      c.id === channelId && (c.type === 0 || c.type === 5)
    )) {
      return res.status(400).json({ error: "Choose a text channel from this server." });
    }

    const settings = readSettings();
    settings[guildId] = settings[guildId] || {};
    const currentLogs = settings[guildId].logs || {};
    const bannerUrl = String(banInput.bannerUrl || "").trim();

    if (hasActivePremium(guildId)) {
      if (banChannelId && !/^\d{17,20}$/.test(banChannelId)) {
        return res.status(400).json({ error: "Choose a valid Ban Announcement channel." });
      }
      if (banChannelId && !channels.some(c =>
        c.id === banChannelId && (c.type === 0 || c.type === 5)
      )) {
        return res.status(400).json({ error: "Choose a text channel for Ban Announcements." });
      }
    }

    if (bannerUrl && (
      bannerUrl.length > 1000 ||
      !bannerUrl.startsWith("https://")
    )) {
      return res.status(400).json({ error: "Banner URL must start with https://." });
    }

    settings[guildId].logs = {
      ...currentLogs,
      channelId,
      events: normalizedEvents,
      banAnnouncement: hasActivePremium(guildId) ? {
        ...(currentLogs.banAnnouncement || {}),
        bannerUrl,
        channelId: banChannelId,
        title: String(banInput.title || "Member Banned").trim().slice(0, 256),
        message: String(banInput.message || "A member has been banned from the server.").trim().slice(0, 1500)
      } : (currentLogs.banAnnouncement || {})
    };

    const tempFile = SETTINGS_FILE + ".tmp";
    fs.writeFileSync(tempFile, JSON.stringify(settings, null, 2));
    fs.renameSync(tempFile, SETTINGS_FILE);

    res.json({ success: true, message: "Logs settings saved successfully." });
  } catch (error) {
    console.error("Logs save error:", error.message);
    res.status(500).json({ error: "Could not save Logs settings." });
  }
});


app.get("/api/tickets", async (req, res) => {
  try {
    const guildId = String(req.query.guildId || "");
    if (!allowedGuild(req, guildId)) {
      return res.status(403).json({ error: "You cannot manage this server." });
    }
    if (!BOT_TOKEN) {
      return res.status(500).json({ error: "Bot token is not configured." });
    }

    const [channelResponse, roleResponse] = await Promise.all([
      discordRequest(`/guilds/${guildId}/channels`),
      discordRequest(`/guilds/${guildId}/roles`)
    ]);

    if (!channelResponse.ok || !roleResponse.ok) {
      return res.status(400).json({ error: "Bot cannot load this server's channels or roles." });
    }

    const allChannels = await channelResponse.json();
    const roles = await roleResponse.json();
    const config = (readSettings()[guildId] || {}).tickets || {};

    res.json({
      categories: allChannels.filter(c => c.type === 4).map(c => ({ id: c.id, name: c.name })),
      channels: allChannels.filter(c => c.type === 0 || c.type === 5).map(c => ({ id: c.id, name: c.name })),
      roles: roles.filter(r => !r.managed && r.id !== guildId).map(r => ({ id: r.id, name: r.name })),
      premiumActive: hasActivePremium(guildId),
      settings: {
        categoryId: config.categoryId || "",
        logChannelId: config.logChannelId || "",
        panelChannelId: config.panelChannelId || "",
        staffRoleId: config.staffRoleId || "",
        createMessage: config.createMessage || "Need help? Click the button below to open a support ticket."
      }
    });
  } catch (error) {
    console.error("Tickets load error:", error.message);
    res.status(500).json({ error: "Could not load Tickets settings." });
  }
});

app.post("/api/tickets", async (req, res) => {
  try {
    const guildId = String(req.body.guildId || "");
    const { categoryId = "", logChannelId = "", panelChannelId = "", staffRoleId = "", createMessage } = req.body;

    if (!allowedGuild(req, guildId)) {
      return res.status(403).json({ error: "You cannot manage this server." });
    }
    if (!hasActivePremium(guildId)) {
      return res.status(403).json({ error: "An active Premium subscription is required for the Ticket System." });
    }
    if (!BOT_TOKEN) {
      return res.status(500).json({ error: "Bot token is not configured." });
    }
    if (typeof createMessage !== "string" || !createMessage.trim() || createMessage.length > 1000) {
      return res.status(400).json({ error: "Ticket message must be between 1 and 1000 characters." });
    }

    const ids = [categoryId, logChannelId, panelChannelId, staffRoleId];
    if (ids.some(id => id && !/^\d{17,20}$/.test(id))) {
      return res.status(400).json({ error: "Invalid category, channel or role selection." });
    }

    const [channelResponse, roleResponse] = await Promise.all([
      discordRequest(`/guilds/${guildId}/channels`),
      discordRequest(`/guilds/${guildId}/roles`)
    ]);
    if (!channelResponse.ok || !roleResponse.ok) {
      return res.status(400).json({ error: "Bot cannot verify this server's settings." });
    }

    const channels = await channelResponse.json();
    const roles = await roleResponse.json();

    const validCategory = id => !id || channels.some(c => c.id === id && c.type === 4);
    const validChannel = id => !id || channels.some(c => c.id === id && (c.type === 0 || c.type === 5));
    const validRole = id => !id || roles.some(r => r.id === id && !r.managed && r.id !== guildId);

    if (!validCategory(categoryId) || !validChannel(logChannelId) ||
        !validChannel(panelChannelId) || !validRole(staffRoleId)) {
      return res.status(400).json({ error: "Choose valid categories, channels and roles from this server." });
    }

    const settings = readSettings();
    settings[guildId] = settings[guildId] || {};
    const previousTickets = settings[guildId].tickets || {};
    settings[guildId].tickets = {
      ...previousTickets,
      categoryId,
      logChannelId,
      panelChannelId,
      staffRoleId,
      createMessage: createMessage.trim(),
      openTickets: previousTickets.openTickets || {},
      ticketCounter: Number(previousTickets.ticketCounter || 0)
    };

    const tempFile = SETTINGS_FILE + ".tmp";
    fs.writeFileSync(tempFile, JSON.stringify(settings, null, 2));
    fs.renameSync(tempFile, SETTINGS_FILE);

    res.json({ success: true, message: "Ticket settings saved successfully." });
  } catch (error) {
    console.error("Tickets save error:", error.message);
    res.status(500).json({ error: "Could not save Tickets settings." });
  }
});



app.post("/api/tickets/publish", async (req, res) => {
  try {
    const guildId = String(req.body.guildId || "");

    if (!allowedGuild(req, guildId)) {
      return res.status(403).json({ error: "You cannot manage this server." });
    }

    if (!hasActivePremium(guildId)) {
      return res.status(403).json({ error: "An active Premium subscription is required to publish the Ticket Panel." });
    }

    if (!BOT_TOKEN) {
      return res.status(500).json({ error: "Bot token is not configured." });
    }

    const config = (readSettings()[guildId] || {}).tickets || {};
    const panelChannelId = String(config.panelChannelId || "");

    if (!/^\d{17,20}$/.test(panelChannelId)) {
      return res.status(400).json({ error: "Select and save a valid Ticket Panel Channel first." });
    }

    const channelResponse = await discordRequest(`/guilds/${guildId}/channels`);
    if (!channelResponse.ok) {
      return res.status(400).json({ error: "Bot cannot verify this server's channels." });
    }

    const channels = await channelResponse.json();
    const panelChannel = channels.find(
      c => c.id === panelChannelId && (c.type === 0 || c.type === 5)
    );

    if (!panelChannel) {
      return res.status(400).json({ error: "The selected Ticket Panel Channel is not valid." });
    }

    const payload = {
      embeds: [{
        color: 5793266,
        title: "🎫 Support Center",
        description: config.createMessage || "Need help? Click the button below to open a support ticket.",
        footer: { text: "HR GOD BOT • Support System" }
      }],
      components: [{
        type: 1,
        components: [{
          type: 2,
          style: 1,
          label: "Open a Ticket",
          emoji: { name: "🎫" },
          custom_id: `ticket_open:${guildId}`
        }]
      }]
    };

    const response = await fetch(
      `https://discord.com/api/v10/channels/${panelChannelId}/messages`,
      {
        method: "POST",
        headers: {
          Authorization: "Bot " + BOT_TOKEN,
          "Content-Type": "application/json"
        },
        body: JSON.stringify(payload)
      }
    );

    if (!response.ok) {
      const details = (await response.text()).slice(0, 500);
      console.error("Ticket panel publish error:", response.status, details);
      return res.status(400).json({
        error: "Discord could not publish the panel. Check the bot's View Channel, Send Messages and Embed Links permissions."
      });
    }

    res.json({
      success: true,
      message: `Ticket Panel published in #${panelChannel.name}.`
    });
  } catch (error) {
    console.error("Ticket panel publish error:", error.message);
    res.status(500).json({ error: "Could not publish the Ticket Panel." });
  }
});

app.get("/api/leveling", async (req,res)=>{
 try{
  const guildId=String(req.query.guildId||"");
  if(!allowedGuild(req,guildId)) return res.status(403).json({error:"Access denied"});
  const [cr,rr]=await Promise.all([
   discordRequest(`/guilds/${guildId}/channels`),
   discordRequest(`/guilds/${guildId}/roles`)
  ]);
  if(!cr.ok||!rr.ok) return res.status(400).json({error:"Could not load server data"});
  const channels=(await cr.json()).filter(c=>c.type===0||c.type===5).map(c=>({id:c.id,name:c.name}));
  const roles=(await rr.json()).filter(r=>!r.managed&&r.name!=="@everyone").map(r=>({id:r.id,name:r.name}));
  const config=(readSettings()[guildId]||{}).leveling||{};
  res.json({channels,roles,enabled:config.enabled!==false,xpMin:config.xpMin||15,xpMax:config.xpMax||25,cooldown:config.cooldown||60,channelId:config.channelId||"",message:config.message||"Congratulations {user}! You reached level {level}.",rewardLevel:config.rewardLevel||5,rewardRole:config.rewardRole||"",voiceXpEnabled:config.voiceXpEnabled===true,voiceXpPerMinute:config.voiceXpPerMinute||5});
 }catch(e){console.error("Leveling load:",e.message);res.status(500).json({error:"Could not load Leveling settings"});}
});

app.post("/api/leveling",async(req,res)=>{
 try{
  const guildId=String(req.body.guildId||"");
  if(!allowedGuild(req,guildId)) return res.status(403).json({error:"Access denied"});
  const b=req.body,min=Number(b.xpMin),max=Number(b.xpMax),cool=Number(b.cooldown),level=Number(b.rewardLevel),voiceXp=Number(b.voiceXpPerMinute);
  const channelId=String(b.channelId||""),roleId=String(b.rewardRole||""),message=String(b.message||"");
  if(typeof b.enabled!=="boolean"||typeof b.voiceXpEnabled!=="boolean"||!Number.isInteger(voiceXp)||voiceXp<1||voiceXp>50||!Number.isInteger(min)||min<1||min>100||!Number.isInteger(max)||max<min||max>100||!Number.isInteger(cool)||cool<5||cool>3600||!Number.isInteger(level)||level<1||level>100||message.length>1000)
   return res.status(400).json({error:"Please check the XP, cooldown, reward and message values."});
  const [cr,rr]=await Promise.all([discordRequest(`/guilds/${guildId}/channels`),discordRequest(`/guilds/${guildId}/roles`)]);
  if(!cr.ok||!rr.ok) return res.status(400).json({error:"Could not verify server data"});
  const channels=await cr.json(),roles=await rr.json();
  if(channelId&&!channels.some(c=>c.id===channelId&&(c.type===0||c.type===5))) return res.status(400).json({error:"Invalid announcement channel"});
  if(roleId&&!roles.some(r=>r.id===roleId&&!r.managed&&r.name!=="@everyone")) return res.status(400).json({error:"Invalid reward role"});
  const settings=readSettings();settings[guildId]=settings[guildId]||{};
  settings[guildId].leveling={...(settings[guildId].leveling||{}),enabled:b.enabled,xpMin:min,xpMax:max,cooldown:cool,channelId,message,rewardLevel:level,rewardRole:roleId,voiceXpEnabled:b.voiceXpEnabled,voiceXpPerMinute:voiceXp};
  const tmp=SETTINGS_FILE+".tmp";fs.writeFileSync(tmp,JSON.stringify(settings,null,2));fs.renameSync(tmp,SETTINGS_FILE);
  res.json({success:true,message:"Leveling settings saved successfully."});
 }catch(e){console.error("Leveling save:",e.message);res.status(500).json({error:"Could not save Leveling settings"});}
});


app.get("/api/suggestions", async (req,res)=>{
 try{
  const guildId=String(req.query.guildId||"");
  if(!allowedGuild(req,guildId)) return res.status(403).json({error:"Access denied"});
  const [cr,rr]=await Promise.all([
   discordRequest(`/guilds/${guildId}/channels`),
   discordRequest(`/guilds/${guildId}/roles`)
  ]);
  if(!cr.ok||!rr.ok) return res.status(400).json({error:"Could not load server data"});
  const channels=(await cr.json()).filter(c=>c.type===0||c.type===5).map(c=>({id:c.id,name:c.name}));
  const roles=(await rr.json()).filter(r=>!r.managed&&r.name!=="@everyone").map(r=>({id:r.id,name:r.name}));
  const c=(readSettings()[guildId]||{}).suggestions||{};
  res.json({channels,roles,enabled:c.enabled!==false,suggestionChannel:c.suggestionChannel||"",reviewChannel:c.reviewChannel||"",approvedChannel:c.approvedChannel||"",rejectedChannel:c.rejectedChannel||"",staffRole:c.staffRole||"",statusMessage:c.statusMessage||"Thank you for your suggestion!"});
 }catch(e){console.error("Suggestions load:",e.message);res.status(500).json({error:"Could not load Suggestions settings"});}
});

app.post("/api/suggestions",async(req,res)=>{
 try{
  const guildId=String(req.body.guildId||"");
  if(!allowedGuild(req,guildId)) return res.status(403).json({error:"Access denied"});
  const b=req.body;
  const fields=["suggestionChannel","reviewChannel","approvedChannel","rejectedChannel"];
  const ids=Object.fromEntries(fields.map(k=>[k,String(b[k]||"")]));
  const roleId=String(b.staffRole||"");
  const statusMessage=String(b.statusMessage||"");
  if(typeof b.enabled!=="boolean"||statusMessage.length>1000)
   return res.status(400).json({error:"Please check the settings and status message."});
  const [cr,rr]=await Promise.all([
   discordRequest(`/guilds/${guildId}/channels`),
   discordRequest(`/guilds/${guildId}/roles`)
  ]);
  if(!cr.ok||!rr.ok) return res.status(400).json({error:"Could not verify server data"});
  const channels=await cr.json(),roles=await rr.json();
  for(const [key,id] of Object.entries(ids)){
   if(id&&!channels.some(c=>c.id===id&&(c.type===0||c.type===5)))
    return res.status(400).json({error:"Invalid channel selected: "+key});
  }
  if(roleId&&!roles.some(r=>r.id===roleId&&!r.managed&&r.name!=="@everyone"))
   return res.status(400).json({error:"Invalid staff role"});
  const settings=readSettings();
  settings[guildId]=settings[guildId]||{};
  settings[guildId].suggestions={enabled:b.enabled,...ids,staffRole:roleId,statusMessage};
  const tmp=SETTINGS_FILE+".tmp";
  fs.writeFileSync(tmp,JSON.stringify(settings,null,2));
  fs.renameSync(tmp,SETTINGS_FILE);
  res.json({success:true,message:"Suggestions settings saved successfully."});
 }catch(e){console.error("Suggestions save:",e.message);res.status(500).json({error:"Could not save Suggestions settings"});}
});


app.get("/api/custom-commands", (req,res)=>{
  try{
    const guildId=String(req.query.guildId||"");
    if(!allowedGuild(req,guildId)) return res.status(403).json({error:"Access denied"});
    const commands=(readSettings()[guildId]||{}).customCommands||[];
    res.json({commands});
  }catch(e){
    console.error("Custom Commands load:",e.message);
    res.status(500).json({error:"Could not load Custom Commands"});
  }
});

app.post("/api/custom-commands",(req,res)=>{
  try{
    const guildId=String(req.body.guildId||"");
    if(!allowedGuild(req,guildId)) return res.status(403).json({error:"Access denied"});
    const commands=req.body.commands;
    if(!Array.isArray(commands)||commands.length>25)
      return res.status(400).json({error:"Maximum 25 commands allowed."});

    const clean=[];
    const triggers=new Set();

    for(const item of commands){
      const trigger=String(item.trigger||"").trim().toLowerCase();
      const response=String(item.response||"").trim();
      if(!/^[!/?][a-z0-9_-]{1,31}$/.test(trigger))
        return res.status(400).json({error:"Invalid trigger: "+trigger});
      if(!response||response.length>2000)
        return res.status(400).json({error:"Response must be 1–2000 characters."});
      if(triggers.has(trigger))
        return res.status(400).json({error:"Duplicate trigger: "+trigger});
      triggers.add(trigger);
      clean.push({trigger,response,enabled:item.enabled!==false});
    }

    const settings=readSettings();
    settings[guildId]=settings[guildId]||{};
    settings[guildId].customCommands=clean;
    const tmp=SETTINGS_FILE+".tmp";
    fs.writeFileSync(tmp,JSON.stringify(settings,null,2));
    fs.renameSync(tmp,SETTINGS_FILE);
    res.json({success:true,message:"Custom Commands saved successfully."});
  }catch(e){
    console.error("Custom Commands save:",e.message);
    res.status(500).json({error:"Could not save Custom Commands"});
  }
});


app.get("/api/autoroles",async(req,res)=>{
 try{
  const guildId=String(req.query.guildId||"");
  if(!allowedGuild(req,guildId))return res.status(403).json({error:"Access denied"});
  const rr=await discordRequest(`/guilds/${guildId}/roles`);
  if(!rr.ok)return res.status(400).json({error:"Could not load server roles"});
  const roles=(await rr.json()).filter(r=>!r.managed&&r.name!=="@everyone").map(r=>({id:r.id,name:r.name}));
  const c=(readSettings()[guildId]||{}).autoroles||{};
  res.json({roles,enabled:c.enabled!==false,roleIds:c.roleIds||[]});
 }catch(e){
  console.error("Autoroles load:",e.message);
  res.status(500).json({error:"Could not load Autoroles"});
 }
});

app.post("/api/autoroles",async(req,res)=>{
 try{
  const guildId=String(req.body.guildId||"");
  if(!allowedGuild(req,guildId))return res.status(403).json({error:"Access denied"});
  const b=req.body;
  if(typeof b.enabled!=="boolean"||!Array.isArray(b.roleIds)||b.roleIds.length>10)
   return res.status(400).json({error:"Select up to 10 roles."});
  const roleIds=[...new Set(b.roleIds.map(String))];
  const rr=await discordRequest(`/guilds/${guildId}/roles`);
  if(!rr.ok)return res.status(400).json({error:"Could not verify server roles"});
  const roles=await rr.json();
  if(roleIds.some(id=>!roles.some(r=>r.id===id&&!r.managed&&r.name!=="@everyone")))
   return res.status(400).json({error:"Invalid role selected"});
  const settings=readSettings();
  settings[guildId]=settings[guildId]||{};
  settings[guildId].autoroles={enabled:b.enabled,roleIds};
  const tmp=SETTINGS_FILE+".tmp";
  fs.writeFileSync(tmp,JSON.stringify(settings,null,2));
  fs.renameSync(tmp,SETTINGS_FILE);
  res.json({success:true,message:"Autoroles settings saved successfully."});
 }catch(e){
  console.error("Autoroles save:",e.message);
  res.status(500).json({error:"Could not save Autoroles"});
 }
});


app.get("/api/general-settings",(req,res)=>{
 try{
  const guildId=String(req.query.guildId||"");
  if(!allowedGuild(req,guildId))return res.status(403).json({error:"Access denied"});
  const c=(readSettings()[guildId]||{}).generalSettings||{};
  res.json({prefix:c.prefix||"!",language:c.language||"English",timezone:c.timezone||"Asia/Kolkata",commandsEnabled:c.commandsEnabled!==false});
 }catch(e){
  console.error("General settings load:",e.message);
  res.status(500).json({error:"Could not load General Settings"});
 }
});

app.post("/api/general-settings",(req,res)=>{
 try{
  const guildId=String(req.body.guildId||"");
  if(!allowedGuild(req,guildId))return res.status(403).json({error:"Access denied"});
  const b=req.body;
  const prefix=String(b.prefix||"").trim();
  const language=String(b.language||"");
  const timezone=String(b.timezone||"");
  if(!/^[!?.$-]{1,3}$/.test(prefix)||!["English","Hindi"].includes(language)||!["Asia/Kolkata","UTC","Europe/London","America/New_York"].includes(timezone)||typeof b.commandsEnabled!=="boolean")
   return res.status(400).json({error:"Please check the settings."});
  const settings=readSettings();
  settings[guildId]=settings[guildId]||{};
  settings[guildId].generalSettings={prefix,language,timezone,commandsEnabled:b.commandsEnabled};
  const tmp=SETTINGS_FILE+".tmp";
  fs.writeFileSync(tmp,JSON.stringify(settings,null,2));
  fs.renameSync(tmp,SETTINGS_FILE);
  res.json({success:true,message:"General Settings saved successfully."});
 }catch(e){
  console.error("General settings save:",e.message);
  res.status(500).json({error:"Could not save General Settings"});
 }
});


app.get("/api/global-settings",async(req,res)=>{
 try{
  const guildId=String(req.query.guildId||"");
  if(!allowedGuild(req,guildId))return res.status(403).json({error:"Access denied"});
  const [cr,rr]=await Promise.all([
   discordRequest(`/guilds/${guildId}/channels`),
   discordRequest(`/guilds/${guildId}/roles`)
  ]);
  if(!cr.ok||!rr.ok)return res.status(400).json({error:"Could not load server channels or roles."});
  const channels=(await cr.json()).filter(c=>[0,2,4,5,13,15,16].includes(c.type)).map(c=>({id:c.id,name:c.name,type:c.type}));
  const roles=(await rr.json()).filter(r=>!r.managed&&r.name!=="@everyone").map(r=>({id:r.id,name:r.name}));
  const c=(readSettings()[guildId]||{}).globalSettings||{};
  res.json({
   channels,roles,
   ignoreOverwriteChannels:c.ignoreOverwriteChannels||[],
   ignoredChannels:c.ignoredChannels||[],
   ignoreOverwriteRoles:c.ignoreOverwriteRoles||[],
   ignoredRoles:c.ignoredRoles||[],
   botChannels:c.botChannels||[],
   botManagerRole:c.botManagerRole||"",
   modOnly:!!c.modOnly,
   allowElevatedRoles:!!c.allowElevatedRoles
  });
 }catch(e){
  console.error("Global Settings load:",e.message);
  res.status(500).json({error:"Could not load Global Settings"});
 }
});

app.post("/api/global-settings",async(req,res)=>{
 try{
  const guildId=String(req.body.guildId||"");
  if(!allowedGuild(req,guildId))return res.status(403).json({error:"Access denied"});
  const b=req.body;
  const fields=["ignoreOverwriteChannels","ignoredChannels","ignoreOverwriteRoles","ignoredRoles","botChannels"];
  for(const f of fields){
   if(!Array.isArray(b[f])||b[f].length>100)return res.status(400).json({error:"Invalid selection: "+f});
  }
  if(typeof b.modOnly!=="boolean"||typeof b.allowElevatedRoles!=="boolean")
   return res.status(400).json({error:"Invalid toggle setting."});
  const roleId=String(b.botManagerRole||"");
  const [cr,rr]=await Promise.all([
   discordRequest(`/guilds/${guildId}/channels`),
   discordRequest(`/guilds/${guildId}/roles`)
  ]);
  if(!cr.ok||!rr.ok)return res.status(400).json({error:"Could not verify server selections."});
  const channels=await cr.json();
  const roles=await rr.json();
  const channelIds=new Set(channels.filter(c=>[0,2,4,5,13,15,16].includes(c.type)).map(c=>c.id));
  const roleIds=new Set(roles.filter(r=>!r.managed&&r.name!=="@everyone").map(r=>r.id));
  for(const f of ["ignoreOverwriteChannels","ignoredChannels","botChannels"]){
   b[f]=[...new Set(b[f].map(String))];
   if(b[f].some(id=>!channelIds.has(id)))return res.status(400).json({error:"Invalid channel selection."});
  }
  for(const f of ["ignoreOverwriteRoles","ignoredRoles"]){
   b[f]=[...new Set(b[f].map(String))];
   if(b[f].some(id=>!roleIds.has(id)))return res.status(400).json({error:"Invalid role selection."});
  }
  if(roleId&&!roleIds.has(roleId))return res.status(400).json({error:"Invalid Bot Manager Role."});
  const settings=readSettings();
  settings[guildId]=settings[guildId]||{};
  settings[guildId].globalSettings={
   ignoreOverwriteChannels:b.ignoreOverwriteChannels,
   ignoredChannels:b.ignoredChannels,
   ignoreOverwriteRoles:b.ignoreOverwriteRoles,
   ignoredRoles:b.ignoredRoles,
   botChannels:b.botChannels,
   botManagerRole:roleId,
   modOnly:b.modOnly,
   allowElevatedRoles:b.allowElevatedRoles
  };
  const tmp=SETTINGS_FILE+".tmp";
  fs.writeFileSync(tmp,JSON.stringify(settings,null,2));
  fs.renameSync(tmp,SETTINGS_FILE);
  res.json({success:true,message:"Global Settings saved successfully."});
 }catch(e){
  console.error("Global Settings save:",e.message);
  res.status(500).json({error:"Could not save Global Settings"});
 }
});

const GIVEAWAY_DURATIONS = ["10m", "1h", "6h", "12h", "1d", "3d", "7d"];

app.get("/api/giveaways", async (req, res) => {
  try {
    const guildId = String(req.query.guildId || "");
    if (!allowedGuild(req, guildId)) {
      return res.status(403).json({ error: "You cannot manage this server." });
    }
    if (!BOT_TOKEN) {
      return res.status(500).json({ error: "Bot token is not configured." });
    }

    const response = await discordRequest(`/guilds/${guildId}/channels`);
    if (!response.ok) {
      return res.status(400).json({ error: "Bot cannot load this server's channels." });
    }

    const channels = (await response.json())
      .filter(c => c.type === 0 || c.type === 5)
      .map(c => ({ id: c.id, name: c.name }));

    const saved = (readSettings()[guildId] || {}).giveaways || {};
    res.json({
      channels,
      settings: {
        channelId: saved.channelId || "",
        prize: saved.prize || "",
        winners: saved.winners || 1,
        duration: saved.duration || "1d",
        description: saved.description || "",
        host: saved.host || ""
      }
    });
  } catch (error) {
    console.error("Giveaways load error:", error.message);
    res.status(500).json({ error: "Could not load Giveaway settings." });
  }
});

app.post("/api/giveaways", async (req, res) => {
  try {
    const guildId = String(req.body.guildId || "");
    const channelId = String(req.body.channelId || "");
    const { prize, winners, duration, description = "", host = "" } = req.body;

    if (!allowedGuild(req, guildId)) {
      return res.status(403).json({ error: "You cannot manage this server." });
    }
    if (!BOT_TOKEN) {
      return res.status(500).json({ error: "Bot token is not configured." });
    }
    if (!/^\d{17,20}$/.test(channelId)) {
      return res.status(400).json({ error: "Choose a valid giveaway channel." });
    }
    if (typeof prize !== "string" || !prize.trim() || prize.length > 100) {
      return res.status(400).json({ error: "Prize must be between 1 and 100 characters." });
    }
    if (!Number.isInteger(Number(winners)) || Number(winners) < 1 || Number(winners) > 20) {
      return res.status(400).json({ error: "Winner count must be between 1 and 20." });
    }
    if (!GIVEAWAY_DURATIONS.includes(duration)) {
      return res.status(400).json({ error: "Choose a valid giveaway duration." });
    }
    if (typeof description !== "string" || description.length > 1000 ||
        typeof host !== "string" || host.length > 80) {
      return res.status(400).json({ error: "Description or host name is too long." });
    }

    const response = await discordRequest(`/guilds/${guildId}/channels`);
    if (!response.ok) {
      return res.status(400).json({ error: "Bot cannot verify this server's channels." });
    }
    const channels = await response.json();
    if (!channels.some(c => c.id === channelId && (c.type === 0 || c.type === 5))) {
      return res.status(400).json({ error: "Choose a text channel from this server." });
    }

    const settings = readSettings();
    settings[guildId] = settings[guildId] || {};
    settings[guildId].giveaways = {
      channelId,
      prize: prize.trim(),
      winners: Number(winners),
      duration,
      description: description.trim(),
      host: host.trim()
    };

    const tempFile = SETTINGS_FILE + ".tmp";
    fs.writeFileSync(tempFile, JSON.stringify(settings, null, 2));
    fs.renameSync(tempFile, SETTINGS_FILE);

    res.json({ success: true, message: "Giveaway settings saved successfully." });
  } catch (error) {
    console.error("Giveaways save error:", error.message);
    res.status(500).json({ error: "Could not save Giveaway settings." });
  }
});


app.get("/api/economy", async (req, res) => {
  try {
    const guildId = String(req.query.guildId || "");
    if (!allowedGuild(req, guildId)) {
      return res.status(403).json({ error: "Access denied." });
    }

    const settings = await getGuildSettings(guildId) || {};
    const saved = settings.economy || {};

    res.json({
      enabled: saved.enabled !== false,
      startingBalance: saved.startingBalance ?? 1000,
      dailyReward: saved.dailyReward ?? 500,
      workMin: saved.workMin ?? 100,
      workMax: saved.workMax ?? 500,
      workCooldown: saved.workCooldown ?? 60,
      currency: saved.currency || "Coins",
      bankEnabled: saved.bankEnabled !== false
    });
  } catch (e) {
    console.error("Economy load:", e.message);
    res.status(500).json({ error: "Could not load Economy settings." });
  }
});

app.post("/api/economy", async (req, res) => {
  try {
    const guildId = String(req.body.guildId || "");
    const b = req.body;

    if (!allowedGuild(req, guildId)) {
      return res.status(403).json({ error: "Access denied." });
    }

    const start = Number(b.startingBalance);
    const daily = Number(b.dailyReward);
    const min = Number(b.workMin);
    const max = Number(b.workMax);
    const cool = Number(b.workCooldown);
    const currency = typeof b.currency === "string" ? b.currency.trim() : "";

    if (typeof b.enabled !== "boolean" || typeof b.bankEnabled !== "boolean") {
      return res.status(400).json({ error: "Invalid enable settings." });
    }
    if (!Number.isInteger(start) || start < 0 || start > 1000000000) {
      return res.status(400).json({ error: "Starting balance must be 0 to 1,000,000,000." });
    }
    if (!Number.isInteger(daily) || daily < 0 || daily > 10000000) {
      return res.status(400).json({ error: "Daily reward must be 0 to 10,000,000." });
    }
    if (!Number.isInteger(min) || !Number.isInteger(max) || min < 0 || max > 10000000 || min > max) {
      return res.status(400).json({ error: "Check the work reward minimum and maximum." });
    }
    if (!Number.isInteger(cool) || cool < 5 || cool > 86400) {
      return res.status(400).json({ error: "Work cooldown must be 5 to 86400 seconds." });
    }
    if (!currency || currency.length > 12) {
      return res.status(400).json({ error: "Currency name must be 1 to 12 characters." });
    }

    await updateGuildSettingsAtomic(guildId, settings => {
      settings.economy = {
        enabled: b.enabled,
        startingBalance: start,
        dailyReward: daily,
        workMin: min,
        workMax: max,
        workCooldown: cool,
        currency,
        bankEnabled: b.bankEnabled
      };
      return settings;
    });

    res.json({ success: true, message: "Economy settings saved successfully." });
  } catch (e) {
    console.error("Economy save:", e.message);
    res.status(500).json({ error: "Could not save Economy settings." });
  }
});

app.get("/api/announcements", async (req, res) => {
  try {
    const guildId = String(req.query.guildId || "");
    if (!allowedGuild(req, guildId)) {
      return res.status(403).json({ error: "Access denied." });
    }
    if (!BOT_TOKEN) {
      return res.status(500).json({ error: "Bot token is not configured." });
    }

    const response = await discordRequest(`/guilds/${guildId}/channels`);
    if (!response.ok) {
      return res.status(400).json({ error: "Bot cannot load this server's channels." });
    }

    const channels = (await response.json())
      .filter(c => c.type === 0 || c.type === 5)
      .map(c => ({ id: c.id, name: c.name }));

    const announcements = readAnnouncements()
      .filter(item => item.guildId === guildId)
      .sort((a, b) => Date.parse(a.scheduledAt || a.createdAt) -
                      Date.parse(b.scheduledAt || b.createdAt));

    res.json({ channels, announcements });
  } catch (error) {
    console.error("Announcements load error:", error.message);
    res.status(500).json({ error: "Could not load announcement channels." });
  }
});


app.post("/api/announcements/schedule", async (req, res) => {
  try {
    const guildId = String(req.body?.guildId || "");
    const channelId = String(req.body?.channelId || "");
    const title = typeof req.body?.title === "string" ? req.body.title.trim() : "";
    const message = typeof req.body?.message === "string" ? req.body.message.trim() : "";
    const everyone = req.body?.everyone === true;
    const scheduledAt = typeof req.body?.scheduledAt === "string" ? req.body.scheduledAt : "";
    const scheduledTime = Date.parse(scheduledAt);

    if (!allowedGuild(req, guildId)) {
      return res.status(403).json({ error: "Access denied." });
    }
    if (!BOT_TOKEN) {
      return res.status(500).json({ error: "Bot token is not configured." });
    }
    if (!/^\d{17,20}$/.test(channelId)) {
      return res.status(400).json({ error: "Choose a valid channel." });
    }
    if (!title || title.length > 256) {
      return res.status(400).json({ error: "Title is required and must be under 256 characters." });
    }
    if (!message || message.length > 4000) {
      return res.status(400).json({ error: "Message is required and must be under 4000 characters." });
    }
    if (!Number.isFinite(scheduledTime) ||
        scheduledTime < Date.now() + 30000 ||
        scheduledTime > Date.now() + 365 * 24 * 60 * 60 * 1000) {
      return res.status(400).json({ error: "Choose a valid future time between 30 seconds and 365 days from now." });
    }


    const channelsResponse = await discordRequest(`/guilds/${guildId}/channels`);
    if (!channelsResponse.ok) {
      return res.status(400).json({ error: "Bot cannot load this server's channels." });
    }
    const channels = await channelsResponse.json();
    const channel = channels.find(c =>
      c.id === channelId && (c.type === 0 || c.type === 5)
    );
    if (!channel) {
      return res.status(400).json({ error: "Choose a text channel from the selected server." });
    }

    const permissionCheck = await verifyAnnouncementPermissions(guildId, channelId, everyone);
    if (permissionCheck.error) {
      return res.status(permissionCheck.status).json({ error: permissionCheck.error });
    }

    const now = new Date().toISOString();
    const item = {
      id: crypto.randomUUID(),
      guildId,
      channelId,
      title,
      message,
      everyone,
      scheduledAt: new Date(scheduledTime).toISOString(),
      status: "pending",
      createdAt: now,
      updatedAt: now,
      createdBy: String(req.session.user.id)
    };

    const saved = await withAnnouncementLock(() => {
      const items = readAnnouncements();
      const pending = items.filter(entry =>
        entry.guildId === guildId && entry.status === "pending"
      );
      if (pending.length >= 50) return false;

      items.push(item);

      const terminal = items.filter(entry =>
        entry.guildId === guildId && entry.status !== "pending"
      );

      if (terminal.length > 100) {
        const removeIds = new Set(terminal
          .sort((a, b) =>
            (Date.parse(a.updatedAt || a.createdAt || 0) || 0) -
            (Date.parse(b.updatedAt || b.createdAt || 0) || 0)
          )
          .slice(0, terminal.length - 100)
          .map(entry => entry.id));

        const kept = items.filter(entry => !removeIds.has(entry.id));
        items.length = 0;
        items.push(...kept);
      }

      writeAnnouncements(items);
      return true;
    });

    if (!saved) {
      return res.status(400).json({ error: "This server already has 50 pending announcements." });
    }

    return res.json({
      success: true,
      message: "Announcement scheduled successfully.",
      announcement: item
    });
  } catch (error) {
    console.error("Announcement scheduling error:", error.message);
    return res.status(500).json({ error: "Could not schedule announcement." });
  }
});


app.put("/api/announcements/:id", async (req, res) => {
  try {
    const guildId = String(req.body?.guildId || "");
    const id = String(req.params.id || "");

    if (!allowedGuild(req, guildId)) {
      return res.status(403).json({ error: "Access denied." });
    }

    const existing = await withAnnouncementLock(() => {
      const item = readAnnouncements().find(
        x => x.id === id && x.guildId === guildId
      );
      return item ? { ...item } : null;
    });

    if (!existing) {
      return res.status(404).json({ error: "Announcement not found." });
    }
    if (existing.status !== "pending") {
      return res.status(400).json({ error: "Only pending announcements can be edited." });
    }

    const title = typeof req.body.title === "string" ? req.body.title.trim() : "";
    const message = typeof req.body.message === "string" ? req.body.message.trim() : "";
    const channelId = String(req.body.channelId || existing.channelId);
    const everyone = req.body.everyone === true;
    const scheduledAt = typeof req.body.scheduledAt === "string" ? req.body.scheduledAt : "";
    const scheduledTime = Date.parse(scheduledAt);

    if (!title || title.length > 256) {
      return res.status(400).json({ error: "Title is required and must be under 256 characters." });
    }
    if (!message || message.length > 4000) {
      return res.status(400).json({ error: "Message is required and must be under 4000 characters." });
    }
    if (!/^\d{17,20}$/.test(channelId)) {
      return res.status(400).json({ error: "Choose a valid channel." });
    }
    if (!Number.isFinite(scheduledTime) ||
        scheduledTime < Date.now() + 30000 ||
        scheduledTime > Date.now() + 365 * 24 * 60 * 60 * 1000) {
      return res.status(400).json({ error: "Choose a future time between 30 seconds and 365 days from now." });
    }

    const permissionCheck = await verifyAnnouncementPermissions(guildId, channelId, everyone);
    if (permissionCheck.error) {
      return res.status(permissionCheck.status).json({ error: permissionCheck.error });
    }

    const updated = await withAnnouncementLock(() => {
      const items = readAnnouncements();
      const item = items.find(x => x.id === id && x.guildId === guildId);

      if (!item) return { error: "not_found" };
      if (item.status !== "pending") return { error: "not_pending" };

      Object.assign(item, {
        channelId,
        title,
        message,
        everyone,
        scheduledAt: new Date(scheduledTime).toISOString(),
        updatedAt: new Date().toISOString(),
        error: null
      });

      writeAnnouncements(items);
      return { announcement: { ...item } };
    });

    if (updated.error === "not_found") {
      return res.status(404).json({ error: "Announcement not found." });
    }
    if (updated.error === "not_pending") {
      return res.status(400).json({ error: "Only pending announcements can be edited." });
    }

    return res.json({
      success: true,
      message: "Announcement updated.",
      announcement: updated.announcement
    });
  } catch (error) {
    console.error("Announcement update error:", error.message);
    return res.status(500).json({ error: "Could not update announcement." });
  }
});

app.delete("/api/announcements/:id", async (req, res) => {
  try {
    const guildId = String(req.body?.guildId || req.query.guildId || "");
    const id = String(req.params.id || "");

    if (!allowedGuild(req, guildId)) {
      return res.status(403).json({ error: "Access denied." });
    }

    const result = await withAnnouncementLock(() => {
      const items = readAnnouncements();
      const item = items.find(x => x.id === id && x.guildId === guildId);

      if (!item) return "not_found";
      if (item.status !== "pending") return "not_pending";

      item.status = "cancelled";
      item.updatedAt = new Date().toISOString();
      writeAnnouncements(items);
      return "cancelled";
    });

    if (result === "not_found") {
      return res.status(404).json({ error: "Announcement not found." });
    }
    if (result === "not_pending") {
      return res.status(400).json({ error: "Only pending announcements can be cancelled." });
    }

    return res.json({ success: true, message: "Scheduled announcement cancelled." });
  } catch (error) {
    console.error("Announcement cancellation error:", error.message);
    return res.status(500).json({ error: "Could not cancel announcement." });
  }
});

app.post("/api/announcements", async (req, res) => {
  try {
    const guildId = String(req.body.guildId || "");
    const channelId = String(req.body.channelId || "");
    const title = typeof req.body.title === "string" ? req.body.title.trim() : "";
    const message = typeof req.body.message === "string" ? req.body.message.trim() : "";
    const everyone = req.body.everyone === true;

    if (!allowedGuild(req, guildId)) {
      return res.status(403).json({ error: "Access denied." });
    }
    if (!BOT_TOKEN) {
      return res.status(500).json({ error: "Bot token is not configured." });
    }
    if (!/^\d{17,20}$/.test(channelId)) {
      return res.status(400).json({ error: "Choose a valid channel." });
    }
    if (!title || title.length > 256) {
      return res.status(400).json({ error: "Title is required and must be under 256 characters." });
    }
    if (!message || message.length > 4000) {
      return res.status(400).json({ error: "Message is required and must be under 4000 characters." });
    }

    const channelsResponse = await discordRequest(`/guilds/${guildId}/channels`);
    if (!channelsResponse.ok) {
      return res.status(400).json({ error: "Bot cannot load this server's channels." });
    }

    const channels = await channelsResponse.json();
    const channel = channels.find(c =>
      c.id === channelId && (c.type === 0 || c.type === 5)
    );

    if (!channel) {
      return res.status(400).json({ error: "Choose a text channel from the selected server." });
    }

    const permissionCheck = await verifyAnnouncementPermissions(guildId, channelId, everyone);
    if (permissionCheck.error) {
      return res.status(permissionCheck.status).json({ error: permissionCheck.error });
    }

    const sendResponse = await fetch(
      `https://discord.com/api/v10/channels/${channelId}/messages`,
      {
        method: "POST",
        headers: {
          Authorization: "Bot " + BOT_TOKEN,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          content: everyone ? "@everyone" : undefined,
          embeds: [{
            title,
            description: message,
            color: 0x2B2D31,
            footer: { text: "HR GOD BOT" },
            timestamp: new Date().toISOString()
          }],
          allowed_mentions: {
            parse: everyone ? ["everyone"] : []
          }
        })
      }
    );

    if (!sendResponse.ok) {
      const errorData = await sendResponse.json().catch(() => ({}));
      console.error("Announcement Discord API error:", sendResponse.status, errorData);
      return res.status(sendResponse.status === 403 ? 403 : 400).json({
        error: sendResponse.status === 403
            ? (everyone
                ? "Discord denied the announcement. Check View Channel, Send Messages, Embed Links and Mention Everyone permissions."
                : "Discord denied the announcement. Check View Channel, Send Messages and Embed Links permissions.")
            : "Discord could not send the announcement. Check the channel and bot permissions."
      });
    }

    const sent = await sendResponse.json();
    res.json({
      success: true,
      message: "Announcement sent successfully.",
      messageId: sent.id,
      channelId
    });
  } catch (error) {
    console.error("Announcement send error:", error.message);
    res.status(500).json({ error: "Could not send announcement." });
  }
});

app.get("/api/reaction-roles", async (req, res) => {
  try {
    const guildId = String(req.query.guildId || "");
    if (!allowedGuild(req, guildId)) {
      return res.status(403).json({ error: "Access denied." });
    }
    if (!BOT_TOKEN) {
      return res.status(500).json({ error: "Bot token is not configured." });
    }

    const [channelResponse, roleResponse] = await Promise.all([
      discordRequest(`/guilds/${guildId}/channels`),
      discordRequest(`/guilds/${guildId}/roles`)
    ]);

    if (!channelResponse.ok || !roleResponse.ok) {
      return res.status(400).json({ error: "Bot cannot load this server's channels or roles." });
    }

    const channels = (await channelResponse.json())
      .filter(c => c.type === 0 || c.type === 5)
      .map(c => ({ id: c.id, name: c.name }));

    const roles = (await roleResponse.json())
      .filter(r => r.id !== guildId && !r.managed)
      .map(r => ({ id: r.id, name: r.name, position: r.position }));

    const config = readSettings()[guildId] || {};
    const reactionRoles = Object.entries(config.reactionRoles || {})
      .filter(([, value]) => value && value.channelId && value.roleId)
      .map(([key, value]) => ({
        key,
        channelId: value.channelId,
        roleId: value.roleId,
        messageId: key.split(":")[0],
        emoji: key.slice(key.indexOf(":") + 1)
      }));

    res.json({ channels, roles, reactionRoles });
  } catch (error) {
    console.error("Reaction Roles load error:", error.message);
    res.status(500).json({ error: "Could not load Reaction Roles settings." });
  }
});

app.post("/api/reaction-roles", async (req, res) => {
  try {
    const guildId = String(req.body.guildId || "");
    const channelId = String(req.body.channelId || "");
    const messageId = String(req.body.messageId || "");
    const roleId = String(req.body.roleId || "");
    const emoji = String(req.body.emoji || "").trim();

    if (!allowedGuild(req, guildId)) {
      return res.status(403).json({ error: "Access denied." });
    }
    if (!BOT_TOKEN) {
      return res.status(500).json({ error: "Bot token is not configured." });
    }
    const snowflake = /^\d{17,20}$/;
    if (!snowflake.test(channelId) || !snowflake.test(messageId) ||
        !snowflake.test(roleId) || !emoji || emoji.length > 32 ||
        emoji.includes("<") || emoji.includes(">")) {
      return res.status(400).json({ error: "Enter a valid channel, message ID, role and Unicode emoji." });
    }

    const [channelResponse, roleResponse, botResponse] = await Promise.all([
      discordRequest(`/guilds/${guildId}/channels`),
      discordRequest(`/guilds/${guildId}/roles`),
      discordRequest("/users/@me")
    ]);

    if (!channelResponse.ok || !roleResponse.ok || !botResponse.ok) {
      return res.status(400).json({ error: "Could not verify server, bot or roles." });
    }

    const channels = await channelResponse.json();
    const channel = channels.find(c =>
      c.id === channelId && (c.type === 0 || c.type === 5)
    );
    if (!channel) {
      return res.status(400).json({ error: "Choose a valid text channel in this server." });
    }

    const roles = await roleResponse.json();
    const role = roles.find(r => r.id === roleId);
    if (!role || role.managed || role.id === guildId) {
      return res.status(400).json({ error: "This role cannot be assigned." });
    }

    const bot = await botResponse.json();
    const memberResponse = await discordRequest(`/guilds/${guildId}/members/${bot.id}`);
    if (!memberResponse.ok) {
      return res.status(400).json({ error: "Bot is not a member of this server." });
    }

    const botMember = await memberResponse.json();

    let guildPermissions = BigInt(
      roles.find(r => r.id === guildId)?.permissions || "0"
    );

    for (const roleId of (botMember.roles || [])) {
      const memberRole = roles.find(r => r.id === roleId);
      if (memberRole) guildPermissions |= BigInt(memberRole.permissions || "0");
    }

    const ADMINISTRATOR = 1n << 3n;
    const MANAGE_ROLES = 1n << 28n;

    if (!(guildPermissions & ADMINISTRATOR) &&
        !(guildPermissions & MANAGE_ROLES)) {
      return res.status(400).json({
        error: "Bot needs Manage Roles permission."
      });
    }

    let channelPermissions = guildPermissions;

    if (!(guildPermissions & ADMINISTRATOR)) {
      const overwrites = channel.permission_overwrites || [];

      const everyoneOverwrite = overwrites.find(
        o => o.id === guildId && Number(o.type) === 0
      );

      if (everyoneOverwrite) {
        channelPermissions &= ~BigInt(everyoneOverwrite.deny || "0");
        channelPermissions |= BigInt(everyoneOverwrite.allow || "0");
      }

      let roleDeny = 0n;
      let roleAllow = 0n;

      for (const overwrite of overwrites) {
        if (Number(overwrite.type) === 0 &&
            (botMember.roles || []).includes(overwrite.id)) {
          roleDeny |= BigInt(overwrite.deny || "0");
          roleAllow |= BigInt(overwrite.allow || "0");
        }
      }

      channelPermissions &= ~roleDeny;
      channelPermissions |= roleAllow;

      const memberOverwrite = overwrites.find(
        o => o.id === bot.id && Number(o.type) === 1
      );

      if (memberOverwrite) {
        channelPermissions &= ~BigInt(memberOverwrite.deny || "0");
        channelPermissions |= BigInt(memberOverwrite.allow || "0");
      }

      const required = [
        [1n << 10n, "View Channel"],
        [1n << 16n, "Read Message History"],
        [1n << 6n, "Add Reactions"]
      ];

      const missing = required
        .filter(([bit]) => !(channelPermissions & bit))
        .map(([, name]) => name);

      if (missing.length) {
        return res.status(400).json({
          error: "Bot is missing channel permissions: " + missing.join(", ")
        });
      }
    }

    const botHighest = roles
      .filter(r => (botMember.roles || []).includes(r.id))
      .reduce((highest, r) => Math.max(highest, r.position), 0);

    if (role.position >= botHighest) {
      return res.status(400).json({ error: "Move the bot's highest role above the selected role." });
    }

    const messageResponse = await discordRequest(`/channels/${channelId}/messages/${messageId}`);
    if (!messageResponse.ok) {
      return res.status(400).json({ error: "Message not found or bot cannot access it." });
    }

    const reactionResponse = await fetch(
      "https://discord.com/api/v10/channels/" + channelId +
      "/messages/" + messageId + "/reactions/" +
      encodeURIComponent(emoji) + "/@me",
      {
        method: "PUT",
        headers: { Authorization: "Bot " + BOT_TOKEN }
      }
    );

    if (!reactionResponse.ok) {
      return res.status(400).json({ error: "Could not add reaction. Check the bot's channel permissions and emoji." });
    }

    const settings = readSettings();
    settings[guildId] = settings[guildId] || {};
    settings[guildId].reactionRoles = settings[guildId].reactionRoles || {};
    settings[guildId].reactionRoles[messageId + ":" + emoji] = {
      channelId,
      roleId
    };

    const tempFile = SETTINGS_FILE + ".tmp";
    fs.writeFileSync(tempFile, JSON.stringify(settings, null, 2));
    fs.renameSync(tempFile, SETTINGS_FILE);

    res.json({ success: true, message: "Reaction Role saved successfully." });
  } catch (error) {
    console.error("Reaction Role save error:", error.message);
    res.status(500).json({ error: "Could not save Reaction Role." });
  }
});


app.delete("/api/reaction-roles", (req, res) => {
  try {
    const guildId = String(req.body.guildId || "");
    const messageId = String(req.body.messageId || "");
    const emoji = String(req.body.emoji || "").trim();

    if (!allowedGuild(req, guildId)) {
      return res.status(403).json({ error: "Access denied." });
    }

    if (!/^\d{17,20}$/.test(messageId) || !emoji || emoji.length > 32) {
      return res.status(400).json({ error: "Invalid message ID or emoji." });
    }

    const settings = readSettings();
    const reactionRoles = settings[guildId]?.reactionRoles || {};
    const key = messageId + ":" + emoji;

    if (!reactionRoles[key]) {
      return res.status(404).json({ error: "Reaction Role not found." });
    }

    delete reactionRoles[key];

    const tempFile = SETTINGS_FILE + ".tmp";
    fs.writeFileSync(tempFile, JSON.stringify(settings, null, 2));
    fs.renameSync(tempFile, SETTINGS_FILE);

    res.json({ success: true, message: "Reaction Role deleted successfully." });
  } catch (error) {
    console.error("Reaction Role delete error:", error.message);
    res.status(500).json({ error: "Could not delete Reaction Role." });
  }
});

app.post("/api/premium/request", (req, res) => {
  const guildId = String(req.body.guildId || "");
  const guild = (req.session.guilds || []).find(g => g.id === guildId);
  const planDays = Number(req.body.planDays);
  const utr = String(req.body.utr || "").trim();

  const prices = { 30: 99, 90: 199, 365: 699 };

  if (!req.session.user || !allowedGuild(req, guildId) || !guild?.owner) {
    return res.status(403).json({ error: "Only the server owner can submit a Premium request." });
  }

  if (!prices[planDays]) {
    return res.status(400).json({ error: "Invalid Premium plan." });
  }

  if (!/^[A-Za-z0-9-]{8,40}$/.test(utr)) {
    return res.status(400).json({ error: "Enter a valid transaction reference (8-40 characters)." });
  }

  try {
    const settings = readSettings();
    settings[guildId] = settings[guildId] || {};
    settings[guildId].premiumRequests = settings[guildId].premiumRequests || [];

    const duplicate = settings[guildId].premiumRequests.some(
      r => r.utr.toLowerCase() === utr.toLowerCase()
    );

    if (duplicate) {
      return res.status(409).json({ error: "This transaction reference was already submitted." });
    }

    settings[guildId].premiumRequests.push({
      userId: req.session.user.id,
      username: req.session.user.username,
      guildId,
      planDays,
      amount: prices[planDays],
      utr,
      status: "PENDING",
      submittedAt: Date.now()
    });

    const tempFile = SETTINGS_FILE + ".tmp";
    fs.writeFileSync(tempFile, JSON.stringify(settings, null, 2));
    fs.renameSync(tempFile, SETTINGS_FILE);

    return res.json({ success: true, message: "Payment request submitted for verification." });
  } catch (error) {
    console.error("Premium request error:", error.message);
    return res.status(500).json({ error: "Could not submit payment request." });
  }
});


app.get("/api/premium/requests", (req, res) => {
  const guildId = String(req.query.guildId || "");
  const guild = (req.session.guilds || []).find(g => g.id === guildId);

  if (!isPremiumAdmin(req) || !allowedGuild(req, guildId)) {
    return res.status(403).json({ error: "Only an authorized Premium admin can view payment requests." });
  }

  const config = readSettings()[guildId] || {};
  const requests = (config.premiumRequests || []).map(r => ({
    userId: r.userId || "Legacy request",
    username: r.username || "Unknown",
    guildId: r.guildId || guildId,
    planDays: r.planDays,
    amount: r.amount,
    utr: r.utr,
    status: r.status,
    submittedAt: r.submittedAt,
    reviewedAt: r.reviewedAt || null
  }));

  return res.json({ requests });
});

app.post("/api/premium/review", (req, res) => {
  const guildId = String(req.body.guildId || "");
  const action = String(req.body.action || "");
  const submittedAt = Number(req.body.submittedAt);
  const guild = (req.session.guilds || []).find(g => g.id === guildId);

  if (!isPremiumAdmin(req) || !allowedGuild(req, guildId)) {
    return res.status(403).json({ error: "Only an authorized Premium admin can review payments." });
  }

  if (!["approve", "reject"].includes(action) || !Number.isFinite(submittedAt)) {
    return res.status(400).json({ error: "Invalid review request." });
  }

  try {
    const settings = readSettings();
    const config = settings[guildId];

    if (!config || !Array.isArray(config.premiumRequests)) {
      return res.status(404).json({ error: "Payment request not found." });
    }

    const request = config.premiumRequests.find(
      r => Number(r.submittedAt) === submittedAt
    );

    if (!request) {
      return res.status(404).json({ error: "Payment request not found." });
    }

    if (request.status !== "PENDING") {
      return res.status(409).json({ error: "This request has already been reviewed." });
    }

    if (action === "approve") {
      const days = Number(request.planDays);
      const prices = { 30: 99, 90: 199, 365: 699 };

      if (!prices[days] || Number(request.amount) !== prices[days]) {
        return res.status(400).json({ error: "Plan details are invalid." });
      }

      const currentExpiry = Number(config.premiumExpiresAt) || 0;
      const startAt = Math.max(Date.now(), currentExpiry);

      config.premiumActive = true;
      config.premiumPlanDays = days;
      config.premiumExpiresAt = startAt + days * 24 * 60 * 60 * 1000;
      request.status = "APPROVED";
    } else {
      request.status = "REJECTED";
    }

    request.reviewedAt = Date.now();

    const tempFile = SETTINGS_FILE + ".tmp";
    fs.writeFileSync(tempFile, JSON.stringify(settings, null, 2));
    fs.renameSync(tempFile, SETTINGS_FILE);

    return res.json({
      success: true,
      message: action === "approve" ? "Payment approved and Premium activated." : "Payment request rejected."
    });
  } catch (error) {
    console.error("Premium review error:", error.message);
    return res.status(500).json({ error: "Could not review payment request." });
  }
});

app.get("/api/premium", (req, res) => {
  const guildId = String(req.query.guildId || "");
  if (!req.session.user || !allowedGuild(req, guildId)) {
    return res.status(403).json({ error: "Access denied" });
  }

  const guild = (req.session.guilds || []).find(g => g.id === guildId);
  const config = readSettings()[guildId] || {};
  const expiresAt = Number(config.premiumExpiresAt) || null;
  const expired = expiresAt !== null && expiresAt <= Date.now();

  res.json({
    active: config.premiumActive === true && !expired,
    isOwner: guild?.owner === true,
    isAdmin: isPremiumAdmin(req),
    expiresAt,
    planDays: Number(config.premiumPlanDays) || null
  });
});

app.post("/api/premium/admin-activate", (req, res) => {
  const guildId = String(req.body.guildId || "");
  const days = Number(req.body.planDays);

  if (!isPremiumAdmin(req) || !allowedGuild(req, guildId)) {
    return res.status(403).json({ error: "Authorized Premium admin access required." });
  }

  if (![30, 90, 365].includes(days)) {
    return res.status(400).json({ error: "Invalid Premium duration." });
  }

  try {
    const settings = readSettings();
    settings[guildId] = settings[guildId] || {};

    const config = settings[guildId];
    const currentExpiry = Number(config.premiumExpiresAt) || 0;
    const startAt = Math.max(Date.now(), currentExpiry);

    config.premiumActive = true;
    config.premiumPlanDays = days;
    config.premiumExpiresAt = startAt + days * 24 * 60 * 60 * 1000;
    config.premiumAdminActivatedBy = String(req.session.user.id);
    config.premiumAdminActivatedAt = Date.now();

    const tempFile = SETTINGS_FILE + ".tmp";
    fs.writeFileSync(tempFile, JSON.stringify(settings, null, 2));
    fs.renameSync(tempFile, SETTINGS_FILE);

    return res.json({
      success: true,
      message: `Premium activated for ${days} days.`
    });
  } catch (error) {
    console.error("Admin Premium activation error:", error.message);
    return res.status(500).json({ error: "Could not activate Premium." });
  }
});

app.post("/api/premium", (req, res) => {
  const guildId = String(req.body.guildId || "");
  const guild = (req.session.guilds || []).find(g => g.id === guildId);

  if (!req.session.user || !allowedGuild(req, guildId) || !guild?.owner) {
    return res.status(403).json({ error: "Only the server owner can manage Premium." });
  }

  if (req.body.active !== false) {
    return res.status(403).json({
      error: "Premium activation requires verified payment."
    });
  }

  try {
    const settings = readSettings();
    settings[guildId] = settings[guildId] || {};

    settings[guildId].premiumActive = false;
    settings[guildId].premiumExpiresAt = null;
    settings[guildId].premiumPlanDays = null;

    const tempFile = SETTINGS_FILE + ".tmp";
    fs.writeFileSync(tempFile, JSON.stringify(settings, null, 2));
    fs.renameSync(tempFile, SETTINGS_FILE);

    return res.json({ success: true, message: "Premium deactivated." });
  } catch (error) {
    console.error("Premium deactivation error:", error.message);
    return res.status(500).json({ error: "Could not deactivate Premium." });
  }
});

app.post("/logout", (req, res) => {
  req.session.destroy(() => res.redirect("/"));
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`HR GOD Dashboard running on http://localhost:${PORT}`);
});
