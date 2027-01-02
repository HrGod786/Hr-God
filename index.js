

require("dotenv").config();

const fs = require("fs");
const path = require("path");
const { handleEconomyAction } = require("./economy-storage");
const {
  readAnnouncements,
  writeAnnouncements,
  withAnnouncementLock
} = require("./announcements-store");
const {
  Client,
  GatewayIntentBits,
  REST,
  Routes,
  SlashCommandBuilder,
  ChannelType,
  PermissionFlagsBits,
  Partials,
  EmbedBuilder,
  AttachmentBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle
} = require("discord.js");
const { createCanvas, loadImage } = require("@napi-rs/canvas");
const { commands: extraCommands, handleInteraction: handleExtraCommand, handleMessage: handleExtraMessage, startReminderScheduler } = require("./extra-commands");

const premiumFeatures = require("./premium-features");

const client = new Client({
  rest: {
    timeout: 60000,
    retries: 3
  },
  partials: [Partials.Message, Partials.Channel, Partials.Reaction, Partials.User],
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildInvites,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildPresences,
    GatewayIntentBits.GuildModeration,
    GatewayIntentBits.GuildExpressions,
    GatewayIntentBits.GuildMessageReactions,
      GatewayIntentBits.GuildVoiceStates
  ]
});

// GATEWAY DEBUG: diagnose delayed or missing Discord events
client.on("shardDisconnect", (event, shardId) => {
  console.error("[GATEWAY DEBUG] DISCONNECTED:", {
    shardId, code: event?.code, reason: event?.reason
  });
});
client.on("shardReconnecting", shardId => {
  console.log("[GATEWAY DEBUG] RECONNECTING:", shardId);
});
client.on("shardResume", (shardId, replayedEvents) => {
  console.log("[GATEWAY DEBUG] RESUMED:", { shardId, replayedEvents });
});
client.on("shardError", (error, shardId) => {
  console.error("[GATEWAY DEBUG] SHARD ERROR:", shardId, error);
});
client.on("shardReady", shardId => {
  console.log("[GATEWAY DEBUG] SHARD READY:", shardId);
});

const {
  getGuildSettings,
  getAllGuildSettings,
  updateGuildSettingsAtomic,
  claimNotificationEvent,
  updateGuildUserData,
  recordGuildAnalytics
} = require("./storage");

// Analytics message counts are batched to avoid one database write per message.
const analyticsMessageBuffer = new Map();

function queueAnalyticsMessage(guildId) {
  const key = String(guildId);
  analyticsMessageBuffer.set(key, (analyticsMessageBuffer.get(key) || 0) + 1);
}

async function flushAnalyticsMessageBuffer() {
  if (!analyticsMessageBuffer.size) return;

  const batch = Array.from(analyticsMessageBuffer.entries());
  analyticsMessageBuffer.clear();

  await Promise.allSettled(
    batch.map(([guildId, count]) =>
      recordGuildAnalytics(guildId, "messages", count)
    )
  );
}

const analyticsFlushTimer = setInterval(() => {
  void flushAnalyticsMessageBuffer();
}, 30000);
analyticsFlushTimer.unref?.();



const file = "./settings.json";
let settings = {};

if (fs.existsSync(file)) {
  settings = JSON.parse(fs.readFileSync(file, "utf8"));
}

function saveSettings() {
  const tempFile = file + ".bot.tmp";
  fs.writeFileSync(tempFile, JSON.stringify(settings, null, 2));
  fs.renameSync(tempFile, file);
}

function loadSettings() {
  try {
    settings = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    console.log("Settings reload error:", error.message);
  }
}


async function runAnnouncementScheduler() {
  if (announcementSchedulerRunning) return;
  announcementSchedulerRunning = true;

  try {
    while (true) {
      const item = await withAnnouncementLock(() => {
        const items = readAnnouncements();
        const due = items.find(entry =>
          entry.status === "pending" &&
          Number.isFinite(Date.parse(entry.scheduledAt)) &&
          Date.parse(entry.scheduledAt) <= Date.now()
        );

        if (!due) return null;

        due.status = "sending";
        due.updatedAt = new Date().toISOString();
        writeAnnouncements(items);

        return { ...due };
      });

      if (!item) break;

      let result;

      try {
        const guildSettings = await getGuildSettings(item.guildId);
        if (
          guildSettings?.premiumActive !== true ||
          Number(guildSettings?.premiumExpiresAt || 0) <= Date.now()
        ) {
          throw new Error("Premium expired or inactive. Scheduled announcement was not sent.");
        }

        const channel = await client.channels.fetch(item.channelId);

        if (!channel || !channel.isTextBased() || !channel.send) {
          throw new Error("Announcement channel is unavailable.");
        }

        const permissions = channel.permissionsFor(client.user);

        if (
          !permissions?.has(PermissionFlagsBits.SendMessages) ||
          !permissions?.has(PermissionFlagsBits.EmbedLinks)
        ) {
          throw new Error("Bot needs Send Messages and Embed Links permissions.");
        }

        if (
          item.everyone === true &&
          !permissions.has(PermissionFlagsBits.MentionEveryone)
        ) {
          throw new Error("Bot does not have Mention Everyone permission.");
        }

        const sent = await channel.send({
          content: item.everyone === true ? "@everyone" : undefined,
          embeds: [{
            title: item.title,
            description: item.message,
            color: 0x2B2D31,
            footer: { text: "HR NEXORA" },
            timestamp: new Date().toISOString()
          }],
          allowedMentions: {
            parse: item.everyone === true ? ["everyone"] : []
          }
        });

        result = {
          status: "sent",
          messageId: sent.id,
          sentAt: new Date().toISOString(),
          error: null
        };
      } catch (error) {
        result = {
          status: "failed",
          error: String(error.message || "Announcement failed").slice(0, 300)
        };

        console.error("Scheduled announcement failed:", item.id, result.error);
      }

      await withAnnouncementLock(() => {
        const items = readAnnouncements();
        const current = items.find(entry => entry.id === item.id);

        if (!current || current.status !== "sending") return;

        Object.assign(current, result, {
          updatedAt: new Date().toISOString()
        });

        writeAnnouncements(items);
      });
    }
  } catch (error) {
    console.error("Announcement scheduler error:", error.message);
  } finally {
    announcementSchedulerRunning = false;
  }
}

function startAnnouncementScheduler() {
  withAnnouncementLock(() => {
    const items = readAnnouncements();
    let recovered = false;

    for (const item of items) {
      if (item.status === "sending") {
        item.status = "failed";
        item.error = "Bot restarted while this announcement was sending. Review before rescheduling.";
        item.updatedAt = new Date().toISOString();
        recovered = true;
      }
    }

    if (recovered) writeAnnouncements(items);
  }).then(async () => {
    await runAnnouncementScheduler();
    setInterval(runAnnouncementScheduler, 15000);
  }).catch(error => {
    console.error("Announcement scheduler startup error:", error.message);
  });
}

let announcementSchedulerRunning = false;

const inviteCache = new Map();
const inviteTrackingUnavailable = new Set();
const levelingCooldowns = new Map();

function isInviteAccessError(error) {
  return error?.code === 50013 ||
    error?.code === 50001 ||
    /missing permissions|missing access|50013|50001/i.test(error?.message || "");
}

function getInviteTracker(guildId) {
  settings[guildId] ||= {};
  settings[guildId].inviteTracker ||= {
    totalByInviter: {},
    activeByInviter: {},
    joinedByMember: {}
  };
  return settings[guildId].inviteTracker;
}

async function refreshGuildInvites(guild) {
  try {
    const invites = await guild.invites.fetch();
    inviteCache.set(
      guild.id,
      new Map(invites.map(invite => [invite.code, {
        uses: invite.uses || 0,
        inviterId: invite.inviter?.id || null
      }]))
    );
    inviteTrackingUnavailable.delete(guild.id);
    console.log(`Invite cache ready: ${guild.name}`);
    return true;
  } catch (error) {
    if (isInviteAccessError(error)) {
      inviteTrackingUnavailable.add(guild.id);
      inviteCache.delete(guild.id);
      console.log(`Invite tracking unavailable in ${guild.name}. Other bot features will continue normally.`);
    } else {
      console.log(`Invite cache error (${guild.name}):`, error.message);
    }
    return false;
  }
}

async function detectUsedInvite(guild) {
  try {
    const wasUnavailable = inviteTrackingUnavailable.has(guild.id);
    const hadPreviousCache = inviteCache.has(guild.id);
    const previous = inviteCache.get(guild.id) || new Map();
    const currentInvites = await guild.invites.fetch();

    // Permission may have been granted after the bot joined this server.
    // Establish a fresh baseline first; never guess the inviter for this join.
    if (wasUnavailable || !hadPreviousCache) {
      inviteCache.set(
        guild.id,
        new Map(currentInvites.map(invite => [invite.code, {
          uses: invite.uses || 0,
          inviterId: invite.inviter?.id || null
        }]))
      );

      inviteTrackingUnavailable.delete(guild.id);
      console.log(`[INVITE] Tracking recovered for ${guild.name}. Baseline refreshed.`);
      return null;
    }

    let usedInvite = null;

    for (const invite of currentInvites.values()) {
      const oldUses = previous.get(invite.code)?.uses || 0;
      if ((invite.uses || 0) > oldUses && invite.inviter?.id) {
        usedInvite = invite;
        break;
      }
    }

    inviteCache.set(
      guild.id,
      new Map(currentInvites.map(invite => [invite.code, {
        uses: invite.uses || 0,
        inviterId: invite.inviter?.id || null
      }]))
    );

    return usedInvite;
  } catch (error) {
    if (isInviteAccessError(error)) {
      inviteTrackingUnavailable.add(guild.id);
      inviteCache.delete(guild.id);
      console.log(`Invite tracking unavailable in ${guild.name}. Other bot features will continue normally.`);
    } else {
      console.log(`Invite detection error (${guild.name}):`, error.message);
    }
    return null;
  }
}

function formatMemberMessage(template, member, extra = {}) {
  return String(template)
    .replace(/\{user\}/g, `<@${member.id}>`)
    .replace(/\{username\}/g, member.user.username)
    .replace(/\{displayName\}/g, member.displayName || member.user.username)
    .replace(/\{server\}/g, member.guild.name)
    .replace(/\{memberCount\}/g, String(extra.memberCount ?? member.guild.memberCount))
    .replace(/\{inviter\}/g, extra.inviterName || "Unknown")
    .replace(/\{inviterName\}/g, extra.inviterName || "Unknown")
    .replace(/\{inviterMention\}/g, extra.inviterMention || extra.inviterName || "Unknown")
    .replace(/\{inviteCode\}/g, extra.inviteCode || "Unknown")
    .replace(/\{totalInvites\}/g, String(extra.totalInvites ?? 0))
    .replace(/\{invites\}/g, String(extra.totalInvites ?? 0))
    .replace(/\{activeInvites\}/g, String(extra.activeInvites ?? 0));
}

async function sendModLog(guild, title, target, moderator, reason, extra = "") {
  try {
    const guildSettings = await getGuildSettings(guild.id) || {};

    const eventMap = {
      "Member Banned": "ban",
      "Member Kicked": "kick",
      "Member Muted": "mute",
      "Member Timed Out": "timeout",
      "Member Timeout Removed": "removeTimeout",
      "Member Unmuted": "removeTimeout",
      "Member Warned": "warn",
      "Member Unbanned": "unban",
      "Member Softbanned": "softban",
      "Member Tempbanned": "tempban",
      "Member Hardmuted": "hardmute",
      "Warnings Cleared": "clearwarns",
      "Possible Raid Detected": "raid"
    };

    const eventKey = eventMap[title] || "other";
    const eventSettings = guildSettings.moderationLogEvents || {};

    if (!String(title).startsWith("AutoMod:") && eventSettings[eventKey] === false) return;

    const reportsChannelId = eventKey === "raid"
      ? guildSettings.reportsChannelId
      : "";
    const autoModLogChannelId =
      String(title).startsWith("AutoMod:")
        ? guildSettings.autoMod?.logChannelId
        : "";
    const channelId = reportsChannelId || autoModLogChannelId || guildSettings.modlogs;
    if (!channelId) return;

    const channel =
      guild.channels.cache.get(channelId) ||
      await guild.channels.fetch(channelId).catch(() => null);

    if (!channel || !channel.isTextBased() || typeof channel.send !== "function") {
      console.warn("[MODLOG] Channel unavailable:", guild.id, channelId);
      return;
    }

    const embed = new EmbedBuilder()
      .setColor(0x5865F2)
      .setTitle(String(title).slice(0, 256))
      .setDescription(
        `**Member:** ${String(target).slice(0, 500)}\n` +
        `**Moderator:** ${String(moderator).slice(0, 200)}\n` +
        `**Reason:** ${String(reason || "No reason provided").slice(0, 1500)}` +
        `${extra ? `\n${String(extra).slice(0, 1000)}` : ""}`
      )
      .setTimestamp();

    await channel.send({ embeds: [embed] });
  } catch (error) {
    console.error("[MODLOG SEND ERROR]", guild?.id, error.message);
  }
}
async function sendActivityLog(guild, eventKey, title, description, thumbnail = null, image = null, sourceChannelId = null) {
  try {
    const guildSettings = await getGuildSettings(guild.id) || {};
    const logConfig = guildSettings.logs || {};

    if (logConfig.events?.[eventKey] === false) return;

    const ignored = Array.isArray(logConfig.ignoredChannelIds)
      ? logConfig.ignoredChannelIds : [];

    if (sourceChannelId && ignored.includes(String(sourceChannelId))) return;

    const routes = logConfig.channelRoutes || {};
    let category = "default";

    if (["memberJoin", "memberLeave"].includes(eventKey)) category = "joinLeave";
    else if (eventKey.startsWith("voice")) category = "voice";
    else if (eventKey.startsWith("message")) category = "message";
    else if (["channelCreate", "channelUpdate", "channelDelete",
      "threadCreate", "threadUpdate", "threadDelete", "guildUpdate",
      "emojiCreate", "emojiUpdate", "emojiDelete", "roleCreate",
      "roleUpdate", "roleDelete"].includes(eventKey)) category = "server";
    else if (["usernameChange", "avatarChange", "nicknameChange",
      "memberRoleUpdate", "memberTimeout", "memberRemoveTimeout",
      "ban", "unban"].includes(eventKey)) category = "member";

    const channelId = routes[category] || routes.default || logConfig.channelId;
    if (!channelId) return;

    const channel =
      guild.channels.cache.get(channelId) ||
      await guild.channels.fetch(channelId).catch(() => null);

    if (!channel || !channel.isTextBased() || typeof channel.send !== "function") return;

    const eventStyles = {
      memberJoin: { color: 0x2ECC71, emoji: "👋" },
      memberLeave: { color: 0xE67E22, emoji: "🚪" },
      memberRoleUpdate: { color: 0x9B59B6, emoji: "🎭" },
      memberTimeout: { color: 0xE74C3C, emoji: "⏳" },
      memberRemoveTimeout: { color: 0x2ECC71, emoji: "✅" },
      messageDelete: { color: 0xE74C3C, emoji: "🗑️" },
      messageEdit: { color: 0x3498DB, emoji: "✏️" },
      messagePurge: { color: 0xE67E22, emoji: "🧹" },
      ban: { color: 0x992D22, emoji: "🔨" },
      unban: { color: 0x2ECC71, emoji: "🔓" },
      roleCreate: { color: 0x2ECC71, emoji: "➕" },
      roleUpdate: { color: 0x9B59B6, emoji: "🎭" },
      roleDelete: { color: 0xE74C3C, emoji: "➖" },
      channelCreate: { color: 0x2ECC71, emoji: "📁" },
      channelUpdate: { color: 0x3498DB, emoji: "📝" },
      channelDelete: { color: 0xE74C3C, emoji: "🗑️" },
      threadCreate: { color: 0x2ECC71, emoji: "🧵" },
      threadUpdate: { color: 0x3498DB, emoji: "🧵" },
      threadDelete: { color: 0xE74C3C, emoji: "🧵" },
      guildUpdate: { color: 0x5865F2, emoji: "🏠" },
      emojiCreate: { color: 0x2ECC71, emoji: "😄" },
      emojiUpdate: { color: 0x3498DB, emoji: "😄" },
      emojiDelete: { color: 0xE74C3C, emoji: "😄" },
      voiceJoin: { color: 0x2ECC71, emoji: "🔊" },
      voiceMove: { color: 0x3498DB, emoji: "🔀" },
      voiceLeave: { color: 0xE67E22, emoji: "🔇" },
      usernameChange: { color: 0x3498DB, emoji: "👤" },
      avatarChange: { color: 0x9B59B6, emoji: "🖼️" },
      nicknameChange: { color: 0x3498DB, emoji: "✏️" }
    };

    const style = eventStyles[eventKey] || { color: 0x5865F2, emoji: "📋" };
    const serverIcon = guild.iconURL({ size: 128 });
    const botIcon = client.user?.displayAvatarURL({ size: 128 });

    // Convert existing bold-label descriptions into clean Discord fields.
    const lines = String(description || "No additional information").split("\n");
    const parsedFields = [];
    const intro = [];
    let current = null;

    for (const line of lines) {
      const match = line.match(/^\*\*(.{1,250}?):\*\*\s*(.*)$/);

      if (match) {
        if (current) parsedFields.push(current);
        current = { name: match[1], value: match[2] || "" };
      } else if (current) {
        current.value += (current.value ? "\n" : "") + line;
      } else {
        intro.push(line);
      }
    }

    if (current) parsedFields.push(current);

    const embed = new EmbedBuilder()
      .setColor(style.color)
      .setAuthor({
        name: `${guild.name} • HR NEXORA AUDIT`.slice(0, 256),
        ...(serverIcon ? { iconURL: serverIcon } : {})
      })
      .setTitle(`${style.emoji} ${String(title || "Activity Updated").slice(0, 240)}`)
      .setFooter({
        text: "HR NEXORA • PREMIUM AUDIT SYSTEM",
        ...(botIcon ? { iconURL: botIcon } : {})
      })
      .setTimestamp();

    const introText = intro.join("\n").trim();

    if (!parsedFields.length) {
      embed.setDescription(
        String(description || "No additional information").slice(0, 4000)
      );
    } else {
      if (introText) {
        embed.setDescription(introText.slice(0, 1000));
      }

      let remaining = 4700;
      let fieldCount = 0;

      for (const field of parsedFields) {
        if (remaining <= 0 || fieldCount >= 25) break;

        let value = String(field.value || "Not available").trim();

        // Display roles as a readable vertical list.
        if (/^Roles(?:\s*\[\d+\])?$/i.test(field.name)) {
          value = value.split(/,\s*/).filter(Boolean)
            .map(item => `• ${item}`).join("\n") || "No roles recorded";
        }

        let partIndex = 0;

        while (value.length && remaining > 0 && fieldCount < 25) {
          const chunkSize = Math.min(1024, remaining);
          let chunk = value.slice(0, chunkSize);

          if (value.length > chunkSize) {
            const breakAt = chunk.lastIndexOf("\n");
            if (breakAt > 700) chunk = chunk.slice(0, breakAt);
          }

          embed.addFields({
            name: (partIndex ? `${field.name} (continued)` : field.name).slice(0, 256),
            value: chunk || "Not available",
            inline: false
          });

          value = value.slice(chunk.length).trimStart();
          remaining -= chunk.length;
          fieldCount++;
          partIndex++;
        }
      }
    }

    if (thumbnail) embed.setThumbnail(thumbnail);
    if (image) embed.setImage(image);

    await channel.send({ embeds: [embed] });

  } catch (error) {
    console.error("Activity log error:", error.message);
  }
}


const commands = [
  new SlashCommandBuilder()
    .setName("setwelcome")
    .setDescription("Set welcome channel")
    .addChannelOption(o =>
      o.setName("channel").setDescription("Welcome channel")
        .addChannelTypes(ChannelType.GuildText).setRequired(true))
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild),

  new SlashCommandBuilder()
    .setName("setmodlogs")
    .setDescription("Set moderation logs channel")
    .addChannelOption(o =>
      o.setName("channel").setDescription("Moderation logs channel")
        .addChannelTypes(ChannelType.GuildText).setRequired(true))
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild),

  new SlashCommandBuilder()
    .setName("setleave")
    .setDescription("Set leave channel")
    .addChannelOption(o =>
      o.setName("channel").setDescription("Leave channel")
        .addChannelTypes(ChannelType.GuildText).setRequired(true))
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild),

  new SlashCommandBuilder()
    .setName("testwelcome")
    .setDescription("Test welcome message")
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild),

  new SlashCommandBuilder()
    .setName("testleave")
    .setDescription("Test leave message")
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild),

  new SlashCommandBuilder()
    .setName("ban")
    .setDescription("Ban a server member")
    .addUserOption(o => o.setName("user").setDescription("Member to ban").setRequired(true))
    .addStringOption(o => o.setName("reason").setDescription("Reason for ban")),

  new SlashCommandBuilder()
    .setName("kick")
    .setDescription("Kick a server member")
    .addUserOption(o => o.setName("user").setDescription("Member to kick").setRequired(true))
    .addStringOption(o => o.setName("reason").setDescription("Reason for kick")),

  new SlashCommandBuilder()
    .setName("mute")
    .setDescription("Timeout a server member")
    .addUserOption(o => o.setName("user").setDescription("Member to mute").setRequired(true))
    .addIntegerOption(o => o.setName("minutes").setDescription("Duration in minutes (uses server default if omitted)").setMinValue(1).setMaxValue(40320).setRequired(false))
    .addStringOption(o => o.setName("reason").setDescription("Reason for mute")),

  new SlashCommandBuilder()
    .setName("unmute")
    .setDescription("Remove a member timeout")
    .addUserOption(o => o.setName("user").setDescription("Member to unmute").setRequired(true)),

  new SlashCommandBuilder()
    .setName("warn")
    .setDescription("Give a member a warning")
    .addUserOption(o => o.setName("user").setDescription("Member to warn").setRequired(true))
    .addStringOption(o => o.setName("reason").setDescription("Warning reason").setRequired(true)),

  new SlashCommandBuilder()
    .setName("warnings")
    .setDescription("View a member's warnings")
    .addUserOption(o => o.setName("user").setDescription("Member").setRequired(true)),

  new SlashCommandBuilder()
    .setName("clearwarns")
    .setDescription("Clear a member's warnings")
    .addUserOption(o => o.setName("user").setDescription("Member").setRequired(true)),

  new SlashCommandBuilder()
    .setName("announce")
    .setDescription("Send a server announcement")
    .addChannelOption(o =>
      o.setName("channel").setDescription("Announcement channel")
        .addChannelTypes(ChannelType.GuildText).setRequired(true))
    .addStringOption(o =>
      o.setName("title").setDescription("Announcement title").setRequired(true))
    .addStringOption(o =>
      o.setName("message").setDescription("Announcement message").setRequired(true))
    .addBooleanOption(o =>
      o.setName("everyone").setDescription("Ping everyone").setRequired(false))
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild),

  new SlashCommandBuilder()
    .setName("reactionrole")
    .setDescription("Connect an emoji reaction to a role")
    .addChannelOption(o =>
      o.setName("channel").setDescription("Message channel")
        .addChannelTypes(ChannelType.GuildText).setRequired(true))
    .addStringOption(o =>
      o.setName("message_id").setDescription("Existing message ID").setRequired(true))
    .addStringOption(o =>
      o.setName("emoji").setDescription("Unicode emoji").setRequired(true))
    .addRoleOption(o =>
      o.setName("role").setDescription("Role to assign").setRequired(true))
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild),

  new SlashCommandBuilder()
    .setName("tempban")
    .setDescription("Temporarily ban a member")
    .addUserOption(o => o.setName("user").setDescription("Member to ban").setRequired(true))
    .addIntegerOption(o => o.setName("hours").setDescription("Duration hours (uses server default)").setMinValue(0).setMaxValue(8760).setRequired(false))
    .addIntegerOption(o => o.setName("minutes").setDescription("Additional minutes (uses server default)").setMinValue(0).setMaxValue(59).setRequired(false))
    .addStringOption(o => o.setName("reason").setDescription("Reason for ban")),

  new SlashCommandBuilder()
    .setName("setmuterole")
    .setDescription("Configure this server's mute role")
    .addRoleOption(o => o.setName("role").setDescription("Mute role").setRequired(true))
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageRoles),

  new SlashCommandBuilder()
    .setName("hardmute")
    .setDescription("Apply role-based hardmute to a member")
    .addUserOption(o => o.setName("user").setDescription("Member to hardmute").setRequired(true))
    .addStringOption(o => o.setName("reason").setDescription("Reason for hardmute")),

  new SlashCommandBuilder()
    .setName("unban")
    .setDescription("Remove a ban using user ID")
    .addStringOption(o => o.setName("userid").setDescription("Discord user ID").setRequired(true))
    .addStringOption(o => o.setName("reason").setDescription("Reason for unban")),

  new SlashCommandBuilder()
    .setName("help")
    .setDescription("Show Hr-God bot help menu"),

  new SlashCommandBuilder()
    .setName("purge")
    .setDescription("Delete multiple messages from this channel")
    .addIntegerOption(o =>
      o.setName("amount")
        .setDescription("Number of messages to delete (1-100)")
        .setMinValue(1)
        .setMaxValue(100)
        .setRequired(true))
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages),

  new SlashCommandBuilder()
    .setName("avatar")
    .setDescription("View your or another member's avatar")
    .addUserOption(o =>
      o.setName("user")
        .setDescription("Select a member")
        .setRequired(false)),

  new SlashCommandBuilder()
    .setName("lock")
    .setDescription("Lock a text channel")
    .addChannelOption(o => o.setName("channel").setDescription("Channel to lock").addChannelTypes(ChannelType.GuildText).setRequired(false))
    .addStringOption(o => o.setName("reason").setDescription("Reason for this action").setRequired(false))
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageChannels),

  new SlashCommandBuilder()
    .setName("unlock")
    .setDescription("Unlock a text channel")
    .addChannelOption(o => o.setName("channel").setDescription("Channel to unlock").addChannelTypes(ChannelType.GuildText).setRequired(false))
    .addStringOption(o => o.setName("reason").setDescription("Reason for this action").setRequired(false))
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageChannels),

  new SlashCommandBuilder()
    .setName("slowmode")
    .setDescription("Set channel slowmode")
    .addIntegerOption(o => o.setName("seconds").setDescription("Slowmode seconds (0-21600)").setMinValue(0).setMaxValue(21600).setRequired(true))
    .addChannelOption(o => o.setName("channel").setDescription("Target text channel").addChannelTypes(ChannelType.GuildText).setRequired(false))
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageChannels),

  new SlashCommandBuilder()
    .setName("nickname")
    .setDescription("Change a member's nickname")
    .addUserOption(o => o.setName("user").setDescription("Member").setRequired(true))
    .addStringOption(o => o.setName("nickname").setDescription("New nickname").setMaxLength(32).setRequired(true))
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageNicknames),

  new SlashCommandBuilder()
    .setName("userinfo")
    .setDescription("View a member's information")
    .addUserOption(o => o.setName("user").setDescription("Member").setRequired(false))
