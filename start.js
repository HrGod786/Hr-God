require("dotenv").config();

const { spawn } = require("node:child_process");
const path = require("node:path");
const fs = require("node:fs");

const {
  getAllGuildSettings,
  saveGuildSettings,
  closeStorage
} = require("./storage");

const SETTINGS_FILE = path.join(__dirname, "settings.json");
const children = [];
let lastSnapshot = null;
let syncTimer = null;
let syncQueue = Promise.resolve();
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

function syncSettingsToDatabase(force = false) {
  const task = syncQueue.then(async () => {
    const current = readLocalSettings();
    const snapshot = JSON.stringify(current);

    if (!force && snapshot === lastSnapshot) return;

    for (const [guildId, config] of Object.entries(current)) {
      if (!config || typeof config !== "object" || Array.isArray(config)) continue;
      await saveGuildSettings(guildId, config);
    }

    lastSnapshot = snapshot;
    console.log("NEON SETTINGS SYNCED:", Object.keys(current).length, "guilds");
  });

  syncQueue = task.catch(() => {});
  return task;
}

function scheduleRestart(record, reason) {
  if (shuttingDown || record.restartTimer) return;

  record.restartAttempts++;
  const delay = Math.min(
    1000 * (2 ** Math.min(record.restartAttempts - 1, 5)),
    30000
  );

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

  if (syncTimer) {
    clearInterval(syncTimer);
    syncTimer = null;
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
    await syncSettingsToDatabase(true);
  } catch (error) {
    console.error("FINAL NEON SYNC FAILED:", error.message);
    exitCode = 1;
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
  lastSnapshot = JSON.stringify(merged);

  console.log("SETTINGS RESTORED:", Object.keys(merged).length, "guilds");

  startChildren();

  syncTimer = setInterval(() => {
    syncSettingsToDatabase().catch(error => {
      console.error("NEON SYNC ERROR:", error.message);
    });
  }, 2000);
}

process.on("SIGTERM", () => void shutdown(0));
process.on("SIGINT", () => void shutdown(0));

boot().catch(async error => {
  console.error("HR GOD STARTUP FAILED:", error.message);

  try {
    await closeStorage();
  } catch {}

  process.exit(1);
});
