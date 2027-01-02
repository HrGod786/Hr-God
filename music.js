const {
  SlashCommandBuilder, EmbedBuilder, ActionRowBuilder,
  ButtonBuilder, ButtonStyle, ComponentType
} = require("discord.js");

const { Shoukaku, Connectors } = require("shoukaku");

const queues = new Map();
let shoukaku = null;

const commands = [
  new SlashCommandBuilder().setName("play").setDescription("Search and play music")
    .addStringOption(o => o.setName("query").setDescription("Song name").setRequired(true).setMaxLength(100)),
  new SlashCommandBuilder().setName("pause").setDescription("Pause music"),
  new SlashCommandBuilder().setName("resume").setDescription("Resume music"),
  new SlashCommandBuilder().setName("skip").setDescription("Skip current track"),
  new SlashCommandBuilder().setName("stop").setDescription("Stop music and leave"),
  new SlashCommandBuilder().setName("queue").setDescription("View music queue"),
  new SlashCommandBuilder().setName("volume").setDescription("Set music volume")
    .addIntegerOption(o => o.setName("amount").setDescription("Volume 1-100").setMinValue(1).setMaxValue(100).setRequired(true)),
  new SlashCommandBuilder().setName("loop").setDescription("Set loop mode")
    .addStringOption(o => o.setName("mode").setDescription("Loop mode").setRequired(true)
      .addChoices({name:"Off",value:"off"},{name:"Song",value:"song"},{name:"Queue",value:"queue"})),
  new SlashCommandBuilder().setName("nowplaying").setDescription("Show currently playing music")
];

function init(client) {
  if (shoukaku) return;

  const url = (process.env.LAVALINK_URL || "127.0.0.1:2333")
    .replace(/^https?:\/\//, "").replace(/\/$/, "");

  shoukaku = new Shoukaku(
    new Connectors.DiscordJS(client),
    [{
      name: "main",
      url,
      auth: process.env.LAVALINK_PASSWORD,
      secure: process.env.LAVALINK_URL?.startsWith("https://") || false
    }]
  );

  shoukaku.on("debug", (name, message) => console.log(`[SHOUKAKU DEBUG] ${name}: ${message}`));
  shoukaku.on("ready", (name) => console.log(`[MUSIC] Lavalink node ready: ${name}`));
  shoukaku.on("error", (name, error) => console.error(`[MUSIC] Lavalink ${name}:`, error));
  shoukaku.on("close", (name, code, reason) => console.log(`[MUSIC] Lavalink closed: ${name} ${code} ${reason || ""}`));
  console.log("[MUSIC] Shoukaku initialized");
}

async function searchTrack(query) {
  const node = shoukaku?.nodes?.get("main");

  if (!node || node.state !== 1) {
    throw new Error(`Lavalink main node unavailable. State: ${node?.state ?? "missing"}`);
  }

  const result = await node.rest.resolve("ytsearch:" + query);

  if (!result || result.loadType === "empty" || result.loadType === "error") {
    return null;
  }

  const tracks = Array.isArray(result.data)
    ? result.data
    : result.data ? [result.data] : [];

  return tracks.find(track => track?.encoded && track?.info?.title) || null;
}

function getEmbed(state) {
  const track = state.current;
  const embed = new EmbedBuilder().setColor(0x5865F2)
    .setAuthor({name:"HR GOD • MUSIC PLAYER"}).setTimestamp();

  if (!track) return embed.setTitle("Nothing Playing").setDescription("Use `/play` to search music.");

  return embed.setTitle("🎵 Now Playing")
    .setDescription(`**[${track.info.title}](${track.info.uri || "https://soundcloud.com"})**\n${track.info.author || "Unknown artist"}`)
    .addFields(
      {name:"Requested By",value:`<@${track.requesterId}>`,inline:true},
      {name:"Volume",value:`${state.volume}%`,inline:true},
      {name:"Loop",value:state.loop,inline:true},
      {name:"Up Next",value:`${state.tracks.length} track(s)`,inline:true},
      {name:"Source",value:track.sourceName || track.info.sourceName || "Online",inline:true}
    ).setFooter({text:"HR GOD MUSIC • Lavalink"});
}

function getControls(state) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId("hrmusic_pause")
      .setLabel(state.player.paused ? "Resume" : "Pause")
      .setEmoji(state.player.paused ? "▶️" : "⏸️").setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId("hrmusic_skip").setLabel("Skip")
      .setEmoji("⏭️").setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId("hrmusic_stop").setLabel("Stop")
      .setEmoji("⏹️").setStyle(ButtonStyle.Danger)
  );
}

