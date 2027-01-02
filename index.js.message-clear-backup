

require("dotenv").config();

const fs = require("fs");
const path = require("path");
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
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle
} = require("discord.js");

const client = new Client({
  partials: [Partials.Message, Partials.Channel, Partials.Reaction, Partials.User],
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildMessageReactions
  ]
});

const file = "./settings.json";
let settings = {};

if (fs.existsSync(file)) {
  settings = JSON.parse(fs.readFileSync(file, "utf8"));
}

function saveSettings() {
  fs.writeFileSync(file, JSON.stringify(settings, null, 2));
}

function loadSettings() {
  try {
    settings = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    console.log("Settings reload error:", error.message);
  }
}

function formatMemberMessage(template, member) {
  return String(template)
    .replace(/\{user\}/g, `<@${member.id}>`)
    .replace(/\{username\}/g, member.user.username)
    .replace(/\{server\}/g, member.guild.name)
    .replace(/\{memberCount\}/g, String(member.guild.memberCount));
}

async function sendModLog(guild, title, target, moderator, reason, extra = "") {
  const channelId = settings[guild.id]?.modlogs;
  if (!channelId) return;

  const channel = guild.channels.cache.get(channelId);
  if (!channel || !channel.isTextBased()) return;

  await channel.send({
    embeds: [{
      title,
      description: `**Member:** ${target}\n**Moderator:** ${moderator}\n**Reason:** ${reason}${extra ? `\n${extra}` : ""}`,
      timestamp: new Date().toISOString()
    }]
  }).catch(error => console.log("Mod log error:", error.message));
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
    .addIntegerOption(o => o.setName("minutes").setDescription("Duration in minutes").setMinValue(1).setMaxValue(40320).setRequired(true))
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
    .setName("unban")
    .setDescription("Remove a ban using user ID")
    .addStringOption(o => o.setName("userid").setDescription("Discord user ID").setRequired(true))
    .addStringOption(o => o.setName("reason").setDescription("Reason for unban")),

  new SlashCommandBuilder()
    .setName("help")
    .setDescription("Show Hr-God bot help menu"),

  new SlashCommandBuilder()
    .setName("avatar")
    .setDescription("View your or another member's avatar")
    .addUserOption(o =>
      o.setName("user")
        .setDescription("Select a member")
        .setRequired(false))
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
  unban: PermissionFlagsBits.BanMembers
};

async function registerCommands(guild) {
  const rest = new REST({ version: "10" }).setToken(process.env.DISCORD_TOKEN);

  await rest.put(
    Routes.applicationGuildCommands(client.user.id, guild.id),
    { body: commands.map(command => command.toJSON()) }
  );

  console.log(`Commands ready: ${guild.name}`);
}

client.once("ready", async () => {
  console.log(`Hr-God online as ${client.user.tag}`);

  for (const guild of client.guilds.cache.values()) {
    try {
      await registerCommands(guild);
    } catch (error) {
      console.log("Command registration error:", error.message);
    }
  }
});

client.on("guildCreate", async guild => {
  try {
    await registerCommands(guild);
  } catch (error) {
    console.log(error.message);
  }
});

