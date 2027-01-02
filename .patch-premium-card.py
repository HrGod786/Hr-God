from pathlib import Path
import re

p = Path("index.js")
s = p.read_text()

# Canvas import
if 'require("@napi-rs/canvas")' not in s:
    marker = '} = require("discord.js");'
    if marker not in s:
        raise SystemExit("ERROR: Discord import not found")
    s = s.replace(
        marker,
        marker + '\nconst { createCanvas, loadImage } = require("@napi-rs/canvas");',
        1
    )

# Do not use the wallpaper as a simple embed banner for Premium cards
pattern = r'  const bannerName = premiumWelcomeWallpaper\s*\n\s*\? "hr-god-premium-welcome\.webp"\s*\n\s*: config\.welcomeBanner\s*\n\s*\? path\.basename\(String\(config\.welcomeBanner\)\)\s*\n\s*: "";'

replacement = '''  const bannerName = !premiumWelcomeWallpaper && config.welcomeBanner
    ? path.basename(String(config.welcomeBanner))
    : "";'''

s, count = re.subn(pattern, replacement, s, count=1)
if count != 1:
    raise SystemExit("ERROR: bannerName block not found")

handler = s.index('client.on("guildMemberAdd"')
payload_pos = s.index('  const payload = {', handler)

renderer = r'''
  async function makePremiumWelcomeCard(invite = {}) {
    const wallpaperPath = path.join(
      __dirname, "dashboard", "uploads",
      "hr-god-premium-welcome.webp"
    );

    const background = await loadImage(wallpaperPath);
    const width = background.width;
    const height = background.height;

    const canvas = createCanvas(width, height);
    const ctx = canvas.getContext("2d");

    ctx.drawImage(background, 0, 0, width, height);

    ctx.fillStyle = "rgba(10, 12, 28, 0.76)";
    ctx.beginPath();
    ctx.roundRect(
      width * 0.035, height * 0.035,
      width * 0.93, height * 0.93, 24
    );
    ctx.fill();

    const inviterName = invite.inviterName || "Unknown";
    const inviterId = invite.inviterId || null;

    let message = String(
      makeWelcomeEmbed(invite).data.description || ""
    );

    message = message
      .replace(new RegExp(`<@!?${member.id}>`, "g"), member.displayName)
      .replace(/<@!?(\d+)>/g, (match, id) =>
        id === inviterId ? inviterName : "Member"
      );

    ctx.textAlign = "center";
    ctx.fillStyle = "#FFD66B";
    ctx.font = `bold ${Math.round(height * 0.075)}px sans-serif`;
    ctx.fillText("WELCOME TO", width / 2, height * 0.17);

    ctx.fillStyle = "#FFFFFF";
    ctx.font = `bold ${Math.round(height * 0.085)}px sans-serif`;
    ctx.fillText(member.guild.name.slice(0, 30), width / 2, height * 0.29);

    const avatarSize = Math.min(width * 0.19, height * 0.29);
    const avatarX = (width - avatarSize) / 2;
    const avatarY = height * 0.34;

    try {
      const response = await fetch(
        member.user.displayAvatarURL({ extension: "png", size: 256 })
      );
      if (!response.ok) throw new Error("Avatar download failed");

      const avatar = await loadImage(
        Buffer.from(await response.arrayBuffer())
      );

      ctx.save();
      ctx.beginPath();
      ctx.arc(
        width / 2, avatarY + avatarSize / 2,
        avatarSize / 2, 0, Math.PI * 2
      );
      ctx.clip();
      ctx.drawImage(avatar, avatarX, avatarY, avatarSize, avatarSize);
      ctx.restore();
    } catch (error) {
      console.error("[JOIN] Premium avatar error:", error.message);
    }

    ctx.fillStyle = "#FFFFFF";
    ctx.font = `bold ${Math.round(height * 0.065)}px sans-serif`;
    ctx.fillText(
      member.displayName.slice(0, 28),
      width / 2, height * 0.76
    );

    ctx.fillStyle = "#FFD66B";
    ctx.font = `bold ${Math.round(height * 0.048)}px sans-serif`;
    ctx.fillText(
      `MEMBER #${member.guild.memberCount}`,
      width / 2, height * 0.83
    );

    // Welcome text: maximum two readable lines
    ctx.fillStyle = "#FFFFFF";
    ctx.font = `bold ${Math.round(height * 0.038)}px sans-serif`;

    const maxWidth = width * 0.84;
    const words = message.replace(/\s+/g, " ").trim().split(" ");
    const lines = [];
    let line = "";

    for (const word of words) {
      const test = line ? `${line} ${word}` : word;
      if (ctx.measureText(test).width > maxWidth && line) {
        lines.push(line);
        line = word;
        if (lines.length === 2) break;
      } else {
        line = test;
      }
    }
    if (line && lines.length < 2) lines.push(line);

    lines.forEach((item, index) => {
      ctx.fillText(
        item.slice(0, 100),
        width / 2,
        height * 0.90 + index * height * 0.045
      );
    });

    if (trackerEnabled && showInviter && inviterId) {
      ctx.fillStyle = "#FFD66B";
      ctx.font = `bold ${Math.round(height * 0.035)}px sans-serif`;
      ctx.fillText(
        `INVITED BY: ${inviterName.slice(0, 25)} | INVITES: ${invite.totalInvites || 0}`,
        width / 2, height * 0.965
      );
    }

    return canvas.toBuffer("image/png");
  }

'''

