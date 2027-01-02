const {
  SlashCommandBuilder,
  PermissionFlagsBits,
  EmbedBuilder,
  AttachmentBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle
} = require("discord.js");
const { getGuildSettings, updateGuildSettingsAtomic } = require("./storage");

const DAY = 86400000;
const activity = new Map();
const activityPending = new Map();
const stickyLocks = new Set();
const threadCooldown = new Map();

async function config(guildId) {
  return await getGuildSettings(guildId) || {};
}

async function premium(guildId) {
  const c = await config(guildId);
  return c.premiumActive === true &&
    Number(c.premiumExpiresAt) > Date.now();
}

async function save(guildId, section, value) {
  return updateGuildSettingsAtomic(guildId, s => {
    s.premiumFeatures ||= {};
    s.premiumFeatures[section] = value;
    return s;
  });
}

function featureCommands() {
  return [
    new SlashCommandBuilder().setName("birthday")
      .setDescription("Set your birthday for server wishes")
      .addStringOption(o => o.setName("date").setDescription("MM-DD format").setRequired(true)),

    new SlashCommandBuilder().setName("giveaway")
      .setDescription("Create a Premium giveaway")
      .addIntegerOption(o => o.setName("duration").setDescription("Duration in minutes").setMinValue(1).setMaxValue(10080).setRequired(true))
      .addStringOption(o => o.setName("prize").setDescription("Giveaway prize").setMaxLength(200).setRequired(true)),

    new SlashCommandBuilder().setName("sticky")
      .setDescription("Configure a sticky message")
      .addChannelOption(o => o.setName("channel").setDescription("Target channel").setRequired(true))
      .addStringOption(o => o.setName("message").setDescription("Sticky message").setMaxLength(1800).setRequired(true)),

    new SlashCommandBuilder().setName("inviteleaderboard")
      .setDescription("Show the top inviters"),

    new SlashCommandBuilder().setName("autorole-schedule")
      .setDescription("Assign a role to new members after a delay")
      .addRoleOption(o => o.setName("role").setDescription("Role to assign").setRequired(true))
      .addIntegerOption(o => o.setName("delay").setDescription("Delay in minutes (0-10080)").setMinValue(0).setMaxValue(10080).setRequired(true)),

    new SlashCommandBuilder().setName("suggestionpro")
      .setDescription("Submit a suggestion with public voting")
      .addStringOption(o => o.setName("idea").setDescription("Your suggestion").setMaxLength(1000).setRequired(true)),

    new SlashCommandBuilder().setName("activityreport")
      .setDescription("View server activity report"),

    new SlashCommandBuilder().setName("autothread")
      .setDescription("Enable or disable automatic threads")
      .addBooleanOption(o => o.setName("enabled").setDescription("Enable automatic threads").setRequired(true)),

    new SlashCommandBuilder().setName("embedpro")
      .setDescription("Send a custom Premium embed")
      .addChannelOption(o => o.setName("channel").setDescription("Target channel").setRequired(true))
      .addStringOption(o => o.setName("title").setDescription("Embed title").setMaxLength(256).setRequired(true))
      .addStringOption(o => o.setName("description").setDescription("Embed description").setMaxLength(3500).setRequired(true))
      .addStringOption(o => o.setName("color").setDescription("Hex color e.g. #5865F2").setRequired(false)),

    new SlashCommandBuilder().setName("settingsbackup")
      .setDescription("Export this server's settings backup")
  ];
}

const commands = featureCommands();

