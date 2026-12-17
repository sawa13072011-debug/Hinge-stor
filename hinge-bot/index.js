const TelegramBot = require('node-telegram-bot-api');
const { createClient } = require('@supabase/supabase-js');
const WebSocket = require('ws');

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

const packages = [
  { stars: 100, price: 100 },
  { stars: 500, price: 400 },
];

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY,
  { realtime: { transport: WebSocket } },
);
const bot = new TelegramBot(process.env.BOT_TOKEN, { polling: true });
const awaitingAccount = new Set();
const title = '<b>HINGE · Магазин</b>';

const menuKeyboard = {
  inline_keyboard: [
    [
      { text: '⭐ Баланс', callback_data: 'balance' },
      { text: '💎 Купить звёзды', callback_data: 'buy' },
    ],
  ],
};

const menuButton = {
  inline_keyboard: [[{ text: 'Меню', callback_data: 'menu' }]],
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

async function getLinkedUser(telegramId) {
  const { data, error } = await supabase
    .from('users')
    .select('id, username, stars, telegram_id')
    .eq('telegram_id', telegramId)
    .maybeSingle();

  if (error) throw error;
  return data;
}

async function showMenu(chatId) {
  await bot.sendMessage(
    chatId,
    `${title}\n\nВыберите действие:`,
    { parse_mode: 'HTML', reply_markup: menuKeyboard },
  );
}

async function findHingeUser(account) {
  const isExplicitUsername = account.startsWith('@');
  const value = isExplicitUsername ? account.slice(1) : account;

  if (!value || value.length > 128 || /\s/.test(value)) {
    return null;
  }

  if (!isExplicitUsername && (/^\d+$/.test(value) || /^[\da-f-]{36}$/i.test(value))) {
    const { data, error } = await supabase
      .from('users')
      .select('id, username, stars, telegram_id')
      .eq('id', value)
      .maybeSingle();

    if (error && error.code !== '22P02') throw error;
    if (data) return data;
  }

  const username = value.replace(/^@/, '');
  if (!/^[\w.]{1,32}$/.test(username)) return null;

  const { data, error } = await supabase
    .from('users')
    .select('id, username, stars, telegram_id')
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
      'Не нашёл аккаунт Hinge. Проверьте ID или @username и попробуйте ещё раз.',
    );
    return;
  }

  if (user.telegram_id && String(user.telegram_id) !== telegramId) {
    await bot.sendMessage(
      msg.chat.id,
      'Этот аккаунт Hinge уже привязан к другому Telegram-аккаунту.',
    );
    return;
  }

  if (!user.telegram_id) {
    const { data, error } = await supabase
      .from('users')
      .update({ telegram_id: telegramId })
      .eq('id', user.id)
      .is('telegram_id', null)
      .select('id')
      .maybeSingle();

    if (error) throw error;

    if (!data) {
      const { data: currentUser, error: lookupError } = await supabase
        .from('users')
        .select('telegram_id')
        .eq('id', user.id)
        .maybeSingle();

      if (lookupError) throw lookupError;
      if (String(currentUser?.telegram_id) !== telegramId) {
        await bot.sendMessage(
          msg.chat.id,
          'Не удалось привязать аккаунт: он уже привязан к другому Telegram-аккаунту.',
        );
        return;
      }
    }
  }

  awaitingAccount.delete(telegramId);
  await bot.sendMessage(
    msg.chat.id,
    `${title}\n\n✅ Аккаунт${user.username ? ` <b>@${escapeHtml(user.username)}</b>` : ''} привязан.`,
    { parse_mode: 'HTML', reply_markup: menuKeyboard },
  );
}

async function showBalance(chatId, telegramId) {
  const user = await getLinkedUser(telegramId);
  if (!user) {
    awaitingAccount.add(telegramId);
    await bot.sendMessage(chatId, 'Сначала отправьте ID или @username аккаунта Hinge.');
    return;
  }

  await bot.sendMessage(
    chatId,
    `${title}\n\n⭐ На вашем балансе: <b>${escapeHtml(user.stars ?? 0)}</b> звёзд`,
    { parse_mode: 'HTML', reply_markup: menuButton },
  );
}

