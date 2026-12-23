const TelegramBot = require('node-telegram-bot-api');
const { createClient } = require('@supabase/supabase-js');
const WebSocket = require('ws');
const fs = require('node:fs');
const path = require('node:path');

const requiredEnv = [
  'BOT_TOKEN',
  'SUPABASE_URL',
  'SUPABASE_SERVICE_ROLE_KEY',
  'ADMIN_ID',
  'CARD_NUMBER',
  'CARD_BANK',
];

for (const name of requiredEnv) {
  if (!process.env[name]) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
}

const adminId = process.env.ADMIN_ID;
if (!/^\d+$/.test(adminId)) {
  throw new Error('ADMIN_ID must be a Telegram numeric ID');
}

const defaultPackages = [
  { stars: 100, price: 10 },
  { stars: 500, price: 50 },
  { stars: 1000, price: 100 },
  { stars: 5000, price: 500 },
];
const defaultCollectiblePrices = { four: 50, five: 30, long: 39 };

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY,
  { realtime: { transport: WebSocket } },
);
const title = '<b>HINGE · Магазин</b>';
const dataFile = process.env.BOT_DATA_PATH || path.join(__dirname, 'bot-data.json');

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function loadStore() {
  try {
    const parsed = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
    if (!isRecord(parsed) || !isRecord(parsed.orders)) {
      throw new Error('Bot data file must contain an orders object');
    }
    return { orders: parsed.orders };
  } catch (error) {
    if (error.code === 'ENOENT') return { orders: {} };
    throw new Error(`Unable to load bot data from ${dataFile}`, { cause: error });
  }
}

const legacyStore = loadStore();

const bot = new TelegramBot(process.env.BOT_TOKEN, { polling: false });
const botCommands = [
  { command: 'start', description: 'Открыть магазин' },
  { command: 'buy', description: 'Купить звёзды' },
  { command: 'balance', description: 'Показать баланс' },
  { command: 'history', description: 'История операций' },
  { command: 'unlink', description: 'Отвязать аккаунт Hinge' },
  { command: 'promo', description: 'Активировать промокод' },
  { command: 'help', description: 'Помощь по магазину' },
];
const adminCommand = { command: 'admin', description: 'Админ-панель' };
const telegramConfiguration = bot.setMyCommands(botCommands)
  .then(() => bot.setMyCommands(
    [...botCommands, adminCommand],
    { scope: { type: 'chat', chat_id: Number(adminId) } },
  ))
  .then(() => bot.setChatMenuButton({ menu_button: { type: 'commands' } }))
  .catch((error) => console.error('Failed to configure Telegram command menu:', error));

const awaitingAccount = new Set();
const awaitingAmount = new Set();
const awaitingCollectibleUsername = new Set();
const adminInputStates = new Map();
const reviewingOrders = new Set();
const redeemingPromos = new Set();
const processedCallbackIds = new Set();
const paymentRequests = new Map();
const completedPaymentOrderIds = new Set();
const activeOrderStatuses = [
  'pending_payment',
  'awaiting_review',
  'processing',
  'balance_updated',
  'manual_review',
];
const collectibleOrderType = 'collectible_username';
const hingeUrl = 'https://hinge.co';
const divider = '<code>━━━━━━━━━━━━━━━━</code>';

const menuKeyboard = {
  inline_keyboard: [
    [{ text: '⭐ Баланс', callback_data: 'balance' }, { text: '💎 Купить звёзды', callback_data: 'buy' }],
    [{ text: '🏷️ Купить юзернейм', callback_data: 'collectible_buy' }, { text: '📜 История', callback_data: 'history' }],
    [{ text: '👤 Профиль', callback_data: 'profile' }, { text: '🌐 Открыть Hinge · SOON', url: hingeUrl }],
  ],
};

const balanceKeyboard = {
  inline_keyboard: [
    [{ text: '💎 Купить', callback_data: 'buy' }, { text: '📜 История', callback_data: 'history' }],
    [{ text: '🏠 Меню', callback_data: 'menu' }],
  ],
};

const menuButton = {
  inline_keyboard: [[{ text: '🏠 Меню', callback_data: 'menu' }]],
};

const profileKeyboard = {
  inline_keyboard: [
    [{ text: '🔓 Отвязать аккаунт', callback_data: 'unlink' }],
    [{ text: '🏠 Меню', callback_data: 'menu' }],
  ],
};

const adminMenuKeyboard = {
  inline_keyboard: [
    [{ text: '🏷️ Цены юзернеймов', callback_data: 'admin:username_prices' }],
    [{ text: '💎 Цены на звёзды', callback_data: 'admin:star_packages' }],
    [{ text: '🏷️ Коллекционные юзернеймы', callback_data: 'admin:collectibles:0' }],
    [{ text: '🧾 Заказы', callback_data: 'admin:orders:0' }],
    [{ text: '🏠 Меню', callback_data: 'menu' }],
  ],
};

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function getTelegramId(msg) {
  return String(msg.from.id);
}

function getTelegramIdNumber(telegramId) {
  const numericId = Number(telegramId);
  if (!Number.isSafeInteger(numericId) || numericId <= 0) {
    throw new Error('Invalid Telegram user ID');
  }
  return numericId;
}

function markPaymentCompleted(orderId) {
  completedPaymentOrderIds.add(orderId);
  if (completedPaymentOrderIds.size > 10000) {
    completedPaymentOrderIds.delete(completedPaymentOrderIds.values().next().value);
  }
}

function isAdmin(telegramId) {
  return String(telegramId) === adminId;
}

function getMenuKeyboard(telegramId) {
  const keyboard = {
    inline_keyboard: menuKeyboard.inline_keyboard.map((row) => [...row]),
  };
  if (isAdmin(telegramId)) {
    keyboard.inline_keyboard.push([{ text: '🛠️ Админка', callback_data: 'admin' }]);
  }
  return keyboard;
}

async function getBotSetting(key, fallback) {
  const { data, error } = await supabase
    .from('bot_settings')
    .select('value')
    .eq('key', key)
    .maybeSingle();

  if (error) throw error;
  return data?.value ?? fallback;
}

async function saveBotSetting(key, value) {
  const { error } = await supabase
    .from('bot_settings')
    .upsert(
      { key, value, updated_at: new Date().toISOString() },
      { onConflict: 'key' },
    );

  if (error) throw error;
}

function normalizeStarPackages(value) {
  if (!Array.isArray(value)) return defaultPackages;
  if (value.length === 0) return defaultPackages;
  const normalized = value.map((item) => ({
    stars: Number(item?.stars),
    price: Number(item?.price),
  }));
  if (
    normalized.some((item) => (
      !Number.isSafeInteger(item.stars) ||
      item.stars <= 0 ||
      !Number.isSafeInteger(item.price) ||
      item.price <= 0
    ))
  ) {
    return defaultPackages;
  }
  return normalized;
}

async function getStarPackages() {
  const value = await getBotSetting('star_packages', defaultPackages);
  return normalizeStarPackages(value);
}

async function getCollectiblePrices() {
  const value = await getBotSetting('collectible_prices', defaultCollectiblePrices);
  if (!isRecord(value)) return defaultCollectiblePrices;
  const prices = {
    four: Number(value.four),
    five: Number(value.five),
    long: Number(value.long),
  };
  if (Object.values(prices).some((price) => !Number.isSafeInteger(price) || price <= 0)) {
    return defaultCollectiblePrices;
  }
  return prices;
}

async function getLinkedProfileId(telegramId) {
  const { data: link, error: linkError } = await supabase
    .from('bot_links')
    .select('profile_id')
    .eq('telegram_id', getTelegramIdNumber(telegramId))
    .maybeSingle();

  if (linkError) throw linkError;

  return link?.profile_id || null;
}

async function getLinkedUser(telegramId) {
  const profileId = await getLinkedProfileId(telegramId);
  if (!profileId) return null;

  const { data: profile, error } = await supabase
    .from('profiles')
    .select('id, username, display_name')
    .eq('id', profileId)
    .maybeSingle();

  if (error) throw error;
  if (!profile) return null;

  const { data: wallet, error: walletError } = await supabase
    .from('star_wallets')
    .select('balance')
    .eq('user_id', profile.id)
    .maybeSingle();

  if (walletError) throw walletError;
  return { ...profile, balance: wallet?.balance ?? 0 };
}

async function getOrderById(orderId) {
  const { data, error } = await supabase
    .from('bot_orders')
    .select('*')
    .eq('id', orderId)
    .maybeSingle();

  if (error) throw error;
  return data;
}

async function getActiveOrder(telegramId) {
  const { data, error } = await supabase
    .from('bot_orders')
    .select('*')
    .eq('telegram_id', getTelegramIdNumber(telegramId))
    .in('status', activeOrderStatuses)
    .maybeSingle();

  if (error) throw error;
  return data;
}

async function updateOrder(orderId, changes, expectedStatus = null) {
  let update = supabase
    .from('bot_orders')
    .update(changes)
    .eq('id', orderId);

  if (expectedStatus) update = update.eq('status', expectedStatus);

  const { data, error } = await update.select('*').maybeSingle();
  if (error) throw error;
  return data;
}

