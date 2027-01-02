from pathlib import Path

p = Path("music.js")
s = p.read_text()

old = '''      if (
        normalizedTitle !== wanted &&
        !normalizedTitle.startsWith(wanted + " ") &&
        !wanted.startsWith(normalizedTitle + " ")
      ) continue;'''
new = '''      // Exact title only: never queue a loosely related result.
      if (normalizedTitle !== wanted) continue;'''

if old not in s:
    raise SystemExit("STOP: Search matching block not found.")

s = s.replace(old, new, 1)

old_args = '''      "-re",
      "-i", track.url,'''
new_args = '''      "-reconnect", "1",
      "-reconnect_streamed", "1",
      "-reconnect_delay_max", "5",
      "-re",
      "-i", track.url,'''

if old_args not in s:
    raise SystemExit("STOP: FFmpeg input block not found.")

s = s.replace(old_args, new_args, 1)

old_close = '''    proc.on("error", error => {
      console.error("[MUSIC FFMPEG]", error.message);
      if (queues.get(guildId) === state) state.player.stop(true);
    });

    proc.stderr.on("data", data => {'''

new_close = '''    proc.on("error", error => {
      console.error("[MUSIC FFMPEG]", error.message);
      if (queues.get(guildId) === state) state.player.stop(true);
    });

    proc.on("close", code => {
      if (code !== 0 && queues.get(guildId) === state &&
          state.process === proc && state.current) {
        console.error("[MUSIC FFMPEG] exited with code", code);
        state.player.stop(true);
      }
    });

    proc.stderr.on("data", data => {'''

if old_close not in s:
    raise SystemExit("STOP: FFmpeg event block not found.")

s = s.replace(old_close, new_close, 1)
p.write_text(s)
print("Music patch applied.")
