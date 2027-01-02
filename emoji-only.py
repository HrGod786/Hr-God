from pathlib import Path
import shutil, datetime, sys

rules = {
"dashboard/server.js": [
('      leaveMessage: config.leaveMessage || "👋 **{username}** has left **{server}**.",',
 '      leaveMessage: config.leaveMessage || "👋 **{username}** has left **{server}**.",\n      welcomeEmoji: config.welcomeEmoji || "👋",\n      leaveEmoji: config.leaveEmoji || "👋",'),
('    const { welcome, leave, welcomeMessage, leaveMessage } = req.body;',
 '    const { welcome, leave, welcomeMessage, leaveMessage } = req.body;\n    const welcomeEmoji = String(req.body.welcomeEmoji || "").trim().slice(0, 100);\n    const leaveEmoji = String(req.body.leaveEmoji || "").trim().slice(0, 100);'),
('        leaveMessage,\n        ...(leaveBannerUrl ? { leaveBannerUrl } : {}),',
 '        leaveMessage,\n        welcomeEmoji,\n        leaveEmoji,\n        ...(leaveBannerUrl ? { leaveBannerUrl } : {}),'),
('        message: saved.banAnnouncement?.message || "A member has been banned from the server."\n',
 '        message: saved.banAnnouncement?.message || "A member has been banned from the server.",\n        emoji: saved.banAnnouncement?.emoji || "⛔"\n'),
('    const banChannelId = String(banInput.channelId || "");',
 '    const banChannelId = String(banInput.channelId || "");\n    const banEmoji = String(banInput.emoji || "").trim().slice(0, 100);'),
('        banAnnouncement: premiumActive ? {\n          ...(currentLogs.banAnnouncement || {}),\n          bannerUrl,\n          channelId: banChannelId,\n          title: String(banInput.title || "Member Banned").trim().slice(0, 256),\n          message: String(banInput.message || "A member has been banned from the server.").trim().slice(0, 1500)\n        } : (currentLogs.banAnnouncement || {})',
 '        banAnnouncement: {\n          ...(currentLogs.banAnnouncement || {}),\n          emoji: banEmoji,\n          ...(premiumActive ? {\n            bannerUrl,\n            channelId: banChannelId,\n            title: String(banInput.title || "Member Banned").trim().slice(0, 256),\n            message: String(banInput.message || "A member has been banned from the server.").trim().slice(0, 1500)\n          } : {})\n        }')
],
"dashboard/index.html": [
('   <div class="section">\n    <h2>🎟️ Invite Tracker</h2>',
 '''   <div class="section">
    <h2>😀 Welcome & Leave Emoji Settings</h2>
    <label><b>Welcome Emoji</b></label>
    <input id="welcomeEmoji" maxlength="100" value="${escapeHTML(data.welcomeEmoji || '👋')}" placeholder="👋 or <:name:id>">
    <label><b>Leave Emoji</b></label>
    <input id="leaveEmoji" maxlength="100" value="${escapeHTML(data.leaveEmoji || '👋')}" placeholder="👋 or <:name:id>">
   </div>
   <div class="section">
    <h2>🎟️ Invite Tracker</h2>'''),
("      showInviterName:document.getElementById('showInviterName').checked,",
 "      showInviterName:document.getElementById('showInviterName').checked,\n      welcomeEmoji:document.getElementById('welcomeEmoji').value.trim(),\n      leaveEmoji:document.getElementById('leaveEmoji').value.trim(),"),
('    <p class="muted">Customize the banner and announcement shown when a member is banned.</p>',
 '''    <p class="muted">Customize the banner and announcement shown when a member is banned.</p>
    <label><b>Ban Emoji</b></label>
    <input id="banEmoji" maxlength="100" value="${escapeHTML(data.banAnnouncement?.emoji || '⛔')}" placeholder="⛔ or <:name:id>">
    <p class="muted">Available for all servers, including Free servers.</p>'''),
("""   const banAnnouncement=premiumActive ? {
    bannerUrl:'',
    channelId:document.getElementById('banAnnouncementChannel').value,
    title:document.getElementById('banTitle').value.trim(),
    message:document.getElementById('banMessage').value.trim()
   } : {};""",
 """   const banAnnouncement={
    emoji:document.getElementById('banEmoji').value.trim(),
    ...(premiumActive ? {
     bannerUrl:'',
     channelId:document.getElementById('banAnnouncementChannel').value,
     title:document.getElementById('banTitle').value.trim(),
     message:document.getElementById('banMessage').value.trim()
    } : {})
   };""")
],
"index.js": [
('.setTitle(`✦ WELCOME TO ${member.guild.name.toUpperCase().slice(0, 180)} ✦`)',
 '.setTitle(`${String(config.welcomeEmoji || "👋").slice(0, 20)} ✦ WELCOME TO ${member.guild.name.toUpperCase().slice(0, 180)} ✦`)'),
('  const leaveEmbed = new EmbedBuilder()',
 '  const leaveEmoji = String(config.leaveEmoji || "👋").slice(0, 20);\n  const leaveEmbed = new EmbedBuilder()'),
('.setTitle(`✦ ${member.displayName || member.user.username} LEFT THE SERVER ✦`)',
 '.setTitle(`${leaveEmoji} ✦ ${member.displayName || member.user.username} LEFT THE SERVER ✦`)'),
('.setDescription(`## 👋 GOODBYE!\\n\\n${message}',
 '.setDescription(`## ${leaveEmoji} GOODBYE!\\n\\n${message}'),
('  const config = settings[ban.guild.id]?.logs?.banAnnouncement || {};',
 '  const config = settings[ban.guild.id]?.logs?.banAnnouncement || {};\n  const banEmoji = String(config.emoji || "⛔").slice(0, 20);'),
('.setTitle(`⛔ ${String(config.title || "MEMBER BANNED").slice(0, 220)}`)',
 '.setTitle(`${banEmoji} ${String(config.title || "MEMBER BANNED").slice(0, 220)}`)'),
('.setDescription(`## MODERATION NOTICE\\n\\n${description.slice(0, 3000)}`)',
 '.setDescription(`## ${banEmoji} MODERATION NOTICE\\n\\n${description.slice(0, 3000)}`)')
]
}

pending = {}
for name, pairs in rules.items():
    p = Path(name)
    raw = p.read_bytes()
    text = raw.decode()
    crlf = "\r\n" in text
    text = text.replace("\r\n", "\n")
    for old, new in pairs:
        n = text.count(old)
        if n != 1:
            print(f"STOP {name}: expected 1 match, got {n}: {old[:75]!r}")
            sys.exit(1)
        text = text.replace(old, new, 1)
    if crlf:
        text = text.replace("\n", "\r\n")
    pending[name] = text.encode()

stamp = datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
for name, data in pending.items():
    p = Path(name)
    shutil.copy2(p, p.with_name(p.name + ".emoji-final-" + stamp))
for name, data in pending.items():
    Path(name).write_bytes(data)
    print("Patched:", name)
print("Emoji-only patch applied.")
