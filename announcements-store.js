const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const FILE = path.join(__dirname, "announcements.json");
const LOCK_FILE = FILE + ".lock";

function readAnnouncements() {
  if (!fs.existsSync(FILE)) return [];

  const data = JSON.parse(fs.readFileSync(FILE, "utf8"));

  if (!Array.isArray(data)) {
    throw new Error("Announcements storage must contain a JSON array.");
  }

  return data;
}

function writeAnnouncements(items) {
  if (!Array.isArray(items)) {
    throw new Error("Announcements data must be an array.");
  }

  const tempFile = FILE + "." + process.pid + "." + crypto.randomUUID() + ".tmp";

  try {
    fs.writeFileSync(tempFile, JSON.stringify(items, null, 2), {
      encoding: "utf8",
      flag: "wx"
    });

    fs.renameSync(tempFile, FILE);
  } finally {
    if (fs.existsSync(tempFile)) {
      fs.unlinkSync(tempFile);
    }
  }
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function withAnnouncementLock(callback) {
  const token = crypto.randomUUID();
  const startedAt = Date.now();
  let fd = null;

  while (fd === null) {
    try {
      fd = fs.openSync(LOCK_FILE, "wx");
      fs.writeFileSync(fd, JSON.stringify({
        pid: process.pid,
        token,
        createdAt: Date.now()
      }));
    } catch (error) {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch {}
        fd = null;
      }

      if (error.code !== "EEXIST") throw error;

      try {
        const lock = JSON.parse(fs.readFileSync(LOCK_FILE, "utf8"));
        const pid = Number(lock.pid);

        if (Number.isInteger(pid) && pid > 0) {
          try {
            process.kill(pid, 0);
          } catch (processError) {
            if (processError.code === "ESRCH") {
              fs.unlinkSync(LOCK_FILE);
              continue;
            }
          }
        }
      } catch (readError) {
        if (readError.code === "ENOENT") continue;

        try {
          const stats = fs.statSync(LOCK_FILE);
          if (Date.now() - stats.mtimeMs > 30000) {
            fs.unlinkSync(LOCK_FILE);
            continue;
          }
        } catch (statError) {
          if (statError.code === "ENOENT") continue;
        }
      }

      if (Date.now() - startedAt > 15000) {
        throw new Error("Timed out waiting for announcement storage lock.");
      }

      await delay(50);
    }
  }

  try {
    return await callback();
  } finally {
    try { fs.closeSync(fd); } catch {}

    try {
      const current = JSON.parse(fs.readFileSync(LOCK_FILE, "utf8"));
      if (current.token === token) fs.unlinkSync(LOCK_FILE);
    } catch (error) {
      if (error.code !== "ENOENT") {
        console.error("Announcement lock cleanup error:", error.message);
      }
    }
  }
}

module.exports = {
  readAnnouncements,
  writeAnnouncements,
  withAnnouncementLock
};