,
  new SlashCommandBuilder()
    .setName("invite")
    .setDescription("Get the HR NEXORA invite link"),

  new SlashCommandBuilder()
    .setName("softban")
    .setDescription("Softban a server member")
    .addUserOption(o => o.setName("user").setDescription("Member to softban").setRequired(true))
    .addStringOption(o => o.setName("reason").setDescription("Reason").setRequired(false))
    .addIntegerOption(o => o.setName("delete_days").setDescription("Days of messages to delete (0-7)").setMinValue(0).setMaxValue(7).setRequired(false))
    .setDefaultMemberPermissions(PermissionFlagsBits.BanMembers),

  new SlashCommandBuilder()
    .setName("role")
    .setDescription("Give a role to a member")
    .addUserOption(o => o.setName("user").setDescription("Member").setRequired(true))
    .addRoleOption(o => o.setName("role").setDescription("Role to give").setRequired(true))
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageRoles),

  new SlashCommandBuilder()
    .setName("removerole")
    .setDescription("Remove a role from a member")
    .addUserOption(o => o.setName("user").setDescription("Member").setRequired(true))
    .addRoleOption(o => o.setName("role").setDescription("Role to remove").setRequired(true))
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageRoles),

  new SlashCommandBuilder()
    .setName("suggest")
    .setDescription("Submit a suggestion for this server")
    .addStringOption(o =>
      o.setName("idea")
        .setDescription("Write your suggestion")
        .setMaxLength(1000)
        .setRequired(true)),
  new SlashCommandBuilder()
    .setName("serverinfo")
    .setDescription("View server information"),

  new SlashCommandBuilder()
    .setName("balance")
    .setDescription("Check your wallet and bank balance"),

  new SlashCommandBuilder()
    .setName("daily")
    .setDescription("Claim your daily coin reward"),

  new SlashCommandBuilder()
    .setName("work")
    .setDescription("Work to earn coins"),

  new SlashCommandBuilder()
    .setName("deposit")
    .setDescription("Deposit coins into your bank")
    .addIntegerOption(o => o.setName("amount").setDescription("Amount to deposit").setMinValue(1).setRequired(true)),

  new SlashCommandBuilder()
    .setName("withdraw")
    .setDescription("Withdraw coins from your bank")
    .addIntegerOption(o => o.setName("amount").setDescription("Amount to withdraw").setMinValue(1).setRequired(true)),


  new SlashCommandBuilder()
    .setName("level")
    .setDescription("View your or another member's level")
    .addUserOption(o => o.setName("user").setDescription("Member").setRequired(false)),

  new SlashCommandBuilder()
    .setName("rank")
    .setDescription("View your or another member's server rank")
    .addUserOption(o => o.setName("user").setDescription("Member").setRequired(false)),

  new SlashCommandBuilder()
    .setName("leaderboard")
    .setDescription("View the server's top 10 members"),

  new SlashCommandBuilder()
    .setName("profile")
    .setDescription("View your or another member's XP profile")
    .addUserOption(o => o.setName("user").setDescription("Member").setRequired(false)),

  ...extraCommands,
  ...premiumFeatures.commands,
];

const permissionMap = {
  reactionrole: PermissionFlagsBits.ManageGuild,
  announce: PermissionFlagsBits.ManageGuild,
  warn: PermissionFlagsBits.ModerateMembers,
  warnings: PermissionFlagsBits.ModerateMembers,
  clearwarns: PermissionFlagsBits.ModerateMembers,
  setmodlogs: PermissionFlagsBits.ManageGuild,
  setwelcome: PermissionFlagsBits.ManageGuild,
  setleave: PermissionFlagsBits.ManageGuild,
  testwelcome: PermissionFlagsBits.ManageGuild,
  testleave: PermissionFlagsBits.ManageGuild,
  ban: PermissionFlagsBits.BanMembers,
  kick: PermissionFlagsBits.KickMembers,
  mute: PermissionFlagsBits.ModerateMembers,
  unmute: PermissionFlagsBits.ModerateMembers,
  unban: PermissionFlagsBits.BanMembers,
  purge: PermissionFlagsBits.ManageMessages,
  lock: PermissionFlagsBits.ManageChannels,
  unlock: PermissionFlagsBits.ManageChannels,
  slowmode: PermissionFlagsBits.ManageChannels,
  nickname: PermissionFlagsBits.ManageNicknames,
  userinfo: PermissionFlagsBits.ViewChannel,
  softban: PermissionFlagsBits.BanMembers,
  tempban: PermissionFlagsBits.BanMembers,
  hardmute: PermissionFlagsBits.ManageRoles,
  setmuterole: PermissionFlagsBits.ManageRoles,
  role: PermissionFlagsBits.ManageRoles,
  removerole: PermissionFlagsBits.ManageRoles
};

async function registerCommands(guild) {
  const rest = new REST({ version: "10" }).setToken(process.env.DISCORD_TOKEN);

  await rest.put(
    Routes.applicationCommands(client.user.id),
    { body: commands.map(command => command.toJSON()) }
  );

  await rest.put(
    Routes.applicationGuildCommands(client.user.id, guild.id),
    { body: [] }
  );

  console.log(`Global commands ready: ${guild.name}`);
}


// HR NEXORA - Restore saved per-server Premium profile
async function applySavedBotGuildProfile(guild) {
  try {
    const config = await getGuildSettings(guild.id);
    const profile = config?.botProfile;

    if (!profile || !(
      config.premiumActive === true &&
      Number(config.premiumExpiresAt) > Date.now()
    )) return;

    const profileDir = path.join(__dirname, "dashboard", "uploads", "bot-profile");
    const body = {
      nick: profile.nick || null,
      bio: profile.bio || ""
    };

    for (const field of ["avatar", "banner"]) {
      const filename = profile[field + "File"];
      if (!filename || !/^[a-f0-9]{32}\.(png|jpg|gif)$/.test(filename)) continue;

      const fullPath = path.join(profileDir, filename);
      if (!fs.existsSync(fullPath)) continue;

      const ext = path.extname(filename).slice(1);
      const mime = ext === "jpg" ? "jpeg" : ext;
      const base64 = fs.readFileSync(fullPath).toString("base64");
      body[field] = `data:image/${mime};base64,${base64}`;
    }

    const result = await client.rest.patch(
      `/guilds/${guild.id}/members/@me`,
      { body }
    );

    console.log("[BOT PROFILE] Restored server profile:", guild.id);
    return result;
  } catch (error) {
    console.error("[BOT PROFILE] Restore failed:", guild.id, error.message);
  }
}


// ================================================
// HR NEXORA - SERVER STATS SYSTEM
// ================================================
const serverStatsLastRun = new Map();
let serverStatsBusy = false;

async function updateServerStatsForGuild(guild) {
  try {
    const settings = await getGuildSettings(guild.id) || {};
    const config = settings.serverStats || {};

    if (config.enabled === false) return;

    const interval = Math.min(60, Math.max(1,
      Number(config.updateInterval) || 5
    ));

    const lastRun = serverStatsLastRun.get(guild.id) || 0;
    if (Date.now() - lastRun < interval * 60000) return;

    // Mark successful attempt time to avoid repeated API calls.
    serverStatsLastRun.set(guild.id, Date.now());

    await guild.members.fetch({ withPresences: true }).catch(error => {
      console.warn("[SERVER STATS] Member fetch:", error.message);
    });

    const members = guild.members.cache;
    const total = Number(guild.memberCount) || members.size;
    const bots = members.filter(m => m.user.bot).size;
    const online = members.filter(m =>
      m.presence &&
      ["online", "idle", "dnd"].includes(m.presence.status)
    ).size;
    const voice = guild.voiceStates.cache.filter(
      state => Boolean(state.channelId)
    ).size;

    const categoryName = String(
      config.categoryName || "📊 SERVER STATS"
    ).slice(0, 100);

    let category = config.categoryId
      ? guild.channels.cache.get(config.categoryId)
      : null;

    if (!category || category.type !== ChannelType.GuildCategory) {
      category = await guild.channels.create({
        name: categoryName,
        type: ChannelType.GuildCategory,
        reason: "HR NEXORA Server Stats"
      });
    } else if (category.name !== categoryName) {
      await category.setName(categoryName);
    }

    const counters = [
      ["members", config.memberLabel || "Members", total],
      ["bots", config.botLabel || "Bots", bots],
      ["online", config.onlineLabel || "Online", online],
      ["voice", config.voiceLabel || "In Voice", voice]
    ];

    const channelIds = { ...(config.channels || {}) };

    for (const [key, label, count] of counters) {
      const name = `${String(label).slice(0, 80)}: ${count}`.slice(0, 100);

      let channel = channelIds[key]
        ? guild.channels.cache.get(channelIds[key])
        : null;

      if (!channel || channel.type !== ChannelType.GuildVoice) {
        channel = await guild.channels.create({
          name,
          type: ChannelType.GuildVoice,
          parent: category.id,
          reason: "HR NEXORA live Server Stats counter"
        });

        channelIds[key] = channel.id;
      } else {
        if (channel.parentId !== category.id) {
          await channel.setParent(category.id);
        }

        if (channel.name !== name) {
          await channel.setName(name);
        }
      }
    }

    await updateGuildSettingsAtomic(guild.id, current => {
      current.serverStats = {
        ...(current.serverStats || {}),
        categoryId: category.id,
        channels: channelIds
      };
      return current;
    });

    console.log("[SERVER STATS] Updated:", guild.id);
  } catch (error) {
    console.error("[SERVER STATS] ERROR:", guild.id, error.message);
  }
}

const serverStatsTimer = setInterval(async () => {
  if (!client.isReady() || serverStatsBusy) return;

  serverStatsBusy = true;

  try {
    for (const guild of client.guilds.cache.values()) {
      await updateServerStatsForGuild(guild);
    }
  } catch (error) {
    console.error("[SERVER STATS] Scheduler:", error.message);
  } finally {
    serverStatsBusy = false;
  }
}, 30000);

serverStatsTimer.unref?.();

client.once("clientReady", async () => {
  console.log(`Hr-God online as ${client.user.tag}`);
  client.user.setActivity("/help | HR NEXORA");
  for (const guild of client.guilds.cache.values()) {
    try {
      await registerCommands(guild);
    } catch (error) {
      console.log("Command registration error:", error.message);
    }
    await refreshGuildInvites(guild);
    await applySavedBotGuildProfile(guild);
  }

  for (const guild of client.guilds.cache.values()) {
    void updateServerStatsForGuild(guild);
  }

  startAnnouncementScheduler();
  startReminderScheduler(client);
  premiumFeatures.startScheduler(client);
});

client.on("guildCreate", async guild => {
  try {
    await updateGuildSettingsAtomic(guild.id, current => current);
    console.log("[GUILD] Settings row initialized:", guild.id);
  } catch (error) {
    console.error("[GUILD] Settings initialization failed:", guild.id, error.message);
  }
  try {
    await registerCommands(guild);
  } catch (error) {
    console.log(error.message);
  }

  await refreshGuildInvites(guild);
  await applySavedBotGuildProfile(guild);

  // HR NEXORA - New Server Owner Alert
  const ownerIds = [...new Set(
    (process.env.PREMIUM_ADMIN_IDS || "")
      .split(",")
      .map(id => id.trim())
      .filter(Boolean)
  )];

  const alert = new EmbedBuilder()
    .setColor(0x8B5CF6)
    .setTitle("🚀 HR NEXORA - NEW SERVER JOINED!")
    .setDescription("HR NEXORA has been added to a new Discord server!")
    .addFields(
      { name: "🏠 Server Name", value: guild.name, inline: false },
      { name: "🆔 Server ID", value: guild.id, inline: false },
      { name: "👥 Members", value: String(guild.memberCount ?? "Unknown"), inline: true },
      { name: "🌐 Total Servers", value: String(client.guilds.cache.size), inline: true }
    )
    .setTimestamp()
    .setFooter({ text: "HR NEXORA • Server Network" });

  for (const ownerId of ownerIds) {
    try {
      const owner = await client.users.fetch(ownerId);
      await owner.send({ embeds: [alert] });
      console.log("New server alert sent to owner:", ownerId);
    } catch (error) {
      console.log("Owner alert could not be sent:", error.message);
    }
  }
});


client.on("guildDelete", async guild => {
  const ownerIds = [...new Set(
    (process.env.PREMIUM_ADMIN_IDS || "")
      .split(",")
      .map(id => id.trim())
      .filter(Boolean)
  )];

  const alert = new EmbedBuilder()
    .setColor(0xEF4444)
    .setTitle("🚨 HR NEXORA - SERVER LEFT!")
    .setDescription("HR NEXORA has been removed from a Discord server!")
    .addFields(
      { name: "🏠 Server Name", value: guild.name || "Unknown", inline: false },
      { name: "🆔 Server ID", value: guild.id, inline: false },
      { name: "👥 Members", value: String(guild.memberCount ?? "Unknown"), inline: true },
      { name: "🌐 Total Servers", value: String(client.guilds.cache.size), inline: true },
      { name: "📌 Status", value: "Left / Removed (kick not confirmed)", inline: false }
    )
    .setTimestamp()
    .setFooter({ text: "HR NEXORA • Server Network" });

  for (const ownerId of ownerIds) {
    try {
      const owner = await client.users.fetch(ownerId);
      await owner.send({ embeds: [alert] });
      console.log("Server leave alert sent to owner:", ownerId);
    } catch (error) {
      console.log("Server leave alert could not be sent:", error.message);
    }
  }
});

client.on("inviteCreate", invite => {
  if (invite.guild) refreshGuildInvites(invite.guild);
});

client.on("inviteDelete", invite => {
  if (invite.guild) refreshGuildInvites(invite.guild);
});

