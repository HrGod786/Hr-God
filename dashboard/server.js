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
  const response = await fetch("https://discord.com/api/v10" + url, {
    headers: { Authorization: "Bot " + BOT_TOKEN }
  });
  if (!response.ok) {
    console.error("Discord API error:", response.status, url, (await response.clone().text()).slice(0, 500));
  }
  return response;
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

app.get("/home", (req, res) => {
  res.sendFile(path.join(__dirname, "home.html"));
});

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



app.get("/api/server-stats", (req,res)=>{
 try{
  const guildId=String(req.query.guildId||"");
  if(!allowedGuild(req,guildId)) return res.status(403).json({error:"Access denied"});
  const c=(readSettings()[guildId]||{}).serverStats||{};
  res.json({
   enabled:c.enabled!==false,
   categoryName:c.categoryName||"📊 SERVER STATS",
   memberLabel:c.memberLabel||"Members",
   botLabel:c.botLabel||"Bots",
   onlineLabel:c.onlineLabel||"Online",
   voiceLabel:c.voiceLabel||"In Voice",
   updateInterval:c.updateInterval||5
  });
 }catch(e){
  console.error("Server Stats load:",e.message);
  res.status(500).json({error:"Could not load Server Stats settings"});
 }
});

app.post("/api/server-stats", (req,res)=>{
 try{
  const guildId=String(req.body.guildId||"");
  if(!allowedGuild(req,guildId)) return res.status(403).json({error:"Access denied"});
  const b=req.body;
  const interval=Number(b.updateInterval);
  const fields=["categoryName","memberLabel","botLabel","onlineLabel","voiceLabel"];
  const values={};
  for(const key of fields){
   if(typeof b[key]!=="string"||!b[key].trim()||b[key].length>80)
    return res.status(400).json({error:"Each label must be 1 to 80 characters."});
   values[key]=b[key].trim();
  }
  if(typeof b.enabled!=="boolean"||!Number.isInteger(interval)||interval<1||interval>60)
   return res.status(400).json({error:"Check enabled setting and update interval (1–60 minutes)."});
  const settings=readSettings();
  settings[guildId]=settings[guildId]||{};
  settings[guildId].serverStats={enabled:b.enabled,...values,updateInterval:interval};
  const tmp=SETTINGS_FILE+".tmp";
  fs.writeFileSync(tmp,JSON.stringify(settings,null,2));
  fs.renameSync(tmp,SETTINGS_FILE);
  res.json({success:true,message:"Server Stats settings saved successfully."});
 }catch(e){
  console.error("Server Stats save:",e.message);
  res.status(500).json({error:"Could not save Server Stats settings"});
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

    const settings = readSettings();
    settings[guildId] = settings[guildId] || {};
    Object.assign(settings[guildId], {
      modlogs: channelId,
      automodEnabled,
      spamLimit: limit,
            moderationCommands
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
      inviteTrackerEnabled,
      trackTotalInvites,
      trackActiveInvites,
      showInviterName,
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
      events: { ...LOG_EVENT_DEFAULTS, ...(saved.events || {}) }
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

    if (!allowedGuild(req, guildId)) {
      return res.status(403).json({ error: "You cannot manage this server." });
    }
    if (!BOT_TOKEN) {
      return res.status(500).json({ error: "Bot token is not configured." });
    }
    if (!events || typeof events !== "object" || Array.isArray(events)) {
      return res.status(400).json({ error: "Invalid log event settings." });
    }
    if (Object.keys(events).some(key => !Object.hasOwn(LOG_EVENT_DEFAULTS, key)) ||
        Object.values(events).some(value => typeof value !== "boolean")) {
      return res.status(400).json({ error: "Invalid log event options." });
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
    settings[guildId].logs = {
      channelId,
      events: { ...LOG_EVENT_DEFAULTS, ...events }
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
    settings[guildId].tickets = {
      categoryId,
      logChannelId,
      panelChannelId,
      staffRoleId,
      createMessage: createMessage.trim()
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
  res.json({channels,roles,enabled:config.enabled!==false,xpMin:config.xpMin||15,xpMax:config.xpMax||25,cooldown:config.cooldown||60,channelId:config.channelId||"",message:config.message||"Congratulations {user}! You reached level {level}.",rewardLevel:config.rewardLevel||5,rewardRole:config.rewardRole||""});
 }catch(e){console.error("Leveling load:",e.message);res.status(500).json({error:"Could not load Leveling settings"});}
});

app.post("/api/leveling",async(req,res)=>{
 try{
  const guildId=String(req.body.guildId||"");
  if(!allowedGuild(req,guildId)) return res.status(403).json({error:"Access denied"});
  const b=req.body,min=Number(b.xpMin),max=Number(b.xpMax),cool=Number(b.cooldown),level=Number(b.rewardLevel);
  const channelId=String(b.channelId||""),roleId=String(b.rewardRole||""),message=String(b.message||"");
  if(typeof b.enabled!=="boolean"||!Number.isInteger(min)||min<1||min>100||!Number.isInteger(max)||max<min||max>100||!Number.isInteger(cool)||cool<5||cool>3600||!Number.isInteger(level)||level<1||level>100||message.length>1000)
   return res.status(400).json({error:"Please check the XP, cooldown, reward and message values."});
  const [cr,rr]=await Promise.all([discordRequest(`/guilds/${guildId}/channels`),discordRequest(`/guilds/${guildId}/roles`)]);
  if(!cr.ok||!rr.ok) return res.status(400).json({error:"Could not verify server data"});
  const channels=await cr.json(),roles=await rr.json();
  if(channelId&&!channels.some(c=>c.id===channelId&&(c.type===0||c.type===5))) return res.status(400).json({error:"Invalid announcement channel"});
  if(roleId&&!roles.some(r=>r.id===roleId&&!r.managed&&r.name!=="@everyone")) return res.status(400).json({error:"Invalid reward role"});
  const settings=readSettings();settings[guildId]=settings[guildId]||{};
  settings[guildId].leveling={enabled:b.enabled,xpMin:min,xpMax:max,cooldown:cool,channelId,message,rewardLevel:level,rewardRole:roleId};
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


app.get("/api/economy", (req,res)=>{
  try{
    const guildId=String(req.query.guildId||"");
    if(!allowedGuild(req,guildId)) return res.status(403).json({error:"Access denied."});
    const saved=(readSettings()[guildId]||{}).economy||{};
    res.json({
      enabled:saved.enabled!==false,
      startingBalance:saved.startingBalance??1000,
      dailyReward:saved.dailyReward??500,
      workMin:saved.workMin??100,
      workMax:saved.workMax??500,
      workCooldown:saved.workCooldown??60,
      currency:saved.currency||"Coins",
      bankEnabled:saved.bankEnabled!==false
    });
  }catch(e){
    console.error("Economy load:",e.message);
    res.status(500).json({error:"Could not load Economy settings."});
  }
});

app.post("/api/economy",(req,res)=>{
  try{
    const guildId=String(req.body.guildId||"");
    const b=req.body;
    if(!allowedGuild(req,guildId)) return res.status(403).json({error:"Access denied."});
    const start=Number(b.startingBalance),daily=Number(b.dailyReward);
    const min=Number(b.workMin),max=Number(b.workMax),cool=Number(b.workCooldown);
    const currency=typeof b.currency==="string"?b.currency.trim():"";
    if(typeof b.enabled!=="boolean"||typeof b.bankEnabled!=="boolean")
      return res.status(400).json({error:"Invalid enable settings."});
    if(!Number.isInteger(start)||start<0||start>1000000000)
      return res.status(400).json({error:"Starting balance must be 0 to 1,000,000,000."});
    if(!Number.isInteger(daily)||daily<0||daily>10000000)
      return res.status(400).json({error:"Daily reward must be 0 to 10,000,000."});
    if(!Number.isInteger(min)||!Number.isInteger(max)||min<0||max>10000000||min>max)
      return res.status(400).json({error:"Check the work reward minimum and maximum."});
    if(!Number.isInteger(cool)||cool<5||cool>86400)
      return res.status(400).json({error:"Work cooldown must be 5 to 86400 seconds."});
    if(!currency||currency.length>12)
      return res.status(400).json({error:"Currency name must be 1 to 12 characters."});
    const settings=readSettings();
    settings[guildId]=settings[guildId]||{};
    settings[guildId].economy={
      enabled:b.enabled,startingBalance:start,dailyReward:daily,
      workMin:min,workMax:max,workCooldown:cool,
      currency,bankEnabled:b.bankEnabled
    };
    const tmp=SETTINGS_FILE+".tmp";
    fs.writeFileSync(tmp,JSON.stringify(settings,null,2));
    fs.renameSync(tmp,SETTINGS_FILE);
    res.json({success:true,message:"Economy settings saved successfully."});
  }catch(e){
    console.error("Economy save:",e.message);
    res.status(500).json({error:"Could not save Economy settings."});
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

    res.json({ channels });
  } catch (error) {
    console.error("Announcements load error:", error.message);
    res.status(500).json({ error: "Could not load announcement channels." });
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
            footer: { text: "HR GOD MARKET" },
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
          ? "Bot needs permission to view the channel, send messages and embed links. Check @everyone permission too if pinging."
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
