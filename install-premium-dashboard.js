const fs = require("fs");

const serverPath = "dashboard/server.js";
const htmlPath = "dashboard/index.html";

let server = fs.readFileSync(serverPath, "utf8");
let html = fs.readFileSync(htmlPath, "utf8");

const routeAnchor = 'app.post("/logout", (req, res) => {';
const activeAnchor = '  const active=data.active===true;';
const planAnchor = '   <div class="section">\n    <h2>✦ Choose Your Plan</h2>';
const eventAnchor = "  document.getElementById('openBannerStudio').addEventListener('click',()=>{";

if (!server.includes(routeAnchor) ||
    !html.includes(activeAnchor) ||
    !html.includes(planAnchor) ||
    !html.includes(eventAnchor)) {
  console.error("ERROR: Required insertion point missing. No files changed.");
  process.exit(1);
}

if (server.includes('app.get("/api/premium-features"') ||
    html.includes('id="premiumFeatureControls"')) {
  console.error("Premium dashboard patch already exists. No files changed.");
  process.exit(1);
}

const stamp = new Date().toISOString().replace(/[-:TZ.]/g, "").slice(0, 14);
fs.copyFileSync(serverPath, serverPath + ".backup-" + stamp);
fs.copyFileSync(htmlPath, htmlPath + ".backup-" + stamp);

const api = `
app.get("/api/premium-features", async (req, res) => {
  const guildId = String(req.query.guildId || "");

  if (!req.session.user || !allowedGuild(req, guildId)) {
    return res.status(403).json({ error: "Access denied." });
  }

  try {
    if (!(await hasActivePremium(guildId))) {
      return res.status(403).json({ error: "Active Premium is required." });
    }

    const settings = await getGuildSettings(guildId) || {};
    const pf = settings.premiumFeatures || {};

    return res.json({
      sticky: pf.sticky || null,
      scheduledAutorole: pf.scheduledAutorole || null,
      autoThread: pf.autoThread === true
    });
  } catch (error) {
    console.error("Premium features load error:", error.message);
    return res.status(500).json({ error: "Could not load settings." });
  }
});

app.post("/api/premium-features", async (req, res) => {
  const guildId = String(req.body.guildId || "");
  const guild = (req.session.guilds || []).find(g => g.id === guildId);

  if (!req.session.user || !allowedGuild(req, guildId)) {
    return res.status(403).json({ error: "Access denied." });
  }

  let permissions = 0n;
  try {
    permissions = BigInt(guild?.permissions || "0");
  } catch {}

  if (!guild?.owner && (permissions & 32n) === 0n) {
    return res.status(403).json({
      error: "Server owner or Manage Server permission required."
    });
  }

  if (!(await hasActivePremium(guildId))) {
    return res.status(403).json({ error: "Active Premium is required." });
  }

  const channelId = String(req.body.stickyChannelId || "").trim();
  const stickyMessage = String(req.body.stickyMessage || "").trim();
  const roleId = String(req.body.autoroleRoleId || "").trim();
  const delay = Number(req.body.autoroleDelay);
  const autoThread = req.body.autoThread;

  if (typeof autoThread !== "boolean") {
    return res.status(400).json({ error: "Invalid Auto Thread setting." });
  }

  if ((channelId || stickyMessage) &&
      (!/^\\d{17,20}$/.test(channelId) ||
       !stickyMessage || stickyMessage.length > 1800)) {
    return res.status(400).json({
      error: "Enter a valid channel ID and message (max 1800 characters), or clear both."
    });
  }

  if (roleId && !/^\\d{17,20}$/.test(roleId)) {
    return res.status(400).json({ error: "Invalid role ID." });
  }

  if (!Number.isInteger(delay) || delay < 0 || delay > 10080) {
    return res.status(400).json({
      error: "Delay must be between 0 and 10080 minutes."
    });
  }

  try {
    await updateGuildSettingsAtomic(guildId, settings => {
      settings.premiumFeatures ||= {};

      settings.premiumFeatures.sticky = channelId
        ? { channelId, message: stickyMessage, lastMessageId: null }
        : null;

      settings.premiumFeatures.scheduledAutorole = roleId
        ? { roleId, delayMinutes: delay }
        : null;

      settings.premiumFeatures.autoThread = autoThread;

      return settings;
    });

    return res.json({
      success: true,
      message: "Premium feature settings saved."
    });
  } catch (error) {
    console.error("Premium features save error:", error.message);
    return res.status(500).json({ error: "Could not save settings." });
  }
});

`;

server = server.replace(routeAnchor, api + routeAnchor);

