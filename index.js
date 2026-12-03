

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
    GatewayIntentBits.GuildInvites,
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

const inviteCache = new Map();
const levelingCooldowns = new Map();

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
    console.log(`Invite cache ready: ${guild.name}`);
  } catch (error) {
    console.log(`Invite cache error (${guild.name}):`, error.message);
  }
}

async function detectUsedInvite(guild) {
  try {
    const previous = inviteCache.get(guild.id) || new Map();
    const currentInvites = await guild.invites.fetch();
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
    console.log(`Invite detection error (${guild.name}):`, error.message);
    return null;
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
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageChannels),

  new SlashCommandBuilder()
    .setName("unlock")
    .setDescription("Unlock a text channel")
    .addChannelOption(o => o.setName("channel").setDescription("Channel to unlock").addChannelTypes(ChannelType.GuildText).setRequired(false))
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
    .setDescription("Get the HR GOD BOT invite link"),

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
  role: PermissionFlagsBits.ManageRoles,
  removerole: PermissionFlagsBits.ManageRoles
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
    await refreshGuildInvites(guild);
  }
});

client.on("guildCreate", async guild => {
  try {
    await registerCommands(guild);
  } catch (error) {
    console.log(error.message);
  }
  await refreshGuildInvites(guild);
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

      const reviewConfig = settings[targetGuildId]?.suggestions || {};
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
          .setFooter({ text: "HR GOD BOT • Approved Suggestion" })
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

  if (!interaction.isChatInputCommand()) return;
  if (!interaction.guild) return;

  loadSettings();
const command = interaction.commandName;
const moderationCommandNames = ["warn", "warnings", "clearwarns", "mute", "unmute", "kick", "ban", "unban"];

if (
  moderationCommandNames.includes(command) &&
  settings[interaction.guildId]?.moderationCommands?.[command] === false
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

  const guildId = interaction.guildId;
  if (!settings[guildId]) settings[guildId] = {};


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
        .setFooter({ text: "HR GOD BOT • Suggestion" })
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
          .setLabel("Add HR GOD BOT")
          .setStyle(ButtonStyle.Link)
          .setURL(url)
      );
      return interaction.reply({
        content: "🤖 **Invite HR GOD BOT**\nClick the button below to add the bot to your server.",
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
        .setFooter({ text: "HR GOD BOT • Server Info" });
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
    if (!channel || !channel.permissionOverwrites) {
      return interaction.reply({ content: "❌ Invalid channel.", ephemeral: true });
    }

    const locked = command === "lock";
    await channel.permissionOverwrites.edit(interaction.guild.roles.everyone, {
      SendMessages: locked ? false : null
    });

    return interaction.reply({
      content: `${locked ? "🔒" : "🔓"} ${channel} has been ${locked ? "locked" : "unlocked"}.`
    });
  }

  if (command === "slowmode") {
    const seconds = interaction.options.getInteger("seconds");
    const channel = interaction.options.getChannel("channel") || interaction.channel;

    if (!channel || typeof channel.setRateLimitPerUser !== "function") {
      return interaction.reply({ content: "❌ Invalid text channel.", ephemeral: true });
    }

    await channel.setRateLimitPerUser(seconds);
    return interaction.reply({
      content: `⏱️ Slowmode in ${channel} set to ${seconds} seconds.`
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
      .setFooter({ text: "HR GOD BOT • User Info" });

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

  // Automatically assign this server's configured autoroles.
  const autoroles = config.autoroles;
  if (autoroles?.enabled === true && Array.isArray(autoroles.roleIds)) {
    try {
      const botMember = member.guild.members.me;
      if (botMember) {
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
      }
    } catch (error) {
      console.error("Autoroles assignment error:", error.message);
    }
  }
  const trackerEnabled = config.inviteTrackerEnabled === true;
  const trackTotal = config.trackTotalInvites !== false;
  const trackActive = config.trackActiveInvites !== false;
  const showInviter = config.showInviterName !== false;

  let inviterId = null;
  let inviteDetails = "";

  // Always refresh invite usage cache, even while tracking is disabled.
  const usedInvite = await detectUsedInvite(member.guild);

  if (trackerEnabled && usedInvite?.inviter?.id) {
    inviterId = usedInvite.inviter.id;
    const tracker = getInviteTracker(member.guild.id);

    if (trackTotal) {
      tracker.totalByInviter[inviterId] =
        (Number(tracker.totalByInviter[inviterId]) || 0) + 1;
    }

    if (trackActive) {
      tracker.activeByInviter[inviterId] =
        (Number(tracker.activeByInviter[inviterId]) || 0) + 1;
      tracker.joinedByMember[member.id] = inviterId;
    }

    saveSettings();

    const details = [];
    if (showInviter) details.push(`📨 **Invited By:** <@${inviterId}>`);
    if (trackTotal) {
      details.push(`🎟️ **Total Invites:** ${tracker.totalByInviter[inviterId] || 0}`);
    }
    if (trackActive) {
      details.push(`👥 **Active Invites:** ${tracker.activeByInviter[inviterId] || 0}`);
    }

    if (details.length) inviteDetails = "\n\n" + details.join("\n");
  }

  const channel = member.guild.channels.cache.get(config.welcome);
  if (!channel || !channel.isTextBased()) return;

  const message = formatMemberMessage(
    config.welcomeMessage || "👋 Welcome {user} to **{server}**! ❤️",
    member
  ) + inviteDetails;

  const bannerName = config.welcomeBanner
    ? path.basename(String(config.welcomeBanner))
    : "";
  const bannerPath = bannerName
    ? path.join(__dirname, "dashboard", "uploads", bannerName)
    : "";

  const payload = {
    content: message,
    allowedMentions: {
      users: [member.id, showInviter && trackerEnabled ? inviterId : null].filter(Boolean),
      parse: []
    }
  };

  if (bannerPath && fs.existsSync(bannerPath)) {
    const accentColor = /^#[0-9a-fA-F]{6}$/.test(config.bannerColor || "")
      ? parseInt(config.bannerColor.slice(1), 16)
      : 0x171722;

    payload.files = [{ attachment: bannerPath, name: bannerName }];
    payload.embeds = [
      new EmbedBuilder()
        .setColor(accentColor)
        .setImage(`attachment://${bannerName}`)
    ];
  }

  channel.send(payload)
    .catch(error => console.log("Welcome message error:", error.message));
});

client.on("guildMemberRemove", async member => {
  loadSettings();

  const tracker = settings[member.guild.id]?.inviteTracker;
  const inviterId = tracker?.joinedByMember?.[member.id];

  // Decrement previously tracked active invites even if tracking is now OFF.
  if (inviterId) {
    tracker.activeByInviter[inviterId] = Math.max(
      0,
      (Number(tracker.activeByInviter[inviterId]) || 0) - 1
    );

    delete tracker.joinedByMember[member.id];
    saveSettings();
  }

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

  if (message.content.trim().toLowerCase().startsWith("!clear")) {
    const match = message.content.trim().match(/^!clear\\s+(\\d+)$/i);

    if (!match) {
      await message.reply("Usage: `!clear 10` (1-99 messages)");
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
  const customCommands = settings[message.guild.id]?.customCommands;
  if (Array.isArray(customCommands)) {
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

  // Economy commands: balance, daily, work, deposit and withdraw
  const economyConfig = settings[message.guild.id]?.economy || {};
  if (economyConfig.enabled !== false) {
    const economyCommand = message.content.trim().match(/^!(balance|daily|work|deposit|withdraw)(?:\s+(\d+))?$/i);

    if (economyCommand) {
      const action = economyCommand[1].toLowerCase();
      const amount = Number(economyCommand[2] || 0);
      settings[message.guild.id] ||= {};
      const economyData = settings[message.guild.id].economyData ||= {};
      const account = economyData[message.author.id] ||= {
        wallet: Number(economyConfig.startingBalance ?? 1000),
        bank: 0,
        dailyAt: 0,
        workAt: 0
      };

      account.wallet = Math.max(0, Number(account.wallet) || 0);
      account.bank = Math.max(0, Number(account.bank) || 0);
      const currency = String(economyConfig.currency || "Coins");

      if (action === "balance") {
        await message.reply(
          `💰 **Your Balance**\nWallet: **${account.wallet.toLocaleString()} ${currency}**` +
          (economyConfig.bankEnabled !== false
            ? `\nBank: **${account.bank.toLocaleString()} ${currency}**`
            : "")
        );
        return;
      }

      if (action === "daily") {
        const remaining = 86400000 - (Date.now() - Number(account.dailyAt || 0));
        if (remaining > 0) {
          const hours = Math.floor(remaining / 3600000);
          const minutes = Math.ceil((remaining % 3600000) / 60000);
          await message.reply(`⏳ Daily reward available in ${hours}h ${minutes}m.`);
          return;
        }
        const reward = Math.max(0, Number(economyConfig.dailyReward) || 0);
        account.wallet += reward;
        account.dailyAt = Date.now();
        saveSettings();
        await message.reply(`🎁 Daily reward claimed: **${reward.toLocaleString()} ${currency}**`);
        return;
      }

      if (action === "work") {
        const cooldown = Math.max(5, Number(economyConfig.workCooldown) || 60) * 1000;
        const remaining = cooldown - (Date.now() - Number(account.workAt || 0));
        if (remaining > 0) {
          await message.reply(`⏳ You can work again in ${Math.ceil(remaining / 1000)} seconds.`);
          return;
        }
        const min = Math.max(0, Number(economyConfig.workMin) || 0);
        const max = Math.max(min, Number(economyConfig.workMax) || min);
        const reward = Math.floor(Math.random() * (max - min + 1)) + min;
        account.wallet += reward;
        account.workAt = Date.now();
        saveSettings();
        await message.reply(`💼 Work completed! You earned **${reward.toLocaleString()} ${currency}**`);
        return;
      }

      if (economyConfig.bankEnabled === false) {
        await message.reply("🏦 Bank is disabled in this server.");
        return;
      }

      if (!Number.isSafeInteger(amount) || amount < 1) {
        await message.reply(`Usage: \`!${action} <amount>\``);
        return;
      }

      if (action === "deposit") {
        if (amount > account.wallet) {
          await message.reply("❌ You don't have enough coins in your wallet.");
          return;
        }
        account.wallet -= amount;
        account.bank += amount;
      } else {
        if (amount > account.bank) {
          await message.reply("❌ You don't have enough coins in your bank.");
          return;
        }
        account.bank -= amount;
        account.wallet += amount;
      }

      saveSettings();
      await message.reply(`✅ ${action === "deposit" ? "Deposited" : "Withdrew"} **${amount.toLocaleString()} ${currency}**.`);
      return;
    }
  }

  // Per-server XP and level system
  const levelingConfig = settings[message.guild.id]?.leveling || {};
  if (levelingConfig.enabled !== false) {
    const now = Date.now();
    const cooldownKey = message.guild.id + ":" + message.author.id;
    const cooldownMs = Math.max(5, Number(levelingConfig.cooldown) || 60) * 1000;
    const lastXp = levelingCooldowns.get(cooldownKey) || 0;

    if (now - lastXp >= cooldownMs) {
      const minXp = Math.max(1, Number(levelingConfig.xpMin) || 15);
      const maxXp = Math.max(minXp, Number(levelingConfig.xpMax) || 25);
      const earnedXp = Math.floor(Math.random() * (maxXp - minXp + 1)) + minXp;

      settings[message.guild.id] ||= {};
      const levelData = settings[message.guild.id].levelingData ||= {};
      const userData = levelData[message.author.id] ||= { xp: 0, level: 0 };
      const oldLevel = Math.floor(Math.sqrt(Math.max(0, userData.xp) / 100));

      userData.xp = Math.max(0, Number(userData.xp) || 0) + earnedXp;
      const newLevel = Math.floor(Math.sqrt(userData.xp / 100));
      userData.level = newLevel;

      levelingCooldowns.set(cooldownKey, now);
      saveSettings();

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

        const levelMessage = String(
          levelingConfig.message ||
          "Congratulations {user}! You reached level {level}."
        )
          .replace(/\\{user\\}/g, `<@${message.author.id}>`)
          .replace(/\\{level\\}/g, String(newLevel))
          .replace(/\\{xp\\}/g, String(userData.xp));

        const targetChannel =
          message.guild.channels.cache.get(levelingConfig.channelId) ||
          message.channel;

        await targetChannel.send({
          content: levelMessage.slice(0, 2000),
          allowedMentions: { users: [message.author.id], parse: [] }
        }).catch(error => console.error("Level-up message error:", error.message));
      }
    }
  }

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