async function migrateLegacyOrders() {
  const { error: tableError } = await supabase
    .from('bot_orders')
    .select('id')
    .limit(1);

  if (tableError) throw tableError;

  const legacyOrders = Object.values(legacyStore.orders);
  for (const order of legacyOrders) {
    const { data: existingOrder, error: lookupError } = await supabase
      .from('bot_orders')
      .select('id')
      .eq('id', order.id)
      .maybeSingle();

    if (lookupError) throw lookupError;
    if (existingOrder) continue;

    const { error: insertError } = await supabase
      .from('bot_orders')
      .insert({
        id: order.id,
        profile_id: order.profile_id,
        telegram_id: getTelegramIdNumber(order.telegram_id),
        username: order.username || null,
        package_stars: order.package_stars,
        amount_rub: order.amount_rub,
        status: order.status,
        created_at: order.created_at,
        reviewed_by: order.reviewed_by || null,
        reviewed_at: order.reviewed_at || null,
      });

    if (insertError?.code === '23505') {
      console.warn(`Legacy order ${order.id} skipped because an active order already exists.`);
      continue;
    }
    if (insertError) throw insertError;
  }
}

function isIgnorableMessageEditError(error) {
  const description = [
    error?.response?.body?.description,
    error?.message,
  ].filter(Boolean).join('\n');
  return /message (?:can't be edited|is not modified)/i.test(description);
}

async function editReplyMarkupIfChanged(message, replyMarkup) {
  if (JSON.stringify(message.reply_markup ?? null) === JSON.stringify(replyMarkup)) {
    return;
  }

  try {
    await bot.editMessageReplyMarkup(replyMarkup, {
      chat_id: message.chat.id,
      message_id: message.message_id,
    });
  } catch (error) {
    if (isIgnorableMessageEditError(error)) return;
    throw error;
  }
}

async function showMenu(chatId, prompt = '', telegramId = null) {
  const text = `${title}\n${divider}\n✨ Выберите раздел магазина:${prompt ? `\n${prompt}` : ''}`;
  if (!text.trim()) return;

  await bot.sendMessage(chatId, text, {
    parse_mode: 'HTML',
    reply_markup: getMenuKeyboard(telegramId),
  });
}

async function findHingeUser(account) {
  const username = account.replace(/^@/, '');
  if (!/^[\w.]{1,32}$/.test(username)) return null;

  const { data, error } = await supabase
    .from('profiles')
    .select('id, username, display_name')
    .eq('username', username)
    .maybeSingle();

  if (error) throw error;
  return data;
}

async function bindAccount(msg, account) {
  const telegramId = getTelegramId(msg);
  const user = await findHingeUser(account);

  if (!user) {
    await bot.sendMessage(
      msg.chat.id,
      'Не нашёл аккаунт Hinge. Проверьте @username и попробуйте ещё раз.',
    );
    return;
  }

  const { data: existingLink, error: existingLinkError } = await supabase
    .from('bot_links')
    .select('telegram_id')
    .eq('profile_id', user.id)
    .maybeSingle();

  if (existingLinkError) throw existingLinkError;

  if (existingLink && String(existingLink.telegram_id) !== telegramId) {
    await bot.sendMessage(
      msg.chat.id,
      'Этот аккаунт Hinge уже привязан к другому Telegram-аккаунту.',
    );
    return;
  }

  const { error: bindError } = await supabase
    .from('bot_links')
    .upsert(
      { telegram_id: getTelegramIdNumber(telegramId), profile_id: user.id },
      { onConflict: 'telegram_id' },
    );

  if (bindError) throw bindError;

  awaitingAccount.delete(telegramId);
  await bot.sendMessage(
    msg.chat.id,
    `${title}\n\n✅ Аккаунт${user.username ? ` <b>@${escapeHtml(user.username)}</b>` : ''} привязан.`,
    { parse_mode: 'HTML', reply_markup: getMenuKeyboard(telegramId) },
  );
}

async function unlinkAccount(chatId, telegramId) {
  const profileId = await getLinkedProfileId(telegramId);
  if (!profileId) {
    await bot.sendMessage(chatId, 'Аккаунт Hinge не привязан.');
    return;
  }

  const { error } = await supabase
    .from('bot_links')
    .delete()
    .eq('telegram_id', getTelegramIdNumber(telegramId));

  if (error) throw error;

  awaitingAccount.delete(telegramId);
  await bot.sendMessage(
    chatId,
    '✅ Аккаунт Hinge отвязан.',
    { reply_markup: getMenuKeyboard(telegramId) },
  );
}

async function showBalance(chatId, telegramId) {
  const user = await getLinkedUser(telegramId);
  if (!user) {
    awaitingAccount.add(telegramId);
    await bot.sendMessage(chatId, 'Сначала отправьте @username аккаунта Hinge.');
    return;
  }

  await bot.sendMessage(
    chatId,
    `${title}\n${divider}\n` +
      `⭐ Баланс: <b>${escapeHtml(user.balance)}</b> звёзд\n` +
      `${divider}\nПусть ваш следующий матч будет ближе ✨`,
    { parse_mode: 'HTML', reply_markup: balanceKeyboard },
  );
}

async function showHistory(chatId, telegramId) {
  const user = await getLinkedUser(telegramId);
  if (!user) {
    awaitingAccount.add(telegramId);
    await bot.sendMessage(chatId, 'Сначала привяжите аккаунт Hinge через /start.');
    return;
  }

  const { data: transactions, error } = await supabase
    .from('star_transactions')
    .select('amount, reason, created_at')
    .eq('user_id', user.id)
    .order('created_at', { ascending: false })
    .limit(10);

  if (error) throw error;

  const entries = (transactions || []).map((transaction) => {
    const amount = Number(transaction.amount);
    const sign = amount > 0 ? '+' : '';
    const date = new Date(transaction.created_at).toLocaleString('ru-RU');
    const reason = String(transaction.reason ?? '').trim();
    const label = /^purchase$/i.test(reason)
      ? 'Покупка'
      : /^promo(?::|$)/i.test(reason)
        ? 'Введён промокод'
        : 'Начисление звёзд';
    return `• <b>${sign}${escapeHtml(amount)} ⭐</b> — ${escapeHtml(label)}\n  <i>${escapeHtml(date)}</i>`;
  });
  const history = entries.length ? entries.join('\n') : 'Пока операций нет. Ваши звёзды только начинают путь ✨';

  await bot.sendMessage(
    chatId,
    `${title}\n${divider}\n📜 <b>Последние операции</b>\n\n${history}\n${divider}`,
    { parse_mode: 'HTML', reply_markup: menuButton },
  );
}

async function showProfile(chatId, telegramId) {
  const user = await getLinkedUser(telegramId);
  if (!user) {
    awaitingAccount.add(telegramId);
    await bot.sendMessage(chatId, 'Сначала привяжите аккаунт Hinge через /start.');
    return;
  }

  await bot.sendMessage(
    chatId,
    `${title}\n${divider}\n👤 <b>Профиль</b>\n\n` +
      `Имя: ${escapeHtml(user.display_name || 'Не указано')}\n` +
      `Username: ${user.username ? `@${escapeHtml(user.username)}` : 'Не указан'}\n` +
      `ID: <code>${escapeHtml(user.id)}</code>\n` +
      `⭐ Баланс: <b>${escapeHtml(user.balance)}</b>\n${divider}`,
      { parse_mode: 'HTML', reply_markup: profileKeyboard },
  );
}

async function showPackages(chatId, telegramId) {
  const user = await getLinkedUser(telegramId);
  if (!user) {
    awaitingAccount.add(telegramId);
    await bot.sendMessage(chatId, 'Сначала отправьте @username аккаунта Hinge.');
    return;
  }

  const currentPackages = await getStarPackages();
  const rows = currentPackages.map((item, index) => [
    {
      text: `${item.stars} ⭐ — ${item.price} ₽`,
      callback_data: `pkg:${index}`,
    },
  ]);
  rows.push([{ text: '✏️ Свое количество', callback_data: 'custom_buy' }]);
  rows.push([{ text: '🏠 Меню', callback_data: 'menu' }]);

  await bot.sendMessage(
    chatId,
    `${title}\n${divider}\n💎 <b>Выберите пакет звёзд</b>\n` +
      'Ниже доступны настроенные пакеты.',
    { parse_mode: 'HTML', reply_markup: { inline_keyboard: rows } },
  );
}

function getCustomStarsPrice(stars, currentPackages) {
  const exactPackage = currentPackages.find((item) => item.stars === stars);
  if (exactPackage) return exactPackage.price;

  const referencePackage = currentPackages.reduce((closest, item) => (
    Math.abs(item.stars - stars) < Math.abs(closest.stars - stars) ? item : closest
  ));
  return Math.ceil(stars * referencePackage.price / referencePackage.stars);
}

async function promptCustomAmount(chatId, telegramId) {
  const user = await getLinkedUser(telegramId);
  if (!user) {
    awaitingAccount.add(telegramId);
    await bot.sendMessage(chatId, 'Сначала привяжите аккаунт Hinge через /start.');
    return;
  }

  awaitingAmount.add(telegramId);
  awaitingCollectibleUsername.delete(telegramId);
  await bot.sendMessage(
    chatId,
    `${title}\n${divider}\n✏️ Отправьте целое количество звёзд.\n` +
      'Цена рассчитывается пропорционально актуальным пакетам и округляется вверх до рубля.',
    { parse_mode: 'HTML', reply_markup: menuButton },
  );
}

async function promptCollectibleUsername(chatId, telegramId) {
  const user = await getLinkedUser(telegramId);
  if (!user) {
    awaitingAccount.add(telegramId);
    await bot.sendMessage(chatId, 'Сначала привяжите аккаунт Hinge через /start.');
    return;
  }

  awaitingAmount.delete(telegramId);
  awaitingAccount.delete(telegramId);
  awaitingCollectibleUsername.add(telegramId);
  await bot.sendMessage(
    chatId,
    `${title}\n${divider}\n🏷️ <b>Коллекционный юзернейм</b>\n` +
      'Отправьте желаемый юзернейм (минимум 4 символа). Цена зависит от длины: ' +
      '4 символа — 50 ₽, 5 символов — 30 ₽, больше 5 — 39 ₽.',
    { parse_mode: 'HTML', reply_markup: menuButton },
  );
}

async function getCollectibleUsernamePrice(username) {
  const length = Array.from(username).length;
  const prices = await getCollectiblePrices();
  if (length === 4) return prices.four;
  if (length === 5) return prices.five;
  return prices.long;
}

function escapeLikePattern(value) {
  return value.replace(/[\\%_]/g, '\\$&');
}

async function findCollectibleUsername(username) {
  const { data, error } = await supabase
    .from('collectible_usernames')
    .select('username, owner_id')
    .ilike('username', escapeLikePattern(username))
    .maybeSingle();

  if (error) throw error;
  return data;
}

function isMissingCollectiblePriceColumn(error) {
  const details = [error?.message, error?.details, error?.hint]
    .filter(Boolean)
    .join('\n');

  return /\bprice\b/i.test(details) && (
    error?.code === 'PGRST204' ||
    (error?.code === '42703' && /\bprice\b/i.test(details)) ||
    /could not find the ['"]?price['"]? column|column ['"]?price['"]? .* does not exist/i.test(details)
  );
}

async function insertCollectibleUsername(username, profileId, price) {
  const withPrice = await supabase
    .from('collectible_usernames')
    .insert({
      username,
      owner_id: profileId,
      price,
      purchased_at: new Date().toISOString(),
    })
    .select('username, owner_id')
    .single();

  if (!isMissingCollectiblePriceColumn(withPrice.error)) return withPrice;

  return supabase
    .from('collectible_usernames')
    .insert({
      username,
      owner_id: profileId,
      purchased_at: new Date().toISOString(),
    })
    .select('username, owner_id')
    .single();
}

async function assignCollectibleUsername(username, profileId, price) {
  const existing = await findCollectibleUsername(username);
  if (existing?.owner_id && existing.owner_id !== profileId) return false;
  if (existing?.owner_id === profileId) return true;

  if (existing) {
    let update = supabase
      .from('collectible_usernames')
      .update({ owner_id: profileId })
      .eq('username', existing.username);
    update = existing.owner_id === null
      ? update.is('owner_id', null)
      : update.eq('owner_id', profileId);

    const { data, error } = await update
      .select('username, owner_id')
      .maybeSingle();
    if (error) throw error;
    if (data?.owner_id === profileId) return true;

    const latest = await findCollectibleUsername(username);
    return latest?.owner_id === profileId;
  }

  const { data, error } = await insertCollectibleUsername(username, profileId, price);

  if (error?.code === '23505') {
    const latest = await findCollectibleUsername(username);
    return latest?.owner_id === profileId;
  }
  if (error) throw error;
  return data?.owner_id === profileId;
}

async function createCollectibleOrder(chatId, telegramId, submittedUsername) {
  const desiredUsername = submittedUsername.trim().replace(/^@/, '');
  if (Array.from(desiredUsername).length < 4) {
    await bot.sendMessage(chatId, 'Минимум 4 символа');
    return;
  }
  if (!desiredUsername || /\s/.test(desiredUsername)) {
    await bot.sendMessage(chatId, 'Отправьте юзернейм без пробелов.');
    return;
  }
  awaitingCollectibleUsername.delete(String(telegramId));

  const user = await getLinkedUser(telegramId);
  if (!user) {
    awaitingAccount.add(telegramId);
    await bot.sendMessage(chatId, 'Сначала привяжите аккаунт Hinge через /start.');
    return;
  }

  const activeOrder = await getActiveOrder(telegramId);
  if (activeOrder) {
    if (
      activeOrder.purchase_type === collectibleOrderType &&
      String(activeOrder.collectible_username).toLowerCase() === desiredUsername.toLowerCase()
    ) {
      await showOrder(chatId, activeOrder);
      return activeOrder.id;
    }

    await bot.sendMessage(
      chatId,
      '⏳ У вас уже есть активный заказ. Завершите его перед созданием нового.',
      { reply_markup: menuButton },
    );
    return;
  }

  const existingUsername = await findCollectibleUsername(desiredUsername);
  if (existingUsername?.owner_id) {
    await bot.sendMessage(chatId, `❌ Юзернейм @${escapeHtml(desiredUsername)} занят.`);
    return;
  }

  const orderData = {
    profile_id: user.id,
    telegram_id: getTelegramIdNumber(telegramId),
    username: user.username,
    purchase_type: collectibleOrderType,
    collectible_username: desiredUsername,
    package_stars: null,
    amount_rub: await getCollectibleUsernamePrice(desiredUsername),
    status: 'pending_payment',
    created_at: new Date().toISOString(),
  };
  const { data: order, error } = await supabase
    .from('bot_orders')
    .insert(orderData)
    .select('*')
    .single();

  if (error?.code === '23505') {
    const conflictingUsername = await findCollectibleUsername(desiredUsername);
    if (conflictingUsername?.owner_id) {
      await bot.sendMessage(chatId, `❌ Юзернейм @${escapeHtml(desiredUsername)} занят.`);
      return;
    }
    const latestOrder = await getActiveOrder(telegramId);
    if (latestOrder) {
      await bot.sendMessage(
        chatId,
        '⏳ У вас уже есть активный заказ. Завершите его перед созданием нового.',
        { reply_markup: menuButton },
      );
      return;
    }
    throw error;
  }
  if (error) throw error;

  await showOrder(chatId, order);
  return order.id;
}

async function createOrder(chatId, telegramId, packageIndex, customStars = null) {
  const currentPackages = await getStarPackages();
  const selectedPackage = customStars === null
    ? currentPackages[packageIndex]
    : { stars: customStars, price: getCustomStarsPrice(customStars, currentPackages) };
  if (!selectedPackage) throw new Error('Unknown stars package');

  const user = await getLinkedUser(telegramId);
  if (!user) {
    await bot.sendMessage(chatId, 'Сначала привяжите аккаунт Hinge через /start.');
    return;
  }

  const existingOrder = await getActiveOrder(telegramId);
  if (existingOrder) {
    await showOrder(chatId, existingOrder);
    return existingOrder.id;
  }

  const newOrder = {
    profile_id: user.id,
    username: user.username,
    telegram_id: getTelegramIdNumber(telegramId),
    package_stars: selectedPackage.stars,
    amount_rub: selectedPackage.price,
    status: 'pending_payment',
    created_at: new Date().toISOString(),
  };

  const { data: order, error } = await supabase
    .from('bot_orders')
    .insert(newOrder)
    .select('*')
    .single();

  if (error?.code === '23505') {
    const activeOrder = await getActiveOrder(telegramId);
    if (!activeOrder) throw error;
    await showOrder(chatId, activeOrder);
    return activeOrder.id;
  }
  if (error) throw error;

  await showOrder(chatId, order);
  return order.id;
}

async function showOrder(chatId, order) {
  if (order.status !== 'pending_payment') {
    const description =
      order.purchase_type === collectibleOrderType
        ? `Юзернейм @${escapeHtml(order.collectible_username)} — ${Number(order.amount_rub).toLocaleString('ru-RU')} ₽`
        : `Пакет ${Number(order.package_stars).toLocaleString('ru-RU')} ⭐ за ${Number(order.amount_rub).toLocaleString('ru-RU')} ₽`;
    const message = order.status === 'manual_review'
      ? `⚠️ ${description} требует ручной проверки администратором. Новый заказ пока нельзя создать.`
      : order.status === 'awaiting_review'
        ? `⏳ ${description} уже передан администратору на проверку. Новая заявка не создана.`
        : `⏳ ${description} уже обрабатывается. Новая заявка не создана.`;
    await bot.sendMessage(chatId, message, { reply_markup: menuButton });
    return;
  }

  const packageDetails = order.purchase_type === collectibleOrderType
    ? `🏷️ Юзернейм: <b>@${escapeHtml(order.collectible_username)}</b>\n`
    : `💎 Пакет: <b>${Number(order.package_stars).toLocaleString('ru-RU')} звёзд</b>\n`;

  await bot.sendMessage(
    chatId,
    `${title}\n${divider}\n` +
      packageDetails +
      `💰 К оплате: <b>${Number(order.amount_rub).toLocaleString('ru-RU')} ₽</b>\n` +
      `${divider}\n` +
      `Переведите сумму на карту:\n` +
      `🏦 ${escapeHtml(process.env.CARD_BANK)}\n` +
      `💳 <code>${escapeHtml(process.env.CARD_NUMBER)}</code>\n\n` +
      'После перевода нажмите кнопку ниже. Звёзды будут начислены после проверки платежа.',
    {
      parse_mode: 'HTML',
      reply_markup: {
        inline_keyboard: [
          [
            { text: '✅ Я перевёл', callback_data: `paid:${order.id}` },
            { text: '❌ Отменить', callback_data: `cancel:${order.id}` },
          ],
          [{ text: '🏠 Меню', callback_data: 'menu' }],
        ],
      },
    },
  );
}

async function notifyAdmin(order) {
  const username = order.username
    ? `@${escapeHtml(order.username)}`
    : 'не указан';
  const purchaseDetails = order.purchase_type === collectibleOrderType
    ? `🏷️ Коллекционный юзернейм: <b>@${escapeHtml(order.collectible_username)}</b>\n`
    : `💎 Пакет: <b>${order.package_stars} звёзд</b>\n`;

  await bot.sendMessage(
    adminId,
    `${title}\n\n` +
      `🧾 Запрос на проверку оплаты\n` +
      `👤 Hinge: ${username} (ID: <code>${escapeHtml(order.profile_id)}</code>)\n` +
      `Telegram ID: <code>${escapeHtml(order.telegram_id)}</code>\n` +
      purchaseDetails +
      `💰 Сумма: <b>${order.amount_rub} ₽</b>\n` +
      `Заказ: <code>${escapeHtml(order.id)}</code>`,
    {
      parse_mode: 'HTML',
      reply_markup: {
        inline_keyboard: [[
          { text: '✅ Подтвердить', callback_data: `review:approve:${order.id}` },
          { text: '❌ Отклонить', callback_data: `review:reject:${order.id}` },
        ]],
      },
    },
  );
}

async function processPaymentSent(chatId, telegramId, orderId) {
  const existing = await getOrderById(orderId);
  if (!existing || String(existing.telegram_id) !== String(telegramId)) {
    await bot.sendMessage(chatId, 'Заказ не найден или он принадлежит другому пользователю.');
    return;
  }

  if (existing.status !== 'pending_payment') {
    if (existing.status === 'awaiting_review') {
      markPaymentCompleted(orderId);
      return;
    }
    await bot.sendMessage(chatId, 'Этот заказ уже обработан.');
    return;
  }

  const awaitingReview = await updateOrder(
    orderId,
    { status: 'awaiting_review' },
    'pending_payment',
  );
  if (!awaitingReview) {
    const latestOrder = await getOrderById(orderId);
    if (latestOrder?.status === 'awaiting_review') {
      markPaymentCompleted(orderId);
      return;
    }
    await bot.sendMessage(chatId, 'Этот заказ уже обработан.');
    return;
  }

  try {
    await notifyAdmin(awaitingReview);
  } catch (error) {
    await updateOrder(orderId, { status: 'pending_payment' }, 'awaiting_review');
    throw error;
  }

  await bot.sendMessage(
    chatId,
    '✅ Спасибо! Я передал информацию администратору. После проверки оплаты звёзды появятся на балансе.',
    { reply_markup: menuButton },
  );
  markPaymentCompleted(orderId);
}

async function markPaymentSent(query, orderId) {
  const chatId = query.message.chat.id;
  const telegramId = String(query.from.id);
  if (completedPaymentOrderIds.has(orderId)) {
    await editReplyMarkupIfChanged(query.message, { inline_keyboard: [] });
    return;
  }

  const activeRequest = paymentRequests.get(orderId);
  if (activeRequest) {
    await activeRequest;
    return;
  }

  const request = processPaymentSent(chatId, telegramId, orderId);
  paymentRequests.set(orderId, request);
  try {
    await request;
    await editReplyMarkupIfChanged(query.message, { inline_keyboard: [] });
  } finally {
    paymentRequests.delete(orderId);
  }
}

async function cancelOrder(query, orderId) {
  const chatId = query.message.chat.id;
  const telegramId = String(query.from.id);
  const existing = await getOrderById(orderId);
  if (!existing || String(existing.telegram_id) !== String(telegramId)) {
    await bot.sendMessage(chatId, 'Заказ не найден или он принадлежит другому пользователю.');
    return;
  }

  if (existing.status !== 'pending_payment') {
    await bot.sendMessage(chatId, 'Этот заказ уже нельзя отменить.');
    return;
  }

  const cancelled = await updateOrder(
    orderId,
    { status: 'cancelled' },
    'pending_payment',
  );
  if (!cancelled) {
    await bot.sendMessage(chatId, 'Этот заказ уже обработан.');
    return;
  }

  await bot.sendMessage(
    chatId,
    '✅ Заказ отменён. Теперь можно создать новый.',
    { reply_markup: getMenuKeyboard(telegramId) },
  );
  await editReplyMarkupIfChanged(query.message, { inline_keyboard: [] });
}

async function incrementWalletBalance(profileId, amount) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const { data: wallet, error: readError } = await supabase
      .from('star_wallets')
      .select('balance')
      .eq('user_id', profileId)
      .maybeSingle();

    if (readError) throw readError;
    if (!wallet) throw new Error(`Star wallet not found for profile ${profileId}`);

    const balance = Number(wallet.balance);
    if (!Number.isSafeInteger(balance)) {
      throw new Error(`Invalid star balance for profile ${profileId}`);
    }

    let update = supabase
      .from('star_wallets')
      .update({ balance: balance + amount })
      .eq('user_id', profileId);

    update = wallet.balance === null
      ? update.is('balance', null)
      : update.eq('balance', wallet.balance);

    const { data: updatedWallet, error: updateError } = await update
      .select('balance')
      .maybeSingle();

    if (updateError) throw updateError;
    if (updatedWallet) return balance + amount;
  }

  throw new Error(`Star wallet changed repeatedly for profile ${profileId}`);
}

