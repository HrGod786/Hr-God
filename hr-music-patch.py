from pathlib import Path
from datetime import datetime
import shutil

p = Path("music.js")
s = p.read_text()

backup = Path("backups/music-setup") / f"music.js.pre-name-search-{datetime.now().strftime('%Y%m%d-%H%M%S')}.bak"
backup.parent.mkdir(parents=True, exist_ok=True)
shutil.copy2(p, backup)

# Add filesystem and library settings
anchor = 'const { spawn } = require("child_process");'
assert anchor in s, "Child process import not found"

s = s.replace(anchor, anchor + '''
const fs = require("fs");
const path = require("path");

const MUSIC_LIBRARY = path.join(__dirname, "music-library");
const AUDIO_EXTENSIONS = [".mp3"];
''', 1)

# Replace /play command definition
old_command = '''  new SlashCommandBuilder()
    .setName("play")
    .setDescription("Play an uploaded audio file")
    .addAttachmentOption(o =>
      o.setName("file").setDescription("Audio file").setRequired(true)),'''

new_command = '''  new SlashCommandBuilder()
    .setName("play")
    .setDescription("Play an MP3 from the music library or upload audio")
    .addStringOption(o =>
      o.setName("query").setDescription("Song name from the MP3 library")
        .setRequired(false).setMaxLength(100))
    .addAttachmentOption(o =>
      o.setName("file").setDescription("Upload an audio file")
        .setRequired(false)),'''

assert old_command in s, "Original play command not found"
s = s.replace(old_command, new_command, 1)

start = s.index('    if (command === "play") {')
marker = '''    if (!state) {
      await interaction.reply({ content: "Nothing is playing in this server.", ephemeral: true });'''
end = s.index(marker, start)

new_handler = '''    if (command === "play") {
      const attachment = interaction.options.getAttachment("file");
      const query = interaction.options.getString("query")?.trim();

      if (Boolean(attachment) === Boolean(query)) {
        await interaction.reply({
          content: "Give a song name in `query` or upload one audio file in `file`.",
          ephemeral: true
        });
        return true;
      }

      let trackName;
      let trackUrl;

      if (query) {
        if (!fs.existsSync(MUSIC_LIBRARY)) fs.mkdirSync(MUSIC_LIBRARY, { recursive: true });

        const normalize = value => value
          .toLowerCase()
          .replace(/\\\\.[^.]+$/, "")
          .replace(/[^a-z0-9]+/g, " ")
          .trim();

        const files = fs.readdirSync(MUSIC_LIBRARY)
          .filter(name => AUDIO_EXTENSIONS.includes(path.extname(name).toLowerCase()));

        const wanted = normalize(query);
        const exact = files.filter(name => normalize(name) === wanted);
        const matches = exact.length ? exact : files.filter(name => normalize(name).includes(wanted));

        if (matches.length === 0) {
          await interaction.reply({
            content: `I couldn't find **${query}** in my MP3 library. Add an MP3 file to the \`music-library\` folder first.`,
            ephemeral: true
          });
          return true;
        }

        if (matches.length > 1) {
          await interaction.reply({
            content: `I found multiple matches: ${matches.slice(0, 8).map(name => `**${name}**`).join(", ")}. Please enter a more specific song name.`,
            ephemeral: true
          });
          return true;
        }

        trackName = matches[0];
        trackUrl = path.join(MUSIC_LIBRARY, trackName);
      } else {
        const url = new URL(attachment.url);
        const allowedHosts = ["cdn.discordapp.com", "media.discordapp.net"];
        const ext = path.extname(attachment.name).toLowerCase();
        const allowedExt = [".mp3", ".m4a", ".ogg", ".opus", ".wav", ".flac", ".aac"];

        if (!allowedHosts.includes(url.hostname) ||
            url.protocol !== "https:" ||
            !allowedExt.includes(ext) ||
            attachment.size > 50 * 1024 * 1024) {
          await interaction.reply({
            content: "Upload a supported audio file (MP3, M4A, OGG, OPUS, WAV, FLAC or AAC), maximum 50 MB.",
            ephemeral: true
          });
          return true;
        }

        trackName = attachment.name;
        trackUrl = attachment.url;
      }

      const member = await interaction.guild.members.fetch(interaction.user.id);
      const voiceChannel = member.voice.channel;

      if (!voiceChannel) {
        await interaction.reply({ content: "Join a voice channel first.", ephemeral: true });
        return true;
      }

      const permissions = voiceChannel.permissionsFor(interaction.guild.members.me);
      if (!permissions?.has(["Connect", "Speak"])) {
        await interaction.reply({
          content: "I need Connect and Speak permissions in that voice channel.",
          ephemeral: true
        });
        return true;
      }

      if (state && state.connection.joinConfig.channelId !== voiceChannel.id) {
        await interaction.reply({
          content: "HR GOD is already playing in another voice channel in this server.",
          ephemeral: true
        });
        return true;
      }

      if (!state) {
        state = createState(interaction, voiceChannel);
        try {
          await entersState(state.connection, VoiceConnectionStatus.Ready, 20000);
        } catch {
          destroyState(guildId);
          await interaction.reply({
            content: "Could not connect to the voice channel. Check bot permissions.",
            ephemeral: true
          });
          return true;
        }
      }

      state.textChannel = interaction.channel;
      state.tracks.push({
        name: trackName,
        url: trackUrl,
        requesterId: interaction.user.id
      });

      await interaction.reply({
        content: `🎵 Added **${trackName}** to the music queue.`,
        ephemeral: true
      });

      if (!state.current) playNext(guildId);
      return true;
    }

'''

s = s[:start] + new_handler + s[end:]
p.write_text(s)
print("PATCH APPLIED")
print("Backup:", backup)