s = s[:payload_pos] + renderer + s[payload_pos:]

# Replace old payload and send opening
payload_pos = s.index('  const payload = {', handler)
send_marker = '  try {\n    const sent = await channel.send(payload);'
send_pos = s.index(send_marker, payload_pos)

new_send = '''  let payload;

  try {
    if (premiumWelcomeWallpaper) {
      try {
        const cardBuffer = await makePremiumWelcomeCard();

        payload = {
          content: memberMention,
          embeds: [
            new EmbedBuilder()
              .setColor(accentColor)
              .setImage("attachment://hr-god-premium-welcome-card.png")
          ],
          files: [{
            attachment: cardBuffer,
            name: "hr-god-premium-welcome-card.png"
          }],
          allowedMentions: { users: [member.id], parse: [] }
        };
      } catch (renderError) {
        console.error("[JOIN] Premium card render failed; using embed:", renderError);
        payload = {
          content: memberMention,
          embeds: [makeWelcomeEmbed()],
          allowedMentions: { users: [member.id], parse: [] }
        };
      }
    } else {
      payload = {
        content: memberMention,
        embeds: [makeWelcomeEmbed()],
        allowedMentions: { users: [member.id], parse: [] }
      };

      if (hasWelcomeBanner) {
        payload.files = [{ attachment: bannerPath, name: bannerName }];
      }
    }

    const sent = await channel.send(payload);'''

s = s[:payload_pos] + new_send + s[send_pos + len(send_marker):]

# Replace invite tracking edit with Premium image refresh
save_pos = s.index('          saveSettings();', handler)
edit_start = s.index('          await sent.edit({', save_pos)
edit_end = s.index('          });', edit_start) + len('          });')

new_edit = '''          const updatedInvite = {
            inviterId,
            inviterName,
            inviterAvatar,
            inviteCode: usedInvite.code || "Unknown",
            totalInvites,
            activeInvites
          };

          if (premiumWelcomeWallpaper) {
            try {
              const updatedCard = await makePremiumWelcomeCard(updatedInvite);
              await sent.edit({
                embeds: [
                  new EmbedBuilder()
                    .setColor(accentColor)
                    .setImage("attachment://hr-god-premium-welcome-card.png")
                ],
                files: [{
                  attachment: updatedCard,
                  name: "hr-god-premium-welcome-card.png"
                }],
                attachments: [],
                allowedMentions: {
                  users: [member.id, showInviter ? inviterId : null].filter(Boolean),
                  parse: []
                }
              });
            } catch (renderError) {
              console.error("[JOIN] Premium card refresh failed:", renderError.message);
            }
          } else {
            await sent.edit({
              embeds: [makeWelcomeEmbed(updatedInvite)],
              allowedMentions: {
                users: [member.id, showInviter ? inviterId : null].filter(Boolean),
                parse: []
              }
            });
          }'''

s = s[:edit_start] + new_edit + s[edit_end:]

p.write_text(s)
print("PATCH APPLIED")