async function playNext(guildId) {
  const state = queues.get(guildId);
  if (!state || state.closed || state.playingNext) return;

  if (!state.tracks.length) {
    state.current = null;
    return;
  }

  state.playingNext = true;
  try {
    const track = state.tracks.shift();
    state.current = track;
    await state.player.setGlobalVolume(state.volume * 10);
    await state.player.playTrack({track:{encoded:track.encoded}});
    const message = await state.textChannel.send({
      embeds:[getEmbed(state)],
      components:[getControls(state)]
    }).catch(() => null);
    if (message) attachControls(message, guildId);
  } catch (error) {
    console.error("[MUSIC PLAY]", error);
    state.current = null;
    setImmediate(() => playNext(guildId));
  } finally {
    state.playingNext = false;
  }
}

function createState(interaction, voiceChannel) {
  const guildId = interaction.guildId;
  const state = {
    player: null,
    channelId: voiceChannel.id,
    tracks: [],
    current: null,
    volume: 70,
    loop: "off",
    closed: false,
    playingNext: false,
    textChannel: interaction.channel
  };

  queues.set(guildId, state);
  return (async () => {
    state.player = await shoukaku.joinVoiceChannel({
      guildId,
      shardId: interaction.guild.shardId,
      channelId: voiceChannel.id,
      deaf: false
    });

    state.player.on("end", event => {
      if (state.closed) return;
      const finished = state.current;
      const reason = event?.reason;

      if (finished && reason === "finished") {
        if (state.loop === "song") state.tracks.unshift(finished);
        else if (state.loop === "queue") state.tracks.push(finished);
      }

      state.current = null;
      playNext(guildId);
    });

    state.player.on("exception", event => console.error("[MUSIC TRACK]", event));
    state.player.on("stuck", event => console.error("[MUSIC STUCK]", event));
    state.player.on("closed", event => {
      if (!state.closed) {
        state.closed = true;
        state.tracks = [];
        queues.delete(guildId);
      }
      console.log("[MUSIC VOICE CLOSED]", event);
    });

    return state;
  })();
}

function destroyState(guildId) {
  const state = queues.get(guildId);
  if (!state) return;
  state.closed = true;
  state.tracks = [];
  queues.delete(guildId);
  if (shoukaku) shoukaku.leaveVoiceChannel(guildId).catch(() => {});
}

function skipTrack(state) {
  if (!state?.current) return false;
  state.player.stopTrack().catch(error => console.error("[MUSIC SKIP]", error));
  return true;
}

function attachControls(message, guildId) {
  const collector = message.createMessageComponentCollector({
    componentType: ComponentType.Button,
    time: 300000
  });

  collector.on("collect", async button => {
    const state = queues.get(guildId);
    if (!state || state.closed || !state.player) {
      return button.reply({content:"Music player is no longer active.",ephemeral:true}).catch(()=>{});
    }

    const member = await button.guild.members.fetch(button.user.id).catch(() => null);
    if (!member?.voice?.channelId || member.voice.channelId !== state.channelId) {
      return button.reply({content:"Join the bot's voice channel to use these controls.",ephemeral:true}).catch(()=>{});
    }

    await button.deferUpdate().catch(()=>{});

    if (button.customId === "hrmusic_pause") {
      await state.player.setPaused(!state.player.paused).catch(()=>{});
    } else if (button.customId === "hrmusic_skip") {
      skipTrack(state);
    } else if (button.customId === "hrmusic_stop") {
      destroyState(guildId);
      collector.stop();
      await message.edit({components:[]}).catch(()=>{});
      return;
    }

    const updated = queues.get(guildId);
    if (updated && !updated.closed) {
      await message.edit({embeds:[getEmbed(updated)],components:[getControls(updated)]}).catch(()=>{});
    }
  });

  collector.on("end", () => message.edit({components:[]}).catch(()=>{}));
}

