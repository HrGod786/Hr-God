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

  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error("Invalid settings.json format");
  }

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

function startChildren() {
  for (const file of ["index.js", "dashboard/server.js"]) {
    const child = spawn(process.execPath, [path.join(__dirname, file)], {
      stdio: "inherit",
      env: process.env
    });

    children.push({ file, child });

    child.on("error", error => {
      console.error(file, "startup error:", error.message);
      void shutdown(1);
    });

    child.on("exit", code => {
      if (!shuttingDown) {
        console.error(file, "exited with code:", code);
        void shutdown(code || 1);
      }
    });
  }
}

async function shutdown(exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;

  if (syncTimer) clearInterval(syncTimer);

  for (const item of children) {
    if (item.child.exitCode === null) {
      item.child.kill("SIGTERM");
    }
  }

  const waits = children
    .filter(item => item.child.exitCode === null)
    .map(item => new Promise(resolve => item.child.once("exit", resolve)));

  if (waits.length) {
    await Promise.race([
      Promise.all(waits),
      new Promise(resolve => setTimeout(resolve, 8000))
    ]);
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
