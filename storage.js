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
     DO UPDATE SET
       settings = (jsonb_set(
         jsonb_set(
           jsonb_set(
             jsonb_set(
               jsonb_set(
                 jsonb_set(
                   EXCLUDED.settings,
                   '{levelingData}',
                   COALESCE(EXCLUDED.settings->'levelingData', '{}'::jsonb)
                   || COALESCE(guild_settings.settings->'levelingData', '{}'::jsonb),
                   true
                 ),
                 '{welcomeBanner}',
                 COALESCE(guild_settings.settings->'welcomeBanner', EXCLUDED.settings->'welcomeBanner', 'null'::jsonb),
                 true
               ),
               '{leaveBannerFile}',
               COALESCE(guild_settings.settings->'leaveBannerFile', EXCLUDED.settings->'leaveBannerFile', 'null'::jsonb),
               true
             ),
             '{welcomeEmoji}',
             COALESCE(guild_settings.settings->'welcomeEmoji', EXCLUDED.settings->'welcomeEmoji', 'null'::jsonb),
             true
           ),
           '{leaveEmoji}',
           COALESCE(guild_settings.settings->'leaveEmoji', EXCLUDED.settings->'leaveEmoji', 'null'::jsonb),
           true
         ),
         '{logs}',
         COALESCE(EXCLUDED.settings->'logs', '{}'::jsonb) ||
         CASE
           WHEN guild_settings.settings #> '{logs,banAnnouncement,emoji}' IS NOT NULL
             OR guild_settings.settings #> '{logs,banAnnouncement,bannerFile}' IS NOT NULL
           THEN jsonb_build_object(
             'banAnnouncement',
             COALESCE(EXCLUDED.settings #> '{logs,banAnnouncement}', '{}'::jsonb) ||
             jsonb_strip_nulls(jsonb_build_object(
               'emoji', guild_settings.settings #> '{logs,banAnnouncement,emoji}',
               'bannerFile', guild_settings.settings #> '{logs,banAnnouncement,bannerFile}'
             ))
           )
           ELSE '{}'::jsonb
         END,
         true
       )) || CASE
         WHEN guild_settings.settings->>'bannerColor' IS NOT NULL
         THEN jsonb_build_object('bannerColor', guild_settings.settings->'bannerColor')
         ELSE '{}'::jsonb
       END,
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


let notificationDedupeTableReady = null;

async function claimNotificationEvent(eventKey, ttlMs = 120000) {
  if (!notificationDedupeTableReady) {
    notificationDedupeTableReady = pool.query(`
      CREATE TABLE IF NOT EXISTS hr_god_notification_dedupe (
        event_key TEXT PRIMARY KEY,
        claimed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `).catch(error => {
      notificationDedupeTableReady = null;
      throw error;
    });
  }

  await notificationDedupeTableReady;

  const result = await pool.query(`
    INSERT INTO hr_god_notification_dedupe (event_key, claimed_at)
    VALUES ($1, NOW())
    ON CONFLICT (event_key)
    DO UPDATE SET claimed_at = NOW()
    WHERE hr_god_notification_dedupe.claimed_at
      < NOW() - ($2::bigint * INTERVAL '1 millisecond')
    RETURNING event_key
  `, [String(eventKey), Number(ttlMs)]);

  return result.rowCount === 1;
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

let analyticsTableReady = null;

async function ensureAnalyticsTable() {
  if (!analyticsTableReady) {
    analyticsTableReady = pool.query(`
      CREATE TABLE IF NOT EXISTS hr_god_analytics_daily (
        guild_id TEXT NOT NULL,
        day DATE NOT NULL,
        messages BIGINT NOT NULL DEFAULT 0,
        joins BIGINT NOT NULL DEFAULT 0,
        leaves BIGINT NOT NULL DEFAULT 0,
        member_count BIGINT,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (guild_id, day)
      )
    `).catch(error => {
      analyticsTableReady = null;
      throw error;
    });
  }
  await analyticsTableReady;
}

async function recordGuildAnalytics(guildId, metric, amount = 1, memberCount = null) {
  const columns = {
    messages: "messages",
    joins: "joins",
    leaves: "leaves"
  };
  const column = columns[metric];
  if (!column) throw new Error("Invalid analytics metric");

  const safeAmount = Math.max(0, Math.floor(Number(amount) || 0));
  if (!safeAmount && memberCount == null) return;

  await ensureAnalyticsTable();

  await pool.query(`
    INSERT INTO hr_god_analytics_daily
      (guild_id, day, ${column}, member_count, updated_at)
    VALUES ($1, CURRENT_DATE, $2, $3, NOW())
    ON CONFLICT (guild_id, day)
    DO UPDATE SET
      ${column} = hr_god_analytics_daily.${column} + EXCLUDED.${column},
      member_count = COALESCE(EXCLUDED.member_count, hr_god_analytics_daily.member_count),
      updated_at = NOW()
  `, [
    String(guildId),
    safeAmount,
    Number.isFinite(Number(memberCount)) && memberCount != null
      ? Math.max(0, Math.floor(Number(memberCount)))
      : null
  ]);
}

async function getGuildAnalytics(guildId, days = 30) {
  const safeDays = Math.min(90, Math.max(1, Math.floor(Number(days) || 30)));
  await ensureAnalyticsTable();

  const result = await pool.query(`
    SELECT
      TO_CHAR(day, 'YYYY-MM-DD') AS date,
      messages::bigint AS messages,
      joins::bigint AS joins,
      leaves::bigint AS leaves,
      member_count::bigint AS member_count
    FROM hr_god_analytics_daily
    WHERE guild_id = $1
      AND day >= CURRENT_DATE - ($2::int - 1)
    ORDER BY day ASC
  `, [String(guildId), safeDays]);

  return result.rows.map(row => ({
    date: row.date,
    messages: Number(row.messages) || 0,
    joins: Number(row.joins) || 0,
    leaves: Number(row.leaves) || 0,
    memberCount: row.member_count == null ? null : Number(row.member_count)
  }));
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
  claimNotificationEvent,
  updateGuildUserData,
  recordGuildAnalytics,
  getGuildAnalytics,
  closeStorage
};