async function handleInteraction(interaction) {
  if (!interaction.isChatInputCommand()) return false;
  const command = interaction.commandName;
  if (!commands.some(item => item.name === command)) return false;

  try {
    const guildId = interaction.guildId;
    let state = queues.get(guildId);

    if (command === "play") {
      const query = interaction.options.getString("query", true).trim();
      const member = await interaction.guild.members.fetch(interaction.user.id);
      const voiceChannel = member.voice.channel;

      if (!voiceChannel) {
        await interaction.reply({content:"Join a voice channel first.",ephemeral:true});
        return true;
      }

      const permissions = voiceChannel.permissionsFor(interaction.guild.members.me);
      if (!permissions?.has(["Connect","Speak"])) {
        await interaction.reply({content:"I need Connect and Speak permissions.",ephemeral:true});
        return true;
      }

      if (state && state.channelId !== voiceChannel.id) {
        await interaction.reply({content:"HR GOD is already playing in another voice channel.",ephemeral:true});
        return true;
      }

      await interaction.deferReply({ephemeral:true});
      const track = await searchTrack(query);

      if (!track) {
        await interaction.editReply("No playable result found from SoundCloud, Bandcamp or YouTube. Try another search.");
        return true;
      }

      if (!state) {
        try {
          state = await createState(interaction, voiceChannel);
        } catch (error) {
          console.error("[MUSIC JOIN]", error);
          destroyState(guildId);
          await interaction.editReply("Could not connect to voice. Check Lavalink and bot voice permissions.");
          return true;
        }
      }

      state.textChannel = interaction.channel;
      state.tracks.push({
        encoded:track.encoded,
        info:track.info,
        sourceName:track.info.sourceName || "SoundCloud / Bandcamp",
        requesterId:interaction.user.id
      });

      await interaction.editReply(`🎵 Added **${track.info.title}** to the music queue.`);
      if (!state.current) playNext(guildId);
      return true;
    }

    if (!state) {
      await interaction.reply({content:"Nothing is playing in this server.",ephemeral:true});
      return true;
    }

    if (command === "pause") {
      if (!state.current) await interaction.reply({content:"Nothing is playing.",ephemeral:true});
      else {
        await state.player.setPaused(true);
        await interaction.reply("⏸️ Music paused.");
      }
    } else if (command === "resume") {
      await state.player.setPaused(false);
      await interaction.reply("▶️ Music resumed.");
    } else if (command === "skip") {
      if (!skipTrack(state)) await interaction.reply({content:"Nothing is playing.",ephemeral:true});
      else await interaction.reply("⏭️ Skipped current track.");
    } else if (command === "stop") {
      destroyState(guildId);
      await interaction.reply("⏹️ Music stopped. HR GOD left the voice channel.");
    } else if (command === "queue") {
      const lines = state.tracks.slice(0,10).map((t,i)=>`**${i+1}.** ${t.info.title}`);
      const embed = new EmbedBuilder().setColor(0x5865F2)
        .setTitle("🎶 HR GOD • Music Queue")
        .setDescription((state.current ? `**Playing:** ${state.current.info.title}\n\n` : "") +
          (lines.length ? lines.join("\n") : "No upcoming tracks."))
        .setFooter({text:`${state.tracks.length} track(s) waiting`});
      await interaction.reply({embeds:[embed],ephemeral:true});
    } else if (command === "volume") {
      const amount = interaction.options.getInteger("amount",true);
      state.volume = amount;
      await state.player.setGlobalVolume(amount * 10);
      await interaction.reply(`🔊 Volume set to **${amount}%**.`);
    } else if (command === "loop") {
      state.loop = interaction.options.getString("mode",true);
      await interaction.reply(`🔁 Loop mode: **${state.loop}**.`);
    } else if (command === "nowplaying") {
      await interaction.reply({
        embeds:[getEmbed(state)],
        components:state.current ? [getControls(state)] : [],
        ephemeral:true
      });
    }
  } catch (error) {
    console.error("[HR GOD MUSIC]",error);
    const response = {content:"Music command failed. Check Lavalink logs and voice permissions.",ephemeral:true};
    if (interaction.deferred || interaction.replied) await interaction.followUp(response).catch(()=>{});
    else await interaction.reply(response).catch(()=>{});
  }
  return true;
}

module.exports = { commands, handleInteraction, init };