async function insertStarTransaction(profileId, amount, reason = 'purchase') {
  const { error } = await supabase
    .from('star_transactions')
    .insert({ user_id: profileId, amount, reason });

  if (error) throw error;
}

async function getPromoRedemption(code, profileId) {
  const { data, error } = await supabase
    .from('promo_redemptions')
    .select('status, stars_awarded')
    .eq('code', code)
    .eq('profile_id', profileId)
    .maybeSingle();

  if (error) throw error;
  return data;
}

async function setPromoRedemptionStatus(code, profileId, status) {
  const { error } = await supabase
    .from('promo_redemptions')
    .update({ status })
    .eq('code', code)
    .eq('profile_id', profileId);

  if (error) throw error;
}

async function redeemPromo(chatId, telegramId, submittedCode) {
  const user = await getLinkedUser(telegramId);
  if (!user) {
    awaitingAccount.add(telegramId);
    await bot.sendMessage(chatId, 'Сначала привяжите аккаунт Hinge через /start.');
    return;
  }

  const code = submittedCode.trim().toUpperCase();
  if (!/^[A-Z0-9_-]{1,64}$/.test(code)) {
    await bot.sendMessage(chatId, 'Проверьте код. Допустимы латинские буквы, цифры, дефис и подчёркивание.');
    return;
  }
  if (redeemingPromos.has(`${code}:${user.id}`)) {
    await bot.sendMessage(chatId, '⏳ Промокод уже обрабатывается.');
    return;
  }

  redeemingPromos.add(`${code}:${user.id}`);
  try {
    const { data: promo, error: promoError } = await supabase
      .from('promo_codes')
      .select('code, stars, is_active, expires_at')
      .eq('code', code)
      .maybeSingle();

    if (promoError) throw promoError;
    if (!promo || !promo.is_active) {
      await bot.sendMessage(chatId, 'Промокод не найден или уже не активен.');
      return;
    }

    if (promo.expires_at && Date.parse(promo.expires_at) <= Date.now()) {
      await bot.sendMessage(chatId, 'Срок действия этого промокода истёк.');
      return;
    }

    const stars = Number(promo.stars);
    if (!Number.isSafeInteger(stars) || stars <= 0) {
      throw new Error(`Invalid stars value for promo code ${code}`);
    }

    let redemption = await getPromoRedemption(code, user.id);
    if (redemption?.status === 'redeemed') {
      await bot.sendMessage(chatId, 'Вы уже активировали этот промокод.');
      return;
    }
    if (redemption?.status === 'manual_review' || redemption?.status === 'processing') {
      await bot.sendMessage(
        chatId,
        '⚠️ Активация требует проверки администратором. Повторно вводить код не нужно.',
      );
      return;
    }

    if (!redemption) {
      const { error: insertError } = await supabase
        .from('promo_redemptions')
        .insert({
          code,
          profile_id: user.id,
          stars_awarded: stars,
          status: 'processing',
        });

      if (insertError?.code === '23505') {
        redemption = await getPromoRedemption(code, user.id);
        if (redemption?.status !== 'balance_updated') {
          await bot.sendMessage(chatId, 'Этот промокод уже был использован или сейчас обрабатывается.');
          return;
        }
      } else if (insertError) {
        throw insertError;
      } else {
        redemption = { status: 'processing', stars_awarded: stars };
      }
    }

    if (redemption.status === 'processing') {
      try {
        await incrementWalletBalance(user.id, redemption.stars_awarded);
        await setPromoRedemptionStatus(code, user.id, 'balance_updated');
      } catch (error) {
        await setPromoRedemptionStatus(code, user.id, 'manual_review');
        console.error(`Promo redemption requires manual review for ${code}:`, error);
        await bot.sendMessage(
          adminId,
          `⚠️ Промокод ${escapeHtml(code)} для профиля <code>${escapeHtml(user.id)}</code> требует ручной проверки.`,
          { parse_mode: 'HTML' },
        );
        await bot.sendMessage(chatId, 'Не удалось надёжно активировать промокод. Администратор проверит операцию.');
        return;
      }
      redemption = { status: 'balance_updated', stars_awarded: redemption.stars_awarded };
    }

    const reason = `promo:${code}`;
    if (redemption.status === 'balance_updated') {
      const { data: existingTransaction, error: transactionLookupError } = await supabase
        .from('star_transactions')
        .select('id')
        .eq('user_id', user.id)
        .eq('reason', reason)
        .maybeSingle();

      if (transactionLookupError) throw transactionLookupError;
      if (!existingTransaction) {
        await insertStarTransaction(user.id, redemption.stars_awarded, reason);
      }
      await setPromoRedemptionStatus(code, user.id, 'redeemed');
    }

    await bot.sendMessage(
      chatId,
      `${title}\n${divider}\n🎁 <b>Промокод активирован!</b>\n` +
        `На баланс начислено <b>${escapeHtml(redemption.stars_awarded)} ⭐</b>`,
      { parse_mode: 'HTML', reply_markup: menuButton },
    );
  } finally {
    redeemingPromos.delete(`${code}:${user.id}`);
  }
}

