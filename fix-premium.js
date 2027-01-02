const fs = require("fs");
const file = "premium-features.js";
let s = fs.readFileSync(file, "utf8");

function section(start, end, replacement, label) {
  const a = s.indexOf(start);
  const b = s.indexOf(end, a);
  if (a < 0 || b < 0) throw new Error("Missing section: " + label);
  s = s.slice(0, a) + replacement + "\n\n" + s.slice(b);
  console.log("OK:", label);
}

if (!s.includes("const stickyLocks = new Set();")) {
  s = s.replace(
    "const activity = new Map();",
    "const activity = new Map();\nconst stickyLocks = new Set();\nconst threadCooldown = new Map();"
  );
}

section(
  "async function handleMessage(message) {",
  "async function handleMemberJoin(member) {",
`async function handleMessage(message) {
  if (!message.guild || message.author.bot || message.webhookId) return;

  const data = activity.get(message.guild.id) || { messages: 0, members: 0, started: Date.now() };
  data.messages++;
  activity.set(message.guild.id, data);

  if (!(await premium(message.guild.id))) return;
  const c = await config(message.guild.id);
  const pf = c.premiumFeatures || {};

  if (pf.autoThread === true && typeof message.startThread === "function") {
    const key = message.guild.id + ":" + message.channel.id;
    const last = threadCooldown.get(key) || 0;
    if (Date.now() - last >= 10 * 60 * 1000 &&
        !message.hasThread && !message.flags?.has?.("HasThread")) {
      threadCooldown.set(key, Date.now());
      message.startThread({
        name: ("Discussion • " + message.author.username).slice(0, 100),
        autoArchiveDuration: 1440
      }).catch(() => threadCooldown.delete(key));
    }
  }

  const sticky = pf.sticky;
  if (sticky?.channelId === message.channelId && sticky.message &&
      !stickyLocks.has(message.channelId)) {
    stickyLocks.add(message.channelId);
    try {
      if (sticky.lastMessageId) {
        await message.channel.messages.delete(sticky.lastMessageId).catch(() => {});
      }
      const sent = await message.channel.send({ content: sticky.message });
      await updateGuildSettingsAtomic(message.guild.id, settings => {
        settings.premiumFeatures ||= {};
        if (settings.premiumFeatures.sticky?.channelId === message.channelId) {
          settings.premiumFeatures.sticky.lastMessageId = sent.id;
        }
        return settings;
      });
    } catch (e) {
      console.error("Premium sticky:", e.message);
    } finally {
      stickyLocks.delete(message.channelId);
    }
  }
}`,
  "message handlers"
);

section(
  "async function handleMemberJoin(member) {",
  "async function startScheduler(client) {",
`async function handleMemberJoin(member) {
  const d = activity.get(member.guild.id) || { messages: 0, members: 0, started: Date.now() };
  d.members++;
  activity.set(member.guild.id, d);

  if (!(await premium(member.guild.id))) return;
  const c = await config(member.guild.id);
  const rule = c.premiumFeatures?.scheduledAutorole;
  if (!rule?.roleId) return;

  const delay = Math.max(0, Math.min(10080, Number(rule.delayMinutes) || 0)) * 60000;
  await updateGuildSettingsAtomic(member.guild.id, settings => {
    settings.premiumFeatures ||= {};
    settings.premiumFeatures.autoroleJobs ||= [];
    settings.premiumFeatures.autoroleJobs.push({
      memberId: member.id,
      roleId: rule.roleId,
      runAt: Date.now() + delay
    });
    return settings;
  });
}`,
  "persistent autorole jobs"
);

const schedulerAnchor = "        const today = new Date();";
if (!s.includes(schedulerAnchor)) throw new Error("Scheduler anchor missing");

if (!s.includes("// Process persisted autorole jobs")) {
  s = s.replace(
    schedulerAnchor,
`        // Process persisted autorole jobs
        const jobs = Array.isArray(pf.autoroleJobs) ? pf.autoroleJobs : [];
        const pendingJobs = [];
        for (const job of jobs) {
          if (Number(job.runAt) > Date.now()) {
            pendingJobs.push(job);
            continue;
          }
          try {
            const member = await guild.members.fetch(job.memberId).catch(() => null);
            if (!member) continue;
            const role = await guild.roles.fetch(job.roleId).catch(() => null);
            const botMember = guild.members.me;
            if (role && !role.managed && botMember &&
                botMember.permissions.has(PermissionFlagsBits.ManageRoles) &&
                role.position < botMember.roles.highest.position &&
                !member.roles.cache.has(role.id)) {
              await member.roles.add(role, "Premium scheduled autorole");
            }
          } catch (e) {
            console.error("Premium scheduled autorole:", e.message);
          }
        }
        if (pendingJobs.length !== jobs.length) {
          await save(guild.id, "autoroleJobs", pendingJobs);
        }

        const today = new Date();`
  );
  console.log("OK: autorole scheduler");
}

const oldBirthday = 'if (!/^(0[1-9]|1[0-2])-(0[1-9]|[12]\\\\d|3[01])$/.test(date)) {';
if (s.includes(oldBirthday)) {
  s = s.replace(oldBirthday,
`const parts = date.match(/^(0[1-9]|1[0-2])-(0[1-9]|[12]\\d|3[01])$/);
      const validDate = parts &&
        new Date(2024, Number(parts[1]) - 1, Number(parts[2])).getMonth() === Number(parts[1]) - 1 &&
        new Date(2024, Number(parts[1]) - 1, Number(parts[2])).getDate() === Number(parts[2]);
      if (!validDate) {`);
  console.log("OK: birthday validation");
}

const oldBackup = 'const safe = JSON.stringify({ guildId: i.guildId, exportedAt: new Date().toISOString(), settings: c }, null, 2);';
if (s.includes(oldBackup)) {
  s = s.replace(oldBackup,
`const redact = value => {
        if (Array.isArray(value)) return value.map(redact);
        if (!value || typeof value !== "object") return value;
        const out = {};
        for (const [key, val] of Object.entries(value)) {
          out[key] = /token|password|secret|api.?key|private.?key/i.test(key)
            ? "[REDACTED]" : redact(val);
        }
        return out;
      };
      const safe = JSON.stringify({
        guildId: i.guildId,
        exportedAt: new Date().toISOString(),
        settings: redact(c)
      }, null, 2);`);
  console.log("OK: backup redaction");
}

const backup = file + ".before-fix-" + Date.now() + ".bak";
fs.copyFileSync(file, backup);
fs.writeFileSync(file, s);
console.log("Backup:", backup);
console.log("Patch saved.");