client.on("interactionCreate", async interaction => {
  const helpPages = {
    main: {
      title: "𓆩・𝐇𝐑-𝐆𝐎𝐃 𝐇𝐄𝐋𝐏・𓆪",
      description: "Welcome to Hr-God! Select a category below to explore my commands.",
      fields: [
        { name: "🛡️ Moderation", value: "Ban, Kick, Mute, Unmute, Warn, Warnings, Clearwarns, Unban" },
        { name: "👋 Welcome & Leave", value: "Setwelcome, Setleave, Testwelcome, Testleave" },
        { name: "⚙️ Server Management", value: "Setmodlogs, Reactionrole, Announce, Invite, Serverinfo" }
      ]
    },
    moderation: {
      title: "🛡️ Moderation Commands",
      description: "`/ban` — Ban a member\n`/kick` — Kick a member\n`/mute` — Timeout a member\n`/unmute` — Remove timeout\n`/warn` — Give a warning\n`/warnings` — View warnings\n`/clearwarns` — Clear warnings\n`/unban` — Remove a ban\n`/purge` — Delete messages\n`/lock` — Lock a channel\n`/unlock` — Unlock a channel\n`/slowmode` — Set slowmode\n`/nickname` — Change a nickname\n`/userinfo` — View user information\n`/softban` — Softban a member\n`/role` — Give a role\n`/removerole` — Remove a role"
    },
    welcome: {
      title: "👋 Welcome & Leave",
      description: "`/setwelcome` — Set welcome channel\n`/setleave` — Set leave channel\n`/testwelcome` — Test welcome message\n`/testleave` — Test leave message"
    },
    management: {
      title: "⚙️ Server Management",
      description: "`/setmodlogs` — Set moderation log channel\n`/reactionrole` — Create a reaction role\n`/announce` — Send a server announcement"
    }
  };

  const makeHelpEmbed = page => new EmbedBuilder()
    .setColor(0x5865F2)
    .setTitle(page.title)
    .setDescription(page.description)
    .addFields(page.fields || [])
    .setFooter({ text: "Hr-God • Help Center" });

  const helpRow = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId("help_main").setLabel("Home").setEmoji("🏠").setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId("help_moderation").setLabel("Moderation").setEmoji("🛡️").setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId("help_welcome").setLabel("Welcome").setEmoji("👋").setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId("help_management").setLabel("Management").setEmoji("⚙️").setStyle(ButtonStyle.Secondary)
  );

  if (interaction.isButton() && interaction.customId.startsWith("help_")) {
    const page = helpPages[interaction.customId.slice(5)] || helpPages.main;
    return interaction.update({
      embeds: [makeHelpEmbed(page)],
      components: [helpRow]
    });
  }

  if (
    interaction.isButton() &&
    (interaction.customId.startsWith("suggest_approve:") ||
     interaction.customId.startsWith("suggest_reject:"))
  ) {
    loadSettings();
    try {
      const [action, targetGuildId, messageId] = interaction.customId.split(":");

      if (targetGuildId !== interaction.guildId || !interaction.guild) {
        return interaction.reply({ content: "Invalid suggestion.", ephemeral: true });
      }

      const reviewSettings = await getGuildSettings(targetGuildId) || {};
      const reviewConfig = reviewSettings.suggestions || {};
      const hasStaffRole = reviewConfig.staffRole &&
        interaction.member?.roles?.cache?.has(reviewConfig.staffRole);
      const hasManagePermission = interaction.memberPermissions?.has(
        PermissionFlagsBits.ManageGuild
      );

      if (!hasStaffRole && !hasManagePermission) {
        return interaction.reply({
          content: "You need the configured staff role or Manage Server permission to review suggestions.",
          ephemeral: true
        });
      }

      const reviewMessage = interaction.message;
      const reviewEmbed = reviewMessage.embeds[0];
      if (!reviewEmbed) {
        return interaction.reply({ content: "Suggestion review data is missing.", ephemeral: true });
      }
      const footerId = reviewEmbed.footer?.text?.replace("Suggestion ID: ", "");

      if (
        interaction.message.channelId !== reviewConfig.reviewChannel ||
        footerId !== messageId
      ) {
        return interaction.reply({
          content: "Invalid suggestion review message.",
          ephemeral: true
        });
      }

        if (reviewEmbed.title !== "📝 Suggestion Pending Review") {
          return interaction.reply({
            content: "This suggestion has already been reviewed.",
            ephemeral: true
          });
        }

      const approved = action === "suggest_approve";
      const destinationId = approved
        ? reviewConfig.approvedChannel
        : reviewConfig.rejectedChannel;
      const destination = destinationId
        ? interaction.guild.channels.cache.get(destinationId)
        : null;

      if (approved && (!destination || !destination.isTextBased())) {
        return interaction.reply({
          content: "Please configure a valid Approved Suggestions channel first.",
          ephemeral: true
        });
      }

      const resultEmbed = EmbedBuilder.from(reviewEmbed)
        .setColor(approved ? 0x2ECC71 : 0xE74C3C)
        .setTitle(approved ? "✅ Suggestion Approved" : "❌ Suggestion Rejected")
        .addFields({ name: "Reviewed by", value: `<@${interaction.user.id}>` })
        .setTimestamp();

      if (approved && destination) {
        const approvedEmbed = new EmbedBuilder()
          .setColor(0x2ECC71)
          .setTitle("✅ Approved Suggestion")
          .setDescription(reviewEmbed.description || "No suggestion text")
          .addFields({ name: "Suggested by", value: reviewEmbed.fields?.[0]?.value || "Unknown" })
          .setFooter({ text: "HR NEXORA • Approved Suggestion" })
          .setTimestamp();

        await destination.send({
          embeds: [approvedEmbed],
          allowedMentions: { parse: [] }
        });
      } else if (!approved && destination?.isTextBased()) {
        await destination.send({
          embeds: [resultEmbed],
          allowedMentions: { parse: [] }
        });
      }

      await interaction.update({
        embeds: [resultEmbed],
        components: []
      });
    } catch (error) {
      console.error("Suggestion review error:", error.message);
      const response = {
        content: "Could not process this suggestion review. Please try again.",
        ephemeral: true
      };
      if (interaction.replied || interaction.deferred) {
        await interaction.followUp(response).catch(() => {});
      } else {
        await interaction.reply(response).catch(() => {});
      }
    }
  }


  // HR NEXORA - Premium Ticket System
  if (
    interaction.isButton() &&
    (
      interaction.customId.startsWith("ticket_open:") ||
      interaction.customId.startsWith("ticket_rate:") ||
      ["ticket_claim", "ticket_close", "ticket_close_confirm", "ticket_close_cancel"].includes(interaction.customId)
    )
  ) {
    // Advanced Ticket PRO: handle ticket ratings in DM.
  if (interaction.customId.startsWith("ticket_rate:")) {
    try {
      const [, rateGuildId, rateChannelId, rateValue] = interaction.customId.split(":");
      const rating = Number(rateValue);

      if (!/^\\d{17,20}$/.test(rateGuildId || "") ||
          !/^\\d{17,20}$/.test(rateChannelId || "") ||
          !Number.isInteger(rating) || rating < 1 || rating > 5) {
        return interaction.reply({ content: "Invalid ticket rating.", ephemeral: true });
      }

      await updateGuildSettingsAtomic(rateGuildId, current => {
        current.tickets ||= {};
        current.tickets.history ||= [];
        const record = current.tickets.history.find(t => t.channelId === rateChannelId);

        if (!record || record.openerId !== interaction.user.id) return current;
        if (record.rating !== null && record.rating !== undefined) return current;

        record.rating = rating;
        record.ratedAt = Date.now();
        return current;
      });

      const latest = await getGuildSettings(rateGuildId) || {};
      const saved = (latest.tickets?.history || []).find(t => t.channelId === rateChannelId);

      if (!saved || saved.openerId !== interaction.user.id || Number(saved.rating) !== rating) {
        return interaction.reply({
          content: "This ticket rating is unavailable or has already been submitted.",
          ephemeral: true
        });
      }

      return interaction.update({
        content: `Thank you! Your ticket rating (${rating}/5 ⭐) has been saved.`,
        components: []
      });
    } catch (error) {
      console.error("[TICKET PRO] Rating save failed:", error);
      return interaction.reply({
        content: "Could not save your rating. Please try again later.",
        ephemeral: true
      }).catch(() => {});
    }
  }

  const guild = interaction.guild;
    const guildId = interaction.guildId;

    if (!guild || !guildId) {
      return interaction.reply({ content: "This ticket action can only be used inside a server.", ephemeral: true });
    }

    const liveSettings = await getGuildSettings(guildId) || {};
    const ticketConfig = liveSettings.tickets || {};
    const ticketData = ticketConfig.openTickets || {};

    const updateTickets = async updater => {
      return updateGuildSettingsAtomic(guildId, current => {
        current.tickets ||= {};
        current.tickets.openTickets ||= {};
        updater(current.tickets);
        return current;
      });
    };

    try {
      // Open a new ticket. Premium is checked only for new tickets.
      if (interaction.customId.startsWith("ticket_open:")) {
        if (interaction.customId !== `ticket_open:${guildId}`) {
          return interaction.reply({ content: "This ticket panel belongs to another server.", ephemeral: true });
        }

        const premium = liveSettings;
        const expiry = Number(premium.premiumExpiresAt) || 0;

        if (premium.premiumActive !== true || expiry <= Date.now()) {
          return interaction.reply({
            content: "Premium is required to open new support tickets on this server.",
            ephemeral: true
          });
        }

        const existing = Object.entries(ticketData).find(
          ([, t]) => t.openerId === interaction.user.id
        );

        if (existing) {
          const existingChannel = guild.channels.cache.get(existing[0]);
          if (existingChannel) {
            return interaction.reply({
              content: `You already have an open ticket: ${existingChannel}`,
              ephemeral: true
            });
          }
          await updateTickets(tickets => {
            delete tickets.openTickets[existing[0]];
          });
          delete ticketData[existing[0]];
        }

        await interaction.deferReply({ ephemeral: true });

        const overwrites = [
          {
            id: guild.roles.everyone.id,
            deny: [PermissionFlagsBits.ViewChannel]
          },
          {
            id: interaction.user.id,
            allow: [
              PermissionFlagsBits.ViewChannel,
              PermissionFlagsBits.SendMessages,
              PermissionFlagsBits.ReadMessageHistory,
              PermissionFlagsBits.AttachFiles
            ]
          },
          {
            id: client.user.id,
            allow: [
              PermissionFlagsBits.ViewChannel,
              PermissionFlagsBits.SendMessages,
              PermissionFlagsBits.ReadMessageHistory,
              PermissionFlagsBits.ManageChannels,
              PermissionFlagsBits.AttachFiles
            ]
          }
        ];

        if (ticketConfig.staffRoleId) {
          overwrites.push({
            id: ticketConfig.staffRoleId,
            allow: [
              PermissionFlagsBits.ViewChannel,
              PermissionFlagsBits.SendMessages,
              PermissionFlagsBits.ReadMessageHistory,
              PermissionFlagsBits.ManageMessages
            ]
          });
        }

        let ticketNumber = 0;

        await updateTickets(tickets => {
          tickets.ticketCounter = Math.max(0, Number(tickets.ticketCounter) || 0) + 1;
          ticketNumber = tickets.ticketCounter;
        });

        const channel = await guild.channels.create({
          name: `ticket-${String(ticketNumber).padStart(4, "0")}`,
          type: ChannelType.GuildText,
          parent: ticketConfig.categoryId || undefined,
          permissionOverwrites: overwrites,
          reason: `Support ticket opened by ${interaction.user.tag}`
        });

        const newTicket = {
          openerId: interaction.user.id,
          claimedBy: null,
          ticketNumber,
          createdAt: Date.now()
        };

        await updateTickets(tickets => {
          tickets.openTickets[channel.id] = newTicket;
        });

        ticketData[channel.id] = newTicket;

        const ticketWelcomeMessage = String(
          ticketConfig.createMessage || "Thanks for contacting support. Please describe your issue."
        ).replace(/\{user\}/gi, `<@${interaction.user.id}>`);

        const embed = new EmbedBuilder()
          .setColor(0x5865F2)
          .setTitle(`🎫 Support Ticket #${ticketNumber}`)
          .setDescription(
            `${ticketWelcomeMessage}\n\n**Opened by:** <@${interaction.user.id}>\n**Status:** Waiting for staff`
          )
          .setTimestamp();

        const row = new ActionRowBuilder().addComponents(
          new ButtonBuilder()
            .setCustomId("ticket_claim")
            .setLabel("Claim Ticket")
            .setEmoji("🙋")
            .setStyle(ButtonStyle.Primary),
          new ButtonBuilder()
            .setCustomId("ticket_close")
            .setLabel("Close Ticket")
            .setEmoji("🔒")
            .setStyle(ButtonStyle.Danger)
        );

        await channel.send({
          content: `<@${interaction.user.id}>${ticketConfig.staffRoleId ? ` <@&${ticketConfig.staffRoleId}>` : ""}`,
          embeds: [embed],
          components: [row],
          allowedMentions: {
            users: [interaction.user.id],
            roles: ticketConfig.staffRoleId ? [ticketConfig.staffRoleId] : []
          }
        });

        return interaction.editReply({ content: `Your ticket has been created: ${channel}` });
      }

      const state = ticketData[interaction.channelId];

      if (!state || !interaction.channel) {
        return interaction.reply({
          content: "This channel is not an active HR NEXORA ticket.",
          ephemeral: true
        });
      }

      const isStaff =
        (ticketConfig.staffRoleId && interaction.member?.roles?.cache?.has(ticketConfig.staffRoleId)) ||
        interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild) ||
        interaction.memberPermissions?.has(PermissionFlagsBits.Administrator);

      if (interaction.customId === "ticket_claim") {
        if (!isStaff) {
          return interaction.reply({
            content: "Only support staff can claim this ticket.",
            ephemeral: true
          });
        }

        if (state.claimedBy) {
          return interaction.reply({
            content: `This ticket is already claimed by <@${state.claimedBy}>.`,
            ephemeral: true
          });
        }

        const claimResult = await updateTickets(tickets => {
          const current = tickets.openTickets[interaction.channelId];
          if (current && !current.claimedBy) {
            current.claimedBy = interaction.user.id;
          }
        });

        const claimedState = claimResult.tickets?.openTickets?.[interaction.channelId];

        if (!claimedState || claimedState.claimedBy !== interaction.user.id) {
          return interaction.reply({
            content: `This ticket is already claimed by <@${claimedState?.claimedBy || "unknown"}>.`,
            ephemeral: true
          });
        }

        state.claimedBy = interaction.user.id;

        const embed = EmbedBuilder.from(interaction.message.embeds[0] || new EmbedBuilder())
          .setColor(0x2ECC71)
          .setDescription(
            `${interaction.message.embeds[0]?.description || "Support ticket"}\n\n**Claimed by:** <@${interaction.user.id}>`
          );

        return interaction.update({ embeds: [embed] });
      }

      if (interaction.customId === "ticket_close") {
        if (interaction.user.id !== state.openerId && !isStaff) {
          return interaction.reply({
            content: "Only the ticket creator or support staff can close this ticket.",
            ephemeral: true
          });
        }

        const row = new ActionRowBuilder().addComponents(
          new ButtonBuilder()
            .setCustomId("ticket_close_confirm")
            .setLabel("Confirm Close")
            .setStyle(ButtonStyle.Danger),
          new ButtonBuilder()
            .setCustomId("ticket_close_cancel")
            .setLabel("Cancel")
            .setStyle(ButtonStyle.Secondary)
        );

        return interaction.update({
          content: "Are you sure you want to close this ticket?",
          components: [row]
        });
      }

      if (interaction.customId === "ticket_close_cancel") {
        const row = new ActionRowBuilder().addComponents(
          new ButtonBuilder()
            .setCustomId("ticket_claim")
            .setLabel("Claim Ticket")
            .setEmoji("🙋")
            .setStyle(ButtonStyle.Primary),
          new ButtonBuilder()
            .setCustomId("ticket_close")
            .setLabel("Close Ticket")
            .setEmoji("🔒")
            .setStyle(ButtonStyle.Danger)
        );

        return interaction.update({
          content: null,
          components: [row]
        });
      }

      if (interaction.customId === "ticket_close_confirm") {
        if (interaction.user.id !== state.openerId && !isStaff) {
          return interaction.reply({
            content: "Only the ticket creator or support staff can close this ticket.",
            ephemeral: true
          });
        }

        await interaction.deferReply({ ephemeral: true });

        if (!ticketConfig.logChannelId) {
          return interaction.editReply({
            content: "Please configure a Support Log Channel in the dashboard before closing tickets. This ticket has been kept safe."
          });
        }

        const logChannel = await guild.channels.fetch(ticketConfig.logChannelId).catch(() => null);

        if (!logChannel || !logChannel.isTextBased() || !logChannel.send) {
          return interaction.editReply({
            content: "The configured Support Log Channel is unavailable. This ticket has been kept safe."
          });
        }

        const messages = await interaction.channel.messages.fetch({ limit: 100 });
        const transcript = [...messages.values()]
          .sort((a, b) => a.createdTimestamp - b.createdTimestamp)
          .map(m => {
            const time = new Date(m.createdTimestamp).toISOString();
            const text = (m.content || "").replace(/\r/g, "");
            const files = [...m.attachments.values()].map(a => a.url).join(" ");
            return `[${time}] ${m.author.tag}: ${text}${files ? ` [Attachments: ${files}]` : ""}`;
          })
          .join("\n");

        const transcriptFile = new AttachmentBuilder(
          Buffer.from(transcript || "No messages were found.", "utf8"),
          { name: `ticket-${state.ticketNumber || interaction.channelId}-transcript.txt` }
        );

        await logChannel.send({
          embeds: [
            new EmbedBuilder()
              .setColor(0xE74C3C)
              .setTitle("🔒 Ticket Closed")
              .setDescription(
                `**Ticket:** ${interaction.channel.name}\n**Opened by:** <@${state.openerId}>\n**Claimed by:** ${state.claimedBy ? `<@${state.claimedBy}>` : "Not claimed"}\n**Closed by:** <@${interaction.user.id}>`
              )
              .setTimestamp()
          ],
          files: [transcriptFile],
          allowedMentions: { parse: [] }
        });

        await updateTickets(tickets => {
        tickets.history ||= [];
        if (!tickets.history.some(t => t.channelId === interaction.channelId)) {
          tickets.history.unshift({
            channelId: interaction.channelId,
            ticketNumber: state.ticketNumber || null,
            openerId: state.openerId,
            claimedBy: state.claimedBy || null,
            createdAt: state.createdAt || null,
            closedAt: Date.now(),
            closedBy: interaction.user.id,
            rating: null,
            ratedAt: null
          });
          tickets.history = tickets.history.slice(0, 200);
        }
        delete tickets.openTickets[interaction.channelId];
      });

      try {
        const opener = await client.users.fetch(state.openerId);
        const ratingRow = new ActionRowBuilder().addComponents(
          ...[1, 2, 3, 4, 5].map(value =>
            new ButtonBuilder()
              .setCustomId(`ticket_rate:${guildId}:${interaction.channelId}:${value}`)
              .setLabel(`${value} ⭐`)
              .setStyle(value >= 4 ? ButtonStyle.Success : ButtonStyle.Secondary)
          )
        );
        await opener.send({
          content: `Your ticket #${state.ticketNumber || ""} in **${guild.name}** has been closed. Please rate your support experience:`,
          components: [ratingRow]
        });
      } catch (dmError) {
        console.log("[TICKET PRO] Could not DM ticket rating:", dmError.message);
      }

      delete ticketData[interaction.channelId];

        await interaction.editReply({ content: "Transcript saved. Closing ticket..." });
        await interaction.channel.delete(`Ticket closed by ${interaction.user.tag}`);
        return;
      }
    } catch (error) {
      console.error("Ticket system error:", error);
      const response = {
        content: "Ticket action failed. Check the bot's channel permissions and try again.",
        ephemeral: true
      };

      if (interaction.deferred || interaction.replied) {
        await interaction.followUp(response).catch(() => {});
      } else {
        await interaction.reply(response).catch(() => {});
      }
      return;
    }
  }

  if (interaction.isButton?.() && await premiumFeatures.handleComponent(interaction)) return;
  if (!interaction.isChatInputCommand()) return;
  if (!interaction.guild) return;

  loadSettings();

  const commandSettings = await getGuildSettings(interaction.guildId) || {};
  if (commandSettings.generalSettings?.commandsEnabled === false) {
    return interaction.reply({
      content: "❌ Server commands are currently disabled in General Settings.",
      ephemeral: true
    });
  }

const command = interaction.commandName;

// Per-server slash command analytics (aggregate only)
void updateGuildSettingsAtomic(interaction.guild.id, (data) => {
  data.analytics ??= {};
  data.analytics.slashCommands ??= {};

  const stats = data.analytics.slashCommands;
  stats.total = (stats.total || 0) + 1;
  stats.byCommand ??= {};
  stats.byCommand[command] = (stats.byCommand[command] || 0) + 1;
  stats.lastUsedAt = new Date().toISOString();

  return data;
}).catch(err => {
  console.error("[SLASH ANALYTICS ERROR]", err);
});

  if (await handleExtraCommand(interaction, client)) return;
  if (await premiumFeatures.handleInteraction(interaction, client)) return;
const moderationCommandNames = ["warn", "warnings", "clearwarns", "mute", "unmute", "kick", "ban", "unban", "softban", "tempban", "hardmute"];

