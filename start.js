require("dotenv").config({ override: true });

const { spawn } = require("node:child_process");
const path = require("node:path");
const fs = require("node:fs");

const {
  getAllGuildSettings,
  closeStorage
} = require("./storage");

const SETTINGS_FILE = path.join(__dirname, "settings.json");
const children = [];
let settingsRefreshTimer = null;
let settingsRefreshRunning = false;
let shuttingDown = false;

function readLocalSettings() {
  if (!fs.existsSync(SETTINGS_FILE)) return {};
  const data = JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf8"));
  if (!data || typeof data !== "object" || Array.isArray(data))
    throw new Error("Invalid settings.json format");
  return data;
}

function writeLocalSettings(data) {
  const temp = SETTINGS_FILE + ".bootstrap.tmp";
  fs.writeFileSync(temp, JSON.stringify(data, null, 2));
  fs.renameSync(temp, SETTINGS_FILE);
}


async function refreshSettingsFromNeon() {
  if (shuttingDown || settingsRefreshRunning) return;

  settingsRefreshRunning = true;
  try {
    const databaseSettings = await getAllGuildSettings();
    const localSettings = readLocalSettings();
    const merged = { ...localSettings };

    for (const [guildId, config] of Object.entries(databaseSettings)) {
      merged[guildId] = {
        ...(localSettings[guildId] || {}),
        ...(config || {})
      };
    }

    if (JSON.stringify(merged) !== JSON.stringify(localSettings)) {
      writeLocalSettings(merged);
      console.log("[SETTINGS CACHE] Refreshed from Neon.");
    }
  } catch (error) {
    console.error("[SETTINGS CACHE] Neon refresh failed:", error.message);
  } finally {
    settingsRefreshRunning = false;
  }
}

function scheduleRestart(record, reason) {
  if (shuttingDown || record.restartTimer) return;

  record.restartAttempts++;
  const delay = 60_000;

  console.error(
    record.file,
    "will restart in",
    Math.round(delay / 1000) + "s. Reason:",
    reason
  );

  record.restartTimer = setTimeout(() => {
    record.restartTimer = null;
    startChild(record);
  }, delay);

  record.restartTimer.unref?.();
}

function startChild(record) {
  if (shuttingDown || record.child) return;

  let child;

  try {
    child = spawn(process.execPath, [
      path.join(__dirname, record.file)
    ], {
      stdio: "inherit",
      env: process.env
    });
  } catch (error) {
    scheduleRestart(record, "spawn failed: " + error.message);
    return;
  }

  record.child = child;

  console.log(
    "STARTING CHILD:",
    record.file,
    "PID:",
    child.pid ?? "pending"
  );

  child.once("error", error => {
    console.error(record.file, "process error:", error.message);
  });

  record.stableTimer = setTimeout(() => {
    if (record.child === child) {
      record.restartAttempts = 0;
    }
  }, 60000);

  record.stableTimer.unref?.();

  child.once("close", (code, signal) => {
    if (record.child !== child) return;

    record.child = null;

    if (record.stableTimer) {
      clearTimeout(record.stableTimer);
      record.stableTimer = null;
    }

    if (shuttingDown) return;

    const reason = signal
      ? "signal " + signal
      : "exit code " + (code === null ? "unknown" : code);

    console.error(record.file, "stopped:", reason);
    scheduleRestart(record, reason);
  });
}

function startChildren() {
  for (const file of ["index.js", "dashboard/server.js"]) {
    const record = {
      file,
      child: null,
      restartAttempts: 0,
      restartTimer: null,
      stableTimer: null
    };

    children.push(record);
    startChild(record);
  }
}

async function shutdown(exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;

  if (settingsRefreshTimer) {
    clearInterval(settingsRefreshTimer);
    settingsRefreshTimer = null;
  }

  for (const record of children) {
    if (record.restartTimer) {
      clearTimeout(record.restartTimer);
      record.restartTimer = null;
    }

    if (record.stableTimer) {
      clearTimeout(record.stableTimer);
      record.stableTimer = null;
    }
  }

  const waits = [];

  for (const record of children) {
    const child = record.child;

    if (!child || child.pid == null) continue;
    if (child.exitCode !== null || child.signalCode !== null) continue;

    waits.push(new Promise(resolve => {
      child.once("close", resolve);
      child.kill("SIGTERM");
    }));
  }

  if (waits.length) {
    let timeout;

    await Promise.race([
      Promise.all(waits),
      new Promise(resolve => {
        timeout = setTimeout(resolve, 8000);
      })
    ]);

    if (timeout) clearTimeout(timeout);
  }

  try {
    await closeStorage();
  } catch (error) {
    console.error("DATABASE CLOSE ERROR:", error.message);
  }

  process.exit(exitCode);
}

async function boot() {
  console.log("Loading settings from Neon...");

  const databaseSettings = await getAllGuildSettings();
  const localSettings = readLocalSettings();

  const merged = { ...localSettings };

  for (const [guildId, config] of Object.entries(databaseSettings)) {
    merged[guildId] = {
      ...(localSettings[guildId] || {}),
      ...(config || {})
    };
  }

  writeLocalSettings(merged);

  console.log("SETTINGS RESTORED:", Object.keys(merged).length, "guilds");

  startChildren();

  settingsRefreshTimer = setInterval(() => {
    void refreshSettingsFromNeon();
  }, 5000);

  settingsRefreshTimer.unref?.();

}

process.on("SIGTERM", () => void shutdown(0));
process.on("SIGINT", () => void shutdown(0));

boot().catch(async error => {
  console.error("HR NEXORA STARTUP FAILED:", error.message);

  try {
    await closeStorage();
  } catch {}

  process.exit(1);
});
