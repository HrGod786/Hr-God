const express = require("express");
const session = require("express-session");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "../.env"), override: true });

const app = express();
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

async function discordRequest(url) {
  return fetch("https://discord.com/api/v10" + url, {
    headers: { Authorization: "Bot " + BOT_TOKEN }
  });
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
  secret: SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    sameSite: "lax",
    secure: false,
    maxAge: 24 * 60 * 60 * 1000
  }
}));

app.use(express.json({ limit: "3mb" }));

app.get("/", (req, res) => res.sendFile(path.join(__dirname, "index.html")));

app.use(express.static(__dirname));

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

  res.redirect("https://discord.com/oauth2/authorize?" + params);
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
      console.error("Discord token exchange failed:", tokenData.error);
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
      spamLimit: Number(config.spamLimit) || 6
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

    const { modlogs, automodEnabled, spamLimit } = req.body;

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

    const settings = readSettings();
    settings[guildId] = settings[guildId] || {};
    Object.assign(settings[guildId], {
      modlogs: channelId,
      automodEnabled,
      spamLimit: limit
    });

    const tempFile = SETTINGS_FILE + ".tmp";
    fs.writeFileSync(tempFile, JSON.stringify(settings, null, 2));
    fs.renameSync(tempFile, SETTINGS_FILE);

    res.json({ success: true, message: "Moderation settings saved." });
  } catch (error) {
    console.error("Moderation save error:", error.message);
    res.status(500).json({ error: "Could not save moderation settings." });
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

    const config = readSettings()[guildId] || {};
    res.json({
      channels,
      welcome: config.welcome || "",
      leave: config.leave || "",
      welcomeMessage: config.welcomeMessage || "👋 Welcome {user} to **{server}**! ❤️",
      leaveMessage: config.leaveMessage || "👋 **{username}** has left **{server}**.",
      welcomeBanner: config.welcomeBanner || "",
      bannerColor: config.bannerColor || "#171722",
      bannerTextColor: config.bannerTextColor || "#ffffff"
    });
  } catch (error) {
    console.error("Welcome settings error:", error.message);
    res.status(500).json({ error: "Could not load Welcome settings." });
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

    const settings = readSettings();
    settings[guildId] = settings[guildId] || {};
    Object.assign(settings[guildId], {
      welcome: welcome || "",
      leave: leave || "",
      welcomeMessage,
      leaveMessage,
      bannerColor: /^#[0-9a-fA-F]{6}$/.test(req.body.bannerColor) ? req.body.bannerColor : "#171722",
      bannerTextColor: /^#[0-9a-fA-F]{6}$/.test(req.body.bannerTextColor) ? req.body.bannerTextColor : "#ffffff"
    });

    const tempFile = SETTINGS_FILE + ".tmp";
    fs.writeFileSync(tempFile, JSON.stringify(settings, null, 2));
    fs.renameSync(tempFile, SETTINGS_FILE);

    res.json({ success: true, message: "Welcome and Leave settings saved." });
  } catch (error) {
    console.error("Save Welcome settings error:", error.message);
    res.status(500).json({ error: "Could not save settings." });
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

  const prices = { 30: 79, 90: 199, 365: 699 };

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

  if (!req.session.user || !allowedGuild(req, guildId) || !guild?.owner) {
    return res.status(403).json({ error: "Only the server owner can view payment requests." });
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

  if (!req.session.user || !allowedGuild(req, guildId) || !guild?.owner) {
    return res.status(403).json({ error: "Only the server owner can review payments." });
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
      const prices = { 30: 79, 90: 199, 365: 699 };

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
    expiresAt,
    planDays: Number(config.premiumPlanDays) || null
  });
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
