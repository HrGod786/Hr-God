from pathlib import Path
import sys, shutil, datetime

p = Path("index.js")
s = p.read_text()

changes = [
(
'    .setTitle(`${String(config.welcomeEmoji || "👋").slice(0, 20)} ✦ WELCOME TO ${member.guild.name.toUpperCase().slice(0, 180)} ✦`)',
'    .setTitle(`✦ WELCOME TO ${member.guild.name.toUpperCase().slice(0, 180)} ✦`)'
),
(
'  channel.send(payload)\n    .catch(error => console.log("Welcome message error:", error.message));',
'''  channel.send(payload)
    .then(sent => sent.react(String(config.welcomeEmoji || "👋").trim())
      .catch(error => console.log("Welcome reaction error:", error.message)))
    .catch(error => console.log("Welcome message error:", error.message));'''
),
(
'  const leaveEmoji = String(config.leaveEmoji || "👋").slice(0, 20);',
'  const leaveEmoji = String(config.leaveEmoji || "👋").trim();'
),
(
'    .setTitle(`${leaveEmoji} ✦ ${member.displayName || member.user.username} LEFT THE SERVER ✦`)',
'    .setTitle(`✦ ${member.displayName || member.user.username} LEFT THE SERVER ✦`)'
),
(
'    .setDescription(`## ${leaveEmoji} GOODBYE!\\n\\n${message}\\n\\nThank you for being part of **${member.guild.name}**. We wish you all the best!`)',
'    .setDescription(`## GOODBYE!\\n\\n${message}\\n\\nThank you for being part of **${member.guild.name}**. We wish you all the best!`)'
),
(
'  channel.send(leavePayload)\n    .catch(error => console.log("Leave message error:", error.message));',
'''  channel.send(leavePayload)
    .then(sent => sent.react(leaveEmoji)
      .catch(error => console.log("Leave reaction error:", error.message)))
    .catch(error => console.log("Leave message error:", error.message));'''
),
(
'  const banEmoji = String(config.emoji || "⛔").slice(0, 20);',
'  const banEmoji = String(config.emoji || "⛔").trim();'
),
(
'      .setTitle(`${banEmoji} ${String(config.title || "MEMBER BANNED").slice(0, 220)}`)',
'      .setTitle(String(config.title || "MEMBER BANNED").slice(0, 220))'
),
(
'      .setDescription(`## ${banEmoji} MODERATION NOTICE\\n\\n${description.slice(0, 3000)}`)',
'      .setDescription(`## MODERATION NOTICE\\n\\n${description.slice(0, 3000)}`)'
),
(
'''    void banChannel.send(payload).catch(error =>
      console.log("Ban announcement error:", error.message)
    );''',
'''    void banChannel.send(payload)
      .then(sent => sent.react(banEmoji)
        .catch(error => console.log("Ban reaction error:", error.message)))
      .catch(error => console.log("Ban announcement error:", error.message));'''
)
]

for old, new in changes:
    count = s.count(old)
    if count != 1:
        print("STOP: expected 1 match, got", count)
        print(repr(old[:120]))
        sys.exit(1)
    s = s.replace(old, new, 1)

backup = p.with_name("index.js.reaction-backup-" + datetime.datetime.now().strftime("%Y%m%d-%H%M%S"))
shutil.copy2(p, backup)
p.write_text(s)
print("Reaction patch applied. Backup:", backup)
