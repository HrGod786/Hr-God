const path = require("path");
require("dotenv").config({
  path: path.join(__dirname, ".env")
});

const { Pool } = require("pg");

if (!process.env.DATABASE_URL) {
  throw new Error("DATABASE_URL missing");
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
  max: 5,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000
});

async function getAllGuildSettings() {
  const result = await pool.query(
    "SELECT guild_id, settings FROM guild_settings"
  );

  return Object.fromEntries(
    result.rows.map(row => [row.guild_id, row.settings])
  );
}

async function getGuildSettings(guildId) {
  const result = await pool.query(
    "SELECT settings FROM guild_settings WHERE guild_id = $1",
    [String(guildId)]
  );

  return result.rows[0]?.settings || null;
}

async function saveGuildSettings(guildId, settings) {
  await pool.query(
    `INSERT INTO guild_settings (guild_id, settings, updated_at)
     VALUES ($1, $2::jsonb, NOW())
     ON CONFLICT (guild_id)
     DO UPDATE SET settings = EXCLUDED.settings,
                   updated_at = NOW()`,
    [String(guildId), JSON.stringify(settings)]
  );
}

async function updateGuildSettings(guildId, patch) {
  const result = await pool.query(
    `INSERT INTO guild_settings (guild_id, settings, updated_at)
     VALUES ($1, $2::jsonb, NOW())
     ON CONFLICT (guild_id)
     DO UPDATE SET
       settings = guild_settings.settings || EXCLUDED.settings,
       updated_at = NOW()
     RETURNING settings`,
    [String(guildId), JSON.stringify(patch)]
  );

  return result.rows[0].settings;
}

async function updateGuildSettingsAtomic(guildId, updater) {
  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    await client.query(
      `INSERT INTO guild_settings (guild_id, settings)
       VALUES ($1, '{}'::jsonb)
       ON CONFLICT (guild_id) DO NOTHING`,
      [String(guildId)]
    );

    const result = await client.query(
      "SELECT settings FROM guild_settings WHERE guild_id = $1 FOR UPDATE",
      [String(guildId)]
    );

    const current = result.rows[0].settings || {};
    const updated = await updater(
      JSON.parse(JSON.stringify(current))
    );

    await client.query(
      `UPDATE guild_settings
       SET settings = $2::jsonb, updated_at = NOW()
       WHERE guild_id = $1`,
      [String(guildId), JSON.stringify(updated)]
    );

    await client.query("COMMIT");
    return updated;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function updateGuildUserData(guildId, section, userId, updater) {
  return updateGuildSettingsAtomic(guildId, async settings => {
    settings[section] ||= {};
    const key = String(userId);
    const current = settings[section][key] ?? null;
    const updated = await updater(current === null ? null : JSON.parse(JSON.stringify(current)));
    if (updated === null) delete settings[section][key];
    else settings[section][key] = updated;
    return settings;
  });
}
async function closeStorage() {
  await pool.end();
}

module.exports = {
  pool,
  getAllGuildSettings,
  getGuildSettings,
  saveGuildSettings,
  updateGuildSettings,
  updateGuildSettingsAtomic,
  updateGuildUserData,
  closeStorage
};
