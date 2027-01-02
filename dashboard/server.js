const express = require("express");
const session = require("express-session");
const { Pool } = require("pg");
const PgSession = require("connect-pg-simple")(session);
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { getGuildSettings, getAllGuildSettings, updateGuildSettingsAtomic, updateGuildUserData, getGuildAnalytics } = require("../storage");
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

const pgPool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: true } });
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

async function hasActivePremium(guildId) {
  const config = await getGuildSettings(guildId) || {};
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

async function discordRequest(url, options = {}) {
  if (!BOT_TOKEN) {
    return new Response(
      JSON.stringify({ message: "Bot token is not configured.", code: "BOT_TOKEN_MISSING" }),
      { status: 503, headers: { "Content-Type": "application/json" } }
    );
  }

  try {
    const requestHeaders = { Authorization: "Bot " + BOT_TOKEN };
    if (options.body !== undefined) {
      requestHeaders["Content-Type"] = "application/json";
    }

    const response = await fetch("https://discord.com/api/v10" + url, {
      method: options.method || "GET",
      headers: requestHeaders,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      signal: AbortSignal.timeout(15000)
    });

    if (!response.ok) {
      let details = {};
      try {
        details = await response.clone().json();
      } catch {}

      const code = Number(details.code || 0);

      // Expected in a public bot: the bot may not have access to every guild.
      if (![10004, 50001, 50013].includes(code)) {
        console.warn(
          "[DISCORD API]",
          response.status,
          url,
          details.message || "Request failed",
          code || ""
        );
      }
    }

    return response;
  } catch (error) {
    console.warn("[DISCORD API NETWORK]", url, error.message);

    return new Response(
      JSON.stringify({
        message: "Discord API temporarily unavailable. Please try again.",
        code: "DISCORD_API_UNAVAILABLE"
      }),
      { status: 503, headers: { "Content-Type": "application/json" } }
    );
  }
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

app.use(express.json({ limit: "28mb" }))

app.get("/", (req, res) => res.sendFile(path.join(__dirname, "index.html")));

app.get("/home", (req, res) => {
  res.sendFile(path.join(__dirname, "home.html"));
});

app.get("/member-wallpaper", (req, res) => {
  res.sendFile(path.join(__dirname, "member-wallpaper.html"));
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

    req.session.memberGuilds = guilds.map(guild => ({
      id: guild.id,
      name: guild.name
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


// HR NEXORA - Per-server Premium Bot Profile
const BOT_PROFILE_DIR = path.join(UPLOAD_DIR, "bot-profile");
fs.mkdirSync(BOT_PROFILE_DIR, { recursive: true });

function botProfileImageData(filename) {
  if (!filename || !/^[a-f0-9]{32}\.(png|jpg|gif)$/.test(filename)) {
    return null;
  }

  const fullPath = path.resolve(BOT_PROFILE_DIR, filename);
  if (!fullPath.startsWith(path.resolve(BOT_PROFILE_DIR) + path.sep)) {
    return null;
  }

  if (!fs.existsSync(fullPath)) return null;

  const ext = path.extname(filename).slice(1);
  const mime = ext === "jpg" ? "jpeg" : ext;
  const data = fs.readFileSync(fullPath).toString("base64");
  return `data:image/${mime};base64,${data}`;
}

app.get("/api/bot-profile/server", async (req, res) => {
  try {
    const guildId = String(req.query.guildId || "");

    if (!allowedGuild(req, guildId)) {
      return res.status(403).json({ error: "You cannot manage this server." });
    }

    const config = await getGuildSettings(guildId) || {};
    const profile = config.botProfile || {};

    const validFile = filename =>
      filename && /^[a-f0-9]{32}\.(png|jpg|gif)$/.test(filename)
        ? "/uploads/bot-profile/" + filename
        : null;

    res.json({
      active: await hasActivePremium(guildId),
      profile: {
        nick: String(profile.nick || ""),
        bio: String(profile.bio || ""),
        avatarUrl: validFile(profile.avatarFile),
        bannerUrl: validFile(profile.bannerFile)
      }
    });
  } catch (error) {
    console.error("[BOT PROFILE] Load:", error.message);
    res.status(500).json({ error: "Could not load server bot profile." });
  }
});

app.post("/api/bot-profile/server", async (req, res) => {
  try {
    const guildId = String(req.body.guildId || "");

    if (!allowedGuild(req, guildId)) {
      return res.status(403).json({ error: "You cannot manage this server." });
    }

    if (!(await hasActivePremium(guildId))) {
      return res.status(403).json({
        error: "Active Premium is required to edit the Bot Profile."
      });
    }

    const nick = String(req.body.nick ?? "").trim();
    const bio = String(req.body.bio ?? "").trim();

    if (nick.length > 32) {
      return res.status(400).json({ error: "Nickname cannot exceed 32 characters." });
    }

    if (bio.length > 180) {
      return res.status(400).json({ error: "Bio cannot exceed 180 characters." });
    }

    const config = await getGuildSettings(guildId) || {};
    const previous = config.botProfile || {};
    const profile = {
      ...previous,
      nick,
      bio,
      updatedAt: new Date().toISOString()
    };

    const discordBody = { nick: nick || null, bio };

    async function saveProfileImage(input, field) {
      if (input === undefined || input === null || input === "") return;

      const match = String(input).match(
        /^data:image\/(png|jpeg|gif);base64,([A-Za-z0-9+/=]+)$/
      );

      if (!match) {
        throw new Error("Use a PNG, JPG or GIF image for " + field + ".");
      }

      const buffer = Buffer.from(match[2], "base64");
      if (!buffer.length || buffer.length > 10 * 1024 * 1024) {
        throw new Error("Each profile image must be 10 MB or smaller.");
      }

      const extension = match[1] === "jpeg" ? "jpg" : match[1];
      const filename = crypto.randomBytes(16).toString("hex") + "." + extension;
      fs.writeFileSync(path.join(BOT_PROFILE_DIR, filename), buffer);

      profile[field + "File"] = filename;
      discordBody[field] = String(input);
    }

    await saveProfileImage(req.body.avatar, "avatar");
    await saveProfileImage(req.body.banner, "banner");

    await updateGuildSettingsAtomic(guildId, current => {
      current.botProfile = profile;
      return current;
    });

    const response = await discordRequest(
      `/guilds/${guildId}/members/@me`,
      { method: "PATCH", body: discordBody }
    );

    if (!response.ok) {
      let details = {};
      try { details = await response.json(); } catch {}

      console.error("[BOT PROFILE] Discord apply failed:", response.status, details);

      return res.status(502).json({
        saved: true,
        applied: false,
        error: details.message || "Profile saved, but Discord could not apply it."
      });
    }

    res.json({
      success: true,
      saved: true,
      applied: true,
      message: "Server Bot Profile saved and applied."
    });
  } catch (error) {
    console.error("[BOT PROFILE] Save:", error.message);
    res.status(400).json({ error: error.message || "Could not save Bot Profile." });
  }
});


app.post("/api/bot-profile/server/reset", async (req, res) => {
  try {
    const guildId = String(req.body.guildId || "");

    if (!allowedGuild(req, guildId)) {
      return res.status(403).json({ error: "You cannot manage this server." });
    }

    const response = await discordRequest(
      `/guilds/${guildId}/members/@me`,
      {
        method: "PATCH",
        body: { nick: null, avatar: null, banner: null, bio: null }
      }
    );

    if (!response.ok) {
      let details = {};
      try { details = await response.json(); } catch {}
      console.error("[BOT PROFILE] Reset failed:", response.status, details);
      return res.status(502).json({
        error: details.message || "Discord could not reset the server profile."
      });
    }

    await updateGuildSettingsAtomic(guildId, current => {
      delete current.botProfile;
      return current;
    });

    res.json({
      success: true,
      message: "Original server Bot Profile restored successfully."
    });
  } catch (error) {
    console.error("[BOT PROFILE] Reset:", error.message);
    res.status(500).json({ error: error.message || "Could not reset profile." });
  }
});

app.get("/api/me", (req, res) => {
  res.json({ user: req.session.user || null });
});

app.get("/api/member-guilds", (req, res) => {
  if (!req.session.user) {
    return res.status(401).json({ error: "Login required" });
  }
  res.json({ guilds: req.session.memberGuilds || [] });
});

app.get("/api/guilds", (req, res) => {
  if (!req.session.user) {
    return res.status(401).json({ error: "Login required" });
  }
  res.json({ guilds: req.session.guilds || [] });
});




app.get("/api/advanced-analytics", async (req, res) => {
  try {
    const guildId = String(req.query.guildId || "");
    if (!req.session.user || !allowedGuild(req, guildId)) {
      return res.status(403).json({ error: "Access denied" });
    }

    if (!(await hasActivePremium(guildId))) {
      return res.status(403).json({ error: "Active Premium is required for Advanced Server Analytics." });
    }

    const days = Math.min(90, Math.max(1, Number.parseInt(req.query.days, 10) || 30));
    const rows = await getGuildAnalytics(guildId, days);

    const totals = rows.reduce((acc, row) => {
      acc.messages += row.messages;
      acc.joins += row.joins;
      acc.leaves += row.leaves;
      if (row.memberCount !== null) acc.latestMemberCount = row.memberCount;
      return acc;
    }, { messages: 0, joins: 0, leaves: 0, latestMemberCount: null });

    res.json({ guildId, days, totals, rows });
  } catch (error) {
    console.error("Advanced Analytics load:", error.message);
    res.status(500).json({ error: "Could not load Advanced Analytics." });
  }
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
        ...(settings.serverStats || {}),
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

    const config = await getGuildSettings(guildId) || {};
    res.json({
      channels,
      modlogs: config.modlogs || "",
      reportsChannelId: config.reportsChannelId || "",
      moderationLogEvents: Object.fromEntries(["ban","kick","mute","timeout","removeTimeout","unmute","warn","unban","softban","tempban","hardmute","clearwarns","raid","other"].map(name => [name, config.moderationLogEvents?.[name] !== false])),
      moderationPreferences: {
        timeoutDm: config.moderationPreferences?.timeoutDm !== false,
        timeoutDefaultMinutes: Number(config.moderationPreferences?.timeoutDefaultMinutes) || 60,
        muteDm: config.moderationPreferences?.muteDm !== false,
        muteDefaultMinutes: Number(config.moderationPreferences?.muteDefaultMinutes) || 60,
        kickDm: config.moderationPreferences?.kickDm !== false,
        banDm: config.moderationPreferences?.banDm !== false,
        banPurgeDays: Number.isInteger(config.moderationPreferences?.banPurgeDays) ? config.moderationPreferences.banPurgeDays : 2,
        warnDm: config.moderationPreferences?.warnDm !== false,
        hardmuteDm: config.moderationPreferences?.hardmuteDm !== false,
        hardmuteDefaultMinutes: Number(config.moderationPreferences?.hardmuteDefaultMinutes) || 0,
        tempbanDm: config.moderationPreferences?.tempbanDm !== false,
        tempbanDefaultHours: Number.isInteger(config.moderationPreferences?.tempbanDefaultHours) ? config.moderationPreferences.tempbanDefaultHours : 0,
        tempbanDefaultMinutes: Number.isInteger(config.moderationPreferences?.tempbanDefaultMinutes) ? config.moderationPreferences.tempbanDefaultMinutes : 0,
        tempbanPurgeDays: Number.isInteger(config.moderationPreferences?.tempbanPurgeDays) ? config.moderationPreferences.tempbanPurgeDays : 2
      },
      automodEnabled: config.automodEnabled !== false,
      spamLimit: Number(config.spamLimit) || 6,
      moderationCommands: Object.fromEntries(
        ["warn", "warnings", "clearwarns", "mute", "unmute", "kick", "ban", "unban", "softban", "tempban", "hardmute"]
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

    const { modlogs, reportsChannelId, moderationLogEvents, moderationPreferences, automodEnabled, spamLimit, moderationCommands } = req.body;
    const commandNames = ["warn","warnings","clearwarns","mute","unmute","kick","ban","unban","softban","tempban","hardmute"];
    if (!moderationCommands || typeof moderationCommands !== "object" ||
        commandNames.some(name => typeof moderationCommands[name] !== "boolean")) {
      return res.status(400).json({ error: "Invalid moderation command settings." });
    }


    const preferenceDefaults = {
      timeoutDm: true, timeoutDefaultMinutes: 60,
      muteDm: true, muteDefaultMinutes: 60,
      kickDm: true, banDm: true, banPurgeDays: 2,
      warnDm: true, hardmuteDm: true, hardmuteDefaultMinutes: 0,
      tempbanDm: true, tempbanDefaultHours: 0, tempbanDefaultMinutes: 0, tempbanPurgeDays: 2
    };
    const savedPrefs = (await getGuildSettings(guildId) || {}).moderationPreferences || {};
    const prefs = { ...preferenceDefaults, ...savedPrefs, ...(moderationPreferences || {}) };
    const boolPrefs = ["timeoutDm","muteDm","kickDm","banDm","warnDm","hardmuteDm","tempbanDm"];
    const numberPrefs = ["timeoutDefaultMinutes","muteDefaultMinutes","hardmuteDefaultMinutes"];
    if (boolPrefs.some(k => typeof prefs[k] !== "boolean") ||
        numberPrefs.some(k => !Number.isInteger(Number(prefs[k])) || Number(prefs[k]) < 0 || Number(prefs[k]) > 40320) ||
        !Number.isInteger(Number(prefs.banPurgeDays)) || Number(prefs.banPurgeDays) < 0 || Number(prefs.banPurgeDays) > 7 ||
        !Number.isInteger(Number(prefs.tempbanPurgeDays)) || Number(prefs.tempbanPurgeDays) < 0 || Number(prefs.tempbanPurgeDays) > 7 ||
        !Number.isInteger(Number(prefs.tempbanDefaultHours)) || Number(prefs.tempbanDefaultHours) < 0 || Number(prefs.tempbanDefaultHours) > 8760 ||
        !Number.isInteger(Number(prefs.tempbanDefaultMinutes)) || Number(prefs.tempbanDefaultMinutes) < 0 || Number(prefs.tempbanDefaultMinutes) > 59) {
      return res.status(400).json({ error: "Invalid moderation preferences." });
    }

    const logEventNames = ["ban","kick","mute","timeout","removeTimeout","unmute","warn","unban","softban","tempban","hardmute","clearwarns","raid","other"];


    if (!moderationLogEvents || typeof moderationLogEvents !== "object" || logEventNames.some(name => typeof moderationLogEvents[name] !== "boolean")) {


      return res.status(400).json({ error: "Invalid moderation log event settings." });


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
    const reportsId = String(reportsChannelId || "");

    if (channelId && !channels.some(c => c.id === channelId && (c.type === 0 || c.type === 5))) {
      return res.status(400).json({ error: "Choose a valid moderation log channel." });
    }
    if (reportsId && !channels.some(c => c.id === reportsId && (c.type === 0 || c.type === 5))) {
      return res.status(400).json({ error: "Choose a valid reports channel." });
    }

    const leaveBannerUrl = String(req.body.leaveBannerUrl || "").trim();
    if (leaveBannerUrl && (
      leaveBannerUrl.length > 1000 ||
      !leaveBannerUrl.startsWith("https://")
    )) {
      return res.status(400).json({ error: "Leave banner URL must start with https://." });
    }

    await updateGuildSettingsAtomic(guildId, settings => {
      settings.modlogs = channelId;
      settings.reportsChannelId = reportsId;
      settings.moderationLogEvents = moderationLogEvents;
      settings.moderationPreferences = prefs;
      settings.automodEnabled = automodEnabled;
      settings.spamLimit = limit;
      settings.moderationCommands = moderationCommands;
      settings.autoMod = settings.autoMod || {};
      settings.autoMod.enabled = automodEnabled;
      return settings;
    });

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

    const [channelResponse, rolesResponse] = await Promise.all([
      discordRequest(`/guilds/${guildId}/channels`),
      discordRequest(`/guilds/${guildId}/roles`)
    ]);
    if (!channelResponse.ok) {
      return res.status(400).json({ error: "Could not load server channels." });
    }

    const channels = (await channelResponse.json())
      .filter(c => c.type === 0 || c.type === 5)
      .map(c => ({ id: c.id, name: c.name }));

    const rolesData = rolesResponse.ok ? await rolesResponse.json() : [];
    const roles = Array.isArray(rolesData)
      ? rolesData.filter(r => r.id !== guildId).map(r => ({ id: r.id, name: r.name }))
      : [];

    const config = await getGuildSettings(guildId) || {};
    const saved = config.autoMod || {};

    res.json({
      enabled: typeof saved.enabled === "boolean"
        ? saved.enabled : config.automodEnabled !== false,
      inviteSpamEnabled: saved.inviteSpamEnabled === true,
      mediaOnlyEnabled: saved.mediaOnlyEnabled === true,
      mediaOnlyChannelIds: saved.mediaOnlyChannelIds || [],
      deleteDangerousFilesEnabled: saved.deleteDangerousFilesEnabled === true,
      inviteNoRoleEnabled: saved.inviteNoRoleEnabled === true,
      allowedInviteCodes: saved.allowedInviteCodes || [],
      blockedInviteCodes: saved.blockedInviteCodes || [],
      mentionWindowSeconds: Math.min(60, Math.max(5, Number(saved.mentionWindowSeconds) || 10)),
      mentionWindowLimit: Math.min(30, Math.max(2, Number(saved.mentionWindowLimit) || 8)),
      attachmentWindowSeconds: Math.min(60, Math.max(5, Number(saved.attachmentWindowSeconds) || 10)),
      attachmentWindowLimit: Math.min(20, Math.max(1, Number(saved.attachmentWindowLimit) || 5)),
      blockUntrustedLinksEnabled: saved.blockUntrustedLinksEnabled === true,
      trustedDomains: Array.isArray(saved.trustedDomains) ? saved.trustedDomains : [],
      linkSpamEnabled: saved.linkSpamEnabled === true,
      mentionSpamEnabled: saved.mentionSpamEnabled === true,
      attachmentSpamEnabled: saved.attachmentSpamEnabled === true,
      capsProtectionEnabled: saved.capsProtectionEnabled === true,
      honeypotEnabled: saved.honeypotEnabled === true,
      warnSystemEnabled: saved.warnSystemEnabled === true,
      punishments: saved.punishments || {},
      slowmodeEnabled: saved.slowmodeEnabled === true,
      spamLimit: Math.min(20, Math.max(3, Number(saved.spamLimit) || Number(config.spamLimit) || 6)),
      maxMentions: Math.min(10, Math.max(2, Number(saved.maxMentions) || 5)),
      maxAttachments: Math.min(10, Math.max(1, Number(saved.maxAttachments) || 3)),
      maxCapsPercent: Math.min(100, Math.max(50, Number(saved.maxCapsPercent) || 75)),
      minCapsLength: Math.min(50, Math.max(5, Number(saved.minCapsLength) || 12)),
      slowmodeSeconds: Math.min(300, Math.max(5, Number(saved.slowmodeSeconds) || 5)),
      warningThreshold: Math.min(10, Math.max(2, Number(saved.warningThreshold) || 3)),
      honeypotChannelId: saved.honeypotChannelId || "",
      slowmodeChannelId: saved.slowmodeChannelId || "",
      logChannelId: saved.logChannelId || "",
      ignoredChannelIds: saved.ignoredChannelIds || [],
      ignoredRoleIds: saved.ignoredRoleIds || [],
      allowedRoleIds: saved.allowedRoleIds || [],
      roles,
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
      "inviteSpamEnabled", "mediaOnlyEnabled", "deleteDangerousFilesEnabled",
      "inviteNoRoleEnabled", "linkSpamEnabled", "blockUntrustedLinksEnabled",
      "mentionSpamEnabled", "attachmentSpamEnabled", "capsProtectionEnabled",
      "honeypotEnabled", "warnSystemEnabled", "slowmodeEnabled"
    ];

    for (const field of booleanFields) {
      if (body[field] !== undefined && typeof body[field] !== "boolean") {
        return res.status(400).json({ error: `Invalid ${field} setting.` });
      }
    }

    const previousConfig = await getGuildSettings(guildId) || {};
    const previous = previousConfig.autoMod || {};

    const numberFields = {
      spamLimit: [3, 20, 6],
      maxMentions: [2, 10, 5],
      maxAttachments: [1, 10, 3],
      maxCapsPercent: [50, 100, 75],
      minCapsLength: [5, 50, 12],
      slowmodeSeconds: [5, 300, 5],
      warningThreshold: [2, 10, 3],
      mentionWindowSeconds: [5, 60, 10],
      mentionWindowLimit: [2, 30, 8],
      attachmentWindowSeconds: [5, 60, 10],
      attachmentWindowLimit: [1, 20, 5]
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

    const [channelResponse, roleResponse] = await Promise.all([
      discordRequest(`/guilds/${guildId}/channels`),
      discordRequest(`/guilds/${guildId}/roles`)
    ]);

    if (!channelResponse.ok || !roleResponse.ok) {
      return res.status(400).json({
        error: "Could not verify this server's channels and roles."
      });
    }

    const channels = (await channelResponse.json())
      .filter(c => c.type === 0 || c.type === 5);
    const rolesData = await roleResponse.json();
    const roles = Array.isArray(rolesData)
      ? rolesData.filter(r => r.id !== guildId)
      : [];

    const channelIds = new Set(channels.map(c => c.id));
    const roleIds = new Set(roles.map(r => r.id));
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

    const logChannelId = body.logChannelId !== undefined
      ? body.logChannelId
      : (previous.logChannelId || "");

    if (
      typeof logChannelId !== "string" ||
      (logChannelId && (!/^\d{17,20}$/.test(logChannelId) || !channelIds.has(logChannelId)))
    ) {
      return res.status(400).json({ error: "Please select a valid AutoMod log channel." });
    }

    const selectedIds = {};

    for (const field of ["ignoredChannelIds", "ignoredRoleIds", "allowedRoleIds", "mediaOnlyChannelIds"]) {
      const source = body[field] !== undefined
        ? body[field]
        : (previous[field] || []);

      if (
        !Array.isArray(source) ||
        source.length > 100 ||
        source.some(id => typeof id !== "string" || !/^\d{17,20}$/.test(id))
      ) {
        return res.status(400).json({ error: `Invalid ${field}.` });
      }

      const validIds = field.endsWith("ChannelIds") ? channelIds : roleIds;

      if (source.some(id => !validIds.has(id))) {
        return res.status(400).json({
          error: `One or more ${field} do not belong to this server.`
        });
      }

      selectedIds[field] = [...new Set(source)];
    }

    const parseInviteCodes = (field) => {
      const raw = body[field] !== undefined
        ? body[field]
        : (Array.isArray(previous[field]) ? previous[field].join("\n") : "");
      if (typeof raw !== "string" || raw.length > 2000) {
        throw new Error(`${field} must be text under 2000 characters.`);
      }
      const codes = [...new Set(raw.split(/[\s,]+/).map(x => x.trim()).filter(Boolean))];
      if (codes.length > 100 || codes.some(x => !/^[A-Za-z0-9-]{2,32}$/.test(x))) {
        throw new Error(`Invalid invite code in ${field}.`);
      }
      return codes;
    };

    let allowedInviteCodes, blockedInviteCodes;
    try {
      allowedInviteCodes = parseInviteCodes("allowedInviteCodes");
      blockedInviteCodes = parseInviteCodes("blockedInviteCodes");
    } catch (error) {
      return res.status(400).json({ error: error.message });
    }

    if (body.mediaOnlyEnabled === true && selectedIds.mediaOnlyChannelIds.length === 0) {
      return res.status(400).json({ error: "Select at least one Media-only channel." });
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

    const punishmentRules = [
      "inviteSpam", "mediaOnly", "dangerousFiles", "linkSpam",
      "mentionSpam", "attachmentSpam", "caps", "honeypot",
      "slowmode", "badWords", "spam"
    ];
    const allowedPunishments = ["off", "delete", "warn", "mute"];
    const previousPunishments = previous.punishments || {};
    const punishmentValues = {};

    for (const rule of punishmentRules) {
      const value = body.punishments?.[rule] !== undefined
        ? body.punishments[rule]
        : (previousPunishments[rule] || "delete");

      if (!allowedPunishments.includes(value)) {
        return res.status(400).json({
          error: `Invalid punishment for ${rule}.`
        });
      }
      punishmentValues[rule] = value;
    }

    await updateGuildSettingsAtomic(guildId, current => {
      const old = current.autoMod || {};
      const saved = {
        ...old,
        enabled: body.enabled,
        ...values,
        ...channelValues,
        mediaOnlyChannelIds: selectedIds.mediaOnlyChannelIds,
        allowedInviteCodes,
        blockedInviteCodes,
        trustedDomains,
        punishments: punishmentValues,
        logChannelId,
        ignoredChannelIds: selectedIds.ignoredChannelIds,
        ignoredRoleIds: selectedIds.ignoredRoleIds,
        allowedRoleIds: selectedIds.allowedRoleIds,
        updatedAt: Date.now()
      };

      for (const field of booleanFields) {
        saved[field] = body[field] !== undefined
          ? body[field]
          : old[field] === true;
      }

      current.autoMod = saved;
      current.automodEnabled = body.enabled;
      current.spamLimit = values.spamLimit;
      return current;
    });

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

    if (!(await hasActivePremium(guildId))) {
      return res.status(403).json({ error: "Active Premium is required." });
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

    const config = await getGuildSettings(guildId) || {};
    const saved = config.premiumModeration || {};

    res.json({
      premiumActive: await hasActivePremium(guildId),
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
        antiRaid: saved.antiRaid === true,
        raidJoinThreshold: Number.isInteger(Number(saved.raidJoinThreshold))
          ? Math.min(30, Math.max(5, Number(saved.raidJoinThreshold))) : 8,
        raidWindowSeconds: Number.isInteger(Number(saved.raidWindowSeconds))
          ? Math.min(60, Math.max(5, Number(saved.raidWindowSeconds))) : 10,
        antiNuke: saved.antiNuke === true,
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

    if (!(await hasActivePremium(guildId))) {
      return res.status(403).json({ error: "Active Premium is required to save these settings." });
    }

    const b = req.body.settings;
    if (!b || typeof b !== "object" || Array.isArray(b)) {
      return res.status(400).json({ error: "Invalid Premium Moderation settings." });
    }

    const booleanFields = [
      "enabled", "antiSpam", "antiInvite", "antiLinks",
      "capsProtection", "mentionProtection", "antiRaid", "antiNuke"
    ];
    if (booleanFields.some(key => typeof b[key] !== "boolean")) {
      return res.status(400).json({ error: "Invalid protection toggle settings." });
    }

    const spamLimit = Number(b.spamLimit);
    const maxCapsPercent = Number(b.maxCapsPercent);
    const maxMentions = Number(b.maxMentions);
    const raidJoinThreshold = Number(b.raidJoinThreshold);
    const raidWindowSeconds = Number(b.raidWindowSeconds);

    if (!Number.isInteger(raidJoinThreshold) || raidJoinThreshold < 5 || raidJoinThreshold > 30 ||
        !Number.isInteger(raidWindowSeconds) || raidWindowSeconds < 5 || raidWindowSeconds > 60) {
      return res.status(400).json({ error: "Anti-Raid limits are outside the allowed range." });
    }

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

    await updateGuildSettingsAtomic(guildId, current => {
      current.premiumModeration = {
        enabled: b.enabled,
        antiSpam: b.antiSpam,
        spamLimit,
        antiInvite: b.antiInvite,
        antiLinks: b.antiLinks,
        capsProtection: b.capsProtection,
        maxCapsPercent,
        mentionProtection: b.mentionProtection,
        maxMentions,
        antiRaid: b.antiRaid,
        raidJoinThreshold,
        raidWindowSeconds,
        antiNuke: b.antiNuke,
        logChannelId,
        exemptRoleIds: [...new Set(exemptRoleIds)],
        exemptChannelIds: [...new Set(exemptChannelIds)],
        updatedAt: Date.now()
      };
      return current;
    });

    res.json({ success: true, message: "Premium Moderation settings saved successfully." });
  } catch (error) {
    console.error("Premium Moderation save error:", error.message);
    res.status(500).json({ error: "Could not save Premium Moderation settings." });
  }
});



app.get("/api/bad-words", async (req, res) => {
  try {
    const guildId = String(req.query.guildId || "");
    if (!allowedGuild(req, guildId)) return res.status(403).json({ error: "Access denied" });

    const [channelResponse, roleResponse] = await Promise.all([
      discordRequest(`/guilds/${guildId}/channels`),
      discordRequest(`/guilds/${guildId}/roles`)
    ]);

    if (!channelResponse.ok || !roleResponse.ok) {
      return res.status(400).json({ error: "Could not load server channels and roles." });
    }

    const [rawChannels, rawRoles] = await Promise.all([
      channelResponse.json(), roleResponse.json()
    ]);

    const config = await getGuildSettings(guildId) || {};
    const saved = config.badWords || {};

    const channels = (Array.isArray(rawChannels) ? rawChannels : [])
      .filter(c => c.type === 0 || c.type === 5);

    const roles = (Array.isArray(rawRoles) ? rawRoles : [])
      .filter(r => r.id !== guildId);

    res.json({
      enabled: saved.enabled === true,
      words: Array.isArray(saved.words) ? saved.words : [],
      caseInsensitive: saved.caseInsensitive !== false,
      ignorePunctuation: saved.ignorePunctuation === true,
      strikeSystemEnabled: saved.strikeSystemEnabled !== false,
      strikeThreshold: Math.min(20, Math.max(2, Number(saved.strikeThreshold) || 5)),
      actions: (() => {
        if (saved.actions && typeof saved.actions === "object") {
          return {
            delete: saved.actions.delete === true,
            warn: saved.actions.warn === true,
            timeout: saved.actions.timeout === true,
            ban: saved.actions.ban === true
          };
        }
        const old = saved.punishment || "delete";
        return {
          delete: old === "delete" || old === "mute",
          warn: old === "warn" || old === "mute",
          timeout: old === "mute",
          ban: false
        };
      })(),
      ignoreChannelIds: Array.isArray(saved.ignoreChannelIds) ? saved.ignoreChannelIds : [],
      ignoreRoleIds: Array.isArray(saved.ignoreRoleIds) ? saved.ignoreRoleIds : [],
      dramaChannelId: saved.dramaChannelId || "",
      premiumActive: await hasActivePremium(guildId),
      channels: channels.map(c => ({ id: c.id, name: c.name })),
      roles: roles.map(r => ({ id: r.id, name: r.name }))
    });
  } catch (error) {
    console.error("Bad Words load error:", error.message);
    res.status(500).json({ error: "Could not load Bad Words settings." });
  }
});

app.post("/api/bad-words", async (req, res) => {
  try {
    const guildId = String(req.body.guildId || "");
    if (!allowedGuild(req, guildId)) return res.status(403).json({ error: "Access denied" });

    const body = req.body;
    if (typeof body.enabled !== "boolean" || !Array.isArray(body.words)) {
      return res.status(400).json({ error: "Invalid Bad Words settings." });
    }

    if (body.words.length > 200) {
      return res.status(400).json({ error: "Maximum 200 blocked words allowed." });
    }

    const cleaned = [];
    for (const item of body.words) {
      if (typeof item !== "string") {
        return res.status(400).json({ error: "Each blocked word must be text." });
      }

      const word = item.normalize("NFKC").trim();
      if (!word) continue;
      if (word.length > 60 || /[\u0000-\u001F\u007F]/.test(word)) {
        return res.status(400).json({ error: "Each word must be 1–60 characters." });
      }

      if (!cleaned.some(x => x.toLocaleLowerCase() === word.toLocaleLowerCase())) {
        cleaned.push(word);
      }
    }

    let actions;
    if (body.actions !== undefined) {
      const a = body.actions;
      if (!a || typeof a !== "object" ||
          ["delete", "warn", "timeout", "ban"].some(k => typeof a[k] !== "boolean")) {
        return res.status(400).json({ error: "Invalid Bad Words actions." });
      }
      actions = {
        delete: a.delete,
        warn: a.warn,
        timeout: a.timeout,
        ban: a.ban
      };
    } else {
      const old = body.punishment || "delete";
      if (!["off", "delete", "warn", "mute"].includes(old)) {
        return res.status(400).json({ error: "Invalid Bad Words punishment." });
      }
      actions = {
        delete: old === "delete" || old === "mute",
        warn: old === "warn" || old === "mute",
        timeout: old === "mute",
        ban: false
      };
    }

    const [channelResponse, roleResponse] = await Promise.all([
      discordRequest(`/guilds/${guildId}/channels`),
      discordRequest(`/guilds/${guildId}/roles`)
    ]);

    if (!channelResponse.ok || !roleResponse.ok) {
      return res.status(400).json({ error: "Could not verify server channels and roles." });
    }

    const [rawChannels, rawRoles] = await Promise.all([
      channelResponse.json(), roleResponse.json()
    ]);

    const validChannels = new Set(
      (Array.isArray(rawChannels) ? rawChannels : [])
        .filter(c => c.type === 0 || c.type === 5).map(c => c.id)
    );

    const validRoles = new Set(
      (Array.isArray(rawRoles) ? rawRoles : [])
        .filter(r => r.id !== guildId).map(r => r.id)
    );

    const validateIds = (field, validSet) => {
      const ids = body[field] === undefined ? [] : body[field];

      if (!Array.isArray(ids) || ids.length > 100 ||
          ids.some(id => typeof id !== "string" || !/^\d{17,20}$/.test(id))) {
        throw new Error(`Invalid ${field}.`);
      }

      if (ids.some(id => !validSet.has(id))) {
        throw new Error(`One or more ${field} do not belong to this server.`);
      }

      return [...new Set(ids)];
    };

    let ignoreChannelIds, ignoreRoleIds;
    try {
      ignoreChannelIds = validateIds("ignoreChannelIds", validChannels);
      ignoreRoleIds = validateIds("ignoreRoleIds", validRoles);
    } catch (error) {
      return res.status(400).json({ error: error.message });
    }

    const strikeSystemEnabled = body.strikeSystemEnabled !== false;
    const strikeThreshold = Number(body.strikeThreshold ?? 5);

    if (!Number.isInteger(strikeThreshold) || strikeThreshold < 2 || strikeThreshold > 20) {
      return res.status(400).json({ error: "Strike threshold must be between 2 and 20." });
    }

    const dramaChannelId = String(body.dramaChannelId || "");
    if (dramaChannelId && !validChannels.has(dramaChannelId)) {
      return res.status(400).json({ error: "Invalid Drama Channel." });
    }

    if (dramaChannelId && !(await hasActivePremium(guildId))) {
      return res.status(403).json({ error: "Drama Channel requires active Premium." });
    }

    await updateGuildSettingsAtomic(guildId, current => {
      current.badWords = {
        ...(current.badWords || {}),
        enabled: body.enabled,
        words: cleaned,
        caseInsensitive: body.caseInsensitive !== false,
        ignorePunctuation: body.ignorePunctuation === true,
        strikeSystemEnabled,
        strikeThreshold,
        actions,
        ignoreChannelIds,
        ignoreRoleIds,
        dramaChannelId,
        updatedAt: Date.now()
      };
      return current;
    });

    res.json({ success: true, message: "Bad Words settings saved.", words: cleaned });
  } catch (error) {
    console.error("Bad Words save error:", error.message);
    res.status(500).json({ error: "Could not save Bad Words settings." });
  }
});

app.get("/api/welcome", async (req, res) => {
  console.log("[WELCOME ROUTE HIT]", {
    guildId: String(req.query.guildId || ""),
    authenticated: Boolean(req.session?.user)
  });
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
    console.log("[WELCOME GET DEBUG]", {
      guildId,
      wallpaperRaw: config.welcomeWallpaperEnabled,
      wallpaperIsTrue: config.welcomeWallpaperEnabled === true,
      premiumActive: await hasActivePremium(guildId)
    });
    res.json({
      channels,
      welcome: config.welcome || "",
      leave: config.leave || "",
      welcomeMessage: config.welcomeMessage || '╔══════════════════════════════════╗\n✨ WELCOME TO {server} ✨\n╚══════════════════════════════════╝\n\n🎉 Welcome {user} 🎉\n\n🤝 Invited By: {inviterMention}\n\n📨 Members Invited: {invites}\n\n👥 Total Members: {memberCount}\n\n🎁 Trade Fair | 🤝 Stay Trusted\n\n💙 WELCOME TO HR NEXORA! 👑🔥\n\n✦・𝐇𝐑 𝐆𝐎𝐃 𝐁𝐎𝐓',
      leaveMessage: config.leaveMessage || '👋 Goodbye {username}!\n\n🏠 Left Server: {server}\n\n👥 Members Now: {memberCount}\n\n💙 THANK YOU FOR BEING PART OF HR NEXORA! 👑🔥\n\n✦・𝐇𝐑 𝐆𝐎𝐃 𝐁𝐎𝐓',
      welcomeEmoji: config.welcomeEmoji || "👋",
      leaveEmoji: config.leaveEmoji || "👋",
      leaveBannerUrl: config.leaveBannerUrl || "",
      leaveBannerFile: config.leaveBannerFile || "",
      premiumActive: await hasActivePremium(guildId),
      welcomeBanner: config.welcomeBanner || "",
      welcomeWallpaperEnabled: config.welcomeWallpaperEnabled === true,
      inviteTrackerEnabled: config.inviteTrackerEnabled === true,
      trackTotalInvites: config.trackTotalInvites !== false,
      trackActiveInvites: config.trackActiveInvites !== false,
      showInviterName: config.showInviterName !== false,
      bannerColor: config.bannerColor || "#171722",
      bannerTextColor: config.bannerTextColor || "#ffffff",
      dmWelcome: config.dmWelcome || {}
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

    if (type === "ban" && !(await hasActivePremium(guildId))) {
      return res.status(403).json({ error: "Active Premium is required for ban banners." });
    }

    if (!["leave", "ban"].includes(type)) {
      return res.status(400).json({ error: "Invalid banner type." });
    }

    const data = String(req.body.image || "");
    const match = data.match(/^data:image\/(png|jpeg|webp|gif);base64,([A-Za-z0-9+/=]+)$/);

    if (!match) {
      return res.status(400).json({ error: "Choose a PNG, JPG, WEBP or GIF image." });
    }

    const imageBuffer = Buffer.from(match[2], "base64");
    if (!imageBuffer.length || imageBuffer.length > 8 * 1024 * 1024) {
      return res.status(400).json({ error: "Image must be under 8 MB." });
    }

    const extension = match[1] === "jpeg" ? "jpg" : match[1];
    const filename = crypto.randomBytes(16).toString("hex") + "." + extension;
    fs.writeFileSync(path.join(UPLOAD_DIR, filename), imageBuffer);

    await updateGuildSettingsAtomic(guildId, current => {
      if (type === "leave") {
        current.leaveBannerFile = filename;
      } else {
        current.logs = current.logs || {};
        current.logs.banAnnouncement = current.logs.banAnnouncement || {};
        current.logs.banAnnouncement.bannerFile = filename;
      }
      return current;
    });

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
    const match = data.match(/^data:image\/(png|jpeg|webp|gif);base64,([A-Za-z0-9+/=]+)$/);

    if (!match) {
      return res.status(400).json({ error: "Choose a PNG, JPG, WEBP or GIF image." });
    }

    const imageBuffer = Buffer.from(match[2], "base64");
    if (!imageBuffer.length || imageBuffer.length > 8 * 1024 * 1024) {
      return res.status(400).json({ error: "Image must be under 8 MB." });
    }

    const extension = match[1] === "jpeg" ? "jpg" : match[1];
    const filename = crypto.randomBytes(16).toString("hex") + "." + extension;
    fs.writeFileSync(path.join(UPLOAD_DIR, filename), imageBuffer);

    const banner = "/uploads/" + filename;

    await updateGuildSettingsAtomic(guildId, current => {
      current.welcomeBanner = banner;
      return current;
    });

    res.json({ success: true, banner });
  } catch (error) {
    console.error("Banner upload error:", error.message);
    res.status(500).json({ error: "Could not upload banner." });
  }
});


app.post("/api/welcome/dm-banner", async (req, res) => {
  try {
    const guildId = String(req.body.guildId || "");
    if (!allowedGuild(req, guildId)) return res.status(403).json({error:"Access denied"});
    const m = String(req.body.image || "").match(/^data:image\/(png|jpeg|webp|gif);base64,([A-Za-z0-9+/=]+)$/);
    if (!m) return res.status(400).json({error:"Invalid image"});
    const buffer = Buffer.from(m[2], "base64");
    if (!buffer.length || buffer.length > 8*1024*1024) return res.status(400).json({error:"Image max 8 MB"});
    const ext = m[1] === "jpeg" ? "jpg" : m[1];
    const filename = require("crypto").randomBytes(16).toString("hex")+"."+ext;
    fs.writeFileSync(path.join(UPLOAD_DIR, filename), buffer);
    await updateGuildSettingsAtomic(guildId, current => {
      current = current || {};
      current.dmWelcome = current.dmWelcome || {};
      current.dmWelcome.banner = filename;
      return current;
    });
    res.json({success:true, filename, preview:"/uploads/"+filename});
  } catch(e) {
    console.error("[DM BANNER]", e);
    res.status(500).json({error:"Upload failed"});
  }
});


app.post("/api/welcome/dm-banner/remove", async (req, res) => {
  try {
    const guildId = String(req.body.guildId || "");
    if (!allowedGuild(req, guildId)) return res.status(403).json({error:"Access denied"});
    await updateGuildSettingsAtomic(guildId, current => {
      current = current || {};
      current.dmWelcome = current.dmWelcome || {};
      current.dmWelcome.banner = "";
      return current;
    });
    res.json({success:true});
  } catch(e) {
    res.status(500).json({error:"Could not remove banner"});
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
    const welcomeEmoji = String(req.body.welcomeEmoji || "").trim().slice(0, 100);
    const leaveEmoji = String(req.body.leaveEmoji || "").trim().slice(0, 100);
    const inviteTrackerEnabled = req.body.inviteTrackerEnabled === true;
    const trackTotalInvites = req.body.trackTotalInvites !== false;
    const trackActiveInvites = req.body.trackActiveInvites !== false;
    const showInviterName = req.body.showInviterName !== false;
    const welcomeWallpaperEnabled = req.body.welcomeWallpaperEnabled === true;
    const leaveBannerUrl = String(req.body.leaveBannerUrl || "").trim();

    const dmInput = req.body.dmWelcome || {};
    const dmWelcome = {
      enabled: dmInput.enabled === true,
      message: String(dmInput.message || "").slice(0, 1500),
      description: String(dmInput.description || "").slice(0, 1000),
      color: /^#[0-9a-fA-F]{6}$/.test(dmInput.color || "") ? dmInput.color : "#5865f2",
      info: {
        owner: dmInput.info?.owner !== false,
        members: dmInput.info?.members !== false,
        created: dmInput.info?.created !== false,
        rules: dmInput.info?.rules !== false,
        general: dmInput.info?.general !== false,
        announcements: dmInput.info?.announcements !== false
      },
      rulesChannel: String(dmInput.rulesChannel || ""),
      generalChannel: String(dmInput.generalChannel || ""),
      announcementsChannel: String(dmInput.announcementsChannel || "")
    };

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

    if (!valid(welcome) || !valid(leave) ||
        !valid(dmWelcome.rulesChannel) || !valid(dmWelcome.generalChannel) ||
!valid(dmWelcome.announcementsChannel)) {
      return res.status(400).json({ error: "Choose valid text channels for this server." });
    }

    if (welcomeWallpaperEnabled && !(await hasActivePremium(guildId))) {
      return res.status(403).json({ error: "Active Premium is required for Welcome Wallpaper." });
    }

    await updateGuildSettingsAtomic(guildId, current => {
      const settings = current || {};
      dmWelcome.banner = String(settings.dmWelcome?.banner || "");
      Object.assign(settings, {
        welcome: welcome || "",
        leave: leave || "",
        welcomeMessage,
        leaveMessage,
        welcomeEmoji,
        leaveEmoji,
        ...(leaveBannerUrl ? { leaveBannerUrl } : {}),
        inviteTrackerEnabled,
        trackTotalInvites,
        trackActiveInvites,
        showInviterName,
        welcomeWallpaperEnabled,
        dmWelcome,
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






app.post("/api/welcome/dm-test", async (req, res) => {
  try {
    const guildId = String(req.body.guildId || "");
    if (!allowedGuild(req, guildId)) {
      return res.status(403).json({ error: "You cannot manage this server." });
    }

    const userId = String(req.session.user.id);
    const dmResponse = await discordRequest("/users/@me/channels", {
      method: "POST",
      body: { recipient_id: userId }
    });

    if (!dmResponse.ok) {
      return res.status(400).json({ error: "Could not open your Discord DM. Check your Discord privacy settings." });
    }

    const dmChannel = await dmResponse.json();
    const config = await getGuildSettings(guildId) || {};
    const saved = config.dmWelcome || {};
    const guildResponse = await discordRequest(`/guilds/${guildId}?with_counts=true`);
    const guild = guildResponse.ok
      ? await guildResponse.json()
      : { name: "Your Server", approximate_member_count: "Unknown" };

    const ownerResponse = guild.owner_id
      ? await discordRequest(`/users/${guild.owner_id}`)
      : null;
    const ownerUser = ownerResponse?.ok ? await ownerResponse.json() : null;
    const ownerName = ownerUser?.global_name || ownerUser?.username || "Unavailable";

    const channelsResponse = await discordRequest(`/guilds/${guildId}/channels`);
    const channels = channelsResponse?.ok ? await channelsResponse.json() : [];
    const channelMention = id => {
      const channel = channels.find(c => c.id === id);
      return channel ? `<#${channel.id}>` : "Not configured";
    };

    const createdAt = (() => {
      try {
        const ms = Number(BigInt(guildId) >> 22n) + 1420070400000;
        return `<t:${Math.floor(ms / 1000)}:D>`;
      } catch {
        return "Unavailable";
      }
    })();

    const replacements = {
      user: `<@${userId}>`,
      username: String(req.session.user.username || "Member"),
      server: String(guild.name),
      memberCount: String(guild.approximate_member_count || "Unknown"),
      owner: ownerName,
      createdAt,
      rulesChannel: channelMention(saved.rulesChannel),
      generalChannel: channelMention(saved.generalChannel),
      announcementChannel: channelMention(saved.announcementsChannel)
    };

    const message = String(saved.message || "Welcome to {server}, {user}!")
      .replace(/\{(user|username|server|memberCount|owner|createdAt|rulesChannel|generalChannel|announcementChannel)\}/g,
        (_, key) => replacements[key]);

    const info = saved.info || {};
    const fields = [];
    if (info.owner !== false)
      fields.push({ name: "👑 Server Owner", value: ownerName, inline: true });
    if (info.members !== false)
      fields.push({ name: "👥 Total Members", value: replacements.memberCount, inline: true });
    if (info.created !== false)
      fields.push({ name: "📅 Server Created", value: createdAt, inline: true });
    const channelLinks = [];
    if (info.rules !== false && saved.rulesChannel)
      channelLinks.push(`[📜 Read Server Rules](https://discord.com/channels/${guildId}/${saved.rulesChannel})`);
    if (info.general !== false && saved.generalChannel)
      channelLinks.push(`[💬 Join General Chat](https://discord.com/channels/${guildId}/${saved.generalChannel})`);
    if (info.announcements !== false && saved.announcementsChannel)
      channelLinks.push(`[📢 View Announcements](https://discord.com/channels/${guildId}/${saved.announcementsChannel})`);
    if (channelLinks.length)
      fields.push({ name: "⬇️ Server info", value: channelLinks.join("\n"), inline: false });

    const embed = {
      title: `Welcome to ${String(guild.name).slice(0, 240)}`,
      description: (message + (saved.description ? `\n\n**About this server**\n${saved.description}` : "")).slice(0, 4000),
      color: parseInt(/^#[0-9a-fA-F]{6}$/.test(saved.color || "") ? saved.color.slice(1) : "5865f2", 16),
      fields,
      footer: { text: "HR NEXORA • SERVER GUIDE" }
    };

    let sent;
    const bannerName = String(saved.banner || "");
    const bannerPath = bannerName && bannerName === path.basename(bannerName)
      ? path.join(UPLOAD_DIR, bannerName) : "";

    if (bannerPath && fs.existsSync(bannerPath)) {
      embed.image = { url: `attachment://${bannerName}` };
      const form = new FormData();
      form.append("payload_json", JSON.stringify({
        embeds: [embed], allowed_mentions: { parse: [] }
      }));
      form.append("files[0]", new Blob([fs.readFileSync(bannerPath)]), bannerName);
      sent = await fetch(`https://discord.com/api/v10/channels/${dmChannel.id}/messages`, {
        method: "POST",
        headers: { Authorization: "Bot " + BOT_TOKEN },
        body: form,
        signal: AbortSignal.timeout(20000)
      });
    } else {
      sent = await discordRequest(`/channels/${dmChannel.id}/messages`, {
        method: "POST",
        body: { embeds: [embed], allowed_mentions: { parse: [] } }
      });
    }

    if (!sent.ok) {
      return res.status(400).json({ error: "Discord could not send the test DM. Check your privacy settings." });
    }

    res.json({ success: true, message: "Test DM sent to your logged-in Discord account." });
  } catch (error) {
    console.error("[DM WELCOME TEST]", error.message);
    res.status(500).json({ error: "Test DM failed." });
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
  voiceLeave: true,
  messagePurge: true,
  memberRoleUpdate: true,
  memberTimeout: true,
  memberRemoveTimeout: true,
  channelUpdate: true,
  threadCreate: true,
  threadUpdate: true,
  threadDelete: true,
  guildUpdate: true,
  emojiCreate: true,
  emojiUpdate: true,
  emojiDelete: true,
  voiceMove: true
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

    const config = await getGuildSettings(guildId) || {};
    const saved = config.logs || {};

    res.json({
      channels,
      channelId: saved.channelId || "",
      channelRoutes: {
        default: saved.channelRoutes?.default || saved.channelId || "",
        member: saved.channelRoutes?.member || "",
        server: saved.channelRoutes?.server || "",
        voice: saved.channelRoutes?.voice || "",
        message: saved.channelRoutes?.message || "",
        joinLeave: saved.channelRoutes?.joinLeave || ""
      },
      ignoredChannelIds: Array.isArray(saved.ignoredChannelIds) ? saved.ignoredChannelIds : [],
      premiumActive: await hasActivePremium(guildId),
      events: { ...LOG_EVENT_DEFAULTS, ...(saved.events || {}) },
      banAnnouncement: {
        bannerUrl: saved.banAnnouncement?.bannerUrl || "",
        bannerFile: saved.banAnnouncement?.bannerFile || "",
        channelId: saved.banAnnouncement?.channelId || "",
        title: saved.banAnnouncement?.title || '⛔ MEMBER BANNED',
        message: saved.banAnnouncement?.message || '⛔ A member has been banned from {server}.\n\n👥 Members in Server: {memberCount}\n\n💙 KEEP THE COMMUNITY SAFE!\n\n✦・𝐇𝐑 𝐆𝐎𝐃 𝐁𝐎𝐓',
        emoji: saved.banAnnouncement?.emoji || "⛔"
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
    const channelRoutesInput = req.body.channelRoutes && typeof req.body.channelRoutes === "object"
      ? req.body.channelRoutes : {};
    const ignoredInput = Array.isArray(req.body.ignoredChannelIds)
      ? req.body.ignoredChannelIds.map(String) : [];
    const events = req.body.events;
    const banInput = req.body.banAnnouncement || {};
    const banChannelId = String(banInput.channelId || "");
    const banEmoji = String(banInput.emoji || "").trim().slice(0, 100);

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

    const allowedRouteKeys = ["default", "member", "server", "voice", "message", "joinLeave"];
    const channelRoutes = {};
    for (const key of allowedRouteKeys) {
      const value = String(channelRoutesInput[key] || "");
      if (value && !/^\d{17,20}$/.test(value)) {
        return res.status(400).json({ error: "Choose valid category log channels." });
      }
      if (value && !channels.some(c => c.id === value && (c.type === 0 || c.type === 5))) {
        return res.status(400).json({ error: "Every category log channel must be a text channel from this server." });
      }
      channelRoutes[key] = value;
    }
    channelRoutes.default = channelRoutes.default || channelId;

    const ignoredChannelIds = [...new Set(ignoredInput)].slice(0, 100);
    if (ignoredChannelIds.some(id => !/^\d{17,20}$/.test(id) ||
      !channels.some(c => c.id === id && (c.type === 0 || c.type === 5)))) {
      return res.status(400).json({ error: "Ignored channels must belong to this server." });
    }

    const premiumActive = await hasActivePremium(guildId);
    const bannerUrl = String(banInput.bannerUrl || "").trim();

    if (premiumActive) {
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

    await updateGuildSettingsAtomic(guildId, current => {
      const currentLogs = current.logs || {};
      current.logs = {
        ...currentLogs,
        channelId: channelRoutes.default || channelId,
        channelRoutes,
        ignoredChannelIds,
        events: normalizedEvents,
        banAnnouncement: {
          ...(currentLogs.banAnnouncement || {}),
          emoji: banEmoji,
          ...(premiumActive ? {
            bannerUrl,
            channelId: banChannelId,
            title: String(banInput.title || '⛔ MEMBER BANNED').trim().slice(0, 256),
            message: String(banInput.message || '⛔ A member has been banned from {server}.\n\n👥 Members in Server: {memberCount}\n\n💙 KEEP THE COMMUNITY SAFE!\n\n✦・𝐇𝐑 𝐆𝐎𝐃 𝐁𝐎𝐓').trim().slice(0, 1500)
          } : {})
        }
      };
      return current;
    });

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
    const guildConfig = await getGuildSettings(guildId) || {};
    const config = guildConfig.tickets || {};

    res.json({
      categories: allChannels.filter(c => c.type === 4).map(c => ({ id: c.id, name: c.name })),
      channels: allChannels.filter(c => c.type === 0 || c.type === 5).map(c => ({ id: c.id, name: c.name })),
      roles: roles.filter(r => !r.managed && r.id !== guildId).map(r => ({ id: r.id, name: r.name })),
      premiumActive: await hasActivePremium(guildId),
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

app.get("/api/tickets/reports", async (req, res) => {
  try {
    const guildId = String(req.query.guildId || "");
    if (!allowedGuild(req, guildId)) {
      return res.status(403).json({ error: "You cannot view this server." });
    }
    if (!(await hasActivePremium(guildId))) {
      return res.status(403).json({ error: "Active Premium is required for Ticket Reports." });
    }

    const config = await getGuildSettings(guildId) || {};
    const history = Array.isArray(config.tickets?.history) ? config.tickets.history : [];
    const ratings = history.filter(t => Number.isInteger(Number(t.rating)) && Number(t.rating) >= 1 && Number(t.rating) <= 5);
    const staffMap = {};

    for (const ticket of history) {
      if (!ticket.claimedBy) continue;
      staffMap[ticket.claimedBy] = (staffMap[ticket.claimedBy] || 0) + 1;
    }

    const distribution = [1, 2, 3, 4, 5].map(stars => ({
      stars,
      count: ratings.filter(t => Number(t.rating) === stars).length
    }));

    res.json({
      success: true,
      totalClosed: history.length,
      ratedCount: ratings.length,
      averageRating: ratings.length
        ? Math.round(ratings.reduce((sum, t) => sum + Number(t.rating), 0) / ratings.length * 10) / 10
        : null,
      distribution,
      staff: Object.entries(staffMap)
        .map(([userId, count]) => ({ userId, count }))
        .sort((a, b) => b.count - a.count)
        .slice(0, 10)
    });
  } catch (error) {
    console.error("Ticket reports error:", error.message);
    res.status(500).json({ error: "Could not load Ticket Reports." });
  }
});

app.post("/api/tickets", async (req, res) => {
  try {
    const guildId = String(req.body.guildId || "");
    const { categoryId = "", logChannelId = "", panelChannelId = "", staffRoleId = "", createMessage } = req.body;

    if (!allowedGuild(req, guildId)) {
      return res.status(403).json({ error: "You cannot manage this server." });
    }
    if (!(await hasActivePremium(guildId))) {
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

    await updateGuildSettingsAtomic(guildId, current => {
      const previousTickets = current.tickets || {};
      current.tickets = {
        ...previousTickets,
        categoryId,
        logChannelId,
        panelChannelId,
        staffRoleId,
        createMessage: createMessage.trim(),
        openTickets: previousTickets.openTickets || {},
        ticketCounter: Number(previousTickets.ticketCounter || 0)
      };
      return current;
    });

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

    if (!(await hasActivePremium(guildId))) {
      return res.status(403).json({ error: "An active Premium subscription is required to publish the Ticket Panel." });
    }

    if (!BOT_TOKEN) {
      return res.status(500).json({ error: "Bot token is not configured." });
    }

    const guildConfig = await getGuildSettings(guildId) || {};
    const config = guildConfig.tickets || {};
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
        footer: { text: "HR NEXORA • Support System" }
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

app.get("/api/leveling", async (req, res) => {
  try {
    const guildId = String(req.query.guildId || "");
    if (!allowedGuild(req, guildId)) return res.status(403).json({ error: "Access denied" });

    const [cr, rr] = await Promise.all([
      discordRequest(`/guilds/${guildId}/channels`),
      discordRequest(`/guilds/${guildId}/roles`)
    ]);
    if (!cr.ok || !rr.ok) return res.status(400).json({ error: "Could not load server data" });

    const channels = (await cr.json()).filter(c => c.type === 0 || c.type === 5).map(c => ({ id: c.id, name: c.name }));
    const roles = (await rr.json()).filter(r => !r.managed && r.name !== "@everyone").map(r => ({ id: r.id, name: r.name }));

    const guildConfig = await getGuildSettings(guildId) || {};
    const config = guildConfig.leveling || {};
    const premiumActive = await hasActivePremium(guildId);

    res.json({
      channels, roles,
      enabled: config.enabled !== false,
      xpMin: config.xpMin || 15,
      xpMax: config.xpMax || 25,
      cooldown: config.cooldown || 60,
      channelId: config.channelId || "",
      message: config.message || "Congratulations {user}! You reached level {level}.",
      rewardLevel: config.rewardLevel || 5,
      rewardRole: config.rewardRole || "",
      voiceXpEnabled: config.voiceXpEnabled === true,
      voiceXpPerMinute: config.voiceXpPerMinute || 5,
      premiumActive,
      premiumXpMultiplier: Math.min(3, Math.max(1, Number(config.premiumXpMultiplier) || 1)),
      premiumRewards: premiumActive && Array.isArray(config.premiumRewards)
        ? config.premiumRewards.slice(0, 5) : []
    });
  } catch (e) {
    console.error("Leveling load:", e.message);
    res.status(500).json({ error: "Could not load Leveling settings" });
  }
});

app.post("/api/leveling", async (req, res) => {
  try {
    const guildId = String(req.body.guildId || "");
    if (!allowedGuild(req, guildId)) return res.status(403).json({ error: "Access denied" });

    const b = req.body;
    const min = Number(b.xpMin), max = Number(b.xpMax);
    const cool = Number(b.cooldown), level = Number(b.rewardLevel);
    const voiceXp = Number(b.voiceXpPerMinute);
    const channelId = String(b.channelId || "");
    const roleId = String(b.rewardRole || "");
    const message = String(b.message || "");
    const premiumActive = await hasActivePremium(guildId);
    const xpMultiplier = Number(b.premiumXpMultiplier ?? 1);
    const premiumRewards = Array.isArray(b.premiumRewards) ? b.premiumRewards : [];

    if (premiumActive && (!Number.isFinite(xpMultiplier) || ![1, 1.5, 2, 3].includes(xpMultiplier))) {
      return res.status(400).json({ error: "Choose a valid Premium XP multiplier." });
    }
    if (premiumActive && premiumRewards.length > 5) {
      return res.status(400).json({ error: "Maximum 5 Premium level rewards allowed." });
    }
    if (premiumActive && premiumRewards.some(r =>
      !Number.isInteger(Number(r?.level)) ||
      Number(r.level) < 1 || Number(r.level) > 100
    )) {
      return res.status(400).json({ error: "Each Premium reward needs a valid level." });
    }

    if (typeof b.enabled !== "boolean" || typeof b.voiceXpEnabled !== "boolean" ||
        !Number.isInteger(voiceXp) || voiceXp < 1 || voiceXp > 50 ||
        !Number.isInteger(min) || min < 1 || min > 100 ||
        !Number.isInteger(max) || max < min || max > 100 ||
        !Number.isInteger(cool) || cool < 5 || cool > 3600 ||
        !Number.isInteger(level) || level < 1 || level > 100 ||
        message.length > 1000) {
      return res.status(400).json({ error: "Please check the XP, cooldown, reward and message values." });
    }

    const [cr, rr] = await Promise.all([
      discordRequest(`/guilds/${guildId}/channels`),
      discordRequest(`/guilds/${guildId}/roles`)
    ]);
    if (!cr.ok || !rr.ok) return res.status(400).json({ error: "Could not verify server data" });

    const channels = await cr.json(), roles = await rr.json();
    if (channelId && !channels.some(c => c.id === channelId && (c.type === 0 || c.type === 5)))
      return res.status(400).json({ error: "Invalid announcement channel" });
    if (roleId && !roles.some(r => r.id === roleId && !r.managed && r.name !== "@everyone"))
      return res.status(400).json({ error: "Invalid reward role" });

    if (premiumActive) {
      const validRoleIds = new Set(
        roles.filter(r => !r.managed && r.name !== "@everyone").map(r => r.id)
      );

      if (premiumRewards.some(r => !validRoleIds.has(String(r.roleId || "")))) {
        return res.status(400).json({ error: "One or more Premium reward roles are invalid." });
      }

      const levels = premiumRewards.map(r => Number(r.level));
      if (new Set(levels).size !== levels.length) {
        return res.status(400).json({ error: "Each Premium reward must use a different level." });
      }
    }

    await updateGuildSettingsAtomic(guildId, current => {
      current.leveling = {
        ...(current.leveling || {}),
        enabled: b.enabled,
        xpMin: min,
        xpMax: max,
        cooldown: cool,
        channelId,
        message,
        rewardLevel: level,
        rewardRole: roleId,
        voiceXpEnabled: b.voiceXpEnabled,
        voiceXpPerMinute: voiceXp,
        ...(premiumActive ? {
          premiumXpMultiplier: xpMultiplier,
          premiumRewards: premiumRewards.map(r => ({
            level: Number(r.level),
            roleId: String(r.roleId)
          }))
        } : {})
      };
      return current;
    });

    res.json({ success: true, message: "Leveling settings saved successfully." });
  } catch (e) {
    console.error("Leveling save:", e.message);
    res.status(500).json({ error: "Could not save Leveling settings" });
  }
});


app.get("/api/suggestions", async (req, res) => {
  try {
    const guildId = String(req.query.guildId || "");
    if (!allowedGuild(req, guildId)) return res.status(403).json({ error: "Access denied" });

    const [cr, rr] = await Promise.all([
      discordRequest(`/guilds/${guildId}/channels`),
      discordRequest(`/guilds/${guildId}/roles`)
    ]);
    if (!cr.ok || !rr.ok) return res.status(400).json({ error: "Could not load server data" });

    const channels = (await cr.json()).filter(c => c.type === 0 || c.type === 5).map(c => ({ id: c.id, name: c.name }));
    const roles = (await rr.json()).filter(r => !r.managed && r.name !== "@everyone").map(r => ({ id: r.id, name: r.name }));

    const guildConfig = await getGuildSettings(guildId) || {};
    const c = guildConfig.suggestions || {};

    res.json({
      channels,
      roles,
      enabled: c.enabled !== false,
      suggestionChannel: c.suggestionChannel || "",
      reviewChannel: c.reviewChannel || "",
      approvedChannel: c.approvedChannel || "",
      rejectedChannel: c.rejectedChannel || "",
      staffRole: c.staffRole || "",
      statusMessage: c.statusMessage || "Thank you for your suggestion!"
    });
  } catch (e) {
    console.error("Suggestions load:", e.message);
    res.status(500).json({ error: "Could not load Suggestions settings" });
  }
});

app.post("/api/suggestions", async (req, res) => {
  try {
    const guildId = String(req.body.guildId || "");
    if (!allowedGuild(req, guildId)) return res.status(403).json({ error: "Access denied" });

    const b = req.body;
    const fields = ["suggestionChannel", "reviewChannel", "approvedChannel", "rejectedChannel"];
    const ids = Object.fromEntries(fields.map(k => [k, String(b[k] || "")]));
    const roleId = String(b.staffRole || "");
    const statusMessage = String(b.statusMessage || "");

    if (typeof b.enabled !== "boolean" || statusMessage.length > 1000)
      return res.status(400).json({ error: "Please check the settings and status message." });

    const [cr, rr] = await Promise.all([
      discordRequest(`/guilds/${guildId}/channels`),
      discordRequest(`/guilds/${guildId}/roles`)
    ]);
    if (!cr.ok || !rr.ok) return res.status(400).json({ error: "Could not verify server data" });

    const channels = await cr.json(), roles = await rr.json();

    for (const [key, id] of Object.entries(ids)) {
      if (id && !channels.some(c => c.id === id && (c.type === 0 || c.type === 5)))
        return res.status(400).json({ error: "Invalid channel selected: " + key });
    }

    if (roleId && !roles.some(r => r.id === roleId && !r.managed && r.name !== "@everyone"))
      return res.status(400).json({ error: "Invalid staff role" });

    await updateGuildSettingsAtomic(guildId, current => {
      current.suggestions = {
        enabled: b.enabled,
        ...ids,
        staffRole: roleId,
        statusMessage
      };
      return current;
    });

    res.json({ success: true, message: "Suggestions settings saved successfully." });
  } catch (e) {
    console.error("Suggestions save:", e.message);
    res.status(500).json({ error: "Could not save Suggestions settings" });
  }
});


app.get("/api/custom-commands", async (req, res) => {
  try {
    const guildId = String(req.query.guildId || "");
    if (!allowedGuild(req, guildId)) return res.status(403).json({ error: "Access denied" });

    const guildConfig = await getGuildSettings(guildId) || {};
    const commands = guildConfig.customCommands || [];
    res.json({ commands });
  } catch (e) {
    console.error("Custom Commands load:", e.message);
    res.status(500).json({ error: "Could not load Custom Commands" });
  }
});

app.post("/api/custom-commands", async (req, res) => {
  try {
    const guildId = String(req.body.guildId || "");
    if (!allowedGuild(req, guildId)) return res.status(403).json({ error: "Access denied" });

    const commands = req.body.commands;
    if (!Array.isArray(commands) || commands.length > 25)
      return res.status(400).json({ error: "Maximum 25 commands allowed." });

    const clean = [];
    const triggers = new Set();

    for (const item of commands) {
      const trigger = String(item.trigger || "").trim().toLowerCase();
      const response = String(item.response || "").trim();

      if (!/^[!/?][a-z0-9_-]{1,31}$/.test(trigger))
        return res.status(400).json({ error: "Invalid trigger: " + trigger });

      if (!response || response.length > 2000)
        return res.status(400).json({ error: "Response must be 1–2000 characters." });

      if (triggers.has(trigger))
        return res.status(400).json({ error: "Duplicate trigger: " + trigger });

      triggers.add(trigger);
      clean.push({ trigger, response, enabled: item.enabled !== false });
    }

    await updateGuildSettingsAtomic(guildId, current => {
      current.customCommands = clean;
      return current;
    });

    res.json({ success: true, message: "Custom Commands saved successfully." });
  } catch (e) {
    console.error("Custom Commands save:", e.message);
    res.status(500).json({ error: "Could not save Custom Commands" });
  }
});


app.get("/api/autoroles", async (req, res) => {
  try {
    const guildId = String(req.query.guildId || "");
    if (!allowedGuild(req, guildId)) return res.status(403).json({ error: "Access denied" });

    const rr = await discordRequest(`/guilds/${guildId}/roles`);
    if (!rr.ok) return res.status(400).json({ error: "Could not load server roles" });

    const roles = (await rr.json())
      .filter(r => !r.managed && r.name !== "@everyone")
      .map(r => ({ id: r.id, name: r.name }));

    const guildConfig = await getGuildSettings(guildId) || {};
    const c = guildConfig.autoroles || {};

    res.json({
      roles,
      enabled: c.enabled !== false,
      roleIds: c.roleIds || []
    });
  } catch (e) {
    console.error("Autoroles load:", e.message);
    res.status(500).json({ error: "Could not load Autoroles" });
  }
});

app.post("/api/autoroles", async (req, res) => {
  try {
    const guildId = String(req.body.guildId || "");
    if (!allowedGuild(req, guildId)) return res.status(403).json({ error: "Access denied" });

    const b = req.body;
    if (typeof b.enabled !== "boolean" || !Array.isArray(b.roleIds) || b.roleIds.length > 10)
      return res.status(400).json({ error: "Select up to 10 roles." });

    const roleIds = [...new Set(b.roleIds.map(String))];
    const rr = await discordRequest(`/guilds/${guildId}/roles`);
    if (!rr.ok) return res.status(400).json({ error: "Could not verify server roles" });

    const roles = await rr.json();
    if (roleIds.some(id => !roles.some(r => r.id === id && !r.managed && r.name !== "@everyone")))
      return res.status(400).json({ error: "Invalid role selected" });

    await updateGuildSettingsAtomic(guildId, current => {
      current.autoroles = { enabled: b.enabled, roleIds };
      return current;
    });

    res.json({ success: true, message: "Autoroles settings saved successfully." });
  } catch (e) {
    console.error("Autoroles save:", e.message);
    res.status(500).json({ error: "Could not save Autoroles" });
  }
});


app.get("/api/general-settings", async (req, res) => {
  try {
    const guildId = String(req.query.guildId || "");
    if (!allowedGuild(req, guildId)) return res.status(403).json({ error: "Access denied" });

    const guildConfig = await getGuildSettings(guildId) || {};
    const c = guildConfig.generalSettings || {};

    res.json({
      prefix: c.prefix || "!",
      language: c.language || "English",
      timezone: c.timezone || "Asia/Kolkata",
      commandsEnabled: c.commandsEnabled !== false
    });
  } catch (e) {
    console.error("General settings load:", e.message);
    res.status(500).json({ error: "Could not load General Settings" });
  }
});

app.post("/api/general-settings", async (req, res) => {
  try {
    const guildId = String(req.body.guildId || "");
    if (!allowedGuild(req, guildId)) return res.status(403).json({ error: "Access denied" });

    const b = req.body;
    const prefix = String(b.prefix || "").trim();
    const language = String(b.language || "");
    const timezone = String(b.timezone || "");

    if (!/^[!?.$-]{1,3}$/.test(prefix) ||
        !["English", "Hindi"].includes(language) ||
        !["Asia/Kolkata", "UTC", "Europe/London", "America/New_York"].includes(timezone) ||
        typeof b.commandsEnabled !== "boolean") {
      return res.status(400).json({ error: "Please check the settings." });
    }

    await updateGuildSettingsAtomic(guildId, current => {
      current.generalSettings = {
        prefix,
        language,
        timezone,
        commandsEnabled: b.commandsEnabled
      };
      return current;
    });

    res.json({ success: true, message: "General Settings saved successfully." });
  } catch (e) {
    console.error("General settings save:", e.message);
    res.status(500).json({ error: "Could not save General Settings" });
  }
});

app.get("/api/global-settings", async (req, res) => {
  try {
    const guildId = String(req.query.guildId || "");
    if (!allowedGuild(req, guildId)) return res.status(403).json({ error: "Access denied" });

    const [cr, rr] = await Promise.all([
      discordRequest(`/guilds/${guildId}/channels`),
      discordRequest(`/guilds/${guildId}/roles`)
    ]);
    if (!cr.ok || !rr.ok) return res.status(400).json({ error: "Could not load server channels or roles." });

    const channels = (await cr.json()).filter(c => [0, 2, 4, 5, 13, 15, 16].includes(c.type)).map(c => ({ id: c.id, name: c.name, type: c.type }));
    const roles = (await rr.json()).filter(r => !r.managed && r.name !== "@everyone").map(r => ({ id: r.id, name: r.name }));

    const guildConfig = await getGuildSettings(guildId) || {};
    const c = guildConfig.globalSettings || {};

    res.json({
      channels, roles,
      ignoreOverwriteChannels: c.ignoreOverwriteChannels || [],
      ignoredChannels: c.ignoredChannels || [],
      ignoreOverwriteRoles: c.ignoreOverwriteRoles || [],
      ignoredRoles: c.ignoredRoles || [],
      botChannels: c.botChannels || [],
      botManagerRole: c.botManagerRole || "",
      modOnly: !!c.modOnly,
      allowElevatedRoles: !!c.allowElevatedRoles
    });
  } catch (e) {
    console.error("Global Settings load:", e.message);
    res.status(500).json({ error: "Could not load Global Settings" });
  }
});

app.post("/api/global-settings", async (req, res) => {
  try {
    const guildId = String(req.body.guildId || "");
    if (!allowedGuild(req, guildId)) return res.status(403).json({ error: "Access denied" });

    const b = req.body;
    const fields = ["ignoreOverwriteChannels", "ignoredChannels", "ignoreOverwriteRoles", "ignoredRoles", "botChannels"];

    for (const f of fields) {
      if (!Array.isArray(b[f]) || b[f].length > 100) {
        return res.status(400).json({ error: "Invalid selection: " + f });
      }
    }

    if (typeof b.modOnly !== "boolean" || typeof b.allowElevatedRoles !== "boolean") {
      return res.status(400).json({ error: "Invalid toggle setting." });
    }

    const roleId = String(b.botManagerRole || "");
    const [cr, rr] = await Promise.all([
      discordRequest(`/guilds/${guildId}/channels`),
      discordRequest(`/guilds/${guildId}/roles`)
    ]);

    if (!cr.ok || !rr.ok) return res.status(400).json({ error: "Could not verify server selections." });

    const channels = await cr.json();
    const roles = await rr.json();
    const channelIds = new Set(channels.filter(c => [0, 2, 4, 5, 13, 15, 16].includes(c.type)).map(c => c.id));
    const roleIds = new Set(roles.filter(r => !r.managed && r.name !== "@everyone").map(r => r.id));

    for (const f of ["ignoreOverwriteChannels", "ignoredChannels", "botChannels"]) {
      b[f] = [...new Set(b[f].map(String))];
      if (b[f].some(id => !channelIds.has(id))) {
        return res.status(400).json({ error: "Invalid channel selection." });
      }
    }

    for (const f of ["ignoreOverwriteRoles", "ignoredRoles"]) {
      b[f] = [...new Set(b[f].map(String))];
      if (b[f].some(id => !roleIds.has(id))) {
        return res.status(400).json({ error: "Invalid role selection." });
      }
    }

    if (roleId && !roleIds.has(roleId)) {
      return res.status(400).json({ error: "Invalid Bot Manager Role." });
    }

    await updateGuildSettingsAtomic(guildId, current => {
      current.globalSettings = {
        ignoreOverwriteChannels: b.ignoreOverwriteChannels,
        ignoredChannels: b.ignoredChannels,
        ignoreOverwriteRoles: b.ignoreOverwriteRoles,
        ignoredRoles: b.ignoredRoles,
        botChannels: b.botChannels,
        botManagerRole: roleId,
        modOnly: b.modOnly,
        allowElevatedRoles: b.allowElevatedRoles
      };
      return current;
    });

    res.json({ success: true, message: "Global Settings saved successfully." });
  } catch (e) {
    console.error("Global Settings save:", e.message);
    res.status(500).json({ error: "Could not save Global Settings" });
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

    const guildConfig = await getGuildSettings(guildId) || {};
    const saved = guildConfig.giveaways || {};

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

    await updateGuildSettingsAtomic(guildId, current => {
      current.giveaways = {
        channelId,
        prize: prize.trim(),
        winners: Number(winners),
        duration,
        description: description.trim(),
        host: host.trim()
      };
      return current;
    });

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
    if (!(await hasActivePremium(guildId))) {
      return res.status(403).json({ error: "Active Premium is required for Automation PRO." });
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
    if (!(await hasActivePremium(guildId))) {
      return res.status(403).json({ error: "Active Premium is required for Automation PRO." });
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
    if (!(await hasActivePremium(guildId))) {
      return res.status(403).json({ error: "Active Premium is required for Automation PRO." });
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
            footer: { text: "HR NEXORA" },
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

    const config = await getGuildSettings(guildId) || {};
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

    await updateGuildSettingsAtomic(guildId, current => {
      current.reactionRoles = current.reactionRoles || {};
      current.reactionRoles[messageId + ":" + emoji] = { channelId, roleId };
      return current;
    });

    res.json({ success: true, message: "Reaction Role saved successfully." });
  } catch (error) {
    console.error("Reaction Role save error:", error.message);
    res.status(500).json({ error: "Could not save Reaction Role." });
  }
});


app.delete("/api/reaction-roles", async (req, res) => {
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

    const key = messageId + ":" + emoji;
    let found = false;

    await updateGuildSettingsAtomic(guildId, current => {
      const reactionRoles = current.reactionRoles || {};
      if (Object.hasOwn(reactionRoles, key)) {
        delete reactionRoles[key];
        current.reactionRoles = reactionRoles;
        found = true;
      }
      return current;
    });

    if (!found) {
      return res.status(404).json({ error: "Reaction Role not found." });
    }

    res.json({ success: true, message: "Reaction Role deleted successfully." });
  } catch (error) {
    console.error("Reaction Role delete error:", error.message);
    res.status(500).json({ error: "Could not delete Reaction Role." });
  }
});

app.post("/api/premium/request", async (req, res) => {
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
    let duplicate = false;
    await updateGuildSettingsAtomic(guildId, current => {
      const requests = Array.isArray(current.premiumRequests) ? current.premiumRequests : [];
      duplicate = requests.some(r => String(r.utr || "").toLowerCase() === utr.toLowerCase());

      if (!duplicate) {
        current.premiumRequests = [...requests, {
          userId: req.session.user.id,
          username: req.session.user.username,
          guildId,
          planDays,
          amount: prices[planDays],
          utr,
          status: "PENDING",
          submittedAt: Date.now()
        }];
      }
      return current;
    });

    if (duplicate) {
      return res.status(409).json({ error: "This transaction reference was already submitted." });
    }
    return res.json({ success: true, message: "Payment request submitted for verification." });
  } catch (error) {
    console.error("Premium request error:", error.message);
    return res.status(500).json({ error: "Could not submit payment request." });
  }
});

app.get("/api/premium/requests", async (req, res) => {
  const guildId = String(req.query.guildId || "");
  if (!isPremiumAdmin(req) || !allowedGuild(req, guildId)) {
    return res.status(403).json({ error: "Only an authorized Premium admin can view payment requests." });
  }

  try {
    const config = await getGuildSettings(guildId) || {};
    const requests = (Array.isArray(config.premiumRequests) ? config.premiumRequests : [])
      .map(r => ({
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
  } catch (error) {
    console.error("Premium requests load error:", error.message);
    return res.status(500).json({ error: "Could not load payment requests." });
  }
});

app.post("/api/premium/review", async (req, res) => {
  const guildId = String(req.body.guildId || "");
  const action = String(req.body.action || "");
  const submittedAt = Number(req.body.submittedAt);

  if (!isPremiumAdmin(req) || !allowedGuild(req, guildId)) {
    return res.status(403).json({ error: "Only an authorized Premium admin can review payments." });
  }
  if (!["approve", "reject"].includes(action) || !Number.isFinite(submittedAt)) {
    return res.status(400).json({ error: "Invalid review request." });
  }

  try {
    let outcome = "OK";
    await updateGuildSettingsAtomic(guildId, config => {
      const requests = Array.isArray(config.premiumRequests) ? config.premiumRequests : null;
      if (!requests) {
        outcome = "NOT_FOUND";
        return config;
      }

      const request = requests.find(r => Number(r.submittedAt) === submittedAt);
      if (!request) {
        outcome = "NOT_FOUND";
        return config;
      }
      if (request.status !== "PENDING") {
        outcome = "REVIEWED";
        return config;
      }

      if (action === "approve") {
        const days = Number(request.planDays);
        const prices = { 30: 99, 90: 199, 365: 699 };
        if (!prices[days] || Number(request.amount) !== prices[days]) {
          outcome = "INVALID_PLAN";
          return config;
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
      config.premiumRequests = requests;
      return config;
    });

    if (outcome === "NOT_FOUND") {
      return res.status(404).json({ error: "Payment request not found." });
    }
    if (outcome === "REVIEWED") {
      return res.status(409).json({ error: "This request has already been reviewed." });
    }
    if (outcome === "INVALID_PLAN") {
      return res.status(400).json({ error: "Plan details are invalid." });
    }

    return res.json({
      success: true,
      message: action === "approve" ? "Payment approved and Premium activated." : "Payment request rejected."
    });
  } catch (error) {
    console.error("Premium review error:", error.message);
    return res.status(500).json({ error: "Could not review payment request." });
  }
});

app.get("/api/premium", async (req, res) => {
  const guildId = String(req.query.guildId || "");
  if (!req.session.user || !allowedGuild(req, guildId)) {
    return res.status(403).json({ error: "Access denied" });
  }

  try {
    const guild = (req.session.guilds || []).find(g => g.id === guildId);
    const config = await getGuildSettings(guildId) || {};
    const expiresAt = Number(config.premiumExpiresAt) || null;
    const expired = expiresAt !== null && expiresAt <= Date.now();

    res.json({
      active: config.premiumActive === true && !expired,
      isOwner: guild?.owner === true,
      isAdmin: isPremiumAdmin(req),
      expiresAt,
      planDays: Number(config.premiumPlanDays) || null
    });
  } catch (error) {
    console.error("Premium status load error:", error.message);
    res.status(500).json({ error: "Could not load Premium status." });
  }
});

app.post("/api/premium/admin-activate", async (req, res) => {
  const guildId = String(req.body.guildId || "");
  const days = Number(req.body.planDays);

  if (!isPremiumAdmin(req) || !allowedGuild(req, guildId)) {
    return res.status(403).json({ error: "Authorized Premium admin access required." });
  }
  if (![30, 90, 365].includes(days)) {
    return res.status(400).json({ error: "Invalid Premium duration." });
  }

  try {
    await updateGuildSettingsAtomic(guildId, config => {
      const currentExpiry = Number(config.premiumExpiresAt) || 0;
      const startAt = Math.max(Date.now(), currentExpiry);
      config.premiumActive = true;
      config.premiumPlanDays = days;
      config.premiumExpiresAt = startAt + days * 24 * 60 * 60 * 1000;
      config.premiumAdminActivatedBy = String(req.session.user.id);
      config.premiumAdminActivatedAt = Date.now();
      return config;
    });

    return res.json({
      success: true,
      message: `Premium activated for ${days} days.`
    });
  } catch (error) {
    console.error("Admin Premium activation error:", error.message);
    return res.status(500).json({ error: "Could not activate Premium." });
  }
});

app.post("/api/premium", async (req, res) => {
  const guildId = String(req.body.guildId || "");
  const guild = (req.session.guilds || []).find(g => g.id === guildId);

  if (!req.session.user || !allowedGuild(req, guildId) || !guild?.owner) {
    return res.status(403).json({ error: "Only the server owner can manage Premium." });
  }
  if (req.body.active !== false) {
    return res.status(403).json({ error: "Premium activation requires verified payment." });
  }

  try {
    await updateGuildSettingsAtomic(guildId, settings => {
      settings.premiumActive = false;
      settings.premiumExpiresAt = null;
      settings.premiumPlanDays = null;
      return settings;
    });
    return res.json({ success: true, message: "Premium deactivated." });
  } catch (error) {
    console.error("Premium deactivation error:", error.message);
    return res.status(500).json({ error: "Could not deactivate Premium." });
  }
});



app.get("/api/premium-channels", async (req, res) => {
  const guildId = String(req.query.guildId || "");
  if (!req.session.user || !allowedGuild(req, guildId)) {
    return res.status(403).json({ error: "Access denied." });
  }
  if (!(await hasActivePremium(guildId))) {
    return res.status(403).json({ error: "Active Premium is required." });
  }
  try {
    const response = await discordRequest(`/guilds/${guildId}/channels`);
    if (!response.ok) {
      return res.status(502).json({ error: "Could not load server channels. Check that the bot is in this server." });
    }
    const channels = await response.json();
    return res.json({ channels: channels
      .filter(channel => channel.type === 0 || channel.type === 5)
      .sort((a, b) => Number(a.position || 0) - Number(b.position || 0))
      .map(channel => ({ id: channel.id, name: channel.name, type: channel.type }))
    });
  } catch (error) {
    console.error("Premium channel list error:", error.message);
    return res.status(500).json({ error: "Could not load server channels." });
  }
});

app.get("/api/premium-features", async (req, res) => {
  const guildId = String(req.query.guildId || "");

  if (!req.session.user || !allowedGuild(req, guildId)) {
    return res.status(403).json({ error: "Access denied." });
  }

  try {
    if (!(await hasActivePremium(guildId))) {
      return res.status(403).json({ error: "Active Premium is required." });
    }

    const settings = await getGuildSettings(guildId) || {};
    const pf = settings.premiumFeatures || {};

    return res.json({
      sticky: pf.sticky || null,
      scheduledAutorole: pf.scheduledAutorole || null,
      autoThread: pf.autoThread === true,
      suggestionChannel: settings.suggestions?.suggestionChannel || "",
      birthdayCount: Object.keys(pf.birthdays || {}).length,
      birthdaySettings: pf.birthdaySettings || { enabled: true, channelId: "", message: "🎂 Happy Birthday {user}! Have a wonderful day! 🎉" },
      giveawayCount: (pf.giveaways || []).length,
      inviteLeaderboard: Object.entries(settings.inviteTracker?.totalByInviter || {})
        .sort((a, b) => Number(b[1]) - Number(a[1]))
        .slice(0, 10)
        .map(([userId, count]) => ({ userId, count }))
    });
  } catch (error) {
    console.error("Premium features load error:", error.message);
    return res.status(500).json({ error: "Could not load settings." });
  }
});

app.post("/api/premium-features", async (req, res) => {
  const guildId = String(req.body.guildId || "");
  const guild = (req.session.guilds || []).find(g => g.id === guildId);

  if (!req.session.user || !allowedGuild(req, guildId)) {
    return res.status(403).json({ error: "Access denied." });
  }

  let permissions = 0n;
  try {
    permissions = BigInt(guild?.permissions || "0");
  } catch {}

  if (!guild?.owner && (permissions & 32n) === 0n) {
    return res.status(403).json({
      error: "Server owner or Manage Server permission required."
    });
  }

  if (!(await hasActivePremium(guildId))) {
    return res.status(403).json({ error: "Active Premium is required." });
  }

  const channelId = String(req.body.stickyChannelId || "").trim();
  const stickyMessage = String(req.body.stickyMessage || "").trim();
  const roleId = String(req.body.autoroleRoleId || "").trim();
  const delay = Number(req.body.autoroleDelay);
  const autoThread = req.body.autoThread;
  const suggestionChannelId = String(req.body.suggestionChannelId || "").trim();
  const birthdayChannelId = String(req.body.birthdayChannelId || "").trim();
  const birthdayMessage = String(req.body.birthdayMessage || "🎂 Happy Birthday {user}! Have a wonderful day! 🎉").trim();
  const birthdayEnabled = req.body.birthdayEnabled;

  if (typeof birthdayEnabled !== "boolean" || (birthdayChannelId && !/^\d{17,20}$/.test(birthdayChannelId)) || birthdayMessage.length < 1 || birthdayMessage.length > 1800) {
    return res.status(400).json({ error: "Check Birthday enable setting, channel ID and message (max 1800 characters). Use {user} to mention the member." });
  }

  if (suggestionChannelId && !/^\d{17,20}$/.test(suggestionChannelId)) {
    return res.status(400).json({ error: "Invalid Suggestions channel ID." });
  }

  if (typeof autoThread !== "boolean") {
    return res.status(400).json({ error: "Invalid Auto Thread setting." });
  }

  if ((channelId || stickyMessage) &&
      (!/^\d{17,20}$/.test(channelId) ||
       !stickyMessage || stickyMessage.length > 1800)) {
    return res.status(400).json({
      error: "Enter a valid channel ID and message (max 1800 characters), or clear both."
    });
  }

  if (roleId && !/^\d{17,20}$/.test(roleId)) {
    return res.status(400).json({ error: "Invalid role ID." });
  }

  if (!Number.isInteger(delay) || delay < 0 || delay > 10080) {
    return res.status(400).json({
      error: "Delay must be between 0 and 10080 minutes."
    });
  }

  try {
    if (birthdayChannelId) {
      const channelResponse = await discordRequest(`/guilds/${guildId}/channels`);
      if (!channelResponse.ok) {
        return res.status(502).json({ error: "Could not verify Birthday channel. Please retry." });
      }
      const guildChannels = await channelResponse.json();
      const selectedChannel = guildChannels.find(channel =>
        channel.id === birthdayChannelId && (channel.type === 0 || channel.type === 5)
      );
      if (!selectedChannel) {
        return res.status(400).json({ error: "Select a text channel from this server." });
      }
    }

    await updateGuildSettingsAtomic(guildId, settings => {
      settings.premiumFeatures ||= {};

      settings.premiumFeatures.sticky = channelId
        ? { channelId, message: stickyMessage, lastMessageId: null }
        : null;

      settings.premiumFeatures.scheduledAutorole = roleId
        ? { roleId, delayMinutes: delay }
        : null;

      settings.premiumFeatures.autoThread = autoThread;
      settings.premiumFeatures.birthdaySettings = {
        enabled: birthdayEnabled,
        channelId: birthdayChannelId || null,
        message: birthdayMessage
      };

      settings.suggestions ||= {};
      if (suggestionChannelId) {
        settings.suggestions.suggestionChannel = suggestionChannelId;
      } else {
        delete settings.suggestions.suggestionChannel;
      }

      return settings;
    });

    return res.json({
      success: true,
      message: "Premium feature settings saved."
    });
  } catch (error) {
    console.error("Premium features save error:", error.message);
    return res.status(500).json({ error: "Could not save settings." });
  }
});


app.post("/api/premium-action", async (req, res) => {
  const guildId = String(req.body.guildId || "");
  const guild = (req.session.guilds || []).find(g => g.id === guildId);

  if (!req.session.user || !allowedGuild(req, guildId)) {
    return res.status(403).json({ error: "Access denied." });
  }

  let permissions = 0n;
  try { permissions = BigInt(guild?.permissions || "0"); } catch {}

  if (!guild?.owner && (permissions & 32n) === 0n) {
    return res.status(403).json({ error: "Server owner or Manage Server permission required." });
  }

  if (!(await hasActivePremium(guildId))) {
    return res.status(403).json({ error: "Active Premium is required." });
  }

  const action = String(req.body.action || "");
  const channelId = String(req.body.channelId || "").trim();

  if (!/^\d{17,20}$/.test(channelId)) {
    return res.status(400).json({ error: "Enter a valid Discord channel ID." });
  }

  try {
    const channelResponse = await fetch("https://discord.com/api/v10/channels/" + channelId, {
      headers: { Authorization: "Bot " + BOT_TOKEN }
    });

    if (!channelResponse.ok) {
      return res.status(400).json({ error: "Bot cannot access that channel. Check channel ID and bot permissions." });
    }

    const channel = await channelResponse.json();
    if (channel.guild_id !== guildId || ![0, 5].includes(channel.type)) {
      return res.status(400).json({ error: "Choose a text channel from the selected server." });
    }

    if (action === "giveaway") {
      const prize = String(req.body.prize || "").trim();
      const duration = Number(req.body.duration);
      if (!prize || prize.length > 200 || !Number.isInteger(duration) || duration < 1 || duration > 10080) {
        return res.status(400).json({ error: "Enter a prize and duration from 1 to 10080 minutes." });
      }

      const endAt = Date.now() + duration * 60000;
      const payload = {
        embeds: [{
          color: 10181046,
          title: "🎉 HR NEXORA PREMIUM GIVEAWAY",
          description: "**Prize:** " + prize + "\nReact with 🎉 to enter!\nEnds <t:" + Math.floor(endAt / 1000) + ":R>",
          footer: { text: "HR NEXORA • Giveaway" }
        }]
      };

      const sent = await fetch("https://discord.com/api/v10/channels/" + channelId + "/messages", {
        method: "POST",
        headers: { Authorization: "Bot " + BOT_TOKEN, "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      });

      if (!sent.ok) return res.status(400).json({ error: "Could not create giveaway. Check bot Send Messages and Embed Links permissions." });

      const message = await sent.json();
      await fetch("https://discord.com/api/v10/channels/" + channelId + "/messages/" + message.id + "/reactions/%F0%9F%8E%89/@me", {
        method: "PUT",
        headers: { Authorization: "Bot " + BOT_TOKEN }
      });

      await updateGuildSettingsAtomic(guildId, settings => {
        settings.premiumFeatures ||= {};
        settings.premiumFeatures.giveaways ||= [];
        settings.premiumFeatures.giveaways.push({
          channelId, messageId: message.id, prize, endAt
        });
        return settings;
      });

      return res.json({ success: true, message: "Giveaway created successfully." });
    }

    if (action === "embed") {
      const title = String(req.body.title || "").trim();
      const description = String(req.body.description || "").trim();
      const color = String(req.body.color || "#5865F2").trim();

      if (!title || title.length > 256 || !description || description.length > 3500 ||
          !/^#[0-9a-fA-F]{6}$/.test(color)) {
        return res.status(400).json({ error: "Check embed title, description and hex color." });
      }

      const sent = await fetch("https://discord.com/api/v10/channels/" + channelId + "/messages", {
        method: "POST",
        headers: { Authorization: "Bot " + BOT_TOKEN, "Content-Type": "application/json" },
        body: JSON.stringify({
          embeds: [{
            title, description,
            color: parseInt(color.slice(1), 16),
            footer: { text: "HR NEXORA • Premium Embed" }
          }]
        })
      });

      if (!sent.ok) {
        const discordError = await sent.json().catch(() => ({}));
        return res.status(400).json({
          error: "Discord rejected the embed (" + sent.status + "): " +
            (discordError.message || "Check bot Send Messages and Embed Links permissions.")
        });
      }
      return res.json({ success: true, message: "Premium embed sent." });
    }

    return res.status(400).json({ error: "Unknown Premium action." });
  } catch (error) {
    console.error("Premium dashboard action error:", error.message);
    return res.status(500).json({ error: "Premium action failed." });
  }
});

app.get("/api/premium-backup", async (req, res) => {
  const guildId = String(req.query.guildId || "");
  const guild = (req.session.guilds || []).find(g => g.id === guildId);

  if (!req.session.user || !allowedGuild(req, guildId)) {
    return res.status(403).json({ error: "Access denied." });
  }

  let permissions = 0n;
  try { permissions = BigInt(guild?.permissions || "0"); } catch {}

  if (!guild?.owner && (permissions & 32n) === 0n) {
    return res.status(403).json({ error: "Server owner or Manage Server permission required." });
  }

  if (!(await hasActivePremium(guildId))) {
    return res.status(403).json({ error: "Active Premium is required." });
  }

  try {
    const settings = await getGuildSettings(guildId) || {};
    const clean = value => {
      if (Array.isArray(value)) return value.map(clean);
      if (!value || typeof value !== "object") return value;
      const out = {};
      for (const [key, val] of Object.entries(value)) {
        if (/token|secret|password|authorization|api.?key/i.test(key)) continue;
        out[key] = clean(val);
      }
      return out;
    };

    const backup = {
      guildId,
      exportedAt: new Date().toISOString(),
      settings: clean(settings)
    };

    res.setHeader("Content-Type", "application/json");
    res.setHeader("Content-Disposition", 'attachment; filename="hr-god-backup-' + guildId + '.json"');
    return res.send(JSON.stringify(backup, null, 2));
  } catch (error) {
    console.error("Premium backup error:", error.message);
    return res.status(500).json({ error: "Could not create backup." });
  }
});


// VIP SERVER SUPPORT — Premium-only
app.get("/api/vip-support", async (req, res) => {
  const guildId = String(req.query.guildId || "");
  if (!allowedGuild(req, guildId)) return res.status(403).json({error:"Server access denied."});
  if (!(await hasActivePremium(guildId))) return res.status(403).json({error:"Active Premium is required."});
  try {
    const config = await getGuildSettings(guildId) || {};
    const requests = (Array.isArray(config.vipSupport?.requests) ? config.vipSupport.requests : [])
      .filter(item => String(item.createdBy || "") === String(req.session.user.id));
    res.json({requests:requests.slice().reverse()});
  } catch (e) {
    console.error("VIP support load:", e.message);
    res.status(500).json({error:"Could not load VIP requests."});
  }
});

app.post("/api/vip-support", async (req, res) => {
  const guildId = String(req.body.guildId || "");
  const subject = String(req.body.subject || "").trim();
  const message = String(req.body.message || "").trim();

  if (!allowedGuild(req, guildId)) return res.status(403).json({error:"Server access denied."});
  if (!(await hasActivePremium(guildId))) return res.status(403).json({error:"Active Premium is required."});
  if (!subject || subject.length > 120 || !message || message.length > 3000)
    return res.status(400).json({error:"Subject must be 1–120 characters and message 1–3000 characters."});

  try {
    const now = new Date().toISOString();
    const item = {
      id: crypto.randomUUID(),
      subject, message, status:"open",
      createdAt:now, updatedAt:now,
      createdBy:String(req.session.user.id),
      createdByName:String(req.session.user.username || "Server member").slice(0,100),
      adminReply:""
    };
    let limited = false;
    await updateGuildSettingsAtomic(guildId, config => {
      config.vipSupport ||= {};
      config.vipSupport.requests = Array.isArray(config.vipSupport.requests) ? config.vipSupport.requests : [];
      const open = config.vipSupport.requests.filter(x =>
        x.createdBy === item.createdBy && x.status !== "resolved"
      ).length;
      if (open >= 3) { limited = true; return config; }
      config.vipSupport.requests.push(item);
      config.vipSupport.requests = config.vipSupport.requests.slice(-100);
      return config;
    });
    if (limited) return res.status(429).json({error:"You already have 3 unresolved requests."});
    res.status(201).json({success:true,request:item});
  } catch (e) {
    console.error("VIP support submit:", e.message);
    res.status(500).json({error:"Could not submit VIP request."});
  }
});

app.get("/api/vip-support/admin", async (req, res) => {
  if (!isPremiumAdmin(req)) return res.status(403).json({error:"Authorized Premium admin access required."});
  try {
    const all = await getAllGuildSettings();
    const requests = [];
    for (const [guildId, config] of Object.entries(all || {})) {
      for (const item of (Array.isArray(config?.vipSupport?.requests) ? config.vipSupport.requests : []))
        requests.push({...item, guildId});
    }
    requests.sort((a,b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    res.json({requests:requests.slice(0,300)});
  } catch (e) {
    console.error("VIP admin queue:", e.message);
    res.status(500).json({error:"Could not load admin queue."});
  }
});

app.patch("/api/vip-support/admin/:guildId/:requestId", async (req, res) => {
  if (!isPremiumAdmin(req)) return res.status(403).json({error:"Authorized Premium admin access required."});
  const guildId = String(req.params.guildId || "");
  const requestId = String(req.params.requestId || "");
  const status = String(req.body.status || "");
  const reply = String(req.body.adminReply || "").trim();

  if (!/^\d{17,20}$/.test(guildId) || !requestId ||
      !["open","in_progress","resolved"].includes(status) || reply.length > 3000)
    return res.status(400).json({error:"Invalid VIP support update."});

  try {
    let found = false;
    await updateGuildSettingsAtomic(guildId, config => {
      config.vipSupport ||= {};
      config.vipSupport.requests = Array.isArray(config.vipSupport.requests) ? config.vipSupport.requests : [];
      const item = config.vipSupport.requests.find(x => x.id === requestId);
      if (item) {
        item.status = status;
        if (reply) item.adminReply = reply;
        item.updatedAt = new Date().toISOString();
        item.updatedBy = String(req.session.user.id);
        found = true;
      }
      return config;
    });
    if (!found) return res.status(404).json({error:"VIP request not found."});
    res.json({success:true});
  } catch (e) {
    console.error("VIP support update:", e.message);
    res.status(500).json({error:"Could not update VIP request."});
  }
});

app.post("/logout", (req, res) => {
  req.session.destroy(() => res.redirect("/"));
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`HR NEXORA Dashboard running on http://localhost:${PORT}`);
});