client.on("interactionCreate", async interaction => {
  const helpPages = {
    main: {
      title: "𓆩・𝐇𝐑-𝐆𝐎𝐃 𝐇𝐄𝐋𝐏・𓆪",
      description: "Welcome to Hr-God! Select a category below to explore my commands.",
      fields: [
        { name: "🛡️ Moderation", value: "Ban, Kick, Mute, Unmute, Warn, Warnings, Clearwarns, Unban" },
        { name: "👋 Welcome & Leave", value: "Setwelcome, Setleave, Testwelcome, Testleave" },
        { name: "⚙️ Server Management", value: "Setmodlogs, Reactionrole, Announce" }
      ]
    },
    moderation: {
      title: "🛡️ Moderation Commands",
      description: "`/ban` — Ban a member\n`/kick` — Kick a member\n`/mute` — Timeout a member\n`/unmute` — Remove timeout\n`/warn` — Give a warning\n`/warnings` — View warnings\n`/clearwarns` — Clear warnings\n`/unban` — Remove a ban"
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

  if (!interaction.isChatInputCommand()) return;
  if (!interaction.guild) return;

  const command = interaction.commandName;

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

  if (!requiredPermission ||
      !interaction.memberPermissions?.has(requiredPermission)) {
    return interaction.reply({
      content: "❌ You don't have permission to use this command.",
      ephemeral: true
    });
  }

  const guildId = interaction.guildId;
  if (!settings[guildId]) settings[guildId] = {};

  try {
    if (command === "warn") {
      const user = interaction.options.getUser("user");
      const reason = interaction.options.getString("reason");
      if (user.id === interaction.user.id || user.id === client.user.id) {
        return interaction.reply({ content: "❌ You cannot warn yourself or the bot.", ephemeral: true });
      }
      if (!settings[guildId].warnings) settings[guildId].warnings = {};
      if (!settings[guildId].warnings[user.id]) settings[guildId].warnings[user.id] = [];
      const list = settings[guildId].warnings[user.id];
      list.push({ reason, moderator: interaction.user.tag, date: new Date().toISOString() });
      saveSettings();
      await sendModLog(interaction.guild, "Member Warned", user.tag + " (" + user.id + ")", interaction.user.tag, reason, "Total warnings: " + list.length);
      return interaction.reply({ content: "⚠️ Warning added for " + user.tag + ". Total warnings: " + list.length, ephemeral: true });
    }

    if (command === "warnings") {
      const user = interaction.options.getUser("user");
      const list = settings[guildId].warnings?.[user.id] || [];
      if (!list.length) return interaction.reply({ content: "✅ " + user.tag + " has no warnings.", ephemeral: true });
      const lines = list.slice(-10).map((w, i) => (list.length - Math.min(list.length, 10) + i + 1) + ". " + w.reason + " — " + w.moderator);
      return interaction.reply({ content: "⚠️ Warnings for " + user.tag + " (" + list.length + " total):\n" + lines.join("\n"), ephemeral: true });
    }

    if (command === "clearwarns") {
      const user = interaction.options.getUser("user");
      const list = settings[guildId].warnings?.[user.id] || [];
      if (!list.length) return interaction.reply({ content: "This member has no warnings to clear.", ephemeral: true });
      const count = list.length;
      delete settings[guildId].warnings[user.id];
      saveSettings();
      await sendModLog(interaction.guild, "Warnings Cleared", user.tag + " (" + user.id + ")", interaction.user.tag, "Warnings cleared", "Total cleared: " + count);
      return interaction.reply({ content: "✅ Cleared " + count + " warnings for " + user.tag + ".", ephemeral: true });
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

        if (!settings[guildId].reactionRoles) settings[guildId].reactionRoles = {};
        settings[guildId].reactionRoles[messageId + ":" + emoji] = {
          channelId: channel.id,
          roleId: role.id
        };
        saveSettings();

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

      await channel.send({
        content: everyone ? "@everyone" : undefined,
        embeds: [{
          title: title,
          description: content,
          color: 0x2B2D31,
          footer: { text: "HR GOD MARKET" },
          timestamp: new Date().toISOString()
        }],
        allowedMentions: { parse: everyone ? ["everyone"] : [] }
      });

      return interaction.reply({
        content: "✅ Announcement sent to " + channel + ".",
        ephemeral: true
      });
    }

    if (command === "setwelcome") {
      const channel = interaction.options.getChannel("channel");
      settings[guildId].welcome = channel.id;
      saveSettings();

      return interaction.reply({
        content: `✅ Welcome channel set to ${channel}`,
        ephemeral: true
      });
    }

    if (command === "setleave") {
      const channel = interaction.options.getChannel("channel");
      settings[guildId].leave = channel.id;
      saveSettings();

      return interaction.reply({
        content: `✅ Leave channel set to ${channel}`,
        ephemeral: true
      });
    }

    if (command === "setmodlogs") {
      const channel = interaction.options.getChannel("channel");
      settings[guildId].modlogs = channel.id;
      saveSettings();

      return interaction.reply({
        content: `✅ Moderation logs channel set to ${channel}`,
        ephemeral: true
      });
    }

    if (command === "testwelcome") {
      const channel = interaction.guild.channels.cache.get(settings[guildId].welcome);
      if (!channel) {
        return interaction.reply({ content: "Set welcome channel first!", ephemeral: true });
      }

      await channel.send(`👋 Welcome ${interaction.user} to **${interaction.guild.name}**! ❤️`);
      return interaction.reply({ content: "✅ Welcome test sent!", ephemeral: true });
    }

    if (command === "testleave") {
      const channel = interaction.guild.channels.cache.get(settings[guildId].leave);
      if (!channel) {
        return interaction.reply({ content: "Set leave channel first!", ephemeral: true });
      }

      await channel.send(`👋 **${interaction.user.tag}** has left the server.`);
      return interaction.reply({ content: "✅ Leave test sent!", ephemeral: true });
    }

    if (command === "ban" || command === "kick" || command === "mute" || command === "unmute") {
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

        await member.ban({ reason });
        await sendModLog(interaction.guild, "Member Banned", `${user.tag} (${user.id})`, interaction.user.tag, reason);
        return interaction.reply(`🔨 ${user.tag} has been banned. Reason: ${reason}`);
      }

      if (command === "kick") {
        if (!member.kickable) {
          return interaction.reply({ content: "❌ I cannot kick this member. Check my role position and permissions.", ephemeral: true });
        }

        await member.kick(reason);
        await sendModLog(interaction.guild, "Member Kicked", `${user.tag} (${user.id})`, interaction.user.tag, reason);
        return interaction.reply(`👢 ${user.tag} has been kicked. Reason: ${reason}`);
      }

      if (command === "mute") {
        const minutes = interaction.options.getInteger("minutes");
        await member.timeout(minutes * 60 * 1000, reason);
        await sendModLog(interaction.guild, "Member Muted", `${user.tag} (${user.id})`, interaction.user.tag, reason, `Duration: ${minutes} minutes`);
        return interaction.reply(`🔇 ${user.tag} timed out for ${minutes} minutes. Reason: ${reason}`);
      }

      if (command === "unmute") {
        await member.timeout(null, reason);
        await sendModLog(interaction.guild, "Member Unmuted", `${user.tag} (${user.id})`, interaction.user.tag, reason);
        return interaction.reply(`🔊 Timeout removed for ${user.tag}.`);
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

client.on("guildMemberAdd", async member => {
  loadSettings();

  const config = settings[member.guild.id] || {};
  const channel = member.guild.channels.cache.get(config.welcome);
  if (!channel || !channel.isTextBased()) return;

  const message = formatMemberMessage(
    config.welcomeMessage || "👋 Welcome {user} to **{server}**! ❤️",
    member
  );

  const bannerName = config.welcomeBanner
    ? path.basename(String(config.welcomeBanner))
    : "";
  const bannerPath = bannerName
    ? path.join(__dirname, "dashboard", "uploads", bannerName)
    : "";

  const payload = {
    content: message,
    allowedMentions: { users: [member.id], parse: [] }
  };

  if (bannerPath && fs.existsSync(bannerPath)) {
    payload.files = [bannerPath];
  }

  channel.send(payload)
    .catch(error => console.log("Welcome message error:", error.message));
});

client.on("guildMemberRemove", async member => {
  loadSettings();

  const config = settings[member.guild.id] || {};
  const channel = member.guild.channels.cache.get(config.leave);
  if (!channel || !channel.isTextBased()) return;

  const message = formatMemberMessage(
    config.leaveMessage || "👋 **{username}** has left **{server}**.",
    member
  );

  channel.send({
    content: message,
    allowedMentions: { parse: [] }
  }).catch(error => console.log("Leave message error:", error.message));
});

async function handleReactionRole(reaction, user, add) {
  try {
    if (user.bot) return;

    if (reaction.partial) await reaction.fetch();

    const guild = reaction.message.guild;
    if (!guild) return;

    const messageId = reaction.message.id;
    const emoji = reaction.emoji.toString();
    const config = settings[guild.id]?.reactionRoles?.[messageId + ":" + emoji];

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

const autoModUsers = new Map();

client.on("messageCreate", async message => {
  if (!message.guild || message.author.bot) return;

  loadSettings();

  const member = message.member;
  if (!member || member.permissions.has(PermissionFlagsBits.ManageMessages) ||
      member.permissions.has(PermissionFlagsBits.Administrator)) return;

  if (message.content === "!hello") {
    await message.reply("Hello bhai! ❤️");
    return;
  }

  if (message.content === "!ping") {
    await message.reply("Pong! 🏓");
    return;
  }

  const config = settings[message.guild.id] || {};
  if (config.automodEnabled === false) return;

  const spamLimit = Number.isInteger(Number(config.spamLimit))
    ? Math.min(20, Math.max(3, Number(config.spamLimit)))
    : 6;

  const now = Date.now();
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
    await message.delete();
    await sendModLog(
      message.guild,
      "AutoMod: Spam Detected",
      message.author.tag + " (" + userId + ")",
      "Hr God AutoMod",
      rapidSpam
        ? "Sent " + spamLimit + " or more messages within 5 seconds"
        : "Repeated the same message 3 times"
    );
    autoModUsers.delete(key);
  } catch (error) {
    console.log("AutoMod error:", error.message);
  }
});

client.login(process.env.DISCORD_TOKEN);