async function handleInteraction(i, client) {
  const name = i.commandName;
  const names = commands.map(c => c.name);
  if (!names.includes(name)) return false;

  try {
    await i.deferReply({ ephemeral: true });
  } catch (error) {
    console.error("Premium interaction defer failed:", name, error.message);
    return true;
  }

  let hasPremium;
  try {
    hasPremium = await premium(i.guildId);
  } catch (error) {
    console.error("Premium status check failed:", error);
    await i.editReply({ content: "❌ Premium status check failed. Please try again." }).catch(() => {});
    return true;
  }

  if (!hasPremium) {
    await i.editReply({ content: "👑 Active HR GOD Premium is required for this feature." }).catch(() => {});
    return true;
  }

  const admin = i.memberPermissions?.has(PermissionFlagsBits.ManageGuild) ||
    i.memberPermissions?.has(PermissionFlagsBits.Administrator);

  try {
    if (name === "birthday") {
      const date = i.options.getString("date").trim();
      const match = /^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.exec(date);
      if (!match || Number(match[2]) > new Date(2000, Number(match[1]), 0).getDate()) {
        return i.editReply({ content: "Use a real calendar date in MM-DD format, for example 08-21." });
      }
      const c = await config(i.guildId);
      const birthdays = c.premiumFeatures?.birthdays || {};
      birthdays[i.user.id] = date;
      await save(i.guildId, "birthdays", birthdays);
      return i.editReply({ content: `🎂 Birthday saved as **${date}**.` });
    }

    if (name === "giveaway") {
      if (!admin) return i.editReply({ content: "Manage Server permission required." });
      const duration = i.options.getInteger("duration");
      const prize = i.options.getString("prize");
      const endAt = Date.now() + duration * 60000;
      const embed = new EmbedBuilder()
        .setColor(0x9B59B6).setTitle("🎉 HR GOD PREMIUM GIVEAWAY")
        .setDescription(`**Prize:** ${prize}\nReact with 🎉 to enter!\nEnds <t:${Math.floor(endAt / 1000)}:R>`)
        .setFooter({ text: "HR GOD BOT • Giveaway" });
      const msg = await i.channel.send({ embeds: [embed] });
      await msg.react("🎉");
      const c = await config(i.guildId);
      const giveaways = c.premiumFeatures?.giveaways || [];
      giveaways.push({ channelId: i.channelId, messageId: msg.id, prize, endAt });
      await save(i.guildId, "giveaways", giveaways);
      return i.editReply({ content: `Giveaway created: ${msg.url}` });
    }

    if (name === "sticky") {
      if (!admin) return i.editReply({ content: "Manage Server permission required." });
      const channel = i.options.getChannel("channel");
      const message = i.options.getString("message");
      if (!channel.isTextBased() || !channel.send) {
        return i.editReply({ content: "Choose a text channel." });
      }
      await save(i.guildId, "sticky", { channelId: channel.id, message, lastMessageId: null });
      return i.editReply({ content: `📌 Sticky message configured in ${channel}.` });
    }

    if (name === "inviteleaderboard") {
      const c = await config(i.guildId);
      const tracker = c.inviteTracker || {};
      const totals = tracker.totalByInviter || {};
      const rows = Object.entries(totals).sort((a, b) => Number(b[1]) - Number(a[1])).slice(0, 10);
      const description = rows.length
        ? rows.map(([id, count], n) => `**${n + 1}.** <@${id}> — **${count}** invites`).join("\n")
        : "No invite records found yet.";
      return i.editReply({ embeds: [new EmbedBuilder().setColor(0x5865F2).setTitle("🏆 Invite Leaderboard").setDescription(description)] });
    }

    if (name === "autorole-schedule") {
      if (!admin) return i.editReply({ content: "Manage Server permission required." });
      const role = i.options.getRole("role");
      const delay = i.options.getInteger("delay");
      const me = i.guild.members.me;
      if (!me?.permissions.has(PermissionFlagsBits.ManageRoles) ||
          role.managed || role.position >= me.roles.highest.position) {
        return i.editReply({ content: "I cannot assign that role. Check my Manage Roles permission and role hierarchy." });
      }
      await save(i.guildId, "scheduledAutorole", { roleId: role.id, delayMinutes: delay });
      return i.editReply({ content: `⏱️ New members will receive ${role} after ${delay} minute(s).` });
    }

    if (name === "suggestionpro") {
      const c = await config(i.guildId);
      const targetId = c.suggestions?.suggestionChannel;
      const channel = targetId && i.guild.channels.cache.get(targetId);
      if (!channel?.isTextBased()) {
        return i.editReply({ content: "Configure the Suggestions channel in your dashboard first." });
      }
      const idea = i.options.getString("idea");
      const embed = new EmbedBuilder().setColor(0x2ECC71)
        .setTitle("💡 Premium Community Suggestion")
        .setDescription(idea)
        .setFooter({ text: `Submitted by ${i.user.tag} • ${i.user.id}` })
        .setTimestamp();
      const controls = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`hrgsuggest:approve:${i.guildId}:${i.user.id}`).setLabel("Approve").setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId(`hrgsuggest:reject:${i.guildId}:${i.user.id}`).setLabel("Reject").setStyle(ButtonStyle.Danger)
      );
      const msg = await channel.send({ embeds: [embed], components: [controls] });
      await msg.react("👍");
      await msg.react("👎");
      return i.editReply({ content: `Your suggestion is live for voting: ${msg.url}` });
    }

    if (name === "activityreport") {
      const settings = await config(i.guildId);
      const data = settings.premiumFeatures?.activityStats || { messages: 0, members: 0, startedAt: Date.now() };
      const pending = activityPending.get(i.guildId) || { messages: 0, members: 0 };
      const embed = new EmbedBuilder().setColor(0x3498DB).setTitle("📊 Server Activity Report")
        .addFields(
          { name: "Tracked messages", value: String(Number(data.messages || 0) + pending.messages), inline: true },
          { name: "New members", value: String(Number(data.members || 0) + pending.members), inline: true },
          { name: "Tracking started", value: `<t:${Math.floor(Number(data.startedAt || Date.now()) / 1000)}:R>`, inline: false }
        )
        .setFooter({ text: "Statistics are saved and survive bot restarts. Recent unflushed counts may take up to 30 seconds." });
      return i.editReply({ embeds: [embed] });
    }

    if (name === "autothread") {
      if (!admin) return i.editReply({ content: "Manage Server permission required." });
      const enabled = i.options.getBoolean("enabled");
      await save(i.guildId, "autoThread", enabled);
      return i.editReply({ content: `🧵 Auto Thread is now **${enabled ? "ON" : "OFF"}**.` });
    }

    if (name === "embedpro") {
      if (!admin) return i.editReply({ content: "Manage Server permission required." });
      const channel = i.options.getChannel("channel");
      if (!channel.isTextBased() || !channel.send) {
        return i.editReply({ content: "Choose a text channel." });
      }
      const title = i.options.getString("title");
      const description = i.options.getString("description");
      const color = i.options.getString("color") || "#5865F2";
      if (!/^#[0-9a-fA-F]{6}$/.test(color)) {
        return i.editReply({ content: "Color must be a valid hex value, such as #5865F2." });
      }
      const embed = new EmbedBuilder().setColor(parseInt(color.slice(1), 16))
        .setTitle(title).setDescription(description).setFooter({ text: "HR GOD BOT • Premium Embed" });
      await channel.send({ embeds: [embed] });
      return i.editReply({ content: `Embed sent to ${channel}.` });
    }

    if (name === "settingsbackup") {
      if (!admin) return i.editReply({ content: "Manage Server permission required." });
      const c = await config(i.guildId);
      const redact = value => {
        if (Array.isArray(value)) return value.map(redact);
        if (!value || typeof value !== "object") return value;
        const out = {};
        for (const [key, val] of Object.entries(value)) {
          out[key] = /token|password|secret|api.?key|private.?key/i.test(key)
            ? "[REDACTED]" : redact(val);
        }
        return out;
      };
      const safe = JSON.stringify({
        guildId: i.guildId,
        exportedAt: new Date().toISOString(),
        settings: redact(c)
      }, null, 2);
      const file = new AttachmentBuilder(Buffer.from(safe), { name: `hr-god-backup-${i.guildId}.json` });
      return i.editReply({ content: "📦 Server settings backup:", files: [file] });
    }
  } catch (error) {
    console.error("Premium feature error:", name, error);
    const payload = { content: "❌ Feature failed. Check bot logs and permissions." };
    if (i.replied || i.deferred) await i.followUp(payload).catch(() => {});
    else await i.editReply(payload).catch(() => {});
  }
  return true;
}

