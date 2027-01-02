const fs = require("fs");

const serverPath = "dashboard/server.js";
const htmlPath = "dashboard/index.html";

let server = fs.readFileSync(serverPath, "utf8");
let html = fs.readFileSync(htmlPath, "utf8");

if (server.includes('app.post("/api/premium-action"')) {
  console.log("Premium action API already installed. No duplicate changes made.");
  process.exit(0);
}

const stamp = new Date().toISOString().replace(/[-:TZ.]/g, "").slice(0, 14);
fs.copyFileSync(serverPath, serverPath + ".backup-" + stamp);
fs.copyFileSync(htmlPath, htmlPath + ".backup-" + stamp);

// Extend Premium GET response.
const getOld = `      autoThread: pf.autoThread === true
    });`;

const getNew = `      autoThread: pf.autoThread === true,
      suggestionChannel: settings.suggestions?.suggestionChannel || "",
      birthdayCount: Object.keys(pf.birthdays || {}).length,
      giveawayCount: (pf.giveaways || []).length,
      inviteLeaderboard: Object.entries(settings.inviteTracker?.totalByInviter || {})
        .sort((a, b) => Number(b[1]) - Number(a[1]))
        .slice(0, 10)
        .map(([userId, count]) => ({ userId, count }))
    });`;

if (!server.includes(getOld)) throw new Error("Premium GET response anchor not found.");
server = server.replace(getOld, getNew);

// Save Suggestions channel from dashboard.
const postOld = `  const autoThread = req.body.autoThread;

  if (typeof autoThread !== "boolean") {`;

const postNew = `  const autoThread = req.body.autoThread;
  const suggestionChannelId = String(req.body.suggestionChannelId || "").trim();

  if (suggestionChannelId && !/^\\d{17,20}$/.test(suggestionChannelId)) {
    return res.status(400).json({ error: "Invalid Suggestions channel ID." });
  }

  if (typeof autoThread !== "boolean") {`;

if (!server.includes(postOld)) throw new Error("Premium POST input anchor not found.");
server = server.replace(postOld, postNew);

const saveOld = `      settings.premiumFeatures.autoThread = autoThread;

      return settings;`;

const saveNew = `      settings.premiumFeatures.autoThread = autoThread;

      settings.suggestions ||= {};
      if (suggestionChannelId) {
        settings.suggestions.suggestionChannel = suggestionChannelId;
      } else {
        delete settings.suggestions.suggestionChannel;
      }

      return settings;`;

if (!server.includes(saveOld)) throw new Error("Premium save anchor not found.");
server = server.replace(saveOld, saveNew);

// Add authenticated Premium dashboard actions.
const routeAnchor = `app.post("/logout", (req, res) => {`;