const moderationSettings = commandSettings;
if (
  moderationCommandNames.includes(command) &&
  moderationSettings.moderationCommands?.[command] === false
) {
  return interaction.reply({
    content: `❌ The /${command} command is disabled by this server's administrators.`,
    ephemeral: true
  });
}

  if (command === "help") {
    return interaction.reply({
      embeds: [makeHelpEmbed(helpPages.main)],
      components: [helpRow],
      ephemeral: true
    });
  }

  if (command === "avatar") {
    const user = interaction.options.getUser("user") || interaction.user;
    const avatar = user.displayAvatarURL({ size: 4096 });

    const embed = new EmbedBuilder()
      .setColor(0x5865F2)
      .setTitle("🖼️ " + user.username + "'s Avatar")
      .setImage(avatar)
      .setFooter({ text: "Hr-God • Avatar Viewer" });

    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setLabel("Open Full Size")
        .setStyle(ButtonStyle.Link)
        .setURL(avatar)
    );

    return interaction.reply({
      embeds: [embed],
      components: [row]
    });
  }

  const requiredPermission = permissionMap[command];

  if (requiredPermission &&
      !interaction.memberPermissions?.has(requiredPermission)) {
    return interaction.reply({
      content: "❌ You don't have permission to use this command.",
      ephemeral: true
    });
  }


  if (["level", "rank", "leaderboard", "profile"].includes(command)) {
    const guild = interaction.guild;
    const guildId = interaction.guildId;

    const liveGuildSettings =
      await getGuildSettings(guildId) ||
      settings[guildId] ||
      {};

    settings[guildId] = liveGuildSettings;
    const levelData = liveGuildSettings.levelingData || {};
    const ranked = Object.entries(levelData)
      .sort((a, b) => (Number(b[1]?.xp) || 0) - (Number(a[1]?.xp) || 0));

    if (command === "leaderboard") {
      const top = ranked.slice(0, 10);
      const lines = await Promise.all(top.map(async ([userId, data], index) => {
        const member = guild.members.cache.get(userId);
        const username = member ? member.displayName : `<@${userId}>`;
        const xp = Math.max(0, Number(data?.xp) || 0);
        const level = Math.floor(Math.sqrt(xp / 100));
        return `**${index + 1}.** ${username} — Level **${level}** • **${xp} XP**`;
      }));

      const embed = new EmbedBuilder()
        .setColor(0xF1C40F)
        .setTitle("🏆 Server XP Leaderboard")
        .setDescription(lines.length ? lines.join("\n") : "No members have earned XP yet.")
        .setFooter({ text: guild.name })
        .setTimestamp();

      return interaction.reply({ embeds: [embed] });
    }

    const target = interaction.options.getUser("user") || interaction.user;
    const data = levelData[target.id] || { xp: 0 };
    const xp = Math.max(0, Number(data.xp) || 0);
    const level = Math.floor(Math.sqrt(xp / 100));
    const currentLevelXp = level * level * 100;
    const nextLevelXp = (level + 1) ** 2 * 100;
    const progress = xp - currentLevelXp;
    const needed = nextLevelXp - currentLevelXp;
    const percent = Math.min(100, Math.floor((progress / needed) * 100));
    const bar = "▰".repeat(Math.floor(percent / 10)) + "▱".repeat(10 - Math.floor(percent / 10));
    const rankIndex = ranked.findIndex(([id]) => id === target.id);
    const rank = rankIndex >= 0 ? `#${rankIndex + 1}` : "Unranked";

    const embed = new EmbedBuilder()
      .setColor(0xF1C40F)
      .setAuthor({
        name: `${target.username}'s ${command === "rank" ? "Rank" : "Level Profile"}`,
        iconURL: target.displayAvatarURL({ size: 256 })
      })
      .setThumbnail(target.displayAvatarURL({ size: 256 }))
      .addFields(
        { name: "⭐ Level", value: String(level), inline: true },
        { name: "✨ Total XP", value: `${xp} XP`, inline: true },
        { name: "🏆 Server Rank", value: rank, inline: true },
        { name: "📈 Progress", value: `${bar} ${percent}%\n${progress}/${needed} XP to next level`, inline: false }
      )
      .setFooter({ text: guild.name })
      .setTimestamp();

    return interaction.reply({ embeds: [embed] });
  }

  const guildId = interaction.guildId;
  if (!settings[guildId]) settings[guildId] = {};

  if (["balance", "daily", "work", "deposit", "withdraw"].includes(command)) {
    try {
      const amount = ["deposit", "withdraw"].includes(command)
        ? interaction.options.getInteger("amount", true)
        : 0;

      const result = await handleEconomyAction(guildId, interaction.user.id, command, amount);
      const config = result.config;
      const account = result.account;
      const currency = String(config.currency || "Coins");

      if (result.status === "disabled") {
        return interaction.reply({ content: "❌ Economy is disabled in this server.", ephemeral: true });
      }
      if (result.status === "bank_disabled") {
        return interaction.reply({ content: "🏦 Bank is disabled in this server.", ephemeral: true });
      }
      if (result.status === "invalid_amount") {
        return interaction.reply({ content: "❌ Enter a valid amount.", ephemeral: true });
      }
      if (result.status === "insufficient_wallet") {
        return interaction.reply({ content: "❌ You don't have enough coins in your wallet.", ephemeral: true });
      }
      if (result.status === "insufficient_bank") {
        return interaction.reply({ content: "❌ You don't have enough coins in your bank.", ephemeral: true });
      }
      if (result.status === "cooldown") {
        if (command === "daily") {
          const hours = Math.floor(result.remaining / 3600000);
          const minutes = Math.ceil((result.remaining % 3600000) / 60000);
          return interaction.reply({ content: "⏳ Daily reward available in " + hours + "h " + minutes + "m.", ephemeral: true });
        }
        return interaction.reply({ content: "⏳ You can work again in " + Math.ceil(result.remaining / 1000) + " seconds.", ephemeral: true });
      }

      if (command === "balance") {
        return interaction.reply({
          content: "💰 **" + interaction.user.username + "'s Balance**\nWallet: **" + account.wallet.toLocaleString() + " " + currency + "**" +
            (config.bankEnabled !== false ? "\nBank: **" + account.bank.toLocaleString() + " " + currency + "**" : "")
        });
      }
      if (command === "daily") {
        return interaction.reply({ content: "🎁 You claimed **" + result.reward.toLocaleString() + " " + currency + "** daily reward!" });
      }
      if (command === "work") {
        return interaction.reply({ content: "💼 Work completed! You earned **" + result.reward.toLocaleString() + " " + currency + "**." });
      }

      return interaction.reply({
        content: "✅ " + (command === "deposit" ? "Deposited" : "Withdrew") + " **" + amount.toLocaleString() + " " + currency + "**."
      });
    } catch (error) {
      console.error("Neon economy error:", error);
      return interaction.reply({ content: "❌ Economy database error. Please try again.", ephemeral: true });
    }
  }
  try {
    if (command === "suggest") {
      const config = settings[guildId].suggestions || {};

      if (config.enabled === false) {
        return interaction.reply({
          content: "Suggestions are currently disabled in this server.",
          ephemeral: true
        });
      }

      const idea = interaction.options.getString("idea", true).trim();
      if (!idea) {
        return interaction.reply({
          content: "Please enter a suggestion.",
          ephemeral: true
        });
      }

      const suggestionChannel = interaction.guild.channels.cache.get(config.suggestionChannel);
      const reviewChannel = interaction.guild.channels.cache.get(config.reviewChannel);

      if (!suggestionChannel?.isTextBased() || !reviewChannel?.isTextBased()) {
        return interaction.reply({
          content: "Please configure valid Suggestion and Review channels in the dashboard.",
          ephemeral: true
        });
      }

      const embed = new EmbedBuilder()
        .setColor(0x5865F2)
        .setTitle("💡 New Server Suggestion")
        .setDescription(idea)
        .setAuthor({
          name: interaction.user.tag,
          iconURL: interaction.user.displayAvatarURL()
        })
        .setFooter({ text: "HR NEXORA • Suggestion" })
        .setTimestamp();

      const posted = await suggestionChannel.send({
        embeds: [embed],
        allowedMentions: { parse: [] }
      });

      await Promise.all([
        posted.react("👍").catch(() => null),
        posted.react("👎").catch(() => null)
      ]);

      const reviewRow = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId(`suggest_approve:${guildId}:${posted.id}`)
          .setLabel("Approve")
          .setEmoji("✅")
          .setStyle(ButtonStyle.Success),
        new ButtonBuilder()
          .setCustomId(`suggest_reject:${guildId}:${posted.id}`)
          .setLabel("Reject")
          .setEmoji("❌")
          .setStyle(ButtonStyle.Danger)
      );

      const reviewEmbed = new EmbedBuilder()
        .setColor(0xF1C40F)
        .setTitle("📝 Suggestion Pending Review")
        .setDescription(idea)
        .addFields(
          { name: "Suggested by", value: `<@${interaction.user.id}>`, inline: true },
          { name: "Suggestion", value: `[Open suggestion](${posted.url})`, inline: true }
        )
        .setFooter({ text: `Suggestion ID: ${posted.id}` })
        .setTimestamp();

      await reviewChannel.send({
        embeds: [reviewEmbed],
        components: [reviewRow],
        allowedMentions: { parse: [] }
      });

      return interaction.reply({
        content: config.statusMessage || "Thank you! Your suggestion has been submitted for review.",
        ephemeral: true
      });
    }

    if (command === "invite") {
      const url = "https://discord.com/oauth2/authorize?client_id=1577219271019331584&scope=bot%20applications.commands&permissions=1099780148294";
      const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setLabel("Add HR NEXORA")
          .setStyle(ButtonStyle.Link)
          .setURL(url)
      );
      return interaction.reply({
        content: "🤖 **Invite HR NEXORA**\nClick the button below to add the bot to your server.",
        components: [row],
        ephemeral: true
      });
    }

    if (command === "serverinfo") {
      const guild = interaction.guild;
      const embed = new EmbedBuilder()
        .setColor(0x5865F2)
        .setTitle(`📊 ${guild.name}`)
        .setThumbnail(guild.iconURL({ size: 256 }))
        .addFields(
          { name: "Server ID", value: guild.id },
          { name: "Members", value: String(guild.memberCount), inline: true },
          { name: "Owner ID", value: guild.ownerId, inline: true },
          { name: "Created", value: `<t:${Math.floor(guild.createdTimestamp / 1000)}:D>`, inline: true },
          { name: "Text Channels", value: String(guild.channels.cache.filter(c => c.type === ChannelType.GuildText).size), inline: true },
          { name: "Roles", value: String(guild.roles.cache.size), inline: true }
        )
        .setFooter({ text: "HR NEXORA • Server Info" });
      return interaction.reply({ embeds: [embed] });
    }

    if (command === "softban") {
      const user = interaction.options.getUser("user");
      const reason = interaction.options.getString("reason") || `Softban by ${interaction.user.tag}`;
      const days = interaction.options.getInteger("delete_days") ?? 1;

      if (user.id === interaction.user.id || user.id === client.user.id ||
          user.id === interaction.guild.ownerId) {
        return interaction.reply({ content: "❌ You cannot softban this user.", ephemeral: true });
      }

      const member = await interaction.guild.members.fetch(user.id).catch(() => null);
      if (member && !member.bannable) {
        return interaction.reply({ content: "❌ I cannot ban this member. Check role hierarchy and permissions.", ephemeral: true });
      }

      await interaction.guild.members.ban(user.id, {
        deleteMessageSeconds: days * 86400,
        reason
      });
      await interaction.guild.members.unban(user.id, `Softban completed: ${reason}`);
      await sendModLog(interaction.guild, "Member Softbanned", `${user.tag} (${user.id})`, interaction.user.tag, reason, `Deleted messages: ${days} day(s)`);
      return interaction.reply({ content: `✅ ${user.tag} has been softbanned.`, ephemeral: true });
    }

    if (command === "role" || command === "removerole") {
      const user = interaction.options.getUser("user");
      const role = interaction.options.getRole("role");
      const member = await interaction.guild.members.fetch(user.id).catch(() => null);
      const botMember = interaction.guild.members.me;

      if (!member) {
        return interaction.reply({ content: "❌ Member not found in this server.", ephemeral: true });
      }
      if (!role || role.id === interaction.guild.id || role.managed || !role.editable) {
        return interaction.reply({ content: "❌ I cannot manage that role. Check my role hierarchy.", ephemeral: true });
      }
      if (!botMember?.permissions.has(PermissionFlagsBits.ManageRoles)) {
        return interaction.reply({ content: "❌ I need the Manage Roles permission.", ephemeral: true });
      }

      if (command === "role") {
        if (member.roles.cache.has(role.id)) {
          return interaction.reply({ content: `ℹ️ ${user.tag} already has ${role.name}.`, ephemeral: true });
        }
        await member.roles.add(role, `Role added by ${interaction.user.tag}`);
        return interaction.reply({ content: `✅ Added ${role} to ${user.tag}.` });
      } else {
        if (!member.roles.cache.has(role.id)) {
          return interaction.reply({ content: `ℹ️ ${user.tag} does not have ${role.name}.`, ephemeral: true });
        }
        await member.roles.remove(role, `Role removed by ${interaction.user.tag}`);
        return interaction.reply({ content: `✅ Removed ${role} from ${user.tag}.` });
      }
    }

    if (command === "lock" || command === "unlock") {
    const channel = interaction.options.getChannel("channel") || interaction.channel;
    const reason = interaction.options.getString("reason") || "No reason provided";

    if (!channel || !channel.permissionOverwrites) {
      return interaction.reply({ content: "❌ Invalid channel.", ephemeral: true });
    }

    const locked = command === "lock";

    await channel.permissionOverwrites.edit(interaction.guild.roles.everyone, {
      SendMessages: locked ? false : null
    }, reason);

    const embed = new EmbedBuilder()
      .setColor(locked ? 0xED4245 : 0x57F287)
      .setTitle(locked ? "🔒 CHANNEL LOCKED" : "🔓 CHANNEL UNLOCKED")
      .setDescription(
        locked
          ? "This channel has been locked by the staff team."
          : "This channel has been unlocked. Members can chat again."
      )
      .addFields(
        { name: "📢 Channel", value: `${channel}`, inline: true },
        { name: "👮 Moderator", value: `${interaction.user}`, inline: true },
        { name: "📝 Reason", value: reason }
      )
      .setFooter({ text: interaction.guild.name })
      .setTimestamp();

    return interaction.reply({ embeds: [embed] });
  }

  if (command === "slowmode") {
    const seconds = interaction.options.getInteger("seconds");
    const channel = interaction.options.getChannel("channel") || interaction.channel;

    if (!channel || typeof channel.setRateLimitPerUser !== "function") {
      return interaction.reply({ content: "❌ Invalid text channel.", ephemeral: true });
    }

    await channel.setRateLimitPerUser(seconds);

    if (seconds === 0) {
      return interaction.reply({
        content: `✅ Slowmode **DISABLED** in ${channel}.`
      });
    }

    return interaction.reply({
      content: `⏱️ Slowmode **ENABLED** in ${channel} — ${seconds} seconds.`
    });
  }

  if (command === "nickname") {
    const user = interaction.options.getUser("user");
    const nickname = interaction.options.getString("nickname");
    const member = await interaction.guild.members.fetch(user.id).catch(() => null);

    if (!member) {
      return interaction.reply({ content: "❌ Member not found in this server.", ephemeral: true });
    }
    if (user.id === interaction.guild.ownerId || user.id === client.user.id) {
      return interaction.reply({ content: "❌ I cannot change this member's nickname.", ephemeral: true });
    }
    if (!member.manageable) {
      return interaction.reply({ content: "❌ I cannot manage this member. Check role hierarchy.", ephemeral: true });
    }

    await member.setNickname(nickname);
    return interaction.reply({ content: `✅ Nickname updated for ${user.tag}.` });
  }

  if (command === "userinfo") {
    const user = interaction.options.getUser("user") || interaction.user;
    const member = await interaction.guild.members.fetch(user.id).catch(() => null);
    const embed = new EmbedBuilder()
      .setColor(0x5865F2)
      .setTitle(`👤 User Information: ${user.tag}`)
      .setThumbnail(user.displayAvatarURL({ size: 256 }))
      .addFields(
        { name: "User ID", value: user.id },
        { name: "Bot Account", value: user.bot ? "Yes" : "No", inline: true },
        { name: "Account Created", value: `<t:${Math.floor(user.createdTimestamp / 1000)}:D>`, inline: true },
        { name: "Joined Server", value: member?.joinedTimestamp ? `<t:${Math.floor(member.joinedTimestamp / 1000)}:D>` : "Not a server member", inline: true }
      )
      .setFooter({ text: "HR NEXORA • User Info" });

    return interaction.reply({ embeds: [embed], ephemeral: true });
  }

  if (command === "purge") {
      const amount = interaction.options.getInteger("amount");
      const channel = interaction.channel;
      const botMember = interaction.guild.members.me;

      if (!channel || typeof channel.bulkDelete !== "function") {
        return interaction.reply({
          content: "❌ This channel does not support message purging.",
          ephemeral: true
        });
      }

      if (!botMember?.permissionsIn(channel).has(PermissionFlagsBits.ManageMessages)) {
        return interaction.reply({
          content: "❌ I need Manage Messages permission in this channel.",
          ephemeral: true
        });
      }

      const deleted = await channel.bulkDelete(amount, true);

      return interaction.reply({
        content: `✅ Successfully deleted ${deleted.size} message(s). Messages older than 14 days are skipped.`,
        ephemeral: true
      });
    }

    if (command === "warn") {
      await interaction.deferReply({ ephemeral: true });

      const user = interaction.options.getUser("user");
      const reason = interaction.options.getString("reason");

      if (user.id === interaction.user.id || user.id === client.user.id) {
        return interaction.editReply({
          content: "❌ You cannot warn yourself or the bot."
        });
      }

      const updated = await updateGuildSettingsAtomic(guildId, current => {
        current.warnings ||= {};
        current.warnings[user.id] ||= [];
        current.warnings[user.id].push({
          reason,
          moderator: interaction.user.tag,
          date: new Date().toISOString()
        });

        if (current.warnings[user.id].length > 100) {
          current.warnings[user.id].splice(
            0,
            current.warnings[user.id].length - 100
          );
        }

        return current;
      });

      const total = updated.warnings[user.id].length;

      const modPrefs = (await getGuildSettings(guildId) || {}).moderationPreferences || {};

      if (modPrefs.warnDm !== false) {
        user.send(
          `You received a warning in ${interaction.guild.name}. Reason: ${reason}`
        ).catch(() => null);
      }

      await sendModLog(
        interaction.guild,
        "Member Warned",
        user.tag + " (" + user.id + ")",
        interaction.user.tag,
        reason,
        "Total warnings: " + total
      );

      return interaction.editReply({
        content: "⚠️ Warning added for " + user.tag + ". Total warnings: " + total
      });
    }

    if (command === "warnings") {
      const user = interaction.options.getUser("user");
      const guildSettings = await getGuildSettings(guildId) || {};
      const list = guildSettings.warnings?.[user.id] || [];

      if (!list.length) {
        return interaction.reply({
          content: "✅ " + user.tag + " has no warnings.",
          ephemeral: true
        });
      }

      const lines = list.slice(-10).map((w, i) =>
        (list.length - Math.min(list.length, 10) + i + 1) +
        ". " + w.reason + " — " + w.moderator
      );

      return interaction.reply({
        content: "⚠️ Warnings for " + user.tag + " (" + list.length +
          " total):\n" + lines.join("\n"),
        ephemeral: true
      });
    }

    if (command === "clearwarns") {
      const user = interaction.options.getUser("user");
      let count = 0;

      await updateGuildSettingsAtomic(guildId, current => {
        current.warnings ||= {};
        const list = current.warnings[user.id] || [];
        count = list.length;
        delete current.warnings[user.id];
        return current;
      });

      if (!count) {
        return interaction.reply({
          content: "This member has no warnings to clear.",
          ephemeral: true
        });
      }

      await sendModLog(
        interaction.guild,
        "Warnings Cleared",
        user.tag + " (" + user.id + ")",
        interaction.user.tag,
        "Warnings cleared",
        "Total cleared: " + count
      );

      return interaction.reply({
        content: "✅ Cleared " + count + " warnings for " + user.tag + ".",
        ephemeral: true
      });
    }

    if (command === "reactionrole") {
      const channel = interaction.options.getChannel("channel");
      const messageId = interaction.options.getString("message_id");
      const emoji = interaction.options.getString("emoji");
      const role = interaction.options.getRole("role");

      if (role.managed || role.id === interaction.guild.id) {
        return interaction.reply({ content: "❌ This role cannot be assigned.", ephemeral: true });
      }

      const botMember = interaction.guild.members.me;
      if (!botMember.permissionsIn(channel).has(PermissionFlagsBits.ManageRoles) ||
          !botMember.permissionsIn(channel).has(PermissionFlagsBits.ReadMessageHistory)) {
        return interaction.reply({ content: "❌ I need Manage Roles and Read Message History permissions.", ephemeral: true });
      }

      if (role.position >= botMember.roles.highest.position) {
        return interaction.reply({ content: "❌ Move my bot role above the selected role.", ephemeral: true });
      }

      try {
        const message = await channel.messages.fetch(messageId);
        await message.react(emoji);

        await updateGuildSettingsAtomic(guildId, current => {
          current.reactionRoles ||= {};
          current.reactionRoles[messageId + ":" + emoji] = {
            channelId: channel.id,
            roleId: role.id
          };
          return current;
        });

        return interaction.reply({ content: "✅ Reaction Role created for " + role.name + ".", ephemeral: true });
      } catch (error) {
        return interaction.reply({ content: "❌ Could not add reaction. Check the message ID, emoji and bot permissions.", ephemeral: true });
      }
    }

    if (command === "announce") {
      const channel = interaction.options.getChannel("channel");
      const title = interaction.options.getString("title");
      const content = interaction.options.getString("message");
      const everyone = interaction.options.getBoolean("everyone") || false;

      if (!channel || !channel.isTextBased()) {
        return interaction.reply({ content: "❌ Choose a valid text channel.", ephemeral: true });
      }

      const botMember = interaction.guild.members.me;
      const perms = botMember?.permissionsIn(channel);

      if (!perms?.has(PermissionFlagsBits.SendMessages) ||
          !perms?.has(PermissionFlagsBits.EmbedLinks)) {
        return interaction.reply({
          content: "❌ I need Send Messages and Embed Links permissions.",
          ephemeral: true
        });
      }

      if (everyone && !perms?.has(PermissionFlagsBits.MentionEveryone)) {
        return interaction.reply({
          content: "❌ I need Mention Everyone permission in this channel to ping @everyone.",
          ephemeral: true
        });
      }

      const announcementText =
        `${everyone ? "@everyone\n\n" : ""}` +
        `📢 **${title}**\n\n` +
        `${content}\n\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `👑 **HR NEXORA**`;

      if (announcementText.length > 2000) {
        return interaction.reply({
          content: "❌ Announcement is too long for a normal Discord message. Please shorten it.",
          ephemeral: true
        });
      }

      await interaction.deferReply({ ephemeral: true });

      try {
        await channel.send({
          content: announcementText,
          allowedMentions: { parse: everyone ? ["everyone"] : [] }
        });

        return interaction.editReply({
          content: "✅ Announcement sent to " + channel + "."
        });
      } catch (error) {
        console.error("[ANNOUNCE ERROR]", error);
        return interaction.editReply({
          content: "❌ Announcement could not be sent. Check the channel permissions and try again."
        });
      }
    }

    if (command === "setwelcome") {
      const channel = interaction.options.getChannel("channel");
      await updateGuildSettingsAtomic(guildId, current => {
        current.welcome = channel.id;
        return current;
      });

      return interaction.reply({
        content: `✅ Welcome channel set to ${channel}`,
        ephemeral: true
      });
    }

    if (command === "setleave") {
      const channel = interaction.options.getChannel("channel");
      await updateGuildSettingsAtomic(guildId, current => {
        current.leave = channel.id;
        return current;
      });

      return interaction.reply({
        content: `✅ Leave channel set to ${channel}`,
        ephemeral: true
      });
    }

    if (command === "setmodlogs") {
      const channel = interaction.options.getChannel("channel");
      await updateGuildSettingsAtomic(guildId, current => {
        current.modlogs = channel.id;
        return current;
      });

      return interaction.reply({
        content: `✅ Moderation logs channel set to ${channel}`,
        ephemeral: true
      });
    }

    if (command === "testwelcome") {
      const liveSettings = await getGuildSettings(guildId) || {};
      const channel = interaction.guild.channels.cache.get(liveSettings.welcome);
      if (!channel) {
        return interaction.reply({ content: "Set welcome channel first!", ephemeral: true });
      }

      await channel.send(`👋 Welcome ${interaction.user} to **${interaction.guild.name}**! ❤️`);
      return interaction.reply({ content: "✅ Welcome test sent!", ephemeral: true });
    }

    if (command === "testleave") {
      const liveSettings = await getGuildSettings(guildId) || {};
      const channel = interaction.guild.channels.cache.get(liveSettings.leave);
      if (!channel) {
        return interaction.reply({ content: "Set leave channel first!", ephemeral: true });
      }

      await channel.send(`👋 **${interaction.user.tag}** has left the server.`);
      return interaction.reply({ content: "✅ Leave test sent!", ephemeral: true });
    }

    if (command === "ban" || command === "kick" || command === "mute" || command === "unmute" || command === "hardmute") {
      const user = interaction.options.getUser("user");
      const member = await interaction.guild.members.fetch(user.id).catch(() => null);
      const reason = interaction.options.getString("reason") || `Action by ${interaction.user.tag}`;

      if (!member) {
        return interaction.reply({ content: "❌ Member not found in this server.", ephemeral: true });
      }

      if (user.id === interaction.user.id || user.id === client.user.id) {
        return interaction.reply({ content: "❌ You cannot moderate yourself or the bot.", ephemeral: true });
      }

      if (!member.manageable && command !== "ban" && command !== "kick") {
        return interaction.reply({ content: "❌ I cannot moderate this member. Check role hierarchy.", ephemeral: true });
      }

      if (command === "ban") {
        if (!member.bannable) {
          return interaction.reply({ content: "❌ I cannot ban this member. Check my role position and permissions.", ephemeral: true });
        }

        const modPrefs = (await getGuildSettings(guildId) || {}).moderationPreferences || {};
        if (modPrefs.banDm !== false) {
          await user.send(`You were banned from ${interaction.guild.name}. Reason: ${reason}`).catch(() => null);
        }
        const purgeDays = Math.max(0, Math.min(7, Number(modPrefs.banPurgeDays ?? 2)));
        await member.ban({ reason, deleteMessageSeconds: purgeDays * 86400 });
        await sendModLog(interaction.guild, "Member Banned", `${user.tag} (${user.id})`, interaction.user.tag, reason);
        return interaction.reply(`🔨 ${user.tag} has been banned. Reason: ${reason}`);
      }

      if (command === "kick") {
        if (!member.kickable) {
          return interaction.reply({ content: "❌ I cannot kick this member. Check my role position and permissions.", ephemeral: true });
        }

        const modPrefs = (await getGuildSettings(guildId) || {}).moderationPreferences || {};
        if (modPrefs.kickDm !== false) {
          await user.send(`You were kicked from ${interaction.guild.name}. Reason: ${reason}`).catch(() => null);
        }
        await member.kick(reason);
        await sendModLog(interaction.guild, "Member Kicked", `${user.tag} (${user.id})`, interaction.user.tag, reason);
        return interaction.reply(`👢 ${user.tag} has been kicked. Reason: ${reason}`);
      }

      if (command === "mute") {
        const modPrefs = (await getGuildSettings(guildId) || {}).moderationPreferences || {};
        const minutes = interaction.options.getInteger("minutes") ?? Number(modPrefs.timeoutDefaultMinutes ?? modPrefs.muteDefaultMinutes ?? 60);
        if (!Number.isInteger(minutes) || minutes < 1 || minutes > 40320) {
          return interaction.reply({ content: "❌ Mute duration must be between 1 and 40320 minutes.", ephemeral: true });
        }
        if (modPrefs.timeoutDm !== false) {
          await user.send(`You were timed out in ${interaction.guild.name} for ${minutes} minutes. Reason: ${reason}`).catch(() => null);
        }
        await member.timeout(minutes * 60 * 1000, reason);
        await sendModLog(interaction.guild, "Member Timed Out", `${user.tag} (${user.id})`, interaction.user.tag, reason, `Duration: ${minutes} minutes`);
        return interaction.reply(`🔇 ${user.tag} timed out for ${minutes} minutes. Reason: ${reason}`);
      }

      if (command === "hardmute") {
        const settings = await getGuildSettings(guildId) || {};
        const muteRole = settings.hardmuteRoleId
          ? interaction.guild.roles.cache.get(settings.hardmuteRoleId)
          : null;
        const botMember = interaction.guild.members.me;
        const prefs = settings.moderationPreferences || {};
        const durationMinutes = Number(prefs.hardmuteDefaultMinutes ?? 0);

        if (!muteRole || !muteRole.editable || !botMember?.permissions.has(PermissionFlagsBits.ManageRoles)) {
          return interaction.reply({ content: "❌ Configure a valid mute role using /setmuterole and check Manage Roles permission.", ephemeral: true });
        }
        if (!member.manageable || !Number.isInteger(durationMinutes) || durationMinutes < 0 || durationMinutes > 40320) {
          return interaction.reply({ content: "❌ Cannot hardmute this member. Check role hierarchy and duration settings.", ephemeral: true });
        }
        if (settings.hardmuteRecords?.[user.id]) {
          return interaction.reply({ content: "❌ This member is already hardmuted.", ephemeral: true });
        }

        const originalRoles = member.roles.cache.filter(role =>
          role.id !== interaction.guild.id &&
          role.id !== muteRole.id &&
          !role.managed
        );

        if (originalRoles.some(role => !role.editable)) {
          return interaction.reply({ content: "❌ I cannot remove every role from this member. Check bot role hierarchy.", ephemeral: true });
        }

        const originalRoleIds = originalRoles.map(role => role.id);
        const expiresAt = durationMinutes > 0
          ? Date.now() + durationMinutes * 60000
          : null;

        try {
          await updateGuildSettingsAtomic(guildId, current => {
            current.hardmuteRecords ||= {};
            current.hardmuteRecords[user.id] = {
              roleIds: originalRoleIds,
              moderatorId: interaction.user.id,
              appliedAt: Date.now(),
              expiresAt
            };
            return current;
          });

          if (prefs.hardmuteDm !== false) {
            await user.send(`You were hardmuted in ${interaction.guild.name}${durationMinutes ? ` for ${durationMinutes} minutes` : ""}. Reason: ${reason}`).catch(() => null);
          }

          if (originalRoleIds.length) await member.roles.remove(originalRoleIds, reason);
          await member.roles.add(muteRole, reason);

          await sendModLog(
            interaction.guild,
            "Member Hardmuted",
            `${user.tag} (${user.id})`,
            interaction.user.tag,
            reason,
            durationMinutes ? `Duration: ${durationMinutes} minutes` : "Permanent hardmute"
          );

          return interaction.reply(`🔇 ${user.tag} has been hardmuted${durationMinutes ? ` for ${durationMinutes} minutes` : " permanently"}.`);
        } catch (error) {
          console.error("[HARDMUTE ERROR]", error);

          try {
            const currentMember = await interaction.guild.members.fetch(user.id).catch(() => null);
            if (currentMember) {
              if (currentMember.roles.cache.has(muteRole.id)) {
                await currentMember.roles.remove(muteRole, "Rolling back failed hardmute");
              }
              const restore = originalRoleIds.filter(id => {
                const role = interaction.guild.roles.cache.get(id);
                return role && role.editable && !currentMember.roles.cache.has(id);
              });
              if (restore.length) await currentMember.roles.add(restore, "Rolling back failed hardmute");
            }
            await updateGuildSettingsAtomic(guildId, current => {
              if (current.hardmuteRecords) delete current.hardmuteRecords[user.id];
              return current;
            });
          } catch (rollbackError) {
            console.error("[HARDMUTE ROLLBACK ERROR]", rollbackError);
          }

          return interaction.reply({ content: "❌ Hardmute failed. Check bot permissions and role hierarchy.", ephemeral: true });
        }
      }

      if (command === "unmute") {
        const settings = await getGuildSettings(guildId) || {};
        const record = settings.hardmuteRecords?.[user.id];

        try {
          await member.timeout(null, reason).catch(() => {});

          if (record) {
            const muteRole = settings.hardmuteRoleId
              ? interaction.guild.roles.cache.get(settings.hardmuteRoleId)
              : null;

            if (muteRole && member.roles.cache.has(muteRole.id)) {
              if (!muteRole.editable) throw new Error("Mute role is not editable.");
              await member.roles.remove(muteRole, reason);
            }

            const restoreRoles = (record.roleIds || [])
              .map(id => interaction.guild.roles.cache.get(id))
              .filter(role => role && !role.managed && role.id !== interaction.guild.id);

            if (restoreRoles.some(role => !role.editable)) {
              throw new Error("One or more saved roles cannot currently be restored.");
            }

            const missingRoles = restoreRoles.filter(role => !member.roles.cache.has(role.id));
            if (missingRoles.length) {
              await member.roles.add(missingRoles, "Restoring roles after hardmute");
            }

            await updateGuildSettingsAtomic(guildId, current => {
              if (current.hardmuteRecords) delete current.hardmuteRecords[user.id];
              return current;
            });
          }

          await sendModLog(interaction.guild, "Member Timeout Removed", `${user.tag} (${user.id})`, interaction.user.tag, reason);
          return interaction.reply(`🔊 Timeout removed and saved roles restored for ${user.tag}.`);
        } catch (error) {
          console.error("[UNMUTE RESTORE ERROR]", error);
          return interaction.reply({
            content: "❌ Role restoration could not finish. The hardmute record is preserved; check bot role permissions and try /unmute again.",
            ephemeral: true
          });
        }
      }
    }

    if (command === "setmuterole") {
      const role = interaction.options.getRole("role");
      const botMember = interaction.guild.members.me;

      if (!role || role.id === interaction.guild.id || role.managed || !role.editable) {
        return interaction.reply({ content: "❌ This role cannot be used as a mute role. Check bot role hierarchy.", ephemeral: true });
      }
      if (!botMember?.permissions.has(PermissionFlagsBits.ManageRoles)) {
        return interaction.reply({ content: "❌ I need Manage Roles permission.", ephemeral: true });
      }

      await updateGuildSettingsAtomic(guildId, current => {
        current.hardmuteRoleId = role.id;
        return current;
      });
      return interaction.reply({ content: `✅ Hardmute role configured: ${role}`, ephemeral: true });
    }

    if (command === "tempban") {
      const user = interaction.options.getUser("user");
      const modPrefs = (await getGuildSettings(guildId) || {}).moderationPreferences || {};
      const hours = interaction.options.getInteger("hours") ?? Number(modPrefs.tempbanDefaultHours ?? 0);
      const minutes = interaction.options.getInteger("minutes") ?? Number(modPrefs.tempbanDefaultMinutes ?? 0);
      const reason = interaction.options.getString("reason") || `Action by ${interaction.user.tag}`;
      const durationMs = (hours * 60 + minutes) * 60 * 1000;
      if (!Number.isInteger(hours) || hours < 0 || hours > 8760 ||
          !Number.isInteger(minutes) || minutes < 0 || minutes > 59) {
        return interaction.reply({ content: "❌ Invalid tempban duration settings.", ephemeral: true });
      }

      if (user.id === interaction.user.id || user.id === client.user.id) {
        return interaction.reply({ content: "❌ You cannot ban yourself or the bot.", ephemeral: true });
      }
      if (durationMs > 0 && durationMs < 60000) {
        return interaction.reply({ content: "❌ Minimum temporary ban duration is 1 minute.", ephemeral: true });
      }

      await interaction.deferReply({ ephemeral: true });
      let expirySaved = false;

      try {
        if (modPrefs.tempbanDm !== false) {
          await user.send(`You were temporarily banned from ${interaction.guild.name}. Reason: ${reason}`).catch(() => null);
        }

        if (durationMs > 0) {
          const expiresAt = Date.now() + durationMs;
          await updateGuildSettingsAtomic(guildId, current => {
            current.tempBans ||= [];
            current.tempBans = current.tempBans.filter(item => item.userId !== user.id);
            current.tempBans.push({
              userId: user.id,
              expiresAt,
              reason,
              moderatorId: interaction.user.id
            });
            return current;
          });
          expirySaved = true;
        }

        const purgeDays = Math.max(0, Math.min(7, Number(modPrefs.tempbanPurgeDays ?? 2)));
        await interaction.guild.members.ban(user.id, {
          reason,
          deleteMessageSeconds: purgeDays * 86400
        });

        const durationText = durationMs > 0
          ? `${hours} hour(s), ${minutes} minute(s)`
          : "Permanent";
        await sendModLog(interaction.guild, "Member Tempbanned", `${user.tag} (${user.id})`, interaction.user.tag, reason, `Duration: ${durationText}`);
        return interaction.editReply(`🔨 ${user.tag} banned. Duration: ${durationText}.`);
      } catch (error) {
        if (expirySaved) {
          await updateGuildSettingsAtomic(guildId, current => {
            current.tempBans = (current.tempBans || []).filter(item => item.userId !== user.id);
            return current;
          }).catch(rollbackError => console.error("[TEMPBAN ROLLBACK ERROR]", rollbackError));
        }
        console.error("[TEMPBAN ERROR]", error);
        return interaction.editReply("❌ Tempban failed. Check bot permissions and database connection.");
      }
    }

    if (command === "unban") {
      const userId = interaction.options.getString("userid");
      const reason = interaction.options.getString("reason") || `Action by ${interaction.user.tag}`;

      if (!/^\d{17,20}$/.test(userId)) {
        return interaction.reply({ content: "❌ Enter a valid Discord user ID.", ephemeral: true });
      }

      await interaction.guild.members.unban(userId, reason);
      await sendModLog(interaction.guild, "Member Unbanned", userId, interaction.user.tag, reason);
      return interaction.reply(`✅ Ban removed for user ID: ${userId}`);
    }

  } catch (error) {
    console.error(error);

    if (interaction.replied || interaction.deferred) {
      return interaction.followUp({
        content: "❌ Action failed. Check bot permissions and role hierarchy.",
        ephemeral: true
      });
    }

    return interaction.reply({
      content: "❌ Action failed. Check bot permissions and role hierarchy.",
      ephemeral: true
    });
  }
});

const processedWelcomeJoins = new Map();
const premiumRaidJoinEvents = new Map();
const premiumSecurityAlertCooldowns = new Map();

async function sendPremiumSecurityAlert(guild, title, description, settingKey) {
  try {
    const config = await getGuildSettings(guild.id);
    if (!config || config.premiumActive !== true ||
        Number(config.premiumExpiresAt) <= Date.now()) return;

    const security = config.premiumModeration || {};
    if (security.enabled !== true || security[settingKey] !== true) return;

    const channel = security.logChannelId
      ? guild.channels.cache.get(security.logChannelId)
      : null;

    const payload = {
      embeds: [{
        title,
        description,
        color: 0x9b59b6,
        timestamp: new Date().toISOString(),
        footer: { text: "HR NEXORA • SECURITY PRO" }
      }]
    };

    if (channel && channel.isTextBased()) {
      await channel.send(payload).catch(error =>
        console.error("[SECURITY PRO] Alert send failed:", error.message)
      );
    } else {
      await sendModLog(guild, title, "Security event", "HR NEXORA", description);
    }
  } catch (error) {
    console.error("[SECURITY PRO] Alert error:", error.message);
  }
}

async function monitorPremiumNukeEvent(guild, eventName, targetName, targetId) {
  let executorText = "Unknown — Audit Log entry unavailable";
  try {
    const auditType = eventName === "Role Deleted" ? 32 : 12;
    let matchedEntry = null;

    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) {
        await new Promise(resolve => setTimeout(resolve, 1000));
      }

      const logs = await guild.fetchAuditLogs({ type: auditType, limit: 8 });
      matchedEntry = logs.entries.find(entry =>
        String(entry.targetId || entry.target?.id || "") === String(targetId) &&
        Date.now() - entry.createdTimestamp < 20000
      );

      if (matchedEntry) break;
    }

    if (matchedEntry?.executor) {
      executorText = `${matchedEntry.executor.tag || matchedEntry.executor.username} (<@${matchedEntry.executor.id}>)\nExecutor ID: ${matchedEntry.executor.id}`;
    }
  } catch (error) {
    console.error("[SECURITY PRO] Audit log lookup failed:", error.message);
    executorText = "Unavailable — bot needs View Audit Log permission";
  }

  await sendPremiumSecurityAlert(
    guild,
    "🛡️ Anti-Nuke Monitor: " + eventName,
    "**Detected:** " + eventName +
    "\n**Target:** " + String(targetName || "Unknown") +
    "\n**Target ID:** " + String(targetId || "Unknown") +
    "\n**Executor:** " + executorText +
    "\n**Action:** Alert only. No automatic punishment was taken.",
    "antiNuke"
  );
}

client.on("guildMemberAdd", async member => {
  const joinKey = `${member.guild.id}:${member.id}`;
  console.log("[NOTIFY EVENT] type=welcome pid=" + process.pid + " key=" + joinKey + " time=" + new Date().toISOString());
  const previousJoin = processedWelcomeJoins.get(joinKey);

  if (previousJoin && Date.now() - previousJoin < 120000) {
    console.log("[JOIN] Duplicate event ignored:", joinKey);
    return;
  }

  processedWelcomeJoins.set(joinKey, Date.now());
  void recordGuildAnalytics(
    member.guild.id,
    "joins",
    1,
    member.guild.memberCount
  ).catch(error =>
    console.error("[ANALYTICS] Join tracking failed:", error.message)
  );



  if (processedWelcomeJoins.size > 5000) {
    const cutoff = Date.now() - 120000;
    for (const [key, timestamp] of processedWelcomeJoins) {
      if (timestamp < cutoff) processedWelcomeJoins.delete(key);
    }
  }

  const eventStarted = Date.now();

  // Always read latest per-server settings from Neon.
  let config;
  try {
    config = await getGuildSettings(member.guild.id);
  } catch (error) {
    console.error("[JOIN] Neon settings read failed:", error.message);
    config = null;
  }

  if (!config) {
    loadSettings();
    config = settings[member.guild.id] || {};
  } else {
    settings[member.guild.id] = config;
  }

  try {
    const security = config.premiumModeration || {};
    const premiumSecurityActive =
      config.premiumActive === true &&
      Number(config.premiumExpiresAt) > Date.now() &&
      security.enabled === true &&
      security.antiRaid === true;

    if (premiumSecurityActive && !member.user.bot) {
      const guildId = member.guild.id;
      const now = Date.now();
      const windowMs = Math.min(60, Math.max(5, Number(security.raidWindowSeconds) || 10)) * 1000;
      const threshold = Math.min(30, Math.max(5, Number(security.raidJoinThreshold) || 8));
      const recent = (premiumRaidJoinEvents.get(guildId) || [])
        .filter(timestamp => now - timestamp <= windowMs);
      recent.push(now);
      premiumRaidJoinEvents.set(guildId, recent);

      const cooldownKey = guildId + ":raid";
      const lastAlert = premiumSecurityAlertCooldowns.get(cooldownKey) || 0;

      if (recent.length >= threshold && now - lastAlert > 60000) {
        premiumSecurityAlertCooldowns.set(cooldownKey, now);
        const logChannel = security.logChannelId
          ? member.guild.channels.cache.get(security.logChannelId)
          : null;
        const description =
          "**Joins detected:** " + recent.length +
          "\n**Detection window:** " + Math.round(windowMs / 1000) + " seconds" +
          "\n**Latest member:** " + member.user.tag + " (" + member.id + ")" +
          "\n**Action:** Alert only. No members were automatically punished.";

        if (logChannel && logChannel.isTextBased()) {
          await logChannel.send({
            embeds: [{
              title: "🚨 HR NEXORA SECURITY • Possible Raid",
              description,
              color: 0xe67e22,
              timestamp: new Date().toISOString()
            }]
          }).catch(error => console.error("[ANTI-RAID] Log error:", error.message));
        } else {
          await sendModLog(member.guild, "Possible Raid Detected",
            String(recent.length) + " joins in " + Math.round(windowMs / 1000) + " seconds",
            "HR NEXORA", description);
        }
      }
    }
  } catch (error) {
    console.error("[ANTI-RAID] Detection error:", error.message);
  }

  console.log("[JOIN] Settings loaded:", {
    guildId: member.guild.id,
    welcomeChannel: config.welcome || null
  });

  void premiumFeatures.handleMemberJoin(member).catch(error =>
    console.error("[JOIN] Premium processing error:", error.message)
  );

  void sendActivityLog(
    member.guild,
    "memberJoin",
    "Member Joined",
    `**Member:** ${member.user.tag} (<@${member.id}>)\n**Account Created:** <t:${Math.floor(member.user.createdTimestamp / 1000)}:F>\n**Member Count:** ${member.guild.memberCount}`,
    member.user.displayAvatarURL({ size: 256 })
  );

  // Autoroles run independently and never delay the welcome message.
  void (async () => {
    const autoroles = config.autoroles;
    if (autoroles?.enabled !== true || !Array.isArray(autoroles.roleIds)) return;

    try {
      const botMember = member.guild.members.me;
      if (!botMember) return;

      const validRoles = autoroles.roleIds
        .map(id => member.guild.roles.cache.get(id))
        .filter(role =>
          role &&
          !role.managed &&
          role.id !== member.guild.id &&
          role.position < botMember.roles.highest.position
        );

      if (validRoles.length) {
        await member.roles.add(validRoles, "Automatic role assignment");
      }
    } catch (error) {
      console.error("[JOIN] Autoroles error:", error.message);
    }
  })();

  // HR NEXORA DM Welcome & Server Guide runs independently of public welcome.
  void (async () => {
    const dm = config.dmWelcome || {};
    if (dm.enabled !== true || member.user.bot) return;

    try {
      const guild = member.guild;
      const owner = await guild.fetchOwner().catch(() => null);
      const selectedChannel = async id => {
        if (!id) return null;
        return guild.channels.cache.get(id) ||
          await guild.channels.fetch(id).catch(() => null);
      };

      const rules = await selectedChannel(dm.rulesChannel);
      const general = await selectedChannel(dm.generalChannel);
      const announcements = await selectedChannel(dm.announcementsChannel);
      const createdAt = `<t:${Math.floor(guild.createdTimestamp / 1000)}:D>`;
      const ownerName = owner?.user?.tag || owner?.user?.username || "Unavailable";

      const replaceVars = value => String(value || "")
        .replace(/\{user\}/g, `<@${member.id}>`)
        .replace(/\{username\}/g, member.user.username)
        .replace(/\{server\}/g, guild.name)
        .replace(/\{memberCount\}/g, String(guild.memberCount))
        .replace(/\{owner\}/g, ownerName)
        .replace(/\{createdAt\}/g, createdAt)
        .replace(/\{rulesChannel\}/g, rules ? `<#${rules.id}>` : "Not configured")
        .replace(/\{generalChannel\}/g, general ? `<#${general.id}>` : "Not configured")
        .replace(/\{announcementChannel\}/g, announcements ? `<#${announcements.id}>` : "Not configured");

      // Use only the custom description configured for this guild.
      const description = String(dm.description || "").slice(0, 1000);

      const info = dm.info || {};
      const fields = [];

      const channelLinks = [];
      if (info.rules !== false && rules)
        channelLinks.push(`[📜 Read Server Rules](https://discord.com/channels/${guild.id}/${rules.id})`);
      if (info.general !== false && general)
        channelLinks.push(`[💬 Join General Chat](https://discord.com/channels/${guild.id}/${general.id})`);
      if (info.announcements !== false && announcements)
        channelLinks.push(`[📢 View Announcements](https://discord.com/channels/${guild.id}/${announcements.id})`);
      if (channelLinks.length)
        fields.push({ name: "⬇️ Server info", value: channelLinks.join("\n"), inline: false });

      const embed = new EmbedBuilder()
        .setColor(/^#[0-9a-fA-F]{6}$/.test(dm.color || "") ? parseInt(dm.color.slice(1), 16) : 0x5865f2)
        .setTitle(`Welcome to ${guild.name}`.slice(0, 256))
        .setDescription(
          (replaceVars(dm.message) || replaceVars(`Welcome to ${guild.name}, {user}!`))
            .slice(0, 3000) 
        )
        .setThumbnail(guild.iconURL({ size: 256 }) || member.user.displayAvatarURL({ size: 256 }))
        .setFooter({ text: "HR NEXORA • SERVER GUIDE" })
        .setTimestamp();

      if (fields.length) embed.addFields(fields);

      const dmBannerName = String(dm.banner || "");
const dmBannerPath = dmBannerName && dmBannerName === path.basename(dmBannerName)
  ? path.join(__dirname, "dashboard", "uploads", dmBannerName) : "";

if (dmBannerPath && fs.existsSync(dmBannerPath)) {
  embed.setImage(`attachment://${dmBannerName}`);
  const dmAttachment = new AttachmentBuilder(dmBannerPath, { name: dmBannerName });
  await member.send({ embeds: [embed], files: [dmAttachment] });
} else {
  await member.send({ embeds: [embed] });
}
      console.log("[DM WELCOME] Sent:", guild.id, member.id);
    } catch (error) {
      console.log("[DM WELCOME] Skipped:", member.guild.id, member.id, error.message);
    }
  })();

  let channel = member.guild.channels.cache.get(config.welcome);
  if (!channel && config.welcome) {
    channel = await member.guild.channels.fetch(config.welcome).catch(error => {
      console.error("[JOIN] Channel fetch failed:", error.message);
      return null;
    });
  }
  if (!channel || !channel.isTextBased()) {
    console.error("[JOIN] Welcome channel unavailable:", config.welcome);
    return;
  }

  try {
    const claimed = await claimNotificationEvent(`join:${joinKey}`);
    console.log("[NOTIFY CLAIM] type=welcome pid=" + process.pid + " key=" + joinKey + " claimed=" + claimed);
    if (!claimed) {
      console.log("[JOIN] Shared duplicate event ignored:", joinKey);
      return;
    }
  } catch (error) {
    console.error("[JOIN] Shared dedupe unavailable; using local dedupe:", error.message);
  }

  const trackerEnabled = config.inviteTrackerEnabled === true;
  const trackTotal = config.trackTotalInvites !== false;
  const trackActive = config.trackActiveInvites !== false;
  const showInviter = config.showInviterName !== false;

  const memberMention = `<@${member.id}>`;
  const memberAvatar = member.user.displayAvatarURL({ size: 256 });

  // Optional Premium welcome wallpaper; OFF keeps the normal banner/embed.
  const bannerName = config.welcomeBanner
    ? path.basename(String(config.welcomeBanner))
    : "";
  const bannerPath = bannerName
    ? path.join(__dirname, "dashboard", "uploads", bannerName)
    : "";
  const hasWelcomeBanner = Boolean(bannerPath && fs.existsSync(bannerPath));

  const accentColor = /^#[0-9a-fA-F]{6}$/.test(config.bannerColor || "")
    ? parseInt(config.bannerColor.slice(1), 16)
    : 0x171722;

  const isHrGodMarket =
    member.guild.name.toLowerCase().replace(/[^a-z0-9]/g, "") === "hrgodmarket";

  function makeWelcomeEmbed(invite = {}) {
    const inviterId = invite.inviterId || null;
    const inviterName = invite.inviterName || "Unknown";
    const inviterAvatar = invite.inviterAvatar || null;

    const message = formatMemberMessage(
      config.welcomeMessage || '╔══════════════════════════════════╗\n✨ WELCOME TO {server} ✨\n╚══════════════════════════════════╝\n\n🎉 Welcome {user} 🎉\n\n🤝 Invited By: {inviterMention}\n\n📨 Members Invited: {invites}\n\n👥 Total Members: {memberCount}\n\n🎁 Trade Fair | 🤝 Stay Trusted\n\n💙 WELCOME TO HR NEXORA! 👑🔥\n\n✦・𝐇𝐑 𝐆𝐎𝐃 𝐁𝐎𝐓',
      member,
      {
        inviterName,
        inviterMention: inviterId && showInviter ? `<@${inviterId}>` : "Unknown",
        inviteCode: invite.inviteCode || "Unknown",
        totalInvites: invite.totalInvites || 0,
        activeInvites: invite.activeInvites || 0
      }
    );

    const hasMemberMention = new RegExp(`<@!?${member.id}>`).test(message);
    const welcomeDescription = isHrGodMarket
      ? message.replace(new RegExp(`<@!?${member.id}>`, "g"), "").trim()
      : hasMemberMention
        ? message
        : `${message}\n\nWelcome ${memberMention}!`;


    const showInviterDetails =
      trackerEnabled && showInviter && Boolean(inviterId);

    const embed = new EmbedBuilder()
      .setColor(accentColor)
      .setTitle(`✦ WELCOME TO ${member.guild.name.toUpperCase().slice(0, 150)} ✦`)
      .setAuthor({
        name: showInviterDetails
          ? `Invited by ${inviterName}`
          : "HR NEXORA • COMMUNITY",
        iconURL: showInviterDetails && inviterAvatar
          ? inviterAvatar
          : memberAvatar
      })
      .setThumbnail(memberAvatar)
      .setDescription(welcomeDescription.slice(0, 4096))
      .setFooter({ text: "HR NEXORA • WELCOME EXPERIENCE" })
      .setTimestamp();

    if (hasWelcomeBanner) {
      embed.setImage(`attachment://${bannerName}`);
    }

    return embed;
  }



  let payload;

  try {
    payload = {
      content: memberMention,
      embeds: [makeWelcomeEmbed()],
      allowedMentions: { users: [member.id], parse: [] }
    };
    if (hasWelcomeBanner) {
      payload.files = [{ attachment: bannerPath, name: bannerName }];
    }
    console.log("[NOTIFY SEND START] type=welcome pid=" + process.pid + " key=" + joinKey + " channel=" + channel.id);
    const sent = await channel.send(payload);
    console.log("[NOTIFY SEND RESULT] type=welcome pid=" + process.pid + " key=" + joinKey + " message=" + sent.id);
    console.log(
      `[JOIN] Welcome sent in ${Date.now() - eventStarted}ms:`,
      member.guild.name,
      sent.id
    );

    // Reaction is independent of invite tracking.
    const welcomeEmoji = String(config.welcomeEmoji || "👋").trim();
    void sent.react(welcomeEmoji).catch(error =>
      console.log("[JOIN] Welcome reaction error:", error.message)
    );

    // Invite lookup and tracking happen only after the welcome is sent.
    if (trackerEnabled) {
      void (async () => {
        try {
          const usedInvite = await detectUsedInvite(member.guild);
          if (!usedInvite?.inviter?.id) return;

          const inviterId = usedInvite.inviter.id;
          const inviterMember =
            member.guild.members.cache.get(inviterId) ||
            await member.guild.members.fetch(inviterId).catch(() => null);

          const inviterName =
            inviterMember?.displayName ||
            usedInvite.inviter.globalName ||
            usedInvite.inviter.username ||
            "Unknown";

          const inviterAvatar =
            inviterMember?.user?.displayAvatarURL({ size: 256 }) ||
            usedInvite.inviter.displayAvatarURL({ size: 256 });

          const updatedSettings = await updateGuildSettingsAtomic(
            member.guild.id,
            current => {
              current.inviteTracker ||= {};
              const tracker = current.inviteTracker;
              tracker.totalByInviter ||= {};
              tracker.activeByInviter ||= {};
              tracker.joinedByMember ||= {};

              if (trackTotal) {
                tracker.totalByInviter[inviterId] =
                  (Number(tracker.totalByInviter[inviterId]) || 0) + 1;
              }

              if (trackActive) {
                tracker.activeByInviter[inviterId] =
                  (Number(tracker.activeByInviter[inviterId]) || 0) + 1;
                tracker.joinedByMember[member.id] = inviterId;
              }

              return current;
            }
          );

          settings[member.guild.id] = updatedSettings;
          const tracker = updatedSettings.inviteTracker || {};
          const totalInvites =
            Number(tracker.totalByInviter?.[inviterId]) || 0;
          const activeInvites =
            Number(tracker.activeByInviter?.[inviterId]) || 0;

          const updatedInvite = {
            inviterId,
            inviterName,
            inviterAvatar,
            inviteCode: usedInvite.code || "Unknown",
            totalInvites,
            activeInvites
          };

          await sent.edit({
            embeds: [makeWelcomeEmbed(updatedInvite)],
            allowedMentions: {
              users: [...new Set([member.id, showInviter ? inviterId : null].filter(Boolean))],
              parse: []
            }
          });
        } catch (error) {
          console.error("[JOIN] Background invite tracking error:", error.message);
        }
      })();
    }
  } catch (error) {
    console.error("[JOIN] Welcome message send failed:", error);
  }
});