const loadFeatures = `
  let featureSettings = {
   sticky: null,
   scheduledAutorole: null,
   autoThread: false
  };

  if (active) {
   const featureResponse = await fetch(
    '/api/premium-features?guildId=' + encodeURIComponent(guildId)
   );
   const featureResult = await featureResponse.json();

   if (!featureResponse.ok) {
    throw new Error(featureResult.error || 'Could not load Premium settings.');
   }

   featureSettings = featureResult;
  }

`;

html = html.replace(activeAnchor, activeAnchor + "\n" + loadFeatures);

const panel = `
   <div class="section" id="premiumFeatureControls">
    <h2>⚙️ Premium Feature Controls</h2>
    <p class="muted">
     \${active ? 'Configure your Premium features below.' : 'Activate Premium to unlock these controls.'}
    </p>

    <div class="item">
     <h3>📌 Sticky Message</h3>
     <label>Text Channel ID</label>
     <input id="pfStickyChannel" maxlength="20"
      placeholder="Discord channel ID"
      value="\${escapeHTML(String(featureSettings.sticky?.channelId || ''))}"
      \${active ? '' : 'disabled'}
      style="width:100%;padding:12px;margin:8px 0">

     <label>Sticky Message</label>
     <textarea id="pfStickyMessage" maxlength="1800" rows="3"
      placeholder="Enter sticky message"
      \${active ? '' : 'disabled'}
      style="width:100%;padding:12px;margin:8px 0">\${escapeHTML(String(featureSettings.sticky?.message || ''))}</textarea>
     <p class="muted">Leave both fields empty to disable Sticky Message.</p>
    </div>

    <div class="item">
     <h3>⏱️ Scheduled Auto Role</h3>
     <label>Role ID</label>
     <input id="pfAutorole" maxlength="20"
      placeholder="Discord role ID"
      value="\${escapeHTML(String(featureSettings.scheduledAutorole?.roleId || ''))}"
      \${active ? '' : 'disabled'}
      style="width:100%;padding:12px;margin:8px 0">

     <label>Delay in minutes (0–10080)</label>
     <input id="pfAutoroleDelay" type="number" min="0" max="10080"
      value="\${Number(featureSettings.scheduledAutorole?.delayMinutes || 0)}"
      \${active ? '' : 'disabled'}
      style="width:100%;padding:12px;margin:8px 0">
     <p class="muted">Leave Role ID empty to disable Scheduled Auto Role.</p>
    </div>

    <div class="item">
     <h3>🧵 Auto Thread</h3>
     <label>
      <input id="pfAutoThread" type="checkbox"
       \${featureSettings.autoThread ? 'checked' : ''}
       \${active ? '' : 'disabled'}>
      Enable automatic threads
     </label>
    </div>

    <button id="savePremiumFeatures" class="primary"
     \${active ? '' : 'disabled'}>SAVE PREMIUM SETTINGS</button>
    <p id="premiumFeatureMessage" class="muted"></p>
   </div>

`;

html = html.replace(planAnchor, panel + planAnchor);

const handlers = `
  const saveFeaturesButton = document.getElementById('savePremiumFeatures');

  if (saveFeaturesButton) {
   saveFeaturesButton.addEventListener('click', async () => {
    const message = document.getElementById('premiumFeatureMessage');

    const stickyChannelId =
     document.getElementById('pfStickyChannel').value.trim();
    const stickyMessage =
     document.getElementById('pfStickyMessage').value.trim();
    const autoroleRoleId =
     document.getElementById('pfAutorole').value.trim();
    const autoroleDelay =
     Number(document.getElementById('pfAutoroleDelay').value);
    const autoThread =
     document.getElementById('pfAutoThread').checked;

    if (!Number.isInteger(autoroleDelay) ||
        autoroleDelay < 0 || autoroleDelay > 10080) {
     message.textContent = 'Delay must be between 0 and 10080 minutes.';
     return;
    }

    saveFeaturesButton.disabled = true;
    message.textContent = 'Saving Premium settings...';

    try {
     const response = await fetch('/api/premium-features', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({
       guildId,
       stickyChannelId,
       stickyMessage,
       autoroleRoleId,
       autoroleDelay,
       autoThread
      })
     });

     const result = await response.json();
     if (!response.ok) {
      throw new Error(result.error || 'Could not save settings.');
     }

     message.textContent = '✓ ' + result.message;
    } catch (error) {
     message.textContent = 'Error: ' + error.message;
    } finally {
     saveFeaturesButton.disabled = false;
    }
   });
  }

`;

html = html.replace(eventAnchor, handlers + eventAnchor);

fs.writeFileSync(serverPath, server);
fs.writeFileSync(htmlPath, html);

console.log("Premium dashboard controls installed.");
console.log("Backup timestamp:", stamp);