const actionRoutes = String.raw`
app.post("/api/premium-action", async (req, res) => {
  const guildId = String(req.body.guildId || "");
  const guild = (req.session.guilds || []).find(g => g.id === guildId);

  if (!req.session.user || !allowedGuild(req, guildId)) {
    return res.status(403).json({ error: "Access denied." });
  }

  let permissions = 0n;
  try { permissions = BigInt(guild?.permissions || "0"); } catch {}

  if (!guild?.owner && (permissions & 32n) === 0n) {
    return res.status(403).json({ error: "Server owner or Manage Server permission required." });
  }

  if (!(await hasActivePremium(guildId))) {
    return res.status(403).json({ error: "Active Premium is required." });
  }

  const action = String(req.body.action || "");
  const channelId = String(req.body.channelId || "").trim();

  if (!/^\d{17,20}$/.test(channelId)) {
    return res.status(400).json({ error: "Enter a valid Discord channel ID." });
  }

  try {
    const channelResponse = await fetch("https://discord.com/api/v10/channels/" + channelId, {
      headers: { Authorization: "Bot " + BOT_TOKEN }
    });

    if (!channelResponse.ok) {
      return res.status(400).json({ error: "Bot cannot access that channel. Check channel ID and bot permissions." });
    }

    const channel = await channelResponse.json();
    if (channel.guild_id !== guildId || ![0, 5].includes(channel.type)) {
      return res.status(400).json({ error: "Choose a text channel from the selected server." });
    }

    if (action === "giveaway") {
      const prize = String(req.body.prize || "").trim();
      const duration = Number(req.body.duration);
      if (!prize || prize.length > 200 || !Number.isInteger(duration) || duration < 1 || duration > 10080) {
        return res.status(400).json({ error: "Enter a prize and duration from 1 to 10080 minutes." });
      }

      const endAt = Date.now() + duration * 60000;
      const payload = {
        embeds: [{
          color: 10181046,
          title: "🎉 HR GOD PREMIUM GIVEAWAY",
          description: "**Prize:** " + prize + "\nReact with 🎉 to enter!\nEnds <t:" + Math.floor(endAt / 1000) + ":R>",
          footer: { text: "HR GOD BOT • Giveaway" }
        }]
      };

      const sent = await fetch("https://discord.com/api/v10/channels/" + channelId + "/messages", {
        method: "POST",
        headers: { Authorization: "Bot " + BOT_TOKEN, "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      });

      if (!sent.ok) return res.status(400).json({ error: "Could not create giveaway. Check bot Send Messages and Embed Links permissions." });

      const message = await sent.json();
      await fetch("https://discord.com/api/v10/channels/" + channelId + "/messages/" + message.id + "/reactions/%F0%9F%8E%89/@me", {
        method: "PUT",
        headers: { Authorization: "Bot " + BOT_TOKEN }
      });

      await updateGuildSettingsAtomic(guildId, settings => {
        settings.premiumFeatures ||= {};
        settings.premiumFeatures.giveaways ||= [];
        settings.premiumFeatures.giveaways.push({
          channelId, messageId: message.id, prize, endAt
        });
        return settings;
      });

      return res.json({ success: true, message: "Giveaway created successfully." });
    }

    if (action === "embed") {
      const title = String(req.body.title || "").trim();
      const description = String(req.body.description || "").trim();
      const color = String(req.body.color || "#5865F2").trim();

      if (!title || title.length > 256 || !description || description.length > 3500 ||
          !/^#[0-9a-fA-F]{6}$/.test(color)) {
        return res.status(400).json({ error: "Check embed title, description and hex color." });
      }

      const sent = await fetch("https://discord.com/api/v10/channels/" + channelId + "/messages", {
        method: "POST",
        headers: { Authorization: "Bot " + BOT_TOKEN, "Content-Type": "application/json" },
        body: JSON.stringify({
          embeds: [{
            title, description,
            color: parseInt(color.slice(1), 16),
            footer: { text: "HR GOD BOT • Premium Embed" }
          }]
        })
      });

      if (!sent.ok) return res.status(400).json({ error: "Could not send embed. Check bot permissions." });
      return res.json({ success: true, message: "Premium embed sent." });
    }

    return res.status(400).json({ error: "Unknown Premium action." });
  } catch (error) {
    console.error("Premium dashboard action error:", error.message);
    return res.status(500).json({ error: "Premium action failed." });
  }
});

app.get("/api/premium-backup", async (req, res) => {
  const guildId = String(req.query.guildId || "");
  const guild = (req.session.guilds || []).find(g => g.id === guildId);

  if (!req.session.user || !allowedGuild(req, guildId)) {
    return res.status(403).json({ error: "Access denied." });
  }

  let permissions = 0n;
  try { permissions = BigInt(guild?.permissions || "0"); } catch {}

  if (!guild?.owner && (permissions & 32n) === 0n) {
    return res.status(403).json({ error: "Server owner or Manage Server permission required." });
  }

  if (!(await hasActivePremium(guildId))) {
    return res.status(403).json({ error: "Active Premium is required." });
  }

  try {
    const settings = await getGuildSettings(guildId) || {};
    const clean = value => {
      if (Array.isArray(value)) return value.map(clean);
      if (!value || typeof value !== "object") return value;
      const out = {};
      for (const [key, val] of Object.entries(value)) {
        if (/token|secret|password|authorization|api.?key/i.test(key)) continue;
        out[key] = clean(val);
      }
      return out;
    };

    const backup = {
      guildId,
      exportedAt: new Date().toISOString(),
      settings: clean(settings)
    };

    res.setHeader("Content-Type", "application/json");
    res.setHeader("Content-Disposition", 'attachment; filename="hr-god-backup-' + guildId + '.json"');
    return res.send(JSON.stringify(backup, null, 2));
  } catch (error) {
    console.error("Premium backup error:", error.message);
    return res.status(500).json({ error: "Could not create backup." });
  }
});

`;