async function handleComponent(i) {
  if (!i.isButton?.() || !i.customId?.startsWith("hrgsuggest:")) return false;
  const [, action, guildId, submitterId] = i.customId.split(":");
  if (!i.guild || i.guildId !== guildId || !["approve", "reject"].includes(action)) {
    await i.reply({ content: "Invalid suggestion action.", ephemeral: true }).catch(() => {});
    return true;
  }
  const settings = await config(guildId);
  const rule = settings.suggestions || {};
  const canManage = i.memberPermissions?.has(PermissionFlagsBits.ManageGuild) ||
    i.memberPermissions?.has(PermissionFlagsBits.ManageMessages) ||
    (rule.staffRole && i.member?.roles?.cache?.has(rule.staffRole));
  if (!canManage) {
    await i.reply({ content: "You need suggestion staff role or Manage Messages permission.", ephemeral: true });
    return true;
  }
  const original = i.message.embeds?.[0];
  if (!original) {
    await i.reply({ content: "Suggestion embed not found.", ephemeral: true });
    return true;
  }
  const updated = EmbedBuilder.from(original)
    .setTitle(action === "approve" ? "✅ Suggestion Approved" : "❌ Suggestion Rejected")
    .addFields({ name: "Moderation", value: `${action === "approve" ? "Approved" : "Rejected"} by ${i.user}` })
    .setTimestamp();
  await i.update({ embeds: [updated], components: [] });
  const destinationId = action === "approve" ? rule.approvedChannel : rule.rejectedChannel;
  if (destinationId && destinationId !== i.channelId) {
    const destination = await i.guild.channels.fetch(destinationId).catch(() => null);
    if (destination?.isTextBased()) await destination.send({ embeds: [updated] }).catch(() => {});
  }
  return true;
}

