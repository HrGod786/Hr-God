require("dotenv").config();
const { spawn } = require("node:child_process");
const path = require("node:path");

const files = ["index.js", "dashboard/server.js"];
const children = files.map(file => {
  const child = spawn(process.execPath, [path.join(__dirname, file)], {
    stdio: "inherit",
    env: process.env
  });

  child.on("error", error => {
    console.error("Process start error:", error.message);
    process.exit(1);
  });

  child.on("exit", code => {
    console.error(file + " exited with code:", code);
    children.forEach(other => {
      if (other !== child) other.kill("SIGTERM");
    });
    process.exit(code || 1);
  });

  return child;
});

process.on("SIGTERM", () => children.forEach(child => child.kill("SIGTERM")));
process.on("SIGINT", () => children.forEach(child => child.kill("SIGINT")));