async function reviewOrder(query, action, orderId) {
  if (String(query.from.id) !== adminId) {
    await bot.sendMessage(query.message.chat.id, 'Эта кнопка доступна только администратору.');
    return;
  }

  const order = await getOrderById(orderId);
  if (!order) {
    await bot.sendMessage(query.message.chat.id, 'Заказ не найден.');
    return;
  }
  if (reviewingOrders.has(orderId)) {
    await bot.sendMessage(query.message.chat.id, 'Заказ уже обрабатывается.');
    return;
  }

  reviewingOrders.add(orderId);
  try {
    if (action === 'reject') {
      if (order.status !== 'awaiting_review') {
        await bot.sendMessage(query.message.chat.id, 'Этот заказ уже обработан или требует проверки.');
        return;
      }

      const rejectedOrder = await updateOrder(
        orderId,
        {
          status: 'rejected',
          reviewed_by: String(query.from.id),
          reviewed_at: new Date().toISOString(),
        },
        'awaiting_review',
      );
      if (!rejectedOrder) {
        await bot.sendMessage(query.message.chat.id, 'Этот заказ уже обработан или требует проверки.');
        return;
      }

      await bot.sendMessage(
        rejectedOrder.telegram_id,
        rejectedOrder.purchase_type === collectibleOrderType
          ? '❌ Покупку коллекционного юзернейма отклонили. Если это ошибка, свяжитесь с поддержкой.'
          : '❌ Оплату не удалось подтвердить. Звёзды не начислены. Если это ошибка, свяжитесь с поддержкой.',
        { reply_markup: menuButton },
      );
      await bot.sendMessage(
        query.message.chat.id,
        rejectedOrder.purchase_type === collectibleOrderType
          ? `❌ Заказ на @${escapeHtml(rejectedOrder.collectible_username)} отклонён.`
          : '❌ Заказ отклонён. Звёзды не начислены.',
      );
    } else if (order.purchase_type === collectibleOrderType) {
      const expectedStatus = order.status === 'manual_review'
        ? 'manual_review'
        : 'awaiting_review';
      if (!['awaiting_review', 'manual_review'].includes(order.status)) {
        await bot.sendMessage(query.message.chat.id, 'Заказ уже обрабатывается или обработан.');
        return;
      }

      const processingOrder = await updateOrder(
        orderId,
        { status: 'processing' },
        expectedStatus,
      );
      if (!processingOrder) {
        await bot.sendMessage(query.message.chat.id, 'Заказ уже обрабатывается или обработан.');
        return;
      }

      let claimed;
      try {
        claimed = await assignCollectibleUsername(
          processingOrder.collectible_username,
          processingOrder.profile_id,
          processingOrder.amount_rub,
        );
      } catch (error) {
        await updateOrder(orderId, { status: 'manual_review' }, 'processing');
        throw error;
      }

      if (!claimed) {
        const rejectedOrder = await updateOrder(
          orderId,
          {
            status: 'rejected',
            reviewed_by: String(query.from.id),
            reviewed_at: new Date().toISOString(),
          },
          'processing',
        );
        if (rejectedOrder) {
          await bot.sendMessage(
            rejectedOrder.telegram_id,
            `❌ Юзернейм @${escapeHtml(rejectedOrder.collectible_username)} занят. Оплата не подтверждена; свяжитесь с поддержкой.`,
            { reply_markup: menuButton },
          );
          await bot.sendMessage(query.message.chat.id, '❌ Юзернейм уже занят, заказ отклонён.');
          await editReplyMarkupIfChanged(query.message, { inline_keyboard: [] });
        }
        return;
      }

      const approvedOrder = await updateOrder(
        orderId,
        {
          status: 'approved',
          reviewed_by: String(query.from.id),
          reviewed_at: new Date().toISOString(),
        },
        'processing',
      );
      if (!approvedOrder) {
        throw new Error(`Could not persist approved status for collectible order ${orderId}`);
      }

      await bot.sendMessage(
        approvedOrder.telegram_id,
        `✅ Коллекционный юзернейм @${escapeHtml(approvedOrder.collectible_username)} закреплён за вашим аккаунтом!`,
        { reply_markup: menuButton },
      );
      await bot.sendMessage(
        query.message.chat.id,
        `✅ Юзернейм @${escapeHtml(approvedOrder.collectible_username)} закреплён за покупателем.`,
      );
    } else {
      let currentOrder = order;

      if (currentOrder.status === 'awaiting_review') {
        currentOrder = await updateOrder(
          orderId,
          { status: 'processing' },
          'awaiting_review',
        );
        if (!currentOrder) {
          await bot.sendMessage(query.message.chat.id, 'Заказ уже обрабатывается или обработан.');
          return;
        }

        try {
          await incrementWalletBalance(currentOrder.profile_id, currentOrder.package_stars);
        } catch (error) {
          await updateOrder(orderId, { status: 'manual_review' }, 'processing');
          console.error(`Wallet update requires manual review for order ${orderId}:`, error);
          await bot.sendMessage(
            query.message.chat.id,
            `⚠️ Не удалось надёжно обновить баланс для заказа ${orderId}. Проверьте кошелёк вручную; повторное подтверждение заблокировано.`,
          );
          return;
        }

        currentOrder = await updateOrder(
          orderId,
          { status: 'balance_updated' },
          'processing',
        );
        if (!currentOrder) {
          throw new Error(`Could not persist balance-updated status for order ${orderId}`);
        }
      } else if (currentOrder.status !== 'balance_updated') {
        await bot.sendMessage(
          query.message.chat.id,
          currentOrder.status === 'processing' || currentOrder.status === 'manual_review'
            ? '⚠️ Заказ требует ручной сверки. Не подтверждайте его повторно.'
            : 'Этот заказ уже обработан.',
        );
        return;
      }

      await insertStarTransaction(currentOrder.profile_id, currentOrder.package_stars);
      const approvedOrder = await updateOrder(orderId, {
        status: 'approved',
        reviewed_by: String(query.from.id),
        reviewed_at: new Date().toISOString(),
      }, 'balance_updated');
      if (!approvedOrder) {
        await bot.sendMessage(query.message.chat.id, 'Заказ уже обработан.');
        return;
      }

      await bot.sendMessage(
        approvedOrder.telegram_id,
        `✅ Звёзды зачислены!\nНа баланс добавлено ${approvedOrder.package_stars} ⭐`,
        { reply_markup: menuButton },
      );
      await bot.sendMessage(
        query.message.chat.id,
        `✅ Заказ подтверждён: начислено ${approvedOrder.package_stars} звёзд.`,
      );
    }

    await editReplyMarkupIfChanged(query.message, { inline_keyboard: [] });
  } finally {
    reviewingOrders.delete(orderId);
  }
}