const recentNotificationEvents = new Map();

function isDuplicateNotificationEvent(key, ttl = 10000) {
  const now = Date.now();
  const previous = recentNotificationEvents.get(key);

  if (previous && now - previous < ttl) return true;

  recentNotificationEvents.set(key, now);

  if (recentNotificationEvents.size > 5000) {
    for (const [savedKey, timestamp] of recentNotificationEvents) {
      if (now - timestamp > 30000) recentNotificationEvents.delete(savedKey);
    }
  }
  return false;
}

const rawLeaveFallbackTimers = new Map();
const leaveEventsHandled = new Set();

client.on("raw", packet => {
  if (packet?.t !== "GUILD_MEMBER_REMOVE") return;

  const guildId = packet.d?.guild_id;
  const userData = packet.d?.user;
  const userId = userData?.id;
  if (!guildId || !userId) return;

  const key = `${guildId}:${userId}`;
  if (rawLeaveFallbackTimers.has(key)) return;

  const timer = setTimeout(() => {
    rawLeaveFallbackTimers.delete(key);

    if (leaveEventsHandled.has(key)) return;

    const guild = client.guilds.cache.get(guildId);
    if (!guild) {
      console.error("[RAW LEAVE FALLBACK] Guild not cached:", guildId);
      return;
    }

    try {
      const { GuildMember } = require("discord.js");
      const syntheticMember = new GuildMember(
        client,
        { user: userData, roles: [] },
        guild
      );

      console.warn("[RAW LEAVE FALLBACK TRIGGERED]", {
        guildId,
        userId,
        at: new Date().toISOString()
      });

      client.emit("guildMemberRemove", syntheticMember);
    } catch (error) {
      console.error("[RAW LEAVE FALLBACK FAILED]", error);
    }
  }, 2500);

  timer.unref?.();
  rawLeaveFallbackTimers.set(key, timer);
});

client.on("guildMemberAdd", member => {
  const key = `${member.guild.id}:${member.id}`;
  const timer = rawLeaveFallbackTimers.get(key);

  if (timer) clearTimeout(timer);
  rawLeaveFallbackTimers.delete(key);
  leaveEventsHandled.delete(key);
  recentNotificationEvents.delete(`leave:${key}`);

  console.log("[LEAVE REJOIN DEDUPE RESET]", key);
});