if (!server.includes(routeAnchor)) throw new Error("Logout route anchor not found.");
server = server.replace(routeAnchor, actionRoutes + routeAnchor);

// Add dashboard controls before the existing save button.
const htmlAnchor = `    <button id="savePremiumFeatures" class="primary"`;

const controls = `
    <div class="item">
     <h3>🎂 Birthday Wishes PRO</h3>
     <p class="muted">Members set their own birthday with /birthday date:MM-DD. The bot sends wishes automatically.</p>
     <p class="muted">Saved birthdays: <b>\${Number(featureSettings.birthdayCount || 0)}</b></p>
    </div>

    <div class="item">
     <h3>🎉 Advanced Giveaway PRO</h3>
     <label>Giveaway Text Channel ID</label>
     <input id="pfGiveawayChannel" maxlength="20" placeholder="Discord channel ID" \${active ? '' : 'disabled'} style="width:100%;padding:12px;margin:8px 0">
     <label>Prize</label>
     <input id="pfGiveawayPrize" maxlength="200" placeholder="Giveaway prize" \${active ? '' : 'disabled'} style="width:100%;padding:12px;margin:8px 0">
     <label>Duration in minutes (1–10080)</label>
     <input id="pfGiveawayDuration" type="number" min="1" max="10080" value="60" \${active ? '' : 'disabled'} style="width:100%;padding:12px;margin:8px 0">
     <button id="pfCreateGiveaway" class="primary" \${active ? '' : 'disabled'}>CREATE GIVEAWAY</button>
     <p class="muted">Active giveaways saved: \${Number(featureSettings.giveawayCount || 0)}</p>
    </div>

    <div class="item">
     <h3>🏆 Invite Leaderboard PRO</h3>
     <p class="muted">Top inviters from the bot's invite tracker:</p>
     <div id="pfInviteLeaderboard">
      \${(featureSettings.inviteLeaderboard || []).length
        ? featureSettings.inviteLeaderboard.map((r, i) => '<p>' + (i + 1) + '. <code>' + escapeHTML(String(r.userId)) + '</code> — ' + escapeHTML(String(r.count)) + ' invites</p>').join('')
        : '<p class="muted">No invite records available yet. Use /inviteleaderboard in Discord.</p>'}
     </div>
    </div>

    <div class="item">
     <h3>💡 Suggestion & Voting PRO</h3>
     <label>Suggestions Text Channel ID</label>
     <input id="pfSuggestionChannel" maxlength="20"
      value="\${escapeHTML(String(featureSettings.suggestionChannel || ''))}"
      placeholder="Discord channel ID" \${active ? '' : 'disabled'}
      style="width:100%;padding:12px;margin:8px 0">
     <p class="muted">Members submit with /suggestionpro idea. 👍 and 👎 voting reactions are added automatically.</p>
    </div>

    <div class="item">
     <h3>📊 Server Activity Reports PRO</h3>
     <p class="muted">Run /activityreport in Discord to view messages and new members tracked since the bot started.</p>
    </div>

    <div class="item">
     <h3>🖼️ Custom Embed Builder PRO</h3>
     <label>Text Channel ID</label>
     <input id="pfEmbedChannel" maxlength="20" placeholder="Discord channel ID" \${active ? '' : 'disabled'} style="width:100%;padding:12px;margin:8px 0">
     <label>Embed Title</label>
     <input id="pfEmbedTitle" maxlength="256" placeholder="Embed title" \${active ? '' : 'disabled'} style="width:100%;padding:12px;margin:8px 0">
     <label>Description</label>
     <textarea id="pfEmbedDescription" maxlength="3500" rows="3" placeholder="Embed description" \${active ? '' : 'disabled'} style="width:100%;padding:12px;margin:8px 0"></textarea>
     <label>Hex Color</label>
     <input id="pfEmbedColor" maxlength="7" value="#5865F2" \${active ? '' : 'disabled'} style="width:100%;padding:12px;margin:8px 0">
     <button id="pfSendEmbed" class="primary" \${active ? '' : 'disabled'}>SEND PREMIUM EMBED</button>
    </div>

    <div class="item">
     <h3>📦 Server Settings Backup PRO</h3>
     <p class="muted">Download a JSON backup of this server's saved settings. Sensitive token/secret fields are excluded.</p>
     <button id="pfDownloadBackup" class="primary" \${active ? '' : 'disabled'}>DOWNLOAD SETTINGS BACKUP</button>
    </div>

`;