function formatAdminStatus(status) {
  const labels = {
    pending_payment: 'Ожидает оплаты',
    awaiting_review: 'На проверке',
    processing: 'Обрабатывается',
    balance_updated: 'Баланс обновлён',
    approved: 'Подтверждён',
    rejected: 'Отклонён',
    cancelled: 'Отменён',
    manual_review: 'Ручная проверка',
  };
  return labels[status] || status;
}

function parsePositiveInteger(value) {
  if (!/^\d+$/.test(String(value).trim())) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

async function requireAdmin(chatId, telegramId) {
  if (isAdmin(telegramId)) return true;
  await bot.sendMessage(chatId, 'Нет доступа.');
  return false;
}

async function showAdminMenu(chatId, telegramId) {
  if (!await requireAdmin(chatId, telegramId)) return;
  await bot.sendMessage(
    chatId,
    `${title}\n${divider}\n🛠️ <b>Админ-панель</b>\nВыберите раздел.`,
    { parse_mode: 'HTML', reply_markup: adminMenuKeyboard },
  );
}

async function showAdminUsernamePrices(chatId, telegramId) {
  if (!await requireAdmin(chatId, telegramId)) return;
  const prices = await getCollectiblePrices();
  await bot.sendMessage(
    chatId,
    `${title}\n${divider}\n🏷️ <b>Цены на юзернеймы</b>\n\n` +
      `4 символа — <b>${prices.four} ₽</b>\n` +
      `5 символов — <b>${prices.five} ₽</b>\n` +
      `Больше 5 — <b>${prices.long} ₽</b>`,
    {
      parse_mode: 'HTML',
      reply_markup: {
        inline_keyboard: [
          [{ text: `4 символа: ${prices.four} ₽`, callback_data: 'admin:username_price:four' }],
          [{ text: `5 символов: ${prices.five} ₽`, callback_data: 'admin:username_price:five' }],
          [{ text: `Больше 5: ${prices.long} ₽`, callback_data: 'admin:username_price:long' }],
          [{ text: '⬅️ Админка', callback_data: 'admin:menu' }],
        ],
      },
    },
  );
}

async function showAdminStarPackages(chatId, telegramId) {
  if (!await requireAdmin(chatId, telegramId)) return;
  const currentPackages = await getStarPackages();
  const rows = currentPackages.map((item, index) => [
    { text: `${item.stars} ⭐ — ${item.price} ₽`, callback_data: `admin:pkg_edit:${index}` },
    { text: '🗑️', callback_data: `admin:pkg_delete:${index}` },
  ]);
  rows.push([{ text: '➕ Добавить пакет', callback_data: 'admin:pkg_add' }]);
  rows.push([{ text: '⬅️ Админка', callback_data: 'admin:menu' }]);

  await bot.sendMessage(
    chatId,
    `${title}\n${divider}\n💎 <b>Цены на звёзды</b>\nНажмите пакет для редактирования.`,
    { parse_mode: 'HTML', reply_markup: { inline_keyboard: rows } },
  );
}

async function showAdminCollectibles(chatId, telegramId, page = 0) {
  if (!await requireAdmin(chatId, telegramId)) return;
  const { data, error } = await supabase
    .from('collectible_usernames')
    .select('username, owner_id, price, purchased_at')
    .order('username', { ascending: true });

  if (error) throw error;
  const rows = data || [];
  const pageSize = 5;
  const currentPage = Math.max(0, Number(page) || 0);
  const offset = currentPage * pageSize;
  const visible = rows.slice(offset, offset + pageSize);
  const buttons = visible.map((row) => [{
    text: `@${row.username}${row.owner_id ? ' · выдан' : ' · свободен'}`,
    callback_data: `admin:collectible:${row.username}`,
  }]);

  const navigation = [];
  if (offset > 0) {
    navigation.push({ text: '⬅️ Назад', callback_data: `admin:collectibles:${currentPage - 1}` });
  }
  if (offset + pageSize < rows.length) {
    navigation.push({ text: 'Вперёд ➡️', callback_data: `admin:collectibles:${currentPage + 1}` });
  }
  if (navigation.length) buttons.push(navigation);
  buttons.push([{ text: '⬅️ Админка', callback_data: 'admin:menu' }]);

  const list = visible.length
    ? visible.map((row) => (
      `• @${escapeHtml(row.username)} — ${row.owner_id ? 'выдан' : 'свободен'}`
    )).join('\n')
    : 'Записей нет.';

  await bot.sendMessage(
    chatId,
    `${title}\n${divider}\n🏷️ <b>Коллекционные юзернеймы</b>\nВсего: ${rows.length}\n\n${list}`,
    { parse_mode: 'HTML', reply_markup: { inline_keyboard: buttons } },
  );
}

async function showAdminCollectibleDetail(chatId, telegramId, username) {
  if (!await requireAdmin(chatId, telegramId)) return;
  const { data, error } = await supabase
    .from('collectible_usernames')
    .select('username, owner_id, price, purchased_at')
    .eq('username', username)
    .maybeSingle();

  if (error) throw error;
  if (!data) {
    await bot.sendMessage(chatId, 'Запись не найдена.');
    return;
  }

  const purchasedAt = data.purchased_at
    ? new Date(data.purchased_at).toISOString()
    : 'не указана';
  await bot.sendMessage(
    chatId,
    `${title}\n${divider}\n🏷️ <b>@${escapeHtml(data.username)}</b>\n\n` +
      `Владелец: <code>${escapeHtml(data.owner_id || 'свободен')}</code>\n` +
      `Цена: <b>${escapeHtml(data.price ?? 'не указана')}</b> ₽\n` +
      `Дата покупки: <code>${escapeHtml(purchasedAt)}</code>`,
    {
      parse_mode: 'HTML',
      reply_markup: {
        inline_keyboard: [
          [{ text: '👤 Выдать профилю', callback_data: `admin:collectible_grant:${username}` }],
          [{ text: '🔓 Забрать', callback_data: `admin:collectible_take:${username}` }],
          [{ text: '✏️ Изменить цену', callback_data: `admin:collectible_price:${username}` }],
          [{ text: '📅 Изменить дату', callback_data: `admin:collectible_date:${username}` }],
          [{ text: '🗑️ Удалить запись', callback_data: `admin:collectible_delete:${username}` }],
          [{ text: '⬅️ К списку', callback_data: 'admin:collectibles:0' }],
        ],
      },
    },
  );
}

async function showAdminOrders(chatId, telegramId, page = 0) {
  if (!await requireAdmin(chatId, telegramId)) return;
  const { data, error } = await supabase
    .from('bot_orders')
    .select('*')
    .order('created_at', { ascending: false });

  if (error) throw error;
  const rows = data || [];
  const pageSize = 5;
  const currentPage = Math.max(0, Number(page) || 0);
  const offset = currentPage * pageSize;
  const visible = rows.slice(offset, offset + pageSize);
  const buttons = visible.map((order) => [{
    text: `${formatAdminStatus(order.status)} · ${order.id.slice(0, 8)}`,
    callback_data: `admin:order:${order.id}`,
  }]);

  const navigation = [];
  if (offset > 0) {
    navigation.push({ text: '⬅️ Назад', callback_data: `admin:orders:${currentPage - 1}` });
  }
  if (offset + pageSize < rows.length) {
    navigation.push({ text: 'Вперёд ➡️', callback_data: `admin:orders:${currentPage + 1}` });
  }
  if (navigation.length) buttons.push(navigation);
  buttons.push([{ text: '⬅️ Админка', callback_data: 'admin:menu' }]);

  const list = visible.length
    ? visible.map((order) => (
      `• <code>${escapeHtml(order.id.slice(0, 8))}</code> — ${escapeHtml(formatAdminStatus(order.status))}`
    )).join('\n')
    : 'Заказов нет.';

  await bot.sendMessage(
    chatId,
    `${title}\n${divider}\n🧾 <b>Заказы</b>\nВсего: ${rows.length}\n\n${list}`,
    { parse_mode: 'HTML', reply_markup: { inline_keyboard: buttons } },
  );
}

async function showAdminOrderDetail(chatId, telegramId, orderId) {
  if (!await requireAdmin(chatId, telegramId)) return;
  const order = await getOrderById(orderId);
  if (!order) {
    await bot.sendMessage(chatId, 'Заказ не найден.');
    return;
  }

  const purchase = order.purchase_type === collectibleOrderType
    ? `🏷️ Юзернейм: <b>@${escapeHtml(order.collectible_username)}</b>`
    : `💎 Звёзды: <b>${escapeHtml(order.package_stars)}</b>`;
  const buttons = [];
  if (order.status === 'awaiting_review') {
    buttons.push([
      { text: '✅ Подтвердить', callback_data: `review:approve:${order.id}` },
      { text: '❌ Отклонить', callback_data: `review:reject:${order.id}` },
    ]);
  } else if (order.status === 'manual_review' && order.purchase_type === collectibleOrderType) {
    buttons.push([{ text: '✅ Подтвердить', callback_data: `review:approve:${order.id}` }]);
  }
  buttons.push([{ text: '⬅️ К заказам', callback_data: 'admin:orders:0' }]);

  await bot.sendMessage(
    chatId,
    `${title}\n${divider}\n🧾 <b>Заказ</b>\n\n` +
      `ID: <code>${escapeHtml(order.id)}</code>\n` +
      `Статус: <b>${escapeHtml(formatAdminStatus(order.status))}</b>\n` +
      `${purchase}\n` +
      `Сумма: <b>${escapeHtml(order.amount_rub)} ₽</b>\n` +
      `Hinge ID: <code>${escapeHtml(order.profile_id)}</code>\n` +
      `Telegram ID: <code>${escapeHtml(order.telegram_id)}</code>\n` +
      `Создан: <code>${escapeHtml(order.created_at)}</code>`,
    { parse_mode: 'HTML', reply_markup: { inline_keyboard: buttons } },
  );
}

async function processAdminInput(chatId, telegramId, text) {
  const state = adminInputStates.get(telegramId);
  if (!state || !isAdmin(telegramId)) return false;

  if (state.type === 'username_price') {
    const price = parsePositiveInteger(text);
    if (!price) {
      await bot.sendMessage(chatId, 'Введите положительное целое число рублей.');
      return true;
    }
    const prices = await getCollectiblePrices();
    prices[state.key] = price;
    await saveBotSetting('collectible_prices', prices);
    adminInputStates.delete(telegramId);
    await showAdminUsernamePrices(chatId, telegramId);
    return true;
  }

  if (state.type === 'star_package') {
    const match = text.trim().match(/^(\d+)\s+(\d+)$/);
    const stars = match ? parsePositiveInteger(match[1]) : null;
    const price = match ? parsePositiveInteger(match[2]) : null;
    if (!stars || !price) {
      await bot.sendMessage(chatId, 'Введите два положительных целых числа: «количество звёзд цена».');
      return true;
    }
    const currentPackages = await getStarPackages();
    const packageData = { stars, price };
    if (state.index === null) currentPackages.push(packageData);
    else if (currentPackages[state.index]) currentPackages[state.index] = packageData;
    else {
      await bot.sendMessage(chatId, 'Пакет не найден.');
      return true;
    }
    await saveBotSetting('star_packages', currentPackages);
    adminInputStates.delete(telegramId);
    await showAdminStarPackages(chatId, telegramId);
    return true;
  }

  if (state.type === 'collectible_grant') {
    const profileId = text.trim();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(profileId)) {
      await bot.sendMessage(chatId, 'Введите UUID профиля Hinge.');
      return true;
    }
    const { data, error } = await supabase
      .from('collectible_usernames')
      .update({ owner_id: profileId })
      .eq('username', state.username)
      .select('username')
      .maybeSingle();
    if (error) throw error;
    if (!data) {
      await bot.sendMessage(chatId, 'Запись не найдена.');
      return true;
    }
    adminInputStates.delete(telegramId);
    await showAdminCollectibleDetail(chatId, telegramId, state.username);
    return true;
  }

  if (state.type === 'collectible_price') {
    const price = parsePositiveInteger(text);
    if (!price) {
      await bot.sendMessage(chatId, 'Введите положительное целое число рублей.');
      return true;
    }
    const { error } = await supabase
      .from('collectible_usernames')
      .update({ price })
      .eq('username', state.username);
    if (error) throw error;
    adminInputStates.delete(telegramId);
    await showAdminCollectibleDetail(chatId, telegramId, state.username);
    return true;
  }

  if (state.type === 'collectible_date') {
    const timestamp = Date.parse(text.trim());
    if (!Number.isFinite(timestamp)) {
      await bot.sendMessage(chatId, 'Введите дату в формате ISO, например 2026-12-23T07:00:00Z.');
      return true;
    }
    const { error } = await supabase
      .from('collectible_usernames')
      .update({ purchased_at: new Date(timestamp).toISOString() })
      .eq('username', state.username);
    if (error) throw error;
    adminInputStates.delete(telegramId);
    await showAdminCollectibleDetail(chatId, telegramId, state.username);
    return true;
  }

  return false;
}