client.on("guildMemberRemove", async member => {
  const normalLeaveKey = `${member.guild.id}:${member.id}`;
  leaveEventsHandled.add(normalLeaveKey);
  const cleanupLeaveKey = setTimeout(
    () => leaveEventsHandled.delete(normalLeaveKey),
    15000
  );
  cleanupLeaveKey.unref?.();

  console.log("[LEAVE EVENT RECEIVED]", new Date().toISOString(), "pid=" + process.pid, member.guild.id, member.id);
  console.log("[NOTIFY EVENT] type=leave pid=" + process.pid + " key=" + member.guild.id + ":" + member.id);
  const eventKey = `leave:${member.guild.id}:${member.id}`;
  if (isDuplicateNotificationEvent(eventKey, 120000)) {
    console.log("[LEAVE] Duplicate event ignored:", eventKey);
    return;
  }


  const leaveStartedAt = Date.now();
  void recordGuildAnalytics(
    member.guild.id,
    "leaves",
    1,
    Math.max(0, Number(member.guild.memberCount) || 0)
  ).catch(error =>
    console.error("[ANALYTICS] Leave tracking failed:", error.message)
  );

  console.log("[LEAVE TIMING] Event received:", member.guild.id, member.id);

  // Read the latest local settings first.
  // start.js restores Neon settings at boot and syncs settings.json to Neon.
  // This prevents a slow database request from delaying leave notifications.
  loadSettings();
  const localConfig = settings[member.guild.id] &&
    typeof settings[member.guild.id] === "object"
      ? settings[member.guild.id]
      : {};

  let databaseConfig = {};
  try {
    databaseConfig = await getGuildSettings(member.guild.id) || {};
  } catch (error) {
    console.error("[LEAVE] Database settings fetch failed:", error);
  }

  // Latest database settings take priority over stale local settings.
  let config = { ...localConfig, ...databaseConfig };

  console.log("[LEAVE] Settings loaded:", {
    guildId: member.guild.id,
    leaveChannel: config.leave || null
  });

  // Update invite tracking in the background.
  // A slow or unavailable database must never block the leave message.
  if (config.inviteTracker?.joinedByMember?.[member.id]) {
    void (async () => {
      try {
        const updatedSettings = await updateGuildSettingsAtomic(
          member.guild.id,
          current => {
            const tracker = current.inviteTracker || {};
            tracker.totalByInviter ||= {};
            tracker.activeByInviter ||= {};
            tracker.joinedByMember ||= {};

            const inviterId = tracker.joinedByMember[member.id] || null;

            if (inviterId) {
              tracker.activeByInviter[inviterId] = Math.max(
                0,
                (Number(tracker.activeByInviter[inviterId]) || 0) - 1
              );
              delete tracker.joinedByMember[member.id];
            }

            current.inviteTracker = tracker;
            return current;
          }
        );

        settings[member.guild.id] = updatedSettings;
      } catch (error) {
        console.error("[LEAVE] Background invite tracking failed:", error.message);
      }
    })();
  }

  // Capture the member's previous roles and time spent in this server.
  const leaveJoinedAt = member.joinedAt
    ? new Date(member.joinedAt)
    : (member.joinedTimestamp ? new Date(member.joinedTimestamp) : null);

  let joinedDuration = "Unknown";
  if (leaveJoinedAt && !Number.isNaN(leaveJoinedAt.getTime())) {
    let remaining = Math.max(0, Date.now() - leaveJoinedAt.getTime());
    const durationUnits = [
      ["year", 365 * 24 * 60 * 60 * 1000],
      ["month", 30 * 24 * 60 * 60 * 1000],
      ["day", 24 * 60 * 60 * 1000],
      ["hour", 60 * 60 * 1000],
      ["minute", 60 * 1000]
    ];
    const parts = [];

    for (const [unit, size] of durationUnits) {
      const amount = Math.floor(remaining / size);
      if (amount > 0) {
        parts.push(`${amount} ${unit}${amount === 1 ? "" : "s"}`);
        remaining %= size;
      }
      if (parts.length === 3) break;
    }

    joinedDuration = parts.length ? parts.join(", ") : "Less than a minute";
  }

  const leaveRoleMentions = member.roles?.cache
    ? member.roles.cache
        .filter(role => role.id !== member.guild.id)
        .map(role => `<@&${role.id}>`)
    : [];

  const leaveRolesText = leaveRoleMentions.length
    ? leaveRoleMentions.join(", ").slice(0, 1600)
    : "No roles recorded";

  void sendActivityLog(
    member.guild,
    "memberLeave",
    "Member Left",
    `**Member:** ${member.user.tag} (<@${member.id}>)\n**Joined:** ${joinedDuration}\n**Roles [${leaveRoleMentions.length}]:** ${leaveRolesText}\n**Member Count:** ${member.guild.memberCount}`,
    member.user.displayAvatarURL({ size: 256 })
  );

  let channel = member.guild.channels.cache.get(config.leave);

  if (!channel && config.leave) {
    channel = await member.guild.channels.fetch(config.leave).catch(error => {
      console.error("[LEAVE] Channel fetch failed:", error.message);
      return null;
    });
  }

  if (!channel || !channel.isTextBased()) {
    console.error("[LEAVE] Channel unavailable or not text-based:", config.leave);
    return;
  }

  try {
    const claimed = await claimNotificationEvent(eventKey, 10000);
    console.log("[NOTIFY CLAIM] type=leave pid=" + process.pid + " key=" + eventKey + " claimed=" + claimed);
    if (!claimed) {
      console.log("[LEAVE] Shared duplicate event ignored:", eventKey);
      return;
    }
  } catch (error) {
    console.error("[LEAVE] Shared dedupe unavailable; using local dedupe:", error.message);
  }

  const leaveMemberCount = Math.max(0, Number(member.guild.memberCount) || 0);
  const message = formatMemberMessage(
    config.leaveMessage || '👋 Goodbye {username}!\n\n🏠 Left Server: {server}\n\n👥 Members Now: {memberCount}\n\n💙 THANK YOU FOR BEING PART OF HR NEXORA! 👑🔥\n\n✦・𝐇𝐑 𝐆𝐎𝐃 𝐁𝐎𝐓',
    member,
    { memberCount: leaveMemberCount }
  );

  const leaveEmoji = String(config.leaveEmoji || "👋").trim();
  const leaveEmbed = new EmbedBuilder()
    .setColor(0x8B5CF6)
    .setTitle(`✦ ${member.displayName || member.user.username} LEFT THE SERVER ✦`)
    .setDescription(`## GOODBYE!\n\n${message}\n\nThank you for being part of **${member.guild.name}**. We wish you all the best!`)
    .setThumbnail(member.user.displayAvatarURL({ size: 256 }))
    .addFields(
      { name: "👤 MEMBER", value: `<@${member.id}>\n@${member.user.username}`, inline: true },
      { name: "👥 MEMBERS NOW", value: String(leaveMemberCount), inline: true }
    )
    .setFooter({ text: "HR NEXORA • COMMUNITY UPDATE" })
    .setTimestamp();

  const leaveBannerName = config.leaveBannerFile
    ? path.basename(String(config.leaveBannerFile))
    : "";
  const leaveBannerPath = leaveBannerName
    ? path.join(__dirname, "dashboard", "uploads", leaveBannerName)
    : "";

  const leavePayload = {
    embeds: [leaveEmbed],
    allowedMentions: { users: [member.id], parse: [] }
  };

  if (leaveBannerPath && fs.existsSync(leaveBannerPath)) {
    leaveEmbed.setImage(`attachment://${leaveBannerName}`);
    leavePayload.files = [{ attachment: leaveBannerPath, name: leaveBannerName }];
  }

  try {
    console.log("[LEAVE] Sending goodbye message:", {
      guild: member.guild.name,
      channel: channel.id,
      member: member.user.tag
    });

    const sendStartedAt = Date.now();
    console.log("[LEAVE TIMING] Sending to Discord:", sendStartedAt - leaveStartedAt, "ms after event");

    console.log("[NOTIFY SEND START] type=leave pid=" + process.pid + " key=" + eventKey + " channel=" + channel.id);
    const sent = await channel.send(leavePayload);
    console.log("[NOTIFY SEND RESULT] type=leave pid=" + process.pid + " key=" + eventKey + " message=" + sent.id);
    console.log("[LEAVE] Message sent successfully:", sent.id);
    console.log("[LEAVE TIMING] Discord send took:", Date.now() - sendStartedAt, "ms");

    const emoji = String(leaveEmoji || "👋").trim();

    await sent.react(emoji).catch(error =>
      console.log("[LEAVE] Reaction error:", error.message)
    );
  } catch (error) {
    console.error("[LEAVE] MESSAGE SEND FAILED:", error);
  }
});

async function handleReactionRole(reaction, user, add) {
  try {
    if (user.bot) return;

    if (reaction.partial) await reaction.fetch();

    const guild = reaction.message.guild;
    if (!guild) return;

    const messageId = reaction.message.id;
    const emoji = reaction.emoji.toString();
    const guildSettings = await getGuildSettings(guild.id) || {};
    const config = guildSettings.reactionRoles?.[messageId + ":" + emoji];

    if (!config) return;

    const member = await guild.members.fetch(user.id);
    const role = await guild.roles.fetch(config.roleId);

    if (!role || role.managed || role.position >= guild.members.me.roles.highest.position) return;

    if (add) {
      await member.roles.add(role, "Reaction Role");
    } else {
      await member.roles.remove(role, "Reaction Role");
    }
  } catch (error) {
    console.log("Reaction Role error:", error.message);
  }
}

client.on("messageReactionAdd", (reaction, user) => {
  handleReactionRole(reaction, user, true);
});

client.on("messageReactionRemove", (reaction, user) => {
  handleReactionRole(reaction, user, false);
});


client.on("messageDelete", async message => {
  try {
    if (message.partial) {
      await message.fetch().catch(() => null);
    }

    if (!message.guild || message.author?.bot) return;

    const content = message.content?.trim() || "[Message content unavailable]";
    const attachments = message.attachments?.size
      ? "\n**Attachments:** " + [...message.attachments.values()].map(file => file.name || "Attachment").join(", ").slice(0, 800)
      : "";

    void sendActivityLog(
      message.guild,
      "messageDelete",
      "Message Deleted",
      `**Author:** ${message.author?.tag || "Unknown"} (<@${message.author?.id || "0"}>)\n**Channel:** <#${message.channelId}>\n**Content:**\n${content.slice(0, 2500)}${attachments}`,
      message.author?.displayAvatarURL({ size: 256 }), null, message.channelId
    );
  } catch (error) {
    console.error("Message delete log error:", error.message);
  }
});

client.on("messageUpdate", async (oldMessage, newMessage) => {
  try {
    if (oldMessage.partial) {
      await oldMessage.fetch().catch(() => null);
    }

    if (newMessage.partial) {
      await newMessage.fetch().catch(() => null);
    }

    if (!newMessage.guild || newMessage.author?.bot) return;

    const oldContent = oldMessage.content || "";
    const newContent = newMessage.content || "";

    if (oldContent === newContent) return;

    void sendActivityLog(
      newMessage.guild,
      "messageEdit",
      "Message Edited",
      `**Author:** ${newMessage.author?.tag || "Unknown"} (<@${newMessage.author?.id || "0"}>)\n**Channel:** <#${newMessage.channelId}>\n**Before:**\n${oldContent.slice(0, 1200) || "[Empty or unavailable]"}\n\n**After:**\n${newContent.slice(0, 1200) || "[Empty or unavailable]"}`,
      newMessage.author?.displayAvatarURL({ size: 256 }), null, newMessage.channelId
    );
  } catch (error) {
    console.error("Message edit log error:", error.message);
  }
});


client.on("userUpdate", async (oldUser, newUser) => {
  try {
    const usernameChanged = oldUser.username !== newUser.username;
    const avatarChanged = oldUser.avatar !== newUser.avatar;

    if (!usernameChanged && !avatarChanged) return;

    for (const guild of client.guilds.cache.values()) {
      const member = guild.members.cache.get(newUser.id);
      if (!member) continue;

      if (usernameChanged) {
        void sendActivityLog(
          guild,
          "usernameChange",
          "Username Changed",
          `**Member:** <@${newUser.id}>\n**Previous:** ${oldUser.username}\n**New:** ${newUser.username}`,
          newUser.displayAvatarURL({ size: 256 })
        );
      }

      if (avatarChanged) {
        void sendActivityLog(
          guild,
          "avatarChange",
          "Avatar Changed",
          `**Member:** <@${newUser.id}>\n**Username:** ${newUser.username}`,
          newUser.displayAvatarURL({ size: 256 })
        );
      }
    }
  } catch (error) {
    console.error("User update log error:", error.message);
  }
});

client.on("guildMemberUpdate", async (oldMember, newMember) => {
  try {
    if (!oldMember.guild || !newMember.user) return;

    if (oldMember.nickname !== newMember.nickname) {
      void sendActivityLog(newMember.guild, "nicknameChange", "Nickname Changed",
        `**Member:** <@${newMember.id}>\n**Previous:** ${oldMember.nickname || oldMember.user.username}\n**New:** ${newMember.nickname || newMember.user.username}`,
        newMember.user.displayAvatarURL({ size: 256 }));
    }

    const oldRoles = new Set(oldMember.roles.cache.keys());
    const newRoles = new Set(newMember.roles.cache.keys());
    const added = [...newRoles].filter(id => !oldRoles.has(id))
      .map(id => newMember.guild.roles.cache.get(id)?.name || id);
    const removed = [...oldRoles].filter(id => !newRoles.has(id))
      .map(id => oldMember.guild.roles.cache.get(id)?.name || id);

    if (added.length || removed.length) {
      void sendActivityLog(newMember.guild, "memberRoleUpdate", "Member Roles Updated",
        `**Member:** <@${newMember.id}>\n**Added:** ${added.join(", ") || "None"}\n**Removed:** ${removed.join(", ") || "None"}`,
        newMember.user.displayAvatarURL({ size: 256 }));
    }

    const oldTimeout = oldMember.communicationDisabledUntilTimestamp || null;
    const newTimeout = newMember.communicationDisabledUntilTimestamp || null;

    if (oldTimeout !== newTimeout) {
      if (newTimeout && newTimeout > Date.now()) {
        void sendActivityLog(newMember.guild, "memberTimeout", "Member Timed Out",
          `**Member:** <@${newMember.id}>\n**Until:** <t:${Math.floor(newTimeout / 1000)}:F>`,
          newMember.user.displayAvatarURL({ size: 256 }));
      } else if (oldTimeout) {
        void sendActivityLog(newMember.guild, "memberRemoveTimeout", "Member Timeout Removed",
          `**Member:** <@${newMember.id}>`,
          newMember.user.displayAvatarURL({ size: 256 }));
      }
    }
  } catch (error) {
    console.error("Guild member update log error:", error.message);
  }
});


client.on("guildBanAdd", async ban => {
  const eventKey = `ban:${ban.guild.id}:${ban.user.id}`;
  if (isDuplicateNotificationEvent(eventKey)) {
    console.log("[BAN] Duplicate event ignored:", eventKey);
    return;
  }

  const eventStarted = Date.now();

  try {
    loadSettings();

    console.log("[BAN EVENT RECEIVED]", ban.guild.name, ban.guild.id, ban.user.tag);

    const liveSettings = await getGuildSettings(ban.guild.id) || {};
    const config = liveSettings.logs?.banAnnouncement || {};
    const banEmoji = String(config.emoji || "⛔").trim();
    const memberCount = ban.guild.memberCount;
    const avatar = ban.user.displayAvatarURL({ size: 256 });

    const template = config.message ||
      '⛔ A member has been banned from {server}.\n\n👥 Members in Server: {memberCount}\n\n💙 KEEP THE COMMUNITY SAFE!\n\n✦・𝐇𝐑 𝐆𝐎𝐃 𝐁𝐎𝐓';

    const description = String(template).replace(
      /\{(user|username|userId|memberCount|server)\}/g,
      (_, key) => ({
        user: "the member",
        username: "the member",
        userId: "the member",
        memberCount,
        server: ban.guild.name
      })[key]
    );

    const banChannelId = config.channelId || "";

    if (banChannelId) {
      const bannerName = config.bannerFile
        ? path.basename(String(config.bannerFile))
        : "";

      const bannerPath = bannerName
        ? path.join(__dirname, "dashboard", "uploads", bannerName)
        : "";

      const banner = String(config.bannerUrl || "").startsWith("https://")
        ? config.bannerUrl
        : null;

      const banEmbed = new EmbedBuilder()
        .setColor(0xDC2626)
        .setTitle(String(config.title || "⛔ MEMBER BANNED").slice(0, 220))
        .setDescription(`## MODERATION NOTICE\n\n${description.slice(0, 3000)}`)
        .addFields(
          { name: "👤 BANNED MEMBER", value: `<@${ban.user.id}>`, inline: true },
          { name: "🆔 USER ID", value: ban.user.id, inline: true },
          { name: "👥 SERVER MEMBERS", value: String(memberCount ?? "Unknown"), inline: true }
        )
        .setThumbnail(avatar)
        .setFooter({ text: "HR NEXORA • MODERATION NOTICE" })
        .setTimestamp();

      const payload = { embeds: [banEmbed] };

      if (bannerName && fs.existsSync(bannerPath)) {
        banEmbed.setImage(`attachment://${bannerName}`);
        payload.files = [{ attachment: bannerPath, name: bannerName }];
      } else if (banner) {
        banEmbed.setImage(banner);
      }

      void (async () => {
        try {
          let channel = ban.guild.channels.cache.get(banChannelId);

          if (!channel) {
            channel = await ban.guild.channels.fetch(banChannelId).catch(() => null);
          }

          if (!channel || !channel.isTextBased() || typeof channel.send !== "function") {
            console.error("[BAN] Channel unavailable:", banChannelId);
            return;
          }

          const sent = await channel.send(payload);

          console.log(
            `[BAN] Announcement sent in ${Date.now() - eventStarted}ms:`,
            sent.id
          );

          void sent.react(banEmoji).catch(error =>
            console.log("[BAN] Reaction error:", error.message)
          );
        } catch (error) {
          console.error("[BAN] Announcement send failed:", error);
        }
      })();
    }

    void sendActivityLog(
      ban.guild,
      "ban",
      config.title || "⛔ MEMBER BANNED",
      description,
      avatar,
      config.bannerUrl || null
    ).catch(error => console.error("[BAN] Activity log error:", error.message));

  } catch (error) {
    console.error("[BAN] Handler error:", error);
  }
});

client.on("guildBanRemove", async ban => {
  void sendActivityLog(ban.guild, "unban", "Member Unbanned",
    `**Member:** ${ban.user.tag} (<@${ban.user.id}>)`,
    ban.user.displayAvatarURL({ size: 256 }));
});

client.on("roleCreate", async role => {
  void sendActivityLog(role.guild, "roleCreate", "Role Created",
    `**Role:** ${role.name}\n**ID:** ${role.id}`);
});

client.on("roleDelete", async role => {
  void sendActivityLog(role.guild, "roleDelete", "Role Deleted",
    `**Role:** ${role.name}\n**ID:** ${role.id}`);
  void monitorPremiumNukeEvent(role.guild, "Role Deleted", role.name, role.id);
});

client.on("roleUpdate", async (oldRole, newRole) => {
  try {
    const changes = [];
    if (oldRole.name !== newRole.name)
      changes.push(`**Name:** ${oldRole.name} → ${newRole.name}`);
    if (oldRole.hexColor !== newRole.hexColor)
      changes.push(`**Color:** ${oldRole.hexColor} → ${newRole.hexColor}`);
    if (oldRole.hoist !== newRole.hoist)
      changes.push(`**Displayed separately:** ${oldRole.hoist} → ${newRole.hoist}`);
    if (oldRole.mentionable !== newRole.mentionable)
      changes.push(`**Mentionable:** ${oldRole.mentionable} → ${newRole.mentionable}`);
    if (oldRole.permissions.bitfield !== newRole.permissions.bitfield)
      changes.push("**Permissions:** Updated");
    if (!changes.length) return;

    void sendActivityLog(newRole.guild, "roleUpdate", "Role Updated",
      `**Role:** ${newRole.name}\n${changes.join("\n")}`);
  } catch (error) {
    console.error("Role update log error:", error.message);
  }
});

client.on("channelCreate", async channel => {
  if (!channel.guild) return;
  void sendActivityLog(channel.guild, "channelCreate", "Channel Created",
    `**Channel:** ${channel.name}\n**ID:** ${channel.id}`);
});

client.on("channelDelete", async channel => {
  if (!channel.guild) return;
  void sendActivityLog(channel.guild, "channelDelete", "Channel Deleted",
    `**Channel:** ${channel.name}\n**ID:** ${channel.id}`);
  void monitorPremiumNukeEvent(channel.guild, "Channel Deleted", channel.name, channel.id);
});

client.on("channelUpdate", (oldChannel, newChannel) => {
  if (!newChannel.guild) return;
  const changes = [];
  if (oldChannel.name !== newChannel.name) changes.push(`**Name:** ${oldChannel.name} → ${newChannel.name}`);
  if (oldChannel.parentId !== newChannel.parentId) changes.push("**Category:** Updated");
  if (oldChannel.topic !== newChannel.topic) changes.push("**Topic:** Updated");
  if (changes.length) void sendActivityLog(newChannel.guild, "channelUpdate", "Channel Updated",
    `**Channel:** <#${newChannel.id}>\n${changes.join("\n")}`, null, null, newChannel.id);
});

client.on("threadCreate", thread => {
  if (thread.guild) void sendActivityLog(thread.guild, "threadCreate", "Thread Created",
    `**Thread:** ${thread.name}\n**ID:** ${thread.id}`, null, null, thread.id);
});

client.on("threadUpdate", (oldThread, newThread) => {
  if (newThread.guild && oldThread.name !== newThread.name) {
    void sendActivityLog(newThread.guild, "threadUpdate", "Thread Updated",
      `**Before:** ${oldThread.name}\n**After:** ${newThread.name}`, null, null, newThread.id);
  }
});

client.on("threadDelete", thread => {
  if (thread.guild) void sendActivityLog(thread.guild, "threadDelete", "Thread Deleted",
    `**Thread:** ${thread.name}\n**ID:** ${thread.id}`, null, null, thread.id);
});

client.on("guildUpdate", (oldGuild, newGuild) => {
  const changes = [];
  if (oldGuild.name !== newGuild.name) changes.push(`**Name:** ${oldGuild.name} → ${newGuild.name}`);
  if (oldGuild.icon !== newGuild.icon) changes.push("**Server icon:** Updated");
  if (oldGuild.description !== newGuild.description) changes.push("**Description:** Updated");
  if (changes.length) void sendActivityLog(newGuild, "guildUpdate", "Server Updated", changes.join("\n"));
});

client.on("emojiCreate", emoji => {
  if (emoji.guild) void sendActivityLog(emoji.guild, "emojiCreate", "Emoji Created", `**Emoji:** ${emoji.name}`);
});

client.on("emojiUpdate", (oldEmoji, newEmoji) => {
  if (newEmoji.guild && oldEmoji.name !== newEmoji.name) {
    void sendActivityLog(newEmoji.guild, "emojiUpdate", "Emoji Updated",
      `**Before:** ${oldEmoji.name}\n**After:** ${newEmoji.name}`);
  }
});

client.on("emojiDelete", emoji => {
  if (emoji.guild) void sendActivityLog(emoji.guild, "emojiDelete", "Emoji Deleted", `**Emoji:** ${emoji.name}`);
});

client.on("messageDeleteBulk", (messages, channel) => {
  const guild = channel?.guild || messages.first()?.guild;
  if (!guild || !channel) return;
  void sendActivityLog(guild, "messagePurge", "Messages Purged",
    `**Channel:** <#${channel.id}>\n**Messages deleted:** ${messages.size}`,
    null, null, channel.id);
});

client.on("voiceStateUpdate", async (oldState, newState) => {
  try {
    const member = newState.member || oldState.member;
    if (!member || member.user.bot) return;

    if (!oldState.channelId && newState.channelId) {
      void sendActivityLog(newState.guild, "voiceJoin", "Voice Channel Joined",
        `**Member:** ${member.user.tag} (<@${member.id}>)\n**Channel:** <#${newState.channelId}>`,
        member.user.displayAvatarURL({ size: 256 }), null, newState.channelId);
    } else if (oldState.channelId && !newState.channelId) {
      void sendActivityLog(oldState.guild, "voiceLeave", "Voice Channel Left",
        `**Member:** ${member.user.tag} (<@${member.id}>)\n**Channel:** <#${oldState.channelId}>`,
        member.user.displayAvatarURL({ size: 256 }), null, oldState.channelId);
    } else if (oldState.channelId && newState.channelId && oldState.channelId !== newState.channelId) {
      void sendActivityLog(newState.guild, "voiceMove", "Voice Channel Moved",
        `**Member:** ${member.user.tag} (<@${member.id}>)\n**From:** <#${oldState.channelId}>\n**To:** <#${newState.channelId}>`,
        member.user.displayAvatarURL({ size: 256 }), null, oldState.channelId);
    }
  } catch (error) {
    console.error("Voice log error:", error.message);
  }
});


const autoModUsers = new Map();

// Voice XP: one award per minute, only for eligible human members.
let voiceXpTickRunning = false;