if (!html.includes(htmlAnchor)) throw new Error("Premium HTML save button anchor not found.");
html = html.replace(htmlAnchor, controls + htmlAnchor);

// Include Suggestions channel in existing save request.
const htmlSaveOld = `       autoThread
      })`;

const htmlSaveNew = `       autoThread,
       suggestionChannelId: document.getElementById('pfSuggestionChannel').value.trim()
      })`;

if (!html.includes(htmlSaveOld)) throw new Error("Dashboard save payload anchor not found.");
html = html.replace(htmlSaveOld, htmlSaveNew);

// Add click handlers before Banner Studio handler.
const jsAnchor = `  document.getElementById('openBannerStudio').addEventListener('click',()=>{`;

const handlers = String.raw`
  async function runPremiumAction(payload, button, output) {
   button.disabled = true;
   output.textContent = 'Please wait...';
   try {
    const response = await fetch('/api/premium-action', {
     method: 'POST',
     headers: {'Content-Type': 'application/json'},
     body: JSON.stringify({...payload, guildId})
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Action failed.');
    output.textContent = '✓ ' + result.message;
   } catch (error) {
    output.textContent = 'Error: ' + error.message;
   } finally {
    button.disabled = false;
   }
  }

  const giveawayButton = document.getElementById('pfCreateGiveaway');
  if (giveawayButton) giveawayButton.addEventListener('click', () => {
   runPremiumAction({
    action: 'giveaway',
    channelId: document.getElementById('pfGiveawayChannel').value.trim(),
    prize: document.getElementById('pfGiveawayPrize').value.trim(),
    duration: Number(document.getElementById('pfGiveawayDuration').value)
   }, giveawayButton, giveawayButton.nextElementSibling || giveawayButton.parentElement);
  });

  const embedButton = document.getElementById('pfSendEmbed');
  if (embedButton) embedButton.addEventListener('click', () => {
   runPremiumAction({
    action: 'embed',
    channelId: document.getElementById('pfEmbedChannel').value.trim(),
    title: document.getElementById('pfEmbedTitle').value.trim(),
    description: document.getElementById('pfEmbedDescription').value.trim(),
    color: document.getElementById('pfEmbedColor').value.trim()
   }, embedButton, embedButton.parentElement);
  });

  const backupButton = document.getElementById('pfDownloadBackup');
  if (backupButton) backupButton.addEventListener('click', async () => {
   backupButton.disabled = true;
   try {
    const response = await fetch('/api/premium-backup?guildId=' + encodeURIComponent(guildId));
    if (!response.ok) {
     const result = await response.json();
     throw new Error(result.error || 'Backup failed.');
    }
    const blob = await response.blob();
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'hr-god-backup-' + guildId + '.json';
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
   } catch (error) {
    alert('Backup error: ' + error.message);
   } finally {
    backupButton.disabled = false;
   }
  });

`;

if (!html.includes(jsAnchor)) throw new Error("Dashboard JS handler anchor not found.");
html = html.replace(jsAnchor, handlers + jsAnchor);

fs.writeFileSync(serverPath, server);
fs.writeFileSync(htmlPath, html);

console.log("All Premium dashboard controls installed.");
console.log("Backup timestamp:", stamp);