async function handleAdminCallback(query) {
  const chatId = query.message.chat.id;
  const telegramId = String(query.from.id);
  if (!await requireAdmin(chatId, telegramId)) return;

  const data = query.data;
  if (data === 'admin' || data === 'admin:menu') {
    adminInputStates.delete(telegramId);
    await showAdminMenu(chatId, telegramId);
  } else if (data === 'admin:username_prices') {
    await showAdminUsernamePrices(chatId, telegramId);
  } else if (data === 'admin:star_packages') {
    await showAdminStarPackages(chatId, telegramId);
  } else if (data?.startsWith('admin:username_price:')) {
    const key = data.slice('admin:username_price:'.length);
    if (!['four', 'five', 'long'].includes(key)) return;
    adminInputStates.set(telegramId, { type: 'username_price', key });
    await bot.sendMessage(chatId, 'Введите новую цену в рублях.');
  } else if (data === 'admin:pkg_add') {
    adminInputStates.set(telegramId, { type: 'star_package', index: null });
    await bot.sendMessage(chatId, 'Введите «количество звёзд цена», например: 2500 250');
  } else if (data?.startsWith('admin:pkg_edit:')) {
    const index = Number(data.slice('admin:pkg_edit:'.length));
    if (!Number.isInteger(index) || index < 0) return;
    adminInputStates.set(telegramId, { type: 'star_package', index });
    await bot.sendMessage(chatId, 'Введите новые «количество звёзд цена».');
  } else if (data?.startsWith('admin:pkg_delete:')) {
    const index = Number(data.slice('admin:pkg_delete:'.length));
    const currentPackages = await getStarPackages();
    if (!Number.isInteger(index) || !currentPackages[index]) return;
    if (currentPackages.length === 1) {
      await bot.sendMessage(chatId, 'Нельзя удалить последний пакет.');
      return;
    }
    currentPackages.splice(index, 1);
    await saveBotSetting('star_packages', currentPackages);
    await showAdminStarPackages(chatId, telegramId);
  } else if (data?.startsWith('admin:collectibles:')) {
    const page = Number(data.slice('admin:collectibles:'.length));
    await showAdminCollectibles(chatId, telegramId, page);
  } else if (data?.startsWith('admin:collectible:')) {
    const username = data.slice('admin:collectible:'.length);
    await showAdminCollectibleDetail(chatId, telegramId, username);
  } else if (data?.startsWith('admin:collectible_grant:')) {
    const username = data.slice('admin:collectible_grant:'.length);
    adminInputStates.set(telegramId, { type: 'collectible_grant', username });
    await bot.sendMessage(chatId, 'Введите UUID профиля Hinge, которому выдать юзернейм.');
  } else if (data?.startsWith('admin:collectible_take:')) {
    const username = data.slice('admin:collectible_take:'.length);
    const { error } = await supabase
      .from('collectible_usernames')
      .update({ owner_id: null })
      .eq('username', username);
    if (error) throw error;
    await showAdminCollectibleDetail(chatId, telegramId, username);
  } else if (data?.startsWith('admin:collectible_delete:')) {
    const username = data.slice('admin:collectible_delete:'.length);
    const { error } = await supabase
      .from('collectible_usernames')
      .delete()
      .eq('username', username);
    if (error) throw error;
    await showAdminCollectibles(chatId, telegramId, 0);
  } else if (data?.startsWith('admin:collectible_price:')) {
    const username = data.slice('admin:collectible_price:'.length);
    adminInputStates.set(telegramId, { type: 'collectible_price', username });
    await bot.sendMessage(chatId, 'Введите новую цену в рублях.');
  } else if (data?.startsWith('admin:collectible_date:')) {
    const username = data.slice('admin:collectible_date:'.length);
    adminInputStates.set(telegramId, { type: 'collectible_date', username });
    await bot.sendMessage(chatId, 'Введите дату в формате ISO.');
  } else if (data?.startsWith('admin:orders:')) {
    const page = Number(data.slice('admin:orders:'.length));
    await showAdminOrders(chatId, telegramId, page);
  } else if (data?.startsWith('admin:order:')) {
    const orderId = data.slice('admin:order:'.length);
    await showAdminOrderDetail(chatId, telegramId, orderId);
  }
}