async function handleMessage(message) {
  if (!message.guild || message.author.bot || message.webhookId) return;

  const pending = activityPending.get(message.guild.id) || { messages: 0, members: 0 };
  pending.messages++;
  activityPending.set(message.guild.id, pending);

  if (!(await premium(message.guild.id))) return;
  const c = await config(message.guild.id);
  const pf = c.premiumFeatures || {};

  if (pf.autoThread === true && typeof message.startThread === "function") {
    const key = message.guild.id + ":" + message.channel.id;
    const last = threadCooldown.get(key) || 0;
    if (Date.now() - last >= 10 * 60 * 1000 &&
        !message.hasThread && !message.flags?.has?.("HasThread")) {
      threadCooldown.set(key, Date.now());
      message.startThread({
        name: ("Discussion • " + message.author.username).slice(0, 100),
        autoArchiveDuration: 1440
      }).catch(() => threadCooldown.delete(key));
    }
  }

  const sticky = pf.sticky;
  if (sticky?.channelId === message.channelId && sticky.message &&
      !stickyLocks.has(message.channelId)) {
    stickyLocks.add(message.channelId);
    try {
      if (sticky.lastMessageId) {
        await message.channel.messages.delete(sticky.lastMessageId).catch(() => {});
      }
      const sent = await message.channel.send({ content: sticky.message });
      await updateGuildSettingsAtomic(message.guild.id, settings => {
        settings.premiumFeatures ||= {};
        if (settings.premiumFeatures.sticky?.channelId === message.channelId) {
          settings.premiumFeatures.sticky.lastMessageId = sent.id;
        }
        return settings;
      });
    } catch (e) {
      console.error("Premium sticky:", e.message);
    } finally {
      stickyLocks.delete(message.channelId);
    }
  }
}

async function handleMemberJoin(member) {
  const pending = activityPending.get(member.guild.id) || { messages: 0, members: 0 };
  pending.members++;
  activityPending.set(member.guild.id, pending);

  if (!(await premium(member.guild.id))) return;
  const c = await config(member.guild.id);
  const rule = c.premiumFeatures?.scheduledAutorole;
  if (!rule?.roleId) return;

  const delay = Math.max(0, Math.min(10080, Number(rule.delayMinutes) || 0)) * 60000;
  await updateGuildSettingsAtomic(member.guild.id, settings => {
    settings.premiumFeatures ||= {};
    settings.premiumFeatures.autoroleJobs ||= [];
    settings.premiumFeatures.autoroleJobs.push({
      memberId: member.id,
      roleId: rule.roleId,
      runAt: Date.now() + delay
    });
    return settings;
  });
}