async function showPackages(chatId, telegramId) {
  const user = await getLinkedUser(telegramId);
  if (!user) {
    awaitingAccount.add(telegramId);
    await bot.sendMessage(chatId, 'Сначала отправьте ID или @username аккаунта Hinge.');
    return;
  }

  const rows = packages.map((item, index) => [
    {
      text: `${item.stars} ⭐ — ${item.price} ₽`,
      callback_data: `pkg:${index}`,
    },
  ]);
  rows.push([{ text: 'Меню', callback_data: 'menu' }]);

  await bot.sendMessage(
    chatId,
    `${title}\n\n💎 Выберите пакет звёзд:`,
    { parse_mode: 'HTML', reply_markup: { inline_keyboard: rows } },
  );
}

async function createOrder(chatId, telegramId, packageIndex) {
  const selectedPackage = packages[packageIndex];
  if (!selectedPackage) throw new Error('Unknown stars package');

  const user = await getLinkedUser(telegramId);
  if (!user) {
    await bot.sendMessage(chatId, 'Сначала привяжите аккаунт Hinge через /start.');
    return;
  }

  const { data: order, error } = await supabase
    .from('hinge_star_orders')
    .insert({
      hinge_user_id: String(user.id),
      hinge_username: user.username,
      telegram_id: telegramId,
      package_stars: selectedPackage.stars,
      amount_rub: selectedPackage.price,
    })
    .select('id')
    .single();

  if (error) throw error;

  await bot.sendMessage(
    chatId,
    `${title}\n\n` +
      `💎 Пакет: <b>${selectedPackage.stars} звёзд</b>\n` +
      `💰 К оплате: <b>${selectedPackage.price} ₽</b>\n\n` +
      `Переведите сумму на карту:\n` +
      `🏦 ${escapeHtml(process.env.CARD_BANK)}\n` +
      `💳 <code>${escapeHtml(process.env.CARD_NUMBER)}</code>\n\n` +
      'После перевода нажмите кнопку ниже. Звёзды будут начислены после проверки платежа.',
    {
      parse_mode: 'HTML',
      reply_markup: {
        inline_keyboard: [
          [{ text: 'Я перевёл', callback_data: `paid:${order.id}` }],
          [{ text: 'Меню', callback_data: 'menu' }],
        ],
      },
    },
  );
}

