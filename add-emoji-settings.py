from pathlib import Path
from datetime import datetime
import shutil
import sys

patches = {
"dashboard/index.html": [
(
'''   <div class="section">
    <h2>🎟️ Invite Tracker</h2>''',
'''   <div class="section">
    <h2>😀 Welcome & Leave Emoji Settings</h2>
    <label><b>Welcome Emoji</b></label>
    <input id="welcomeEmoji" maxlength="100" value="${escapeHTML(data.welcomeEmoji || '👋')}" placeholder="👋 or <:name:id>">
    <label><b>Leave Emoji</b></label>
    <input id="leaveEmoji" maxlength="100" value="${escapeHTML(data.leaveEmoji || '👋')}" placeholder="👋 or <:name:id>">
   </div>
   <div class="section">
    <h2>🎟️ Invite Tracker</h2>'''
),
(
'''      leaveMessage:document.getElementById('leaveMessage').value,
      inviteTrackerEnabled:document.getElementById('inviteTrackerEnabled').checked,''',
'''      leaveMessage:document.getElementById('leaveMessage').value,
      welcomeEmoji:document.getElementById('welcomeEmoji').value.trim(),
      leaveEmoji:document.getElementById('leaveEmoji').value.trim(),
      inviteTrackerEnabled:document.getElementById('inviteTrackerEnabled').checked,'''
),
(
'''  <p class="muted">Customize the banner and announcement shown when a member is banned.</p>
  ${premiumActive ? `''',
'''  <p class="muted">Customize the banner and announcement shown when a member is banned.</p>
  <label><b>Ban Emoji</b></label>
  <input id="banEmoji" maxlength="100" value="${escapeHTML(data.banAnnouncement?.emoji || '⛔')}" placeholder="⛔ or <:name:id>">
  <p class="muted">Available for all servers, including Free servers.</p>
  ${premiumActive ? `'''
),
(
''' const banAnnouncement=premiumActive ? {
  bannerUrl:'',
  channelId:document.getElementById('banAnnouncementChannel').value,
  title:document.getElementById('banTitle').value.trim(),
  message:document.getElementById('banMessage').value.trim()
 } : {};''',
''' const banAnnouncement={
  emoji:document.getElementById('banEmoji').value.trim(),
  ...(premiumActive ? {
   bannerUrl:'',
   channelId:document.getElementById('banAnnouncementChannel').value,
   title:document.getElementById('banTitle').value.trim(),
   message:document.getElementById('banMessage').value.trim()
  } : {})
 };'''
)
],
"dashboard/server.js": [
(
'''  leaveMessage: config.leaveMessage || "👋 **{username}** has left **{server}**.",''',
'''  leaveMessage: config.leaveMessage || "👋 **{username}** has left **{server}**.",
  welcomeEmoji: config.welcomeEmoji || "👋",
  leaveEmoji: config.leaveEmoji || "👋",'''
),
(
'''const { welcome, leave, welcomeMessage, leaveMessage } = req.body;''',
'''const { welcome, leave, welcomeMessage, leaveMessage } = req.body;
const welcomeEmoji = String(req.body.welcomeEmoji || "").trim().slice(0, 100);
const leaveEmoji = String(req.body.leaveEmoji || "").trim().slice(0, 100);'''
),
(
'''welcomeMessage,
leaveMessage,
...(leaveBannerUrl ? { leaveBannerUrl } : {}),''',
'''welcomeMessage,
leaveMessage,
welcomeEmoji,
leaveEmoji,
...(leaveBannerUrl ? { leaveBannerUrl } : {}),'''
),
(
'''  message: saved.banAnnouncement?.message || "A member has been banned from the server."
}''',
'''  message: saved.banAnnouncement?.message || "A member has been banned from the server.",
  emoji: saved.banAnnouncement?.emoji || "⛔"
}'''
),
(
'''const banInput = req.body.banAnnouncement || {};
const banChannelId = String(banInput.channelId || "");''',
'''const banInput = req.body.banAnnouncement || {};
const banChannelId = String(banInput.channelId || "");
const banEmoji = String(banInput.emoji || "").trim().slice(0, 100);'''
),
(
'''banAnnouncement: premiumActive ? {
  ...(currentLogs.banAnnouncement || {}),
  bannerUrl,
  channelId: banChannelId,
  title: String(banInput.title || "Member Banned").trim().slice(0, 256),
  message: String(banInput.message || "A member has been banned from the server.").trim().slice(0, 1500)
} : (currentLogs.banAnnouncement || {})''',
'''banAnnouncement: {
  ...(currentLogs.banAnnouncement || {}),
  emoji: banEmoji,
  ...(premiumActive ? {
    bannerUrl,
    channelId: banChannelId,
    title: String(banInput.title || "Member Banned").trim().slice(0, 256),
    message: String(banInput.message || "A member has been banned from the server.").trim().slice(0, 1500)
  } : {})
}'''
)
],
"index.js": [
(
'''.setTitle(`✦ WELCOME TO ${member.guild.name.toUpperCase().slice(0, 180)} ✦`)''',
'''.setTitle(`${String(config.welcomeEmoji || "👋").slice(0, 20)} ✦ WELCOME TO ${member.guild.name.toUpperCase().slice(0, 180)} ✦`)'''
),
(
'''const leaveEmbed = new EmbedBuilder()
  .setColor(0x8B5CF6)
  .setTitle(`✦ ${member.displayName || member.user.username} LEFT THE SERVER ✦`)
  .setDescription(`## 👋 GOODBYE!\\n\\n${message}''',
'''const leaveEmoji = String(config.leaveEmoji || "👋").slice(0, 20);
const leaveEmbed = new EmbedBuilder()
  .setColor(0x8B5CF6)
  .setTitle(`${leaveEmoji} ✦ ${member.displayName || member.user.username} LEFT THE SERVER ✦`)
  .setDescription(`## ${leaveEmoji} GOODBYE!\\n\\n${message}'''
),
(
'''const config = settings[ban.guild.id]?.logs?.banAnnouncement || {};
const memberCount = ban.guild.memberCount;''',
'''const config = settings[ban.guild.id]?.logs?.banAnnouncement || {};
const banEmoji = String(config.emoji || "⛔").slice(0, 20);
const memberCount = ban.guild.memberCount;'''
),
(
'''.setTitle(`⛔ ${String(config.title || "MEMBER BANNED").slice(0, 220)}`)
  .setDescription(`## MODERATION NOTICE\\n\\n${description.slice(0, 3000)}`)''',
'''.setTitle(`${banEmoji} ${String(config.title || "MEMBER BANNED").slice(0, 220)}`)
  .setDescription(`## ${banEmoji} MODERATION NOTICE\\n\\n${description.slice(0, 3000)}`)'''
)
]
}

root = Path.cwd()
changes = {}
errors = []

for filename, replacements in patches.items():
    path = root / filename
    if not path.is_file():
        errors.append(f"Missing file: {filename}")
        continue
    original = path.read_text()
    updated = original
    for old, new in replacements:
        count = updated.count(old)
        if count != 1:
            errors.append(f"{filename}: expected 1 match, found {count}: {old[:90]!r}")
        else:
            updated = updated.replace(old, new, 1)
    changes[filename] = (original, updated)

if errors:
    print("PATCH NOT APPLIED. Match checks failed:")
    print("\n".join(errors))
    sys.exit(1)

stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
for filename, (original, updated) in changes.items():
    path = root / filename
    backup = path.with_name(path.name + ".emoji-backup-" + stamp)
    shutil.copy2(path, backup)
    path.write_text(updated)
    print(f"Updated: {filename}")
    print(f"Backup:  {backup.name}")

print("\nAll emoji settings patches applied successfully.")
