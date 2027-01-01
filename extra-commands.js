const {
  SlashCommandBuilder,
  PermissionFlagsBits,
  EmbedBuilder
} = require("discord.js");
const {
  getGuildSettings,
  updateGuildSettingsAtomic,
  updateGuildUserData,
  getAllGuildSettings
} = require("./storage");

const ICONS = ["1️⃣", "2️⃣", "3️⃣", "4️⃣", "5️⃣"];
function parseDuration(value) {
  const match = /^(\d+)(m|h|d)$/i.exec(value || "");
  if (!match) return null;
  const amount = Number(match[1]);
  const unit = match[2].toLowerCase();
  const ms = amount * (unit === "m" ? 60000 : unit === "h" ? 3600000 : 86400000);
  return ms >= 60000 && ms <= 30 * 86400000 ? ms : null;
}

const commands = [
  new SlashCommandBuilder()
    .setName("poll").setDescription("Create a server poll")
    .addStringOption(o => o.setName("question").setDescription("Poll question").setRequired(true))
    .addStringOption(o => o.setName("choice1").setDescription("First choice").setRequired(true))
    .addStringOption(o => o.setName("choice2").setDescription("Second choice").setRequired(true))
    .addStringOption(o => o.setName("choice3").setDescription("Third choice").setRequired(false))
    .addStringOption(o => o.setName("choice4").setDescription("Fourth choice").setRequired(false))
    .addStringOption(o => o.setName("choice5").setDescription("Fifth choice").setRequired(false)),

  new SlashCommandBuilder()
    .setName("embed").setDescription("Send a custom embed")
    .addStringOption(o => o.setName("title").setDescription("Embed title").setRequired(true))
    .addStringOption(o => o.setName("description").setDescription("Embed description").setRequired(true))
    .addStringOption(o => o.setName("color").setDescription("Hex color, e.g. #8B5CF6").setRequired(false))
    .addChannelOption(o => o.setName("channel").setDescription("Destination channel").setRequired(false))
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages),

  new SlashCommandBuilder()
    .setName("membercount").setDescription("Show server member count"),

  new SlashCommandBuilder()
    .setName("invites").setDescription("Show invite statistics")
    .addUserOption(o => o.setName("user").setDescription("Member").setRequired(false)),

  new SlashCommandBuilder()
    .setName("inviter").setDescription("See who invited a member")
    .addUserOption(o => o.setName("user").setDescription("Member").setRequired(true)),

  new SlashCommandBuilder()
    .setName("unwarn").setDescription("Remove a warning from a member")
    .addUserOption(o => o.setName("user").setDescription("Member").setRequired(true))
    .addIntegerOption(o => o.setName("number").setDescription("Warning number").setMinValue(1).setRequired(true))
    .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers),

  new SlashCommandBuilder()
    .setName("case").setDescription("View a warning case")
    .addUserOption(o => o.setName("user").setDescription("Member").setRequired(true))
    .addIntegerOption(o => o.setName("number").setDescription("Warning number").setMinValue(1).setRequired(true))
    .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers),

  new SlashCommandBuilder()
    .setName("modstats").setDescription("Show moderator warning statistics")
    .addUserOption(o => o.setName("moderator").setDescription("Moderator").setRequired(false))
    .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers),

  new SlashCommandBuilder()
    .setName("afk").setDescription("Set your AFK status")
    .addStringOption(o => o.setName("reason").setDescription("AFK reason").setRequired(false)),

  new SlashCommandBuilder()
    .setName("remind").setDescription("Set a personal reminder")
    .addStringOption(o => o.setName("after").setDescription("Duration: 10m, 2h, 1d (max 30d)").setRequired(true))
    .addStringOption(o => o.setName("message").setDescription("Reminder message").setRequired(true))
];

