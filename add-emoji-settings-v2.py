from pathlib import Path
from datetime import datetime
import re, shutil, sys

files = {
    "dashboard/index.html": [
        (r'(?=<div class="section">\s*<h2>🎟️ Invite Tracker</h2>)',
         '''<div class="section">
    <h2>😀 Welcome & Leave Emoji Settings</h2>
    <label><b>Welcome Emoji</b></label>
    <input id="welcomeEmoji" maxlength="100" value="${escapeHTML(data.welcomeEmoji || '👋')}" placeholder="👋 or <:name:id>">
    <label><b>Leave Emoji</b></label>
    <input id="leaveEmoji" maxlength="100" value="${escapeHTML(data.leaveEmoji || '👋')}" placeholder="👋 or <:name:id>">
   </div>
   '''),
        (r'(leaveMessage:document\.getElementById\(\'leaveMessage\'\)\.value,)',
         r'''\1
      welcomeEmoji:document.getElementById('welcomeEmoji').value.trim(),
      leaveEmoji:document.getElementById('leaveEmoji').value.trim(),'''),
        (r'(<p class="muted">Customize the banner and announcement shown when a member is banned\.</p>)',
         r'''\1
    <label><b>Ban Emoji</b></label>
    <input id="banEmoji" maxlength="100" value="${escapeHTML(data.banAnnouncement?.emoji || '⛔')}" placeholder="⛔ or <:name:id>">
    <p class="muted">Available for all servers, including Free servers.</p>'''),
        (r'const banAnnouncement=premiumActive\s*\?\s*\{.*?\}\s*:\s*\{\};',
         '''const banAnnouncement={
    emoji:document.getElementById('banEmoji').value.trim(),
    ...(premiumActive ? {
     bannerUrl:'',
     channelId:document.getElementById('banAnnouncementChannel').value,
     title:document.getElementById('banTitle').value.trim(),
     message:document.getElementById('banMessage').value.trim()
    } : {})
   };''')
    ],
    "dashboard/server.js": [
        (r'(leaveMessage:\s*config\.leaveMessage\s*\|\|[^,\n]+,)',
         r'''\1
      welcomeEmoji: config.welcomeEmoji || "👋",
      leaveEmoji: config.leaveEmoji || "👋",'''),
        (r'(const \{ welcome, leave, welcomeMessage, leaveMessage \} = req\.body;)',
         r'''\1
    const welcomeEmoji = String(req.body.welcomeEmoji || "").trim().slice(0, 100);
    const leaveEmoji = String(req.body.leaveEmoji || "").trim().slice(0, 100);'''),
        (r'(        leaveMessage,)',
         r'''\1
        welcomeEmoji,
        leaveEmoji,'''),
        (r'(message:\s*saved\.banAnnouncement\?\.message\s*\|\|[^,\n]+)',
         r'''\1,
        emoji: saved.banAnnouncement?.emoji || "⛔"'''),
        (r'(const banChannelId = String\(banInput\.channelId \|\| ""\);)',
         r'''\1
    const banEmoji = String(banInput.emoji || "").trim().slice(0, 100);'''),
        (r'banAnnouncement:\s*premiumActive\s*\?\s*\{\s*\.\.\.\(currentLogs\.banAnnouncement\s*\|\|\s*\{\}\),\s*bannerUrl,\s*channelId:\s*banChannelId,\s*title:\s*String\(banInput\.title.*?\}\s*:\s*\(currentLogs\.banAnnouncement\s*\|\|\s*\{\}\)',
         '''banAnnouncement: {
          ...(currentLogs.banAnnouncement || {}),
          emoji: banEmoji,
          ...(premiumActive ? {
            bannerUrl,
            channelId: banChannelId,
            title: String(banInput.title || "Member Banned").trim().slice(0, 256),
            message: String(banInput.message || "A member has been banned from the server.").trim().slice(0, 1500)
          } : {})
        }''')
    ],
    "index.js": [
        (r'\.setTitle\(`✦ WELCOME TO \$\{member\.guild\.name\.toUpperCase\(\)\.slice\(0, 180\)\} ✦`\)',
         r'.setTitle(`${String(config.welcomeEmoji || "👋").slice(0, 20)} ✦ WELCOME TO ${member.guild.name.toUpperCase().slice(0, 180)} ✦`)'),
        (r'(?=const leaveEmbed = new EmbedBuilder\(\))',
         'const leaveEmoji = String(config.leaveEmoji || "👋").slice(0, 20);\n  '),
        (r'\.setTitle\(`✦ \$\{member\.displayName \|\| member\.user\.username\} LEFT THE SERVER ✦`\)',
         r'.setTitle(`${leaveEmoji} ✦ ${member.displayName || member.user.username} LEFT THE SERVER ✦`)'),
        (r'\.setDescription\(`## 👋 GOODBYE!',
         r'.setDescription(`## ${leaveEmoji} GOODBYE!'),
        (r'(const config = settings\[ban\.guild\.id\]\?\.logs\?\.banAnnouncement \|\| \{\};)',
         r'''\1
  const banEmoji = String(config.emoji || "⛔").slice(0, 20);'''),
        (r'\.setTitle\(`⛔ \$\{String\(config\.title \|\| "MEMBER BANNED"\)\.slice\(0, 220\)\}`\)',
         r'.setTitle(`${banEmoji} ${String(config.title || "MEMBER BANNED").slice(0, 220)}`)'),
        (r'\.setDescription\(`## MODERATION NOTICE\\n\\n\$',
         r'.setDescription(`## ${banEmoji} MODERATION NOTICE\n\n${')
    ]
}

root = Path.cwd()
updated_files = {}
errors = []

for name, rules in files.items():
    path = root / name
    if not path.is_file():
        errors.append(f"Missing file: {name}")
        continue
    source = path.read_text()
    result = source
    for pattern, replacement in rules:
        result, count = re.subn(pattern, replacement, result, count=1, flags=re.S)
        if count != 1:
            errors.append(f"{name}: pattern not found exactly once: {pattern[:100]}")
    updated_files[name] = (source, result)

if errors:
    print("PATCH NOT APPLIED. Problems:")
    print("\n".join(errors))
    sys.exit(1)

stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
for name, (source, result) in updated_files.items():
    path = root / name
    backup = path.with_name(path.name + ".emoji-backup-" + stamp)
    shutil.copy2(path, backup)
    path.write_text(result)
    print("Updated:", name)
    print("Backup:", backup.name)

print("All emoji settings patches applied.")