async function notifyAdmin(orderId) {
  const { data: order, error } = await supabase
    .from('hinge_star_orders')
    .select('id, hinge_user_id, hinge_username, telegram_id, package_stars, amount_rub')
    .eq('id', orderId)
    .maybeSingle();

  if (error) throw error;
  if (!order) throw new Error(`Order ${orderId} was not found`);

  const username = order.hinge_username
    ? `@${escapeHtml(order.hinge_username)}`
    : 'не указан';

  await bot.sendMessage(
    adminId,
    `${title}\n\n` +
      `🧾 Запрос на проверку оплаты\n` +
      `👤 Hinge: ${username} (ID: <code>${escapeHtml(order.hinge_user_id)}</code>)\n` +
      `Telegram ID: <code>${escapeHtml(order.telegram_id)}</code>\n` +
      `💎 Пакет: <b>${order.package_stars} звёзд</b>\n` +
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

async function markPaymentSent(chatId, telegramId, orderId) {
  const { data: existing, error: lookupError } = await supabase
    .from('hinge_star_orders')
    .select('status')
    .eq('id', orderId)
    .eq('telegram_id', telegramId)
    .maybeSingle();

  if (lookupError) throw lookupError;
  if (!existing) {
    await bot.sendMessage(chatId, 'Заказ не найден или он принадлежит другому пользователю.');
    return;
  }

  if (existing.status === 'pending_payment') {
    const { data, error } = await supabase
      .from('hinge_star_orders')
      .update({ status: 'awaiting_review' })
      .eq('id', orderId)
      .eq('telegram_id', telegramId)
      .eq('status', 'pending_payment')
      .select('id')
      .maybeSingle();

    if (error) throw error;
    if (!data) {
      const { data: refreshed, error: refreshError } = await supabase
        .from('hinge_star_orders')
        .select('status')
        .eq('id', orderId)
        .eq('telegram_id', telegramId)
        .maybeSingle();

      if (refreshError) throw refreshError;
      if (refreshed?.status !== 'awaiting_review') {
        await bot.sendMessage(chatId, 'Этот заказ уже обработан.');
        return;
      }
    }
  } else if (existing.status !== 'awaiting_review') {
    await bot.sendMessage(chatId, 'Этот заказ уже обработан.');
    return;
  }

  await notifyAdmin(orderId);
  await bot.sendMessage(
    chatId,
    '✅ Спасибо! Я передал информацию администратору. После проверки оплаты звёзды появятся на балансе.',
    { reply_markup: menuButton },
  );
}

async function reviewOrder(query, action, orderId) {
  if (String(query.from.id) !== adminId) {
    await bot.sendMessage(query.message.chat.id, 'Эта кнопка доступна только администратору.');
    return;
  }

  const { data, error } = await supabase.rpc('hinge_process_star_order', {
    p_order_id: orderId,
    p_action: action,
    p_admin_id: adminId,
  });

  if (error) throw error;
  const result = Array.isArray(data) ? data[0] : data;
  if (!result) throw new Error(`No result returned for order ${orderId}`);

  const approved = result.order_status === 'approved';

  await bot.sendMessage(
    String(result.telegram_id),
    approved
      ? `✅ Оплата подтверждена! На ваш баланс начислено ${result.credited_stars} звёзд.`
      : '❌ Оплату не удалось подтвердить. Звёзды не начислены. Если это ошибка, свяжитесь с поддержкой.',
    { reply_markup: menuButton },
  );

  await bot.editMessageReplyMarkup(
    { inline_keyboard: [] },
    { chat_id: query.message.chat.id, message_id: query.message.message_id },
  );
  await bot.sendMessage(
    query.message.chat.id,
    approved
      ? `✅ Заказ подтверждён: начислено ${result.credited_stars} звёзд.`
      : '❌ Заказ отклонён. Звёзды не начислены.',
  );
}

bot.onText(/\/start(?:@\w+)?/, async (msg) => {
  try {
    const telegramId = getTelegramId(msg);
    awaitingAccount.add(telegramId);
    await bot.sendMessage(
      msg.chat.id,
      `${title}\n\n` +
        '✨ Добро пожаловать в магазин звёзд!\n' +
        'Чтобы привязать аккаунт Hinge, отправьте ваш ID или @username.',
      { parse_mode: 'HTML' },
    );
  } catch (error) {
    console.error('Failed to handle /start:', error);
    await bot.sendMessage(msg.chat.id, 'Не удалось начать работу. Попробуйте позже.');
  }
});

bot.onText(/\/menu(?:@\w+)?/, async (msg) => {
  try {
    await showMenu(msg.chat.id);
  } catch (error) {
    console.error('Failed to show menu:', error);
  }
});

bot.on('message', async (msg) => {
  if (!msg.text || msg.text.startsWith('/')) return;

  const telegramId = getTelegramId(msg);
  if (!awaitingAccount.has(telegramId)) return;

  try {
    await bindAccount(msg, msg.text.trim());
  } catch (error) {
    console.error('Failed to bind Hinge account:', error);
    await bot.sendMessage(msg.chat.id, 'Не удалось привязать аккаунт из-за ошибки. Попробуйте позже.');
  }
});

bot.on('callback_query', async (query) => {
  const chatId = query.message?.chat.id;
  const telegramId = String(query.from.id);

  try {
    await bot.answerCallbackQuery(query.id);

    if (!chatId) return;
    if (query.data === 'menu') {
      await showMenu(chatId);
    } else if (query.data === 'balance') {
      await showBalance(chatId, telegramId);
    } else if (query.data === 'buy') {
      await showPackages(chatId, telegramId);
    } else if (query.data?.startsWith('pkg:')) {
      await createOrder(chatId, telegramId, Number(query.data.slice(4)));
    } else if (query.data?.startsWith('paid:')) {
      await markPaymentSent(chatId, telegramId, query.data.slice(5));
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