setInterval(async () => {
  if (voiceXpTickRunning || !client.isReady()) return;
  voiceXpTickRunning = true;

  try {
    const allGuildSettings = await getAllGuildSettings();

    for (const guild of client.guilds.cache.values()) {
      const guildSettings = allGuildSettings[guild.id] || {};
      const config = guildSettings.leveling || {};

      if (config.enabled === false || config.voiceXpEnabled !== true) continue;

      const xpPerMinute = Math.min(50, Math.max(1, Number(config.voiceXpPerMinute) || 5));
      const voiceChannels = guild.channels.cache.filter(
        channel => channel.isVoiceBased() && channel.id !== guild.afkChannelId
      );

      for (const channel of voiceChannels.values()) {
        const eligible = [...channel.members.values()].filter(member => {
          const voice = member.voice;
          return !member.user.bot &&
            voice.channelId === channel.id &&
            !voice.mute && !voice.deaf &&
            !voice.selfMute && !voice.selfDeaf &&
            !voice.suppress;
        });

        if (eligible.length < 2) continue;

        for (const member of eligible) {
          let oldLevel = 0;
          let newLevel = 0;

          const updatedSettings = await updateGuildUserData(
            guild.id,
            "levelingData",
            member.id,
            current => {
              const currentXp = Math.max(0, Number(current?.xp) || 0);
              oldLevel = Math.floor(Math.sqrt(currentXp / 100));
              const xp = currentXp + xpPerMinute;
              newLevel = Math.floor(Math.sqrt(xp / 100));
              return { ...(current || {}), xp, level: newLevel };
            }
          );

          const userData = updatedSettings.levelingData[member.id];

          if (newLevel > oldLevel) {
            const rewardLevel = Math.max(1, Number(config.rewardLevel) || 5);
            const roleId = config.rewardRole;
            if (roleId && oldLevel < rewardLevel && newLevel >= rewardLevel) {
              try {
                const role = guild.roles.cache.get(roleId);
                const botMember = guild.members.me;
                if (role && botMember &&
                    role.position < botMember.roles.highest.position &&
                    !member.roles.cache.has(role.id)) {
                  await member.roles.add(role, "Voice XP level reward");
                }
              } catch (error) {
                console.error("Voice XP reward role error:", error.message);
              }
            }

            const targetChannel =
              guild.channels.cache.get(config.channelId) || guild.systemChannel;

            if (targetChannel?.send) {
              const message = String(config.message || "Congratulations {user}! You reached level {level}.")
                .replace(/\{user\}/g, `<@${member.id}>`)
                .replace(/\{level\}/g, String(newLevel))
                .replace(/\{xp\}/g, String(userData.xp));

              const embed = new EmbedBuilder()
                .setColor(0xF1C40F)
                .setTitle("🎉 Voice XP Level Up!")
                .setDescription(message)
                .setThumbnail(member.user.displayAvatarURL({ size: 256 }))
                .addFields({ name: "⭐ Total XP", value: `${userData.xp} XP`, inline: true })
                .setTimestamp();

              await targetChannel.send({
                content: `<@${member.id}>`,
                embeds: [embed],
                allowedMentions: { users: [member.id], parse: [] }
              }).catch(error => console.error("Voice XP announcement error:", error.message));
            }
          }
        }
      }
    }

   } catch (error) {
    console.error("Voice XP timer error:", error.message);
  } finally {
    voiceXpTickRunning = false;
  }
}, 60000);


let autoModCleanupCounter = 0;

function cleanupAutoModUsers(now = Date.now()) {
  for (const [key, entries] of autoModUsers) {
    if (!Array.isArray(entries) || !entries.length) {
      autoModUsers.delete(key);
      continue;
    }

    const recent = entries.filter(
      item => item && Number.isFinite(item.time) && now - item.time < 600000
    );

    if (!recent.length) autoModUsers.delete(key);
    else if (recent.length !== entries.length) autoModUsers.set(key, recent);
  }

  while (autoModUsers.size > 5000) {
    autoModUsers.delete(autoModUsers.keys().next().value);
  }
}

async function recordAutoModWarning(guildId, userId, reason, allowEscalation = true) {
  const updated = await updateGuildSettingsAtomic(guildId, current => {
    current.warnings ||= {};
    current.warnings[userId] ||= [];
    current.warnings[userId].push({
      reason: (allowEscalation ? "AutoMod: " : "Bad Words: ") + reason,
      moderator: "HR NEXORA AutoMod",
      date: new Date().toISOString()
    });
    if (current.warnings[userId].length > 100) {
      current.warnings[userId].splice(0, current.warnings[userId].length - 100);
    }
    return current;
  });

  const records = updated?.warnings?.[userId] || [];
  const now = Date.now();
  const cutoff = now - 86400000;
  const count = records.filter(entry => {
    if (!String(entry?.reason || "").startsWith("AutoMod:")) return false;
    const time = Date.parse(entry.date);
    return Number.isFinite(time) && time >= cutoff && time <= now;
  }).length;

  const settings = updated?.autoMod || {};
  const threshold = Math.min(10, Math.max(2, Number(settings.warningThreshold) || 3));

  if (allowEscalation && settings.warnSystemEnabled === true && count === threshold) {
    try {
      const guild = client.guilds.cache.get(guildId);
      if (!guild) throw new Error("Guild unavailable.");

      const [target, botMember] = await Promise.all([
        guild.members.fetch(userId),
        guild.members.fetchMe()
      ]);

      const staff = target.permissions.has(PermissionFlagsBits.ManageMessages) ||
        target.permissions.has(PermissionFlagsBits.Administrator) ||
        target.permissions.has(PermissionFlagsBits.ManageGuild);

      if (!botMember.permissions.has(PermissionFlagsBits.ModerateMembers) ||
          !target.moderatable || staff || target.user.bot ||
          target.id === guild.ownerId || target.id === botMember.id) {
        throw new Error("Permission, staff exemption, or role hierarchy check failed.");
      }

      await target.timeout(600000,
        `HR NEXORA AutoMod: ${threshold} warnings within 24 hours.`);

      await sendModLog(
        guild,
        "AutoMod: Warning Escalation",
        `${target.user.tag} (${target.id})`,
        "HR NEXORA AutoMod",
        `Automatic 10-minute timeout after ${threshold} AutoMod warnings in 24 hours.`
      ).catch(error => console.error("[AUTOMOD] Escalation log error:", error.message));

      console.log("[AUTOMOD] Warning escalation applied:", { guildId, userId, count });
    } catch (error) {
      console.error("[AUTOMOD] Warning escalation failed:", error.message);
    }
  }

  return count;
}