bot.onText(/\/start(?:@\w+)?/, async (msg) => {
  try {
    const telegramId = getTelegramId(msg);
    awaitingAmount.delete(telegramId);
    awaitingCollectibleUsername.delete(telegramId);
    const profileId = await getLinkedProfileId(telegramId);
    if (profileId) {
      awaitingAccount.delete(telegramId);
      await showMenu(msg.chat.id, '', telegramId);
      return;
    }

    awaitingAccount.add(telegramId);
    await showMenu(
      msg.chat.id,
      'Чтобы привязать аккаунт Hinge, отправьте ваш @username.',
      telegramId,
    );
  } catch (error) {
    console.error('Failed to handle /start:', error);
    await bot.sendMessage(msg.chat.id, 'Не удалось начать работу. Попробуйте позже.');
  }
});

bot.onText(/\/menu(?:@\w+)?/, async (msg) => {
  try {
    await showMenu(msg.chat.id, '', getTelegramId(msg));
  } catch (error) {
    console.error('Failed to show menu:', error);
  }
});

bot.onText(/\/buy(?:@\w+)?(?:\s|$)/, async (msg) => {
  try {
    await showPackages(msg.chat.id, getTelegramId(msg));
  } catch (error) {
    console.error('Failed to show stars packages:', error);
    await bot.sendMessage(msg.chat.id, 'Не удалось загрузить пакеты. Попробуйте позже.');
  }
});