async function handleInteraction(interaction, client) {
  const name = interaction.commandName;
  const guildId = interaction.guildId;
  const userId = interaction.user.id;

  if (name === "poll") {
    const question = interaction.options.getString("question");
    const choices = [1, 2, 3, 4, 5]
      .map(n => interaction.options.getString("choice" + n))
      .filter(Boolean);

    if (choices.some(x => x.length > 100) || question.length > 250) {
      return interaction.reply({ content: "Question max 250 characters; choices max 100.", ephemeral: true });
    }

    const embed = new EmbedBuilder()
      .setColor(0x8B5CF6)
      .setTitle("📊 " + question)
      .setDescription(choices.map((x, i) => `${ICONS[i]} ${x}`).join("\n"))
      .setFooter({ text: "HR GOD BOT • Poll" })
      .setTimestamp();

    await interaction.reply({ embeds: [embed], fetchReply: true }).then(async msg => {
      for (let i = 0; i < choices.length; i++) await msg.react(ICONS[i]).catch(() => {});
    });
    return true;
  }

  if (name === "embed") {
    const title = interaction.options.getString("title");
    const description = interaction.options.getString("description");
    const color = interaction.options.getString("color") || "#8B5CF6";
    const channel = interaction.options.getChannel("channel") || interaction.channel;

    if (!/^#?[0-9a-f]{6}$/i.test(color)) {
      return interaction.reply({ content: "Invalid color. Use a hex value like #8B5CF6.", ephemeral: true });
    }
    if (!channel?.isTextBased() || typeof channel.send !== "function") {
      return interaction.reply({ content: "Choose a text channel.", ephemeral: true });
    }

    const embed = new EmbedBuilder()
      .setColor(parseInt(color.replace("#", ""), 16))
      .setTitle(title.slice(0, 256))
      .setDescription(description.slice(0, 4000))
      .setFooter({ text: "HR GOD BOT" });

    await channel.send({ embeds: [embed], allowedMentions: { parse: [] } });
    return interaction.reply({ content: `Embed sent to ${channel}.`, ephemeral: true }).then(() => true);
  }

  if (name === "membercount") {
    return interaction.reply({
      embeds: [new EmbedBuilder().setColor(0x8B5CF6).setTitle("👥 Server Members")
        .setDescription(`**Total members:** ${interaction.guild.memberCount}`)
        .setTimestamp()]
    }).then(() => true);
  }

  if (name === "invites" || name === "inviter") {
    const settings = await getGuildSettings(guildId) || {};
    const tracker = settings.inviteTracker;
    const target = name === "invites" ? (interaction.options.getUser("user") || interaction.user) : interaction.options.getUser("user");

    if (!settings.inviteTrackerEnabled || !tracker) {
      await interaction.reply({ content: "Invite tracking is disabled or no tracking data is available in this server.", ephemeral: true });
      return true;
    }

    if (name === "invites") {
      const total = tracker.totalByInviter?.[target.id] || 0;
      const active = tracker.activeByInviter?.[target.id] || 0;
      await interaction.reply({ embeds: [new EmbedBuilder().setColor(0x8B5CF6)
        .setTitle("📨 Invite Stats")
        .setDescription(`**Member:** ${target}\n**Total joins tracked:** ${total}\n**Active invites:** ${active}`)] });
    } else {
      const inviterId = tracker.joinedByMember?.[target.id];
      const inviter = inviterId ? `<@${inviterId}>` : "Unknown / not tracked";
      await interaction.reply({ embeds: [new EmbedBuilder().setColor(0x8B5CF6)
        .setTitle("🔎 Invite Information")
        .setDescription(`**Member:** ${target}\n**Invited by:** ${inviter}`)] });
    }
    return true;
  }

  if (name === "unwarn") {
    const target = interaction.options.getUser("user");
    const number = interaction.options.getInteger("number");
    try {
      let removed = false;
      const updated = await updateGuildSettingsAtomic(guildId, current => {
        const list = current.warnings?.[target.id] || [];
        if (number < 1 || number > list.length) return current;
        list.splice(number - 1, 1);
        removed = true;
        if (current.warnings) {
          if (list.length) current.warnings[target.id] = list;
          else delete current.warnings[target.id];
        }
        return current;
      });
      if (!removed) {
        await interaction.reply({ content: "That warning number was not found.", ephemeral: true });
        return true;
      }
      const remaining = updated.warnings?.[target.id]?.length || 0;
      await interaction.reply({ content: `Removed warning #${number} from ${target}. Remaining warnings: ${remaining}.` });
    } catch (error) {
      console.error("Unwarn error:", error);
      await interaction.reply({ content: "Could not update warnings. Check storage logs.", ephemeral: true });
    }
    return true;
  }

  if (name === "case" || name === "modstats") {
    const data = await getGuildSettings(guildId);
    const warnings = data?.warnings || {};

    if (name === "case") {
      const target = interaction.options.getUser("user");
      const number = interaction.options.getInteger("number");
      const item = warnings[target.id]?.[number - 1];
      if (!item) {
        await interaction.reply({ content: "Warning case not found. This command currently displays warning records.", ephemeral: true });
      } else {
        const embed = new EmbedBuilder().setColor(0x8B5CF6).setTitle(`📁 Warning Case #${number}`)
          .setDescription(`**Member:** ${target}\n**Moderator:** ${item.moderator || "Unknown"}\n**Reason:** ${item.reason || "No reason"}\n**Date:** ${item.date || "Unknown"}`);
        await interaction.reply({ embeds: [embed], ephemeral: true });
      }
    } else {
      const moderator = interaction.options.getUser("moderator");
      const counts = {};
      for (const list of Object.values(warnings)) {
        for (const item of list || []) {
          const key = item.moderator || "Unknown";
          counts[key] = (counts[key] || 0) + 1;
        }
      }
      const lines = Object.entries(counts).sort((a, b) => b[1] - a[1])
        .filter(([tag]) => !moderator || tag === moderator.tag)
        .slice(0, 15)
        .map(([tag, count]) => `**${tag}:** ${count} warning(s)`);
      await interaction.reply({ embeds: [new EmbedBuilder().setColor(0x8B5CF6)
        .setTitle("📊 Moderator Warning Stats")
        .setDescription(lines.join("\n") || "No warning records found.")
        .setFooter({ text: "Based on saved warning records" })], ephemeral: true });
    }
    return true;
  }

  if (name === "afk") {
    await updateGuildUserData(guildId, "afkData", userId, async () => ({
      reason: (interaction.options.getString("reason") || "AFK").slice(0, 200),
      since: Date.now()
    }));
    await interaction.reply({ content: "💤 Your AFK status is now enabled.", ephemeral: true });
    return true;
  }

  if (name === "remind") {
    const duration = parseDuration(interaction.options.getString("after"));
    const message = interaction.options.getString("message");
    if (!duration) {
      await interaction.reply({ content: "Invalid duration. Use 1m to 30d, e.g. 10m, 2h, 1d.", ephemeral: true });
      return true;
    }

    const dueAt = Date.now() + duration;
    const reminder = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      userId,
      channelId: interaction.channelId,
      message: message.slice(0, 1000),
      dueAt
    };

    let limitReached = false;

    await updateGuildSettingsAtomic(guildId, settings => {
      const list = Array.isArray(settings.reminders) ? settings.reminders : [];

      if (list.filter(r => String(r.userId) === String(userId)).length >= 10 || list.length >= 100) {
        limitReached = true;
        return settings;
      }

      settings.reminders = [...list, reminder];
      return settings;
    });

    if (limitReached) {
      await interaction.reply({ content: "Reminder limit reached (10 per member, 100 per server).", ephemeral: true });
      return true;
    }

    await interaction.reply({ content: `⏰ Reminder saved. I'll remind you <t:${Math.floor(dueAt / 1000)}:R>.`, ephemeral: true });
    return true;
  }

  return false;
}