client.on("messageCreate", async message => {
  if (!message.guild || message.author.bot) return;
  queueAnalyticsMessage(message.guild.id);


  loadSettings();
  await handleExtraMessage(message).catch(error => {
    console.error("[AFK] Neon handler error:", error.message);
  });
  await premiumFeatures.handleMessage(message);

  autoModCleanupCounter++;
  if (autoModCleanupCounter >= 100) {
    autoModCleanupCounter = 0;
    cleanupAutoModUsers();
  }

  const guildSettings = await getGuildSettings(message.guild.id) || {};
  const generalSettings = guildSettings.generalSettings || {};
  const commandsEnabled = generalSettings.commandsEnabled !== false;
  const prefix = String(generalSettings.prefix || "!");
  const escapedPrefix = prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

  const member = message.member;

  if (commandsEnabled && message.content.trim().toLowerCase().startsWith((prefix + "clear").toLowerCase())) {
    const match = new RegExp("^" + escapedPrefix + "clear\\s+(\\d+)$", "i").exec(message.content.trim());

    if (!match) {
      await message.reply("Usage: `" + prefix + "clear 10` (1-99 messages)");
      return;
    }

    if (!member || (!member.permissions.has(PermissionFlagsBits.ManageMessages) &&
        !member.permissions.has(PermissionFlagsBits.Administrator))) {
      await message.reply("You need Manage Messages permission to use this command.");
      return;
    }

    const botMember = message.guild.members.me;
    if (!botMember?.permissionsIn(message.channel).has(PermissionFlagsBits.ManageMessages)) {
      await message.reply("Bot ko Manage Messages permission chahiye.");
      return;
    }

    const amount = Number(match[1]);
    if (amount < 1 || amount > 99) {
      await message.reply("Please enter a number between 1 and 99.");
      return;
    }

    try {
      const deleted = await message.channel.bulkDelete(amount + 1, true);
      const notice = await message.channel.send(
        "Cleared " + Math.max(0, deleted.size - 1) + " message(s)."
      );
      setTimeout(() => notice.delete().catch(() => {}), 5000);
    } catch (error) {
      console.error("Clear command error:", error);
      await message.channel.send("Messages delete nahi ho sake. Bot permissions check karo.");
    }
    return;
  }
  const customCommands = guildSettings.customCommands;
  if (commandsEnabled && Array.isArray(customCommands)) {
    const commandText = message.content.trim().toLowerCase();
    const customCommand = customCommands.find(
      item => item.enabled !== false &&
        String(item.trigger).toLowerCase() === commandText
    );

    if (customCommand) {
      await message.channel.send({
        content: String(customCommand.response).slice(0, 2000),
        allowedMentions: { parse: [] }
      });
      return;
    }
  }

  // Neon-backed message Economy commands
  const economyCommand = commandsEnabled
    ? new RegExp("^" + escapedPrefix + "(balance|daily|work|deposit|withdraw)(?:\\s+(\\d+))?$", "i").exec(message.content.trim())
    : null;

  if (economyCommand) {
    const action = economyCommand[1].toLowerCase();
    const amount = Number(economyCommand[2] || 0);

    try {
      const result = await handleEconomyAction(message.guild.id, message.author.id, action, amount);

      if (result.status !== "disabled") {
        const config = result.config;
        const account = result.account;
        const currency = String(config.currency || "Coins");

        if (result.status === "bank_disabled") {
          await message.reply("🏦 Bank is disabled in this server.");
          return;
        }
        if (result.status === "invalid_amount") {
          await message.reply("Usage: " + prefix + action + " <amount>");
          return;
        }
        if (result.status === "insufficient_wallet") {
          await message.reply("❌ You don't have enough coins in your wallet.");
          return;
        }
        if (result.status === "insufficient_bank") {
          await message.reply("❌ You don't have enough coins in your bank.");
          return;
        }
        if (result.status === "cooldown") {
          if (action === "daily") {
            const hours = Math.floor(result.remaining / 3600000);
            const minutes = Math.ceil((result.remaining % 3600000) / 60000);
            await message.reply("⏳ Daily reward available in " + hours + "h " + minutes + "m.");
          } else {
            await message.reply("⏳ You can work again in " + Math.ceil(result.remaining / 1000) + " seconds.");
          }
          return;
        }

        if (action === "balance") {
          await message.reply("💰 **Your Balance**\nWallet: **" + account.wallet.toLocaleString() + " " + currency + "**" +
            (config.bankEnabled !== false ? "\nBank: **" + account.bank.toLocaleString() + " " + currency + "**" : ""));
        } else if (action === "daily") {
          await message.reply("🎁 Daily reward claimed: **" + result.reward.toLocaleString() + " " + currency + "**");
        } else if (action === "work") {
          await message.reply("💼 Work completed! You earned **" + result.reward.toLocaleString() + " " + currency + "**");
        } else {
          await message.reply("✅ " + (action === "deposit" ? "Deposited" : "Withdrew") + " **" + amount.toLocaleString() + " " + currency + "**.");
        }
        return;
      }
    } catch (error) {
      console.error("Neon message economy error:", error);
      await message.reply("❌ Economy database error. Please try again.");
      return;
    }
  }

  // Per-server XP and level system
  const liveGuildSettings =
    await getGuildSettings(message.guild.id) ||
    settings[message.guild.id] ||
    {};

  settings[message.guild.id] = liveGuildSettings;
  const levelingConfig = liveGuildSettings.leveling || {};

  if (levelingConfig.enabled !== false) {
    const now = Date.now();
    const cooldownKey = message.guild.id + ":" + message.author.id;
    const cooldownMs = Math.max(5, Number(levelingConfig.cooldown) || 60) * 1000;
    const lastXp = levelingCooldowns.get(cooldownKey) || 0;

    if (now - lastXp >= cooldownMs) {
      const minXp = Math.max(1, Number(levelingConfig.xpMin) || 15);
      const maxXp = Math.max(minXp, Number(levelingConfig.xpMax) || 25);
      const baseXp = Math.floor(Math.random() * (maxXp - minXp + 1)) + minXp;
      const premiumLevelingActive =
        liveGuildSettings.premiumActive === true &&
        Number(liveGuildSettings.premiumExpiresAt) > Date.now();
      const configuredMultiplier = Number(levelingConfig.premiumXpMultiplier) || 1;
      const xpMultiplier = premiumLevelingActive
        ? Math.min(3, Math.max(1, configuredMultiplier))
        : 1;
      const earnedXp = Math.floor(baseXp * xpMultiplier);

      let oldLevel = 0;
      let newLevel = 0;

      const updatedSettings = await updateGuildUserData(
        message.guild.id,
        "levelingData",
        message.author.id,
        current => {
          const currentXp = Math.max(0, Number(current?.xp) || 0);
          oldLevel = Math.floor(Math.sqrt(currentXp / 100));
          const xp = currentXp + earnedXp;
          newLevel = Math.floor(Math.sqrt(xp / 100));
          return { ...(current || {}), xp, level: newLevel };
        }
      );

      const userData = updatedSettings.levelingData[message.author.id];
      const levelData = updatedSettings.levelingData;

      levelingCooldowns.set(cooldownKey, now);

      if (newLevel > oldLevel) {
        const rewardLevel = Math.max(1, Number(levelingConfig.rewardLevel) || 5);
        const rewardRoleId = levelingConfig.rewardRole;

        if (rewardRoleId && oldLevel < rewardLevel && newLevel >= rewardLevel) {
          try {
            const role = message.guild.roles.cache.get(rewardRoleId);
            const botMember = message.guild.members.me;
            if (
              role && !role.managed &&
              role.position < botMember.roles.highest.position &&
              !message.member.roles.cache.has(role.id)
            ) {
              await message.member.roles.add(role, "Level reward");
            }
          } catch (error) {
            console.error("Level reward role error:", error.message);
          }
        }

        const premiumRewardsActive =
          liveGuildSettings.premiumActive === true &&
          Number(liveGuildSettings.premiumExpiresAt) > Date.now();

        if (premiumRewardsActive && Array.isArray(levelingConfig.premiumRewards)) {
          for (const reward of levelingConfig.premiumRewards.slice(0, 5)) {
            const requiredLevel = Number(reward?.level);
            const roleId = String(reward?.roleId || "");

            if (!roleId || !Number.isInteger(requiredLevel) ||
                requiredLevel < 1 || requiredLevel > 100 ||
                oldLevel >= requiredLevel || newLevel < requiredLevel) continue;

            try {
              const role = message.guild.roles.cache.get(roleId);
              const botMember = message.guild.members.me;

              if (role && !role.managed && botMember &&
                  role.position < botMember.roles.highest.position &&
                  !message.member.roles.cache.has(role.id)) {
                await message.member.roles.add(
                  role, `Premium level ${requiredLevel} reward`
                );
              }
            } catch (error) {
              console.error("Premium level reward error:", error.message);
            }
          }
        }

        const targetChannel =
          message.guild.channels.cache.get(levelingConfig.channelId) ||
          message.channel;

        const avatarURL = message.author.displayAvatarURL({ size: 256 });
        const nextLevelTotalXp = (newLevel + 1) ** 2 * 100;
        const xpNeeded = Math.max(0, nextLevelTotalXp - userData.xp);

        const rankedUsers = Object.entries(levelData).sort(
          ([, a], [, b]) => (Number(b?.xp) || 0) - (Number(a?.xp) || 0)
        );
        const rankIndex = rankedUsers.findIndex(
          ([userId]) => userId === message.author.id
        );
        const serverRank = rankIndex >= 0 ? `#${rankIndex + 1}` : "Unranked";

        const levelMessage = String(
          levelingConfig.message || "Welcome to **Level {level}**!"
        )
          .replace(/\{user\}/g, `<@${message.author.id}>`)
          .replace(/\{level\}/g, String(newLevel))
          .replace(/\{xp\}/g, String(userData.xp));

        const levelEmbed = new EmbedBuilder()
          .setColor(0xF1C40F)
          .setAuthor({
            name: `${message.member.displayName} leveled up!`,
            iconURL: avatarURL
          })
          .setDescription(levelMessage)
          .setThumbnail(avatarURL)
          .addFields(
            { name: "⭐ Current XP", value: `${userData.xp} XP`, inline: true },
            { name: "🚀 XP for Next Level", value: `${xpNeeded} XP needed`, inline: true },
            { name: "🏆 Server Rank", value: serverRank, inline: true }
          )
          .setFooter({ text: "Keep it up!" })
          .setTimestamp();

        await targetChannel.send({
          content: `🎉 <@${message.author.id}>`,
          embeds: [levelEmbed],
          allowedMentions: { users: [message.author.id], parse: [] }
        }).catch(error => console.error("Level-up message error:", error.message));
      }
    }
  }

  if (message.content === "!hello") {
    await message.reply("Hello bhai! ❤️");
    return;
  }

  if (message.content === "!ping") {
    await message.reply("Pong! 🏓");
    return;
  }

  const config = settings[message.guild.id] || {};
  const autoModSettings = config.autoMod || {};
  let autoModIsEnabled = typeof autoModSettings.enabled === "boolean"
    ? autoModSettings.enabled
    : config.automodEnabled !== false;

  if (autoModIsEnabled) {
    const ignoredChannels = Array.isArray(autoModSettings.ignoredChannelIds)
      ? autoModSettings.ignoredChannelIds : [];
    const ignoredRoles = Array.isArray(autoModSettings.ignoredRoleIds)
      ? autoModSettings.ignoredRoleIds : [];
    const allowedRoles = Array.isArray(autoModSettings.allowedRoleIds)
      ? autoModSettings.allowedRoleIds : [];

    const staffExempt = !member ||
      member.permissions.has(PermissionFlagsBits.ManageMessages) ||
      member.permissions.has(PermissionFlagsBits.Administrator) ||
      member.permissions.has(PermissionFlagsBits.ManageGuild);

    const roleExempt = member?.roles?.cache?.some(role =>
      ignoredRoles.includes(role.id) || allowedRoles.includes(role.id)
    );

    if (staffExempt || roleExempt || ignoredChannels.includes(message.channel.id)) {
      autoModIsEnabled = false;
    }
  }

  // Shared per-channel permission check for all AutoMod delete paths.
  const canBotDeleteMessage = () => {
    const botMember = message.guild.members.me;

    if (!botMember) {
      console.error("[AUTOMOD] Bot member unavailable in guild:", message.guild.id);
      return false;
    }

    const permissions = botMember.permissionsIn(message.channel);

    if (
      !permissions.has(PermissionFlagsBits.ViewChannel) ||
      !permissions.has(PermissionFlagsBits.ManageMessages)
    ) {
      console.error(
        `[AUTOMOD] Missing View Channel or Manage Messages permission in #${message.channel.id} (guild ${message.guild.id})`
      );
      return false;
    }

    return true;
  };

  const applyAutoModViolation = async (reason, rule = "spam", punishmentOverride = null) => {
    const punishment = punishmentOverride || autoModSettings.punishments?.[rule] || "delete";
    if (punishment === "off") return true;
    const botMember = message.guild.members.me;

    if (punishment === "mute") {
      if (!canBotDeleteMessage()) return false;

      if (
        !botMember ||
        !botMember.permissions.has(PermissionFlagsBits.ModerateMembers) ||
        !member?.moderatable ||
        member.id === message.guild.ownerId ||
        member.id === botMember.id
      ) {
        console.error("[AUTOMOD] Mute unavailable: permission or hierarchy check failed.", {
          guildId: message.guild.id,
          userId: message.author.id,
          rule
        });
        return false;
      }

      try {
        await member.timeout(10 * 60 * 1000, `HR NEXORA AutoMod: ${reason}`);
      } catch (error) {
        console.error("[AUTOMOD] Timeout failed:", error.message);
        return false;
      }
    }

    if (punishment === "delete" || punishment === "mute") {
      if (!canBotDeleteMessage()) return false;

      try {
        await message.delete();
      } catch (error) {
        console.error("[AUTOMOD] Message deletion failed:", error.message);
        if (punishment === "delete") return false;
      }
    }

    if (
      punishment === "warn" ||
      punishment === "mute" ||
      (punishment === "delete" && autoModSettings.warnSystemEnabled === true)
    ) {
      await recordAutoModWarning(message.guild.id, message.author.id, reason);
    }

    try {
      const actionText = punishment === "mute"
        ? "you were timed out for 10 minutes"
        : punishment === "warn"
          ? "you received an AutoMod warning"
          : "your message was removed";

      const notice = await message.channel.send({
        content: `⚠️ <@${message.author.id}>, ${actionText}. Reason: ${reason}.`,
        allowedMentions: { users: [message.author.id], parse: [] }
      });
      setTimeout(() => notice.delete().catch(() => {}), 6000);
    } catch (error) {
      console.error("[AUTOMOD] Notice error:", error.message);
    }

    await sendModLog(
      message.guild,
      "AutoMod: Message Removed",
      `${message.author.tag} (${message.author.id})`,
      "HR NEXORA AutoMod",
      `${rule}: ${punishment} — ${reason}`
    ).catch(error => console.error("[AUTOMOD] Log error:", error.message));

    return true;
  };

  // AutoMod: Discord invite allowlist/blocklist and no-role protection.
  if (autoModIsEnabled && autoModSettings.inviteSpamEnabled === true) {
    const invitePattern = /(?:https?:\/\/)?(?:www\.)?(?:discord\.gg\/([A-Za-z0-9-]+)|discord(?:app)?\.com\/invite\/([A-Za-z0-9-]+))/ig;
    const inviteMatches = [...message.content.matchAll(invitePattern)];
    const allowedCodes = (autoModSettings.allowedInviteCodes || []).map(x => String(x).toLowerCase());
    const blockedCodes = (autoModSettings.blockedInviteCodes || []).map(x => String(x).toLowerCase());

    const badInvite = inviteMatches.find(match => {
      const code = String(match[1] || match[2] || "").toLowerCase();
      if (blockedCodes.includes(code)) return true;
      if (allowedCodes.includes(code)) return false;
      return true;
    });

    // No-role protection applies only when an invite link is present.
    const noRole = inviteMatches.length > 0 &&
      autoModSettings.inviteNoRoleEnabled === true &&
      message.member &&
      message.member.roles.cache.size <= 1;

    if (badInvite || noRole) {
      try {
        await applyAutoModViolation(
          noRole
            ? "Invite links are not allowed for members without a server role"
            : "Discord invite link is not allowlisted",
          "inviteSpam"
        );
      } catch (error) {
        console.error("AutoMod invite protection error:", error.message);
      }
      return;
    }
  }

  // AutoMod: media-only channels.
  if (
    autoModIsEnabled &&
    autoModSettings.mediaOnlyEnabled === true &&
    (autoModSettings.mediaOnlyChannelIds || []).includes(message.channel.id) &&
    message.attachments.size === 0 &&
    message.embeds.length === 0 &&
    message.stickers.size === 0 &&
    message.content.trim()
  ) {
    await applyAutoModViolation(
      "Text-only messages are not allowed in this media-only channel",
      "mediaOnly"
    );
    return;
  }

  // AutoMod: block potentially dangerous file attachments.
  if (autoModIsEnabled && autoModSettings.deleteDangerousFilesEnabled === true) {
    const dangerousExtensions = /\.(?:exe|scr|bat|cmd|com|msi|ps1|sh|jar|apk|dmg|dll|vbs|reg|lnk|hta)$/i;

    const dangerousAttachment = [...message.attachments.values()].find(file =>
      dangerousExtensions.test(String(file.name || "")) ||
      /(?:application\/(?:x-msdownload|x-dosexec|x-executable)|application\/x-sh|application\/java-archive)/i
        .test(String(file.contentType || ""))
    );

    if (dangerousAttachment) {
      await applyAutoModViolation(
        "Potentially dangerous file attachment blocked",
        "dangerousFiles"
      );
      return;
    }
  }


  // HR NEXORA BAD WORDS BLOCKER — independent from global AutoMod.
  // Fetch the latest per-guild Bad Words settings independently.
  let badWordsLiveSettings = settings[message.guild.id] || {};
  try {
    badWordsLiveSettings =
      await getGuildSettings(message.guild.id) || badWordsLiveSettings;
    settings[message.guild.id] = badWordsLiveSettings;
  } catch (error) {
    console.error("[BAD WORDS] Live settings fetch failed:", error.message);
  }

  const badWordsConfig = badWordsLiveSettings.badWords || {};
  const blockedWords = Array.isArray(badWordsConfig.words)
    ? badWordsConfig.words : [];

  if (badWordsConfig.enabled === true && blockedWords.length) {
    const ignoredChannels = Array.isArray(badWordsConfig.ignoreChannelIds)
      ? badWordsConfig.ignoreChannelIds : [];
    const ignoredRoles = Array.isArray(badWordsConfig.ignoreRoleIds)
      ? badWordsConfig.ignoreRoleIds : [];

    const staffExempt = !member ||
      member.permissions.has(PermissionFlagsBits.ManageMessages) ||
      member.permissions.has(PermissionFlagsBits.Administrator) ||
      member.permissions.has(PermissionFlagsBits.ManageGuild);

    const roleExempt = member?.roles?.cache?.some(role =>
      ignoredRoles.includes(role.id)
    );

    const skipBadWords = staffExempt || roleExempt ||
      ignoredChannels.includes(message.channel.id);

    if (!skipBadWords) {
      const caseInsensitive = badWordsConfig.caseInsensitive !== false;
      const ignorePunctuation = badWordsConfig.ignorePunctuation === true;

      const normalizeBadWord = value => {
        let result = String(value || "").normalize("NFKC");
        if (ignorePunctuation) result = result.replace(/\p{P}/gu, "");
        return caseInsensitive ? result.toLocaleLowerCase() : result;
      };

      const normalizedContent = normalizeBadWord(message.content);

      const matchedWord = blockedWords.find(rawWord => {
        const word = normalizeBadWord(String(rawWord || "").trim());
        if (!word) return false;

        const escaped = word
          .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
          .replace(/\s+/g, "\\s+");

        try {
          return new RegExp(
            `(^|[^\\p{L}\\p{N}_])${escaped}($|[^\\p{L}\\p{N}_])`, "u"
          ).test(normalizedContent);
        } catch {
          return false;
        }
      });

      if (matchedWord) {
        try {
          const strikeSystemEnabled = badWordsConfig.strikeSystemEnabled !== false;
          const strikeThreshold = Math.min(20, Math.max(
            2, Number(badWordsConfig.strikeThreshold) || 5
          ));

          let strikeCount = 0;
          let punishNow = !strikeSystemEnabled;

          if (strikeSystemEnabled) {
            await updateGuildSettingsAtomic(message.guild.id, current => {
              current.badWords ||= {};
              current.badWords.strikes ||= {};

              const strikes = current.badWords.strikes;
              const userId = message.author.id;
              const entry = strikes[userId] || { count: 0 };

              strikeCount = Math.max(0, Number(entry.count) || 0) + 1;
              punishNow = strikeCount >= strikeThreshold;

              strikes[userId] = {
                count: punishNow ? 0 : strikeCount,
                updatedAt: Date.now(),
                lastTriggeredAt: punishNow ? Date.now() : (entry.lastTriggeredAt || 0)
              };

              // Keep strike storage bounded.
              const ids = Object.keys(strikes);
              while (ids.length > 5000) {
                const oldestId = ids.shift();
                if (oldestId !== userId) delete strikes[oldestId];
              }

              return current;
            });
          }

          const old = badWordsConfig.punishment || "delete";
          const actions = badWordsConfig.actions &&
            typeof badWordsConfig.actions === "object"
            ? badWordsConfig.actions
            : {
                delete: old === "delete" || old === "mute",
                warn: old === "warn" || old === "mute",
                timeout: old === "mute",
                ban: false
              };

          const actionResults = [];
          const reason = "Blocked word detected";
          const botMember = message.guild.members.me;

          if (actions.delete === true) {
            if (canBotDeleteMessage()) {
              try {
                await message.delete();
                actionResults.push("Message deleted");
              } catch (error) {
                console.error("[BAD WORDS] Delete failed:", error.message);
                actionResults.push("Delete failed");
              }
            } else {
              actionResults.push("Delete unavailable: permission missing");
            }
          }

          if (actions.warn === true && punishNow) {
            try {
              await recordAutoModWarning(
                message.guild.id, message.author.id, reason, false
              );
              try {
                await message.author.send({
                  content:
                    `⚠️ **HR NEXORA — WARNING**\n` +
                    `Your message was flagged by Bad Words Protection in **${message.guild.name}**.\n` +
                    `Please follow the server rules. Further violations may result in moderation action.`
                });
                actionResults.push("Warning sent by DM");
              } catch (dmError) {
                console.error("[BAD WORDS] Warning DM unavailable:", dmError.message);
                actionResults.push("Warning recorded; DM unavailable");
              }
            } catch (error) {
              console.error("[BAD WORDS] Warning failed:", error.message);
              actionResults.push("Warning failed");
            }
          }

          if (actions.timeout === true && punishNow) {
            if (
              botMember?.permissions.has(PermissionFlagsBits.ModerateMembers) &&
              member?.moderatable &&
              member.id !== message.guild.ownerId &&
              member.id !== botMember.id
            ) {
              try {
                await member.timeout(10 * 60 * 1000, "HR NEXORA: " + reason);
                actionResults.push("10-minute timeout");
              } catch (error) {
                console.error("[BAD WORDS] Timeout failed:", error.message);
                actionResults.push("Timeout failed");
              }
            } else {
              actionResults.push("Timeout unavailable: permission or hierarchy");
            }
          }

          if (actions.ban === true && punishNow) {
            if (
              botMember?.permissions.has(PermissionFlagsBits.BanMembers) &&
              member?.bannable &&
              member.id !== message.guild.ownerId &&
              member.id !== botMember.id
            ) {
              try {
                await message.guild.members.ban(message.author.id, {
                  reason: "HR NEXORA: " + reason
                });
                actionResults.push("Member banned");
              } catch (error) {
                console.error("[BAD WORDS] Ban failed:", error.message);
                actionResults.push("Ban failed");
              }
            } else {
              actionResults.push("Ban unavailable: permission or hierarchy");
            }
          }

          const actionSummary = actionResults.length
            ? actionResults.join(" • ")
            : "No punishment action enabled";

          if (actionResults.length) {
            await sendModLog(
              message.guild,
              "Bad Words Protection",
              `${message.author.tag} (${message.author.id})`,
              "HR NEXORA Bad Words",
              actionSummary
            ).catch(error =>
              console.error("[BAD WORDS] Mod log error:", error.message)
            );
          }

          const dramaChannelId = badWordsConfig.dramaChannelId;
          if (dramaChannelId) {
            const dramaChannel = await message.guild.channels
              .fetch(dramaChannelId).catch(() => null);

            if (dramaChannel?.isTextBased()) {
              await dramaChannel.send({
                embeds: [{
                  color: 0xED4245,
                  author: {
                    name: "HR NEXORA • BAD WORDS PROTECTION"
                  },
                  title: "🚫 BAD WORDS ALERT",
                  fields: [
                    {
                      name: "👤 Member",
                      value: `<@${message.author.id}>`,
                      inline: true
                    },
                    {
                      name: "📍 Channel",
                      value: `<#${message.channel.id}>`,
                      inline: true
                    },
                    {
                      name: "🚫 Blocked Word",
                      value: `\`${String(matchedWord).slice(0, 100)}\``,
                      inline: true
                    },
                    {
                      name: "⚖️ Action Taken",
                      value: actionSummary.slice(0, 1000),
                      inline: false
                    }
                  ],
                  footer: {
                    text: "HR NEXORA • Server Protection"
                  },
                  timestamp: new Date().toISOString()
                }],
                allowedMentions: { users: [], parse: [] }
              }).catch(error =>
                console.error("[BAD WORDS] Drama channel error:", error.message)
              );
            }
          }
        } catch (error) {
          console.error("Bad Words Blocker error:", error.message);
        }
        return;
      }
    }
  }

  // AutoMod: additional protection modules
  if (autoModIsEnabled) {
    const moduleNow = Date.now();
    const moduleUserId = message.author.id;
    let violationReason = "";
    let violationRule = "";

    // AutoMod: Block links outside the trusted-domain allowlist.
    if (autoModSettings.blockUntrustedLinksEnabled === true) {
      const links = message.content.match(
        /(?:https?:\/\/|www\.)[^\s<]+|(?<![@\w.-])(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}(?::\d{1,5})?(?:\/[^\s<]*)?/gi
      ) || [];

      const trustedDomains = Array.isArray(autoModSettings.trustedDomains)
        ? autoModSettings.trustedDomains.map(domain => String(domain).toLowerCase())
        : [];

      for (const value of links) {
        const cleaned = value.replace(/[),.!?;:]+$/g, "");
        try {
          const parsed = new URL(
            /^https?:\/\//i.test(cleaned) ? cleaned : `https://${cleaned}`
          );
          const hostname = parsed.hostname.toLowerCase().replace(/^www\./, "");
          const trusted = trustedDomains.some(domain =>
            hostname === domain || hostname.endsWith("." + domain)
          );

          if (!trusted) {
            violationReason = `Posted an untrusted link (${hostname})`;
            violationRule = "linkSpam";
            break;
          }
        } catch {
          violationReason = "Posted an invalid or untrusted link";
            violationRule = "linkSpam";
          break;
        }
      }
    }

    // Repeated identical links: 3 occurrences within 10 seconds.
    if (!violationReason && autoModSettings.linkSpamEnabled === true) {
      const links = message.content.match(
        /(?:https?:\/\/|www\.)[^\s<]+|(?<![@\w.-])(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}(?::\d{1,5})?(?:\/[^\s<]*)?/gi
      ) || [];

      const normalizedLinks = new Set(links.map(value => {
        const cleaned = value.replace(/[),.!?;:]+$/g, "");
        try {
          const parsed = new URL(
            /^https?:\/\//i.test(cleaned) ? cleaned : `https://${cleaned}`
          );
          const hostname = parsed.hostname.toLowerCase().replace(/^www\./, "");
          return hostname + parsed.pathname.replace(/\/+$/, "") + parsed.search;
        } catch {
          return cleaned.toLowerCase();
        }
      }));

      for (const link of normalizedLinks) {
        const linkKey = `${message.guild.id}:${moduleUserId}:link:${link}`;
        const previous = autoModUsers.get(linkKey) || [];
        const recent = previous.filter(item => moduleNow - item.time < 10000);
        recent.push({ time: moduleNow, content: link });
        autoModUsers.set(linkKey, recent);

        if (recent.length >= 3) {
          violationReason = "Repeated the same link 3 times within 10 seconds";
            violationRule = "linkSpam";
          break;
        }
      }
    }

    // Rolling mention threshold across multiple messages.
    if (autoModSettings.mentionSpamEnabled === true) {
      const mentions = (message.content.match(
        /<@!?\d{17,20}>|<@&\d{17,20}>|@everyone\b|@here\b/gi
      ) || []).length;

      if (mentions > 0) {
        const seconds = Math.min(60, Math.max(5, Number(autoModSettings.mentionWindowSeconds) || 10));
        const limit = Math.min(30, Math.max(2, Number(autoModSettings.mentionWindowLimit) || 8));
        const key = `${message.guild.id}:${moduleUserId}:mention-window`;
        const previous = autoModUsers.get(key) || [];
        const recent = previous.filter(item => moduleNow - item.time < seconds * 1000);
        recent.push({ time: moduleNow, count: mentions });
        autoModUsers.set(key, recent);

        if (recent.reduce((sum, item) => sum + item.count, 0) > limit) {
          violationReason = `Exceeded ${limit} mentions within ${seconds} seconds`;
          violationRule = "mentionSpam";
        }
      }
    }

    // Rolling attachment threshold across multiple messages.
    if (!violationReason && autoModSettings.attachmentSpamEnabled === true &&
        message.attachments.size > 0) {
      const seconds = Math.min(60, Math.max(5, Number(autoModSettings.attachmentWindowSeconds) || 10));
      const limit = Math.min(20, Math.max(1, Number(autoModSettings.attachmentWindowLimit) || 5));
      const key = `${message.guild.id}:${moduleUserId}:attachment-window`;
      const previous = autoModUsers.get(key) || [];
      const recent = previous.filter(item => moduleNow - item.time < seconds * 1000);
      recent.push({ time: moduleNow, count: message.attachments.size });
      autoModUsers.set(key, recent);

      if (recent.reduce((sum, item) => sum + item.count, 0) > limit) {
        violationReason = `Exceeded ${limit} attachments within ${seconds} seconds`;
        violationRule = "attachmentSpam";
      }
    }

    if (!violationReason && autoModSettings.capsProtectionEnabled === true) {
      const letters = message.content.match(/\p{L}/gu) || [];
      const uppercase = message.content.match(/\p{Lu}/gu) || [];
      const minCapsLength = Math.min(50, Math.max(5, Number(autoModSettings.minCapsLength) || 12));
      const maxCapsPercent = Math.min(100, Math.max(50, Number(autoModSettings.maxCapsPercent) || 75));

      if (letters.length >= minCapsLength &&
          (uppercase.length / letters.length) * 100 >= maxCapsPercent) {
        violationReason = `Too many capital letters (limit ${maxCapsPercent}%)`;
            violationRule = "caps";
      }
    }

    if (!violationReason &&
        autoModSettings.honeypotEnabled === true &&
        autoModSettings.honeypotChannelId &&
        message.channel.id === autoModSettings.honeypotChannelId) {
      violationReason = "Message posted in the honeypot channel";
            violationRule = "honeypot";
    }

    if (!violationReason &&
        autoModSettings.slowmodeEnabled === true &&
        autoModSettings.slowmodeChannelId &&
        message.channel.id === autoModSettings.slowmodeChannelId) {
      const seconds = Math.min(300, Math.max(5, Number(autoModSettings.slowmodeSeconds) || 5));
      const slowKey = `${message.guild.id}:${message.channel.id}:${moduleUserId}:slowmode`;
      const previous = autoModUsers.get(slowKey) || [];
      const lastMessageAt = previous.length ? previous[previous.length - 1].time : 0;

      if (moduleNow - lastMessageAt < seconds * 1000) {
        const remaining = Math.ceil((seconds * 1000 - (moduleNow - lastMessageAt)) / 1000);
        violationReason = `Slowmode is active. Please wait ${remaining} more second(s)`;
            violationRule = "slowmode";
      } else {
        autoModUsers.set(slowKey, [{ time: moduleNow, content: "__slowmode__" }]);
      }
    }

    if (violationReason) {
      try {
        await applyAutoModViolation(violationReason, violationRule);
      } catch (error) {
        console.error("AutoMod module error:", error.message);
      }
      return;
    }
  }

  const premiumSettings = config.premiumModeration || {};
  const now = Date.now();

  const premiumActive =
    config.premiumActive === true &&
    Number(config.premiumExpiresAt) > now;

  const exemptRoleIds = Array.isArray(premiumSettings.exemptRoleIds)
    ? premiumSettings.exemptRoleIds
    : [];
  const exemptChannelIds = Array.isArray(premiumSettings.exemptChannelIds)
    ? premiumSettings.exemptChannelIds
    : [];

  const premiumExempt =
    exemptChannelIds.includes(message.channel.id) ||
    member.roles.cache.some(role => exemptRoleIds.includes(role.id));

  // Premium protections require active Premium and no exemption.
  const premiumProtectionEnabled =
    premiumActive &&
    premiumSettings.enabled === true &&
    !premiumExempt;

  if (premiumProtectionEnabled) {
    const content = message.content || "";
    let premiumViolationReason = "";

    if (premiumSettings.antiInvite === true) {
      const invitePattern = /(?:https?:\/\/)?(?:www\.)?(?:discord\.gg\/[A-Za-z0-9-]+|discord(?:app)?\.com\/invite\/[A-Za-z0-9-]+)/i;
      if (invitePattern.test(content)) {
        premiumViolationReason = "Discord server invite links are not allowed";
      }
    }

    if (!premiumViolationReason && premiumSettings.antiLinks === true) {
      const links = content.match(
        /(?:https?:\/\/|www\.)[^\s<]+|(?<![@\w.-])(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}(?::\d{1,5})?(?:\/[^\s<]*)?/gi
      ) || [];

      const externalLinks = links.filter(value => {
        const cleaned = value.replace(/[),.!?;:]+$/g, "");
        try {
          const parsed = new URL(
            /^https?:\/\//i.test(cleaned) ? cleaned : `https://${cleaned}`
          );
          const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
          const isDiscordInvite =
            host === "discord.gg" ||
            ((host === "discord.com" || host === "discordapp.com") &&
              parsed.pathname.toLowerCase().startsWith("/invite/"));
          return !isDiscordInvite;
        } catch {
          return true;
        }
      });

      if (externalLinks.length > 0) {
        premiumViolationReason = "External links are not allowed";
      }
    }

    if (!premiumViolationReason && premiumSettings.capsProtection === true) {
      const letters = content.match(/\p{L}/gu) || [];
      const uppercase = content.match(/\p{Lu}/gu) || [];
      const maxCapsPercent = Math.min(
        100,
        Math.max(50, Number(premiumSettings.maxCapsPercent) || 75)
      );

      if (
        letters.length >= 12 &&
        (uppercase.length / letters.length) * 100 >= maxCapsPercent
      ) {
        premiumViolationReason =
          `Too many capital letters (limit ${maxCapsPercent}%)`;
      }
    }

    if (!premiumViolationReason && premiumSettings.mentionProtection === true) {
      const mentionMatches = content.match(
        /<@!?\d{17,20}>|<@&\d{17,20}>|@everyone\b|@here\b/gi
      ) || [];

      const maxMentions = Math.min(
        10,
        Math.max(2, Number(premiumSettings.maxMentions) || 5)
      );

      if (mentionMatches.length > maxMentions) {
        premiumViolationReason =
          `Exceeded the mention limit (${maxMentions})`;
      }
    }

    if (premiumViolationReason) {
      try {
        try {
          if (!canBotDeleteMessage()) return;
      await message.delete();
        } catch (error) {
          console.log(
            "Premium AutoMod could not delete message. Check Manage Messages permission:",
            error.message
          );
          return;
        }

        await recordAutoModWarning(
          message.guild.id,
          message.author.id,
          premiumViolationReason
        );

        const premiumLogChannelId = premiumSettings.logChannelId;
        const premiumLogChannel = premiumLogChannelId
          ? message.guild.channels.cache.get(premiumLogChannelId)
          : null;

        if (premiumLogChannel && premiumLogChannel.isTextBased()) {
          await premiumLogChannel.send({
            embeds: [{
              title: "Premium AutoMod: Protection Triggered",
              description:
                "**Member:** " + message.author.tag + " (" + message.author.id + ")" +
                "\n**Moderator:** HR NEXORA" +
                "\n**Reason:** " + premiumViolationReason,
              timestamp: new Date().toISOString()
            }]
          }).catch(error => {
            console.log("Premium AutoMod log error:", error.message);
          });
        } else {
          await sendModLog(
            message.guild,
            "Premium AutoMod: Protection Triggered",
            message.author.tag + " (" + message.author.id + ")",
            "HR NEXORA",
            premiumViolationReason
          );
        }
      } catch (error) {
        console.log("Premium AutoMod protection error:", error.message);
      }

      return;
    }
  }

  const premiumSpamEnabled =
    premiumActive &&
    premiumSettings.enabled === true &&
    premiumSettings.antiSpam === true &&
    !premiumExempt;

  const basicAutoModEnabled = autoModIsEnabled;

  if (!basicAutoModEnabled && !premiumSpamEnabled) return;

  const configuredSpamLimit = premiumSpamEnabled
    ? premiumSettings.spamLimit
    : config.spamLimit;

  const spamLimit = Number.isInteger(Number(configuredSpamLimit))
    ? Math.min(20, Math.max(3, Number(configuredSpamLimit)))
    : 6;

  const userId = message.author.id;
  const key = message.guild.id + ":" + userId;
  const data = autoModUsers.get(key) || [];
  const recent = data.filter(item => now - item.time < 10000);

  recent.push({ time: now, content: message.content });
  autoModUsers.set(key, recent);

  const rapidSpam = recent.filter(item => now - item.time < 5000).length >= spamLimit;
  const repeatedSpam = message.content.length > 0 &&
    recent.filter(item => item.content === message.content).length >= 3;

  if (!rapidSpam && !repeatedSpam) return;

  try {
    const reason = rapidSpam
      ? "Sent " + spamLimit + " or more messages within 5 seconds"
      : "Repeated the same message 3 times";

    if (basicAutoModEnabled) {
      await applyAutoModViolation(reason, "spam");
    } else {
      if (!canBotDeleteMessage()) return;
      await message.delete();

      await recordAutoModWarning(message.guild.id, message.author.id, reason);

      const logChannelId = premiumSettings.logChannelId;
      const logChannel = logChannelId
        ? message.guild.channels.cache.get(logChannelId)
        : null;

      if (logChannel && logChannel.isTextBased()) {
        await logChannel.send({
          embeds: [{
            title: "Premium AutoMod: Spam Detected",
            description:
              "**Member:** " + message.author.tag + " (" + userId + ")" +
              "\\n**Moderator:** HR NEXORA" +
              "\\n**Reason:** " + reason,
            timestamp: new Date().toISOString()
          }]
        }).catch(error => {
          console.log("Premium AutoMod log error:", error.message);
        });
      } else {
        await sendModLog(
          message.guild,
          "AutoMod: Spam Detected",
          message.author.tag + " (" + userId + ")",
          "HR NEXORA",
          reason
        );
      }
    }

    autoModUsers.delete(key);
  } catch (error) {
    autoModUsers.delete(key);
    console.log("AutoMod error:", error.message);
  }
});

let tempBanExpiryRunning = false;

setInterval(async () => {
  if (tempBanExpiryRunning || !client.isReady()) return;
  tempBanExpiryRunning = true;

  try {
    const allSettings = await getAllGuildSettings();
    const now = Date.now();

    for (const guild of client.guilds.cache.values()) {
      const entries = allSettings[guild.id]?.tempBans || [];
      const due = entries.filter(item => Number(item.expiresAt) > 0 && Number(item.expiresAt) <= now);

      for (const item of due) {
        try {
          await guild.members.unban(item.userId, "Temporary ban expired automatically");
          console.log("[TEMPBAN EXPIRED]", guild.id, item.userId);
        } catch (error) {
          if (error.code !== 10026) {
            console.error("[TEMPBAN EXPIRY ERROR]", guild.id, item.userId, error.message);
            continue;
          }
        }

        await updateGuildSettingsAtomic(guild.id, current => {
          current.tempBans = (current.tempBans || []).filter(entry => entry.userId !== item.userId);
          return current;
        });
      }

      const hardmuteRecords = allSettings[guild.id]?.hardmuteRecords || {};
      const hardmuteDue = Object.entries(hardmuteRecords).filter(
        ([, record]) => Number(record?.expiresAt) > 0 && Number(record.expiresAt) <= now
      );

      for (const [userId, record] of hardmuteDue) {
        try {
          const member = await guild.members.fetch(userId).catch(() => null);
          if (!member) {
            console.log("[HARDMUTE EXPIRY] Member not in server; keeping record for", guild.id, userId);
            continue;
          }

          const muteRoleId = allSettings[guild.id]?.hardmuteRoleId;
          const muteRole = muteRoleId ? guild.roles.cache.get(muteRoleId) : null;

          if (muteRole && member.roles.cache.has(muteRole.id)) {
            if (!muteRole.editable) throw new Error("Mute role is not editable.");
            await member.roles.remove(muteRole, "Hardmute duration expired");
          }

          const restoreRoles = (record.roleIds || [])
            .map(id => guild.roles.cache.get(id))
            .filter(role => role && !role.managed && role.id !== guild.id);

          if (restoreRoles.some(role => !role.editable)) {
            throw new Error("One or more saved roles cannot currently be restored.");
          }

          const missingRoles = restoreRoles.filter(role => !member.roles.cache.has(role.id));
          if (missingRoles.length) {
            await member.roles.add(missingRoles, "Hardmute duration expired; restoring saved roles");
          }

          await updateGuildSettingsAtomic(guild.id, current => {
            if (current.hardmuteRecords) delete current.hardmuteRecords[userId];
            return current;
          });

          console.log("[HARDMUTE EXPIRED AND RESTORED]", guild.id, userId);
        } catch (error) {
          console.error("[HARDMUTE EXPIRY ERROR]", guild.id, userId, error.message);
        }
      }
    }
  } catch (error) {
    console.error("[MODERATION EXPIRY SCHEDULER ERROR]", error.message);
  } finally {
    tempBanExpiryRunning = false;
  }
}, 30000);

client.login(process.env.DISCORD_TOKEN).catch(error => {
  console.error("DISCORD LOGIN FAILED:", error.message);
  console.error("Check FadeHost DISCORD_TOKEN and Discord connection.");
  process.exit(1);
});

