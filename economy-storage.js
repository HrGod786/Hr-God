const {
  getGuildSettings,
  updateGuildUserData
} = require("./storage");

async function handleEconomyAction(guildId, userId, action, amount = 0) {
  const guildSettings = await getGuildSettings(guildId) || {};
  const config = guildSettings.economy || {};

  if (config.enabled === false) return { status: "disabled", config };

  if (["deposit", "withdraw"].includes(action) && config.bankEnabled === false) {
    return { status: "bank_disabled", config };
  }

  const createAccount = () => ({
    wallet: Math.max(0, Number(config.startingBalance ?? 1000) || 0),
    bank: 0,
    dailyAt: 0,
    workAt: 0
  });

  if (action === "balance") {
    const account = guildSettings.economyData?.[String(userId)] || createAccount();
    return {
      status: "ok",
      account: {
        ...account,
        wallet: Math.max(0, Number(account.wallet) || 0),
        bank: Math.max(0, Number(account.bank) || 0)
      },
      config
    };
  }

  if (["deposit", "withdraw"].includes(action) &&
      (!Number.isSafeInteger(amount) || amount < 1)) {
    return { status: "invalid_amount", config };
  }

  let status = "ok";
  let reward = 0;
  let remaining = 0;

  const updated = await updateGuildUserData(
    guildId,
    "economyData",
    userId,
    current => {
      const account = current && typeof current === "object"
        ? { ...current }
        : createAccount();

      account.wallet = Math.max(0, Number(account.wallet) || 0);
      account.bank = Math.max(0, Number(account.bank) || 0);

      if (action === "daily") {
        remaining = 86400000 - (Date.now() - Number(account.dailyAt || 0));
        if (remaining > 0) {
          status = "cooldown";
          return account;
        }
        reward = Math.max(0, Number(config.dailyReward) || 0);
        account.wallet += reward;
        account.dailyAt = Date.now();
      } else if (action === "work") {
        const cooldown = Math.max(5, Number(config.workCooldown) || 60) * 1000;
        remaining = cooldown - (Date.now() - Number(account.workAt || 0));
        if (remaining > 0) {
          status = "cooldown";
          return account;
        }
        const min = Math.max(0, Number(config.workMin) || 0);
        const max = Math.max(min, Number(config.workMax) || min);
        reward = Math.floor(Math.random() * (max - min + 1)) + min;
        account.wallet += reward;
        account.workAt = Date.now();
      } else if (action === "deposit") {
        if (amount > account.wallet) {
          status = "insufficient_wallet";
          return account;
        }
        account.wallet -= amount;
        account.bank += amount;
      } else if (action === "withdraw") {
        if (amount > account.bank) {
          status = "insufficient_bank";
          return account;
        }
        account.bank -= amount;
        account.wallet += amount;
      }

      return account;
    }
  );

  return {
    status,
    reward,
    remaining,
    account: updated.economyData?.[String(userId)] || createAccount(),
    config
  };
}

module.exports = { handleEconomyAction };