async function handleMessage(message) {
  const guildId = message.guild.id;
  const userId = message.author.id;

  const currentAfk = await getGuildSettings(guildId);
  const afkData = currentAfk?.afkData || {};

  if (afkData[userId]) {
    await updateGuildUserData(guildId, "afkData", userId, async () => null);
    await message.reply("👋 Welcome back! Your AFK status has been removed.").catch(() => {});
  }

  const mentioned = [...message.mentions.users.values()];
  for (const user of mentioned) {
    if (user.bot) continue;
    const afk = afkData[user.id];
    if (afk) {
      await message.reply(`💤 **${user.username} is AFK:** ${afk.reason}`).catch(() => {});
    }
  }
}

function startReminderScheduler(client) {
  if (global.__hrGodReminderScheduler) return;
  global.__hrGodReminderScheduler = true;

  let running = false;

  const run = async () => {
    if (running) return;
    running = true;

    try {
      const allSettings = await getAllGuildSettings();

      for (const [guildId, guildSettings] of Object.entries(allSettings || {})) {
        const due = (Array.isArray(guildSettings.reminders) ? guildSettings.reminders : [])
          .filter(reminder => Number(reminder.dueAt) <= Date.now());

        for (const reminder of due) {
          try {
            const channel = await client.channels.fetch(reminder.channelId);
            if (!channel?.isTextBased() || typeof channel.send !== "function") {
              throw new Error("Reminder channel is unavailable.");
            }

            await channel.send({
              content: `⏰ <@${reminder.userId}> Reminder: ${reminder.message}`,
              allowedMentions: { users: [reminder.userId] }
            });

            await updateGuildSettingsAtomic(guildId, settings => {
              settings.reminders = (Array.isArray(settings.reminders) ? settings.reminders : [])
                .filter(item => item.id !== reminder.id);
              return settings;
            });
          } catch (error) {
            console.error("Reminder delivery error:", reminder.id, error.message);
          }
        }
      }
    } catch (error) {
      console.error("Reminder scheduler error:", error.message);
    } finally {
      running = false;
    }
  };

  run().catch(console.error);
  setInterval(() => run().catch(console.error), 15000);
}

module.exports = { commands, handleInteraction, handleMessage, startReminderScheduler };