bot.onText(/\/balance(?:@\w+)?(?:\s|$)/, async (msg) => {
  try {
    await showBalance(msg.chat.id, getTelegramId(msg));
  } catch (error) {
    console.error('Failed to show balance:', error);
    await bot.sendMessage(msg.chat.id, 'Не удалось загрузить баланс. Попробуйте позже.');
  }
});

bot.onText(/\/history(?:@\w+)?/, async (msg) => {
  try {
    await showHistory(msg.chat.id, getTelegramId(msg));
  } catch (error) {
    console.error('Failed to show transaction history:', error);
    await bot.sendMessage(msg.chat.id, 'Не удалось загрузить историю. Попробуйте позже.');
  }
});

bot.onText(/\/admin(?:@\w+)?(?:\s|$)/, async (msg) => {
  try {
    await showAdminMenu(msg.chat.id, getTelegramId(msg));
  } catch (error) {
    console.error('Failed to show admin menu:', error);
    await bot.sendMessage(msg.chat.id, 'Не удалось открыть админ-панель.');
  }
});

bot.onText(/\/unlink(?:@\w+)?(?:\s|$)/, async (msg) => {
  try {
    await unlinkAccount(msg.chat.id, getTelegramId(msg));
  } catch (error) {
    console.error('Failed to unlink Hinge account:', error);
    await bot.sendMessage(msg.chat.id, 'Не удалось отвязать аккаунт. Попробуйте позже.');
  }
});

bot.onText(/\/help(?:@\w+)?(?:\s|$)/, async (msg) => {
  const telegramId = getTelegramId(msg);
  await bot.sendMessage(
    msg.chat.id,
    `${title}\n${divider}\n` +
      '<b>Команды магазина</b>\n' +
      '/buy — купить звёзды\n' +
      '/balance — посмотреть баланс\n' +
      '/history — последние операции\n' +
      '/unlink — отвязать аккаунт Hinge\n' +
      (isAdmin(telegramId) ? '/admin — админ-панель\n' : '') +
      '/promo КОД — активировать промокод\n' +
      '/help — эта справка\n' +
      `${divider}\nВыберите раздел:`,
    {
      parse_mode: 'HTML',
      reply_markup: getMenuKeyboard(telegramId),
    },
  );
});

bot.onText(/\/promo(?:@\w+)?(?:\s+(.+))?/, async (msg, match) => {
  const code = match?.[1]?.trim();
  if (!code) {
    await bot.sendMessage(msg.chat.id, 'Использование: <code>/promo КОД</code>', { parse_mode: 'HTML' });
    return;
  }

  try {
    await redeemPromo(msg.chat.id, getTelegramId(msg), code);
  } catch (error) {
    console.error('Failed to redeem promo code:', error);
    await bot.sendMessage(msg.chat.id, 'Не удалось активировать промокод. Если баланс уже изменился, обратитесь к администратору.');
  }
});

bot.on('message', async (msg) => {
  if (!msg.text || msg.text.startsWith('/')) return;

  const telegramId = getTelegramId(msg);
  if (msg.text.trim() === 'Меню') {
    awaitingAmount.delete(telegramId);
    awaitingCollectibleUsername.delete(telegramId);
    awaitingAccount.delete(telegramId);
    adminInputStates.delete(telegramId);
    try {
      await showMenu(msg.chat.id, '', telegramId);
    } catch (error) {
      console.error('Failed to show menu:', error);
    }
    return;
  }

  try {
    if (await processAdminInput(msg.chat.id, telegramId, msg.text.trim())) return;
  } catch (error) {
    console.error('Failed to process admin input:', error);
    await bot.sendMessage(msg.chat.id, 'Не удалось сохранить изменение. Попробуйте ещё раз.');
    return;
  }

  if (awaitingCollectibleUsername.has(telegramId)) {
    try {
      await createCollectibleOrder(msg.chat.id, telegramId, msg.text);
    } catch (error) {
      console.error('Failed to create collectible username order:', error);
      await bot.sendMessage(msg.chat.id, 'Не удалось создать заказ. Попробуйте ещё раз.');
    }
    return;
  }

  if (awaitingAmount.has(telegramId)) {
    const text = msg.text.trim();
    const amount = /^\d+$/.test(text) ? Number(text) : NaN;
    if (!Number.isSafeInteger(amount) || amount <= 0) {
      await bot.sendMessage(msg.chat.id, 'Введите целое положительное количество звёзд или нажмите «🏠 Меню».');
      return;
    }

    awaitingAmount.delete(telegramId);
    try {
      await createOrder(msg.chat.id, telegramId, null, amount);
    } catch (error) {
      console.error('Failed to create custom stars order:', error);
      await bot.sendMessage(msg.chat.id, 'Не удалось создать заказ. Откройте покупку и попробуйте ещё раз.');
    }
    return;
  }

  if (!awaitingAccount.has(telegramId)) return;

  try {
    await bindAccount(msg, msg.text.trim());
  } catch (error) {
    console.error('Failed to bind Hinge account:', error);
    await bot.sendMessage(msg.chat.id, 'Не удалось привязать аккаунт из-за ошибки. Попробуйте позже.');
  }
});

bot.on('callback_query', async (query) => {
  const callbackAnswer = bot.answerCallbackQuery(query.id)
    .catch((error) => {
      console.error('Failed to answer callback query:', error);
    });
  const callbackId = String(query.id);
  if (processedCallbackIds.has(callbackId)) {
    await callbackAnswer;
    return;
  }
  processedCallbackIds.add(callbackId);
  if (processedCallbackIds.size > 10000) {
    processedCallbackIds.delete(processedCallbackIds.values().next().value);
  }

  const chatId = query.message?.chat.id;
  const telegramId = String(query.from.id);

  try {
    await callbackAnswer;

    if (!chatId) return;
    if (query.data === 'admin' || query.data?.startsWith('admin:')) {
      await handleAdminCallback(query);
      return;
    }
    if (query.data !== 'collectible_buy') {
      awaitingCollectibleUsername.delete(telegramId);
    }
    if (query.data === 'menu') {
      awaitingAccount.delete(telegramId);
      awaitingAmount.delete(telegramId);
      awaitingCollectibleUsername.delete(telegramId);
      adminInputStates.delete(telegramId);
      await showMenu(chatId, '', telegramId);
    } else if (query.data === 'balance') {
      await showBalance(chatId, telegramId);
    } else if (query.data === 'buy') {
      await showPackages(chatId, telegramId);
    } else if (query.data === 'history') {
      await showHistory(chatId, telegramId);
    } else if (query.data === 'profile') {
      await showProfile(chatId, telegramId);
    } else if (query.data === 'unlink') {
      await unlinkAccount(chatId, telegramId);
    } else if (query.data === 'custom_buy') {
      await promptCustomAmount(chatId, telegramId);
    } else if (query.data === 'collectible_buy') {
      await promptCollectibleUsername(chatId, telegramId);
    } else if (query.data?.startsWith('pkg:')) {
      await createOrder(chatId, telegramId, Number(query.data.slice(4)));
    } else if (query.data?.startsWith('paid:')) {
      await markPaymentSent(query, query.data.slice(5));
    } else if (query.data?.startsWith('cancel:')) {
      await cancelOrder(query, query.data.slice(7));
    } else {
      const reviewMatch = query.data?.match(/^review:(approve|reject):([0-9a-f-]{36})$/i);
      if (reviewMatch) {
        await reviewOrder(query, reviewMatch[1] === 'approve' ? 'approve' : 'reject', reviewMatch[2]);
      }
    }
  } catch (error) {
    console.error('Failed to handle callback:', error);
    if (chatId) {
      await bot.sendMessage(chatId, 'Не удалось выполнить действие. Проверьте данные и попробуйте ещё раз.');
    }
  }
});

bot.on('polling_error', (error) => {
  console.error('Telegram polling error:', error);
});

process.once('SIGINT', () => bot.stopPolling());
process.once('SIGTERM', () => bot.stopPolling());

Promise.all([telegramConfiguration, migrateLegacyOrders()])
  .then(() => bot.startPolling())
  .catch((error) => {
    console.error('Failed to initialize bot order storage:', error);
    process.exitCode = 1;
  });
