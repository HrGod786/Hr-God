from pathlib import Path

p = Path("music.js")
s = p.read_text()

if "async function searchArchiveAudio(query)" in s:
    print("Online search already exists. Stopping safely.")
    raise SystemExit(0)

marker = "async function handleInteraction(interaction) {"

helper = r'''
// Search Internet Archive for audio with verified CC / public-domain metadata.
async function searchArchiveAudio(query) {
  try {
    const clean = query.replace(/["\\]/g, " ").trim();
    const params = new URLSearchParams({
      q: `mediatype:audio AND "${clean}"`,
      fl: "identifier,title,creator,licenseurl",
      rows: "12",
      output: "json"
    });

    const response = await fetch(
      `https://archive.org/advancedsearch.php?${params}`,
      { signal: AbortSignal.timeout(15000) }
    );

    if (!response.ok) return null;

    const data = await response.json();

    for (const doc of data.response?.docs || []) {
      if (!doc.identifier) continue;

      const metaResponse = await fetch(
        `https://archive.org/metadata/${encodeURIComponent(doc.identifier)}`,
        { signal: AbortSignal.timeout(15000) }
      );

      if (!metaResponse.ok) continue;

      const meta = await metaResponse.json();
      const license = String(
        meta.metadata?.licenseurl || doc.licenseurl || ""
      );

      let parsed;
      try {
        parsed = new URL(license);
      } catch {
        continue;
      }

      const lp = parsed.pathname.toLowerCase();

      const allowed =
        parsed.hostname === "creativecommons.org" &&
        (
          lp.includes("/publicdomain/zero/") ||
          lp.includes("/publicdomain/mark/") ||
          /^\/licenses\/by\/[^/]+\/?$/.test(lp) ||
          /^\/licenses\/by-sa\/[^/]+\/?$/.test(lp)
        );

      if (!allowed) continue;

      const files = (meta.files || []).filter(f =>
        f.name &&
        /\.mp3$/i.test(f.name) &&
        f.source !== "metadata"
      );

      if (!files.length) continue;

      const file = files.sort(
        (a, b) => Number(b.size || 0) - Number(a.size || 0)
      )[0];

      return {
        name: String(meta.metadata?.title || doc.title || query)
          .slice(0, 180),
        url: `https://archive.org/download/${encodeURIComponent(doc.identifier)}/${encodeURIComponent(file.name)}`,
        license,
        sourceUrl: `https://archive.org/details/${encodeURIComponent(doc.identifier)}`
      };
    }
  } catch (error) {
    console.error("[MUSIC SEARCH]", error.message);
  }

  return null;
}

'''

if marker not in s:
    raise SystemExit("Handler not found. No changes made.")

s = s.replace(marker, helper + marker, 1)

s = s.replace(
    '.setDescription("Play an MP3 from the music library or upload audio")',
    '.setDescription("Play local audio, uploads or licensed online audio")',
    1
)

s = s.replace(
    '.setDescription("Song name from the MP3 library")',
    '.setDescription("Song name to search or find in your library")',
    1
)

old = '''      let trackName;
      let trackUrl;

      if (query) {'''

new = '''      let trackName;
      let trackUrl;
      let trackLicense = null;
      let sourceUrl = null;
      let searchDeferred = false;

      if (query) {'''

if old not in s:
    raise SystemExit("Track variable block not found.")

s = s.replace(old, new, 1)

start = s.index("        if (matches.length === 0) {")
end = s.index("      } else {", start)

old_block = s[start:end]

new_block = '''        if (matches.length === 0) {
          await interaction.deferReply({ ephemeral: true });
          searchDeferred = true;

          const onlineTrack = await searchArchiveAudio(query);

          if (!onlineTrack) {
            await interaction.editReply(
              `No verified public-domain or Creative Commons MP3 was found for **${query}**. Try another search or upload your own audio.`
            );
            return true;
          }

          trackName = onlineTrack.name;
          trackUrl = onlineTrack.url;
          trackLicense = onlineTrack.license;
          sourceUrl = onlineTrack.sourceUrl;
        } else if (matches.length > 1) {
          await interaction.reply({
            content: `Multiple local matches: ${matches.slice(0, 8).map(name => `**${name}**`).join(", ")}`,
            ephemeral: true
          });
          return true;
        } else {
          trackName = matches[0];
          trackUrl = path.join(MUSIC_LIBRARY, trackName);
        }

'''

s = s[:start] + new_block + s[end:]

old_track = '''      state.tracks.push({
        name: trackName,
        url: trackUrl,
        requesterId: interaction.user.id
      });

      await interaction.reply({
        content: `🎵 Added **${trackName}** to the music queue.`,
        ephemeral: true
      });'''

new_track = '''      state.tracks.push({
        name: trackName,
        url: trackUrl,
        requesterId: interaction.user.id,
        license: trackLicense,
        sourceUrl
      });

      const queueMessage = {
        content: `🎵 Added **${trackName}** to the music queue.`,
        ephemeral: true
      };

      if (searchDeferred) {
        await interaction.editReply(queueMessage);
      } else {
        await interaction.reply(queueMessage);
      }'''

if old_track not in s:
    raise SystemExit("Queue insertion block not found.")

s = s.replace(old_track, new_track, 1)

old_embed = '''      { name: "Up Next", value: `${state.tracks.length} track(s)`, inline: true }
    )'''

new_embed = '''      { name: "Up Next", value: `${state.tracks.length} track(s)`, inline: true },
      { name: "License", value: track.license || "Uploaded / Local Audio", inline: true }
    )'''

if old_embed not in s:
    raise SystemExit("Now Playing embed block not found.")

s = s.replace(old_embed, new_embed, 1)

p.write_text(s)
print("SUCCESS: Online licensed audio search patch applied.")