async function startScheduler(client) {
  if (global.__hrGodPremiumScheduler) return;
  global.__hrGodPremiumScheduler = true;

  setInterval(async () => {
    for (const guild of client.guilds.cache.values()) {
      try {
        // Persist batched activity counters every scheduler cycle.
        const delta = activityPending.get(guild.id);
        if (delta && (delta.messages || delta.members)) {
          const snapshot = { messages: delta.messages, members: delta.members };
          await updateGuildSettingsAtomic(guild.id, settings => {
            settings.premiumFeatures ||= {};
            const stats = settings.premiumFeatures.activityStats ||= { messages: 0, members: 0, startedAt: Date.now() };
            stats.messages = Number(stats.messages || 0) + snapshot.messages;
            stats.members = Number(stats.members || 0) + snapshot.members;
            stats.startedAt ||= Date.now();
            return settings;
          });
          const latest = activityPending.get(guild.id) || { messages: 0, members: 0 };
          latest.messages = Math.max(0, latest.messages - snapshot.messages);
          latest.members = Math.max(0, latest.members - snapshot.members);
          activityPending.set(guild.id, latest);
        }
        if (!(await premium(guild.id))) continue;
        const c = await config(guild.id);
        const pf = c.premiumFeatures || {};

        // Process persisted autorole jobs
        const jobs = Array.isArray(pf.autoroleJobs) ? pf.autoroleJobs : [];
        const pendingJobs = [];
        for (const job of jobs) {
          if (Number(job.runAt) > Date.now()) {
            pendingJobs.push(job);
            continue;
          }
          try {
            const member = await guild.members.fetch(job.memberId).catch(() => null);
            if (!member) continue; // member left: discard permanently
            const role = await guild.roles.fetch(job.roleId).catch(() => null);
            if (!role) continue; // role deleted: discard permanently
            const botMember = guild.members.me;
            if (!botMember || !botMember.permissions.has(PermissionFlagsBits.ManageRoles) || role.managed || role.position >= botMember.roles.highest.position) {
              pendingJobs.push({ ...job, runAt: Date.now() + 5 * 60000 });
              continue;
            }
            if (!member.roles.cache.has(role.id)) await member.roles.add(role, "Premium scheduled autorole");
          } catch (e) {
            console.error("Premium scheduled autorole:", e.message);
            pendingJobs.push({ ...job, runAt: Date.now() + 5 * 60000 });
          }
        }
        if (jobs.length) {
          await save(guild.id, "autoroleJobs", pendingJobs);
        }

        const today = new Date();
        const date = `${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
        const birthdays = pf.birthdays || {};
        const sent = pf.birthdaySent || {};
        const birthdaySettings = pf.birthdaySettings || {};
        const channelId = Object.prototype.hasOwnProperty.call(birthdaySettings, "channelId")
          ? birthdaySettings.channelId
          : ((typeof c.welcome === "string" ? c.welcome : c.welcome?.channelId) || c.suggestions?.suggestionChannel);
        const channel = channelId && guild.channels.cache.get(channelId);
        if (birthdaySettings.enabled !== false && channel?.isTextBased()) {
          for (const [userId, birthday] of Object.entries(birthdays)) {
            if (birthday !== date || sent[userId] === date) continue;
            const template = String(birthdaySettings.message || "🎂 Happy Birthday {user}! Have a wonderful day! 🎉").slice(0, 1800);
            const content = template.replaceAll("{user}", `<@${userId}>`);
            await channel.send({ content, allowedMentions: { users: [userId] } });
            sent[userId] = date;
          }
        }
        if (Object.keys(sent).length) await save(guild.id, "birthdaySent", sent);

        const giveaways = pf.giveaways || [];
        const keep = [];
        for (const g of giveaways) {
          if (Number(g.endAt) > Date.now()) { keep.push(g); continue; }
          if (g.ending === true) continue;
          // Persist an ending marker first so scheduler restarts cannot announce twice.
          const marked = giveaways.map(item => item.messageId === g.messageId ? { ...item, ending: true } : item);
          await save(guild.id, "giveaways", marked);
          const channel = guild.channels.cache.get(g.channelId);
          const msg = channel && await channel.messages.fetch(g.messageId).catch(() => null);
          if (!msg) continue;
          const reaction = msg.reactions.cache.get("🎉");
          const users = reaction ? await reaction.users.fetch().catch(() => null) : null;
          const entrants = users ? [...users.values()].filter(u => !u.bot) : [];
          const winner = entrants.length ? entrants[Math.floor(Math.random() * entrants.length)] : null;
          await channel.send(winner
            ? `🎉 Giveaway ended! Winner: ${winner}. Prize: **${g.prize}**`
            : `Giveaway ended. No valid entries for **${g.prize}**.`);
        }
        if (keep.length !== giveaways.length) await save(guild.id, "giveaways", keep);
      } catch (e) {
        console.error("Premium scheduler:", e.message);
      }
    }
  }, 60000);
}

module.exports = {
  commands,
  handleInteraction,
  handleComponent,
  handleMessage,
  handleMemberJoin,
  startScheduler
};
