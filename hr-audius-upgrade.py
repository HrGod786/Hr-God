from pathlib import Path

p = Path("music.js")
s = p.read_text()

if "async function searchAudiusAudio(query)" in s:
    raise SystemExit("Audius search already exists. No changes made.")

marker = "// Search Internet Archive for audio with verified CC / public-domain metadata."

if marker not in s:
    raise SystemExit("Search insertion point not found. No changes made.")

helper = r'''
// Search and stream tracks through Audius' public developer API.
async function searchAudiusAudio(query) {
  try {
    const words = String(query || "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .trim()
      .split(/\s+/)
      .filter(Boolean);

    if (!words.length) return null;

    const params = new URLSearchParams({
      query: String(query).trim(),
      limit: "15"
    });

    const response = await fetch(
      `https://discoveryprovider.audius.co/v1/tracks/search?${params}`,
      { signal: AbortSignal.timeout(15000) }
    );

    if (!response.ok) return null;

    const data = await response.json();
    const tracks = Array.isArray(data.data) ? data.data : [];

    const matches = tracks
      .filter(track => track.id && track.title && track.user?.name)
      .map(track => {
        const title = String(track.title);
        const artist = String(track.user.name);
        const searchable = `${title} ${artist}`
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, " ");

        const matched = words.every(word => searchable.includes(word));
        return { track, title, artist, matched };
      })
      .filter(item => item.matched);

    if (!matches.length) return null;

    const selected = matches[0];
    const track = selected.track;

    return {
      name: `${selected.title} — ${selected.artist}`.slice(0, 180),
      url: `https://discoveryprovider.audius.co/v1/tracks/${encodeURIComponent(track.id)}/stream?app_name=HR_GOD`,
      license: "Audius platform stream",
      sourceUrl: `https://audius.co${track.permalink || ""}`
    };
  } catch (error) {
    console.error("[AUDIUS SEARCH]", error.message);
    return null;
  }
}

'''

s = s.replace(marker, helper + marker, 1)

old = "const onlineTrack = await searchArchiveAudio(query);"
new = """const onlineTrack =
            await searchAudiusAudio(query) ||
            await searchArchiveAudio(query);"""

if old not in s:
    raise SystemExit("Online search call not found. No changes made.")

s = s.replace(old, new, 1)

s = s.replace(
    '{ name: "License", value: track.license || "Uploaded / Local Audio", inline: true }',
    '{ name: "Source", value: track.license || "Uploaded / Local Audio", inline: true }',
    1
)

s = s.replace(
    'No verified public-domain or Creative Commons MP3 was found for **${query}**. Try another search or upload your own audio.',
    'No matching playable track was found in the available music catalogs for **${query}**. Try another search or upload your own audio.',
    1
)

p.write_text(s)
print("Audius music search added successfully.")
