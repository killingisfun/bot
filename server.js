// server.js
const wppconnect = require('@wppconnect-team/wppconnect');
const express = require('express');
//const bodyParser = require('body-parser');
const axios = require('axios');
const fs = require('fs');
const path = require('path');

const cors = require('cors'); // 1. Подключаем пакет
const app = express();
app.use(cors());
app.use(express.json());

// === НАСТРОЙКИ ===
const SECRET_KEY = process.env.SECRET_KEY || 'MySecretKey_111111111111112222222222';
const PHP_WEBHOOK_URL = 'https://f30a8c6e305b.ngrok-free.app/bot/webhook_wppconnect.php';
const PORT = 3001;
const HOST = '0.0.0.0';

// — Авторизация —
app.use((req, res, next) => {
  if (!SECRET_KEY) return next();
  const authHeader = req.headers['authorization'] || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.substring(7) : null;
  if (token === SECRET_KEY) return next();
  return res.status(403).json({ error: 'Forbidden' });
});

// === Глобальные переменные ===
let qrCodeData = null;
let connectionStatus = 'disconnected';
let wppClient = null;

// === helpers ===

/** Универсальный "шагающий" fallback на базе getMessages.
 *  Возвращает одну нормализованную страницу сообщений (эксклюзивно к cursor).
 */
/** Универсальный "шагающий" fallback на базе getMessages.
 *  Возвращает одну нормализованную страницу сообщений (эксклюзивно к cursor).
 */
async function pageViaWalking(wid, n, direction, cursor) {
  const maxBatch = Math.min(50, Math.max(1, n));
  const out = [];
  let cur = cursor || null;
  let guard = 0;
  let lastSeenEdge = null;
  let lastBatchSize = 0;

  while (out.length < n && guard < 10) {
    guard++;

    const need = Math.min(maxBatch, n - out.length);
    const opts = makeCursorOpts({ count: need, direction, cursor: cur });

    let batch = await wppClient.getMessages(wid, opts);
    if (batch && !Array.isArray(batch) && Array.isArray(batch.msgs)) batch = batch.msgs;
    if (Array.isArray(batch)) batch = batch.filter(Boolean);

    if (!Array.isArray(batch) || batch.length === 0) break;
    lastBatchSize = batch.length;

    stableSortByTimestampThenId(batch);

    if (cur) {
      // Exclusivity: drop the anchor itself
      const curSer = parseSerializedMessageId(cur)?._serialized || String(cur);
      batch = batch.filter(m => {
        const mid = pickMsgId(m);
        return (parseSerializedMessageId(mid)?._serialized || String(mid)) !== curSer;
      });
    }

    for (const m of batch) {
      out.push(m);
      if (out.length >= n) break;
    }

    const edge = (direction === 'after')
      ? pickMsgId(batch[batch.length - 1])
      : pickMsgId(batch[0]);

    if (!edge || edge === lastSeenEdge) break;
    lastSeenEdge = edge;
    cur = edge;
  }

  if (out.length === 0) {
    return { data: [], prevCursor: null, nextCursor: null, hasMoreNewer: false, hasMoreOlder: false };
  }

  const prevCursor = pickMsgId(out[0]) || null;
  const nextCursor = pickMsgId(out[out.length - 1]) || null;

  const filled = out.length >= n || lastBatchSize === maxBatch;
  return {
    data: out,
    prevCursor,
    nextCursor,
    hasMoreNewer: filled && direction === 'after',
    hasMoreOlder: filled && direction === 'before',
  };
}



// --- message id helpers + stable sort ---
function pickMsgId(m) {
  return m?.id?._serialized
    || m?.id?.id
    || (typeof m?.id === 'string' ? m.id : null)
    || m?.key?._serialized
    || m?.key?.id
    || null;
}

function toLibCursor(cur) {
  if (!cur) return null;
  const s = String(cur);
  // если пришёл _serialized вида true_7991..._HEX — берём хвост после последнего "_"
  const parts = s.split('_');
  const tail = parts[parts.length - 1];
  // небольшой сейф: берём хвост, если он похож на hex/id
  if (/^[0-9A-Fa-f]{8,}$/.test(tail)) return tail;
  return s;
}

/** Parse WhatsApp _serialized message id into the object shape WWebJS/WPP expect */
function parseSerializedMessageId(serialized) {
  if (!serialized) return null;
  const s = String(serialized);
  // Common format: <fromMe>_<remote>_<id>
  const firstUnd = s.indexOf('_');
  const lastUnd = s.lastIndexOf('_');
  if (firstUnd === -1 || lastUnd === -1 || lastUnd === firstUnd) {
    return { _serialized: s }; // best effort
  }
  const fromMeStr = s.slice(0, firstUnd);
  const remote = s.slice(firstUnd + 1, lastUnd);
  const id = s.slice(lastUnd + 1);
  const fromMe = fromMeStr === 'true' || fromMeStr === '1';
  return { fromMe, remote, id, _serialized: s };
}

/** Build options for getMessages() that work across versions */
function makeCursorOpts({ count, direction, cursor }) {
  const opts = { count: Math.max(1, count | 0), direction: (direction === 'after' ? 'after' : 'before') };
  if (!cursor) return opts;

  const idObj = parseSerializedMessageId(cursor);

  // Try the three names seen across versions. The lib will ignore unknown keys.
  // Also pass both object and raw string for safety.
  return {
    ...opts,
    id: idObj || cursor,
    messageId: idObj || cursor,
    fromMessageId: idObj || cursor,
  };
}

function stableSortByTimestampThenId(arr) {
  return arr.sort((a, b) => {
    const ta = a?.timestamp ?? 0;
    const tb = b?.timestamp ?? 0;
    if (ta !== tb) return ta - tb; // по возрастанию времени
    const ia = pickMsgId(a) || '';
    const ib = pickMsgId(b) || '';
    return ia.localeCompare(ib);
  });
}

function isStuckPage(msgs, cursor, direction) {
  if (!cursor || !Array.isArray(msgs) || !msgs.length) return false;
  const cur = toLibCursor(cursor);
  const first = toLibCursor(pickMsgId(msgs[0]));
  const last = toLibCursor(pickMsgId(msgs[msgs.length - 1]));
  return direction === 'after' ? first === cur : last === cur;
}

/** вернуть окно и курсоры для следующей пагинации */
function sliceWindow(arr, startIdx, n, dir) {
  if (dir === 'after') {
    const win = arr.slice(startIdx + 1, startIdx + 1 + n);
    return {
      data: win,
      prevCursor: pickMsgId(arr[startIdx]) || null,
      nextCursor: win.length ? pickMsgId(win[win.length - 1]) : null,
    };
  } else {
    const start = Math.max(0, startIdx - n);
    const win = arr.slice(start, startIdx); // сообщения СТАРЕЕ cursor
    return {
      data: win,
      // для следующего "старее" курсор должен быть последним id из текущего окна
      nextCursor: win.length ? pickMsgId(win[win.length - 1]) : (pickMsgId(arr[startIdx]) || null),
      // для "новее" — первый id окна
      prevCursor: win.length ? pickMsgId(win[0]) : null,
    };
  }
}




async function fetchChatsSafe(client) {
  if (client && typeof client.listChats === 'function') {
    try {
      const count = 100;
      const all = [];
      let anchor = null;
      while (true) {
        const opts = { count, direction: 'after' };
        if (anchor) opts.id = toLibCursor(anchor);
        const chunk = await client.listChats(opts);
        if (!Array.isArray(chunk) || chunk.length === 0) break;
        all.push(...chunk);
        const last = chunk[chunk.length - 1];
        anchor = pickMsgId(last);
        if (chunk.length < count) break;
      }
      if (all.length) return all;
    } catch (err) {
      console.warn('listChats failed, fallback to getAllChats');
    }
  }
  return await client.getAllChats();
}

/**
 * Универсальный резолвер: возвращает корректный _serialized wid и тип чата.
 * Принимает: "7991...", "7991...@c.us", "120...@g.us" и т.д.
 */
async function resolveChatId(input) {
  if (!input) throw new Error('chatId is required');

  if (input.includes('@')) {
    try {
      const chat = await wppClient.getChatById(input);
      if (chat?.id?._serialized) {
        return { wid: chat.id._serialized, type: chat.isGroup ? 'group' : 'user' };
      }
    } catch (_) { }
    return { wid: input, type: input.endsWith('@g.us') ? 'group' : 'user' };
  }

  // Пробуем как личный чат
  try {
    const chat = await wppClient.getChatById(`${input}@c.us`);
    return { wid: chat.id._serialized, type: 'user' };
  } catch (_) { }

  // Пробуем как группу
  try {
    const chat = await wppClient.getChatById(`${input}@g.us`);
    return { wid: chat.id._serialized, type: 'group' };
  } catch (_) { }

  // Последняя попытка — поиск среди известных чатов
  const chats = await fetchChatsSafe(wppClient);
  const found = chats.find(ch =>
    (ch?.id?.user === input) &&
    (ch?.id?._serialized?.endsWith('@c.us') || ch?.id?._serialized?.endsWith('@g.us'))
  );
  if (found) {
    return { wid: found.id._serialized, type: found.isGroup ? 'group' : 'user' };
  }

  throw new Error('Chat not found or invalid wid');
}

/**
 * Временный shim для старых мест, где ещё вызывается toWid().
 * ОСТАВЬ его, чтобы не падали старые маршруты, пока не перепишешь всё на resolveChatId().
 * Не гарантирует валидность wid, поэтому в новых местах не использовать!
 */
function toWid(id) {
  if (!id) return id;
  return id.includes('@') ? id : `${id}@c.us`;
}

/** Короткий помощник: вернуть только строку wid */
async function ensureWid(id) {
  const { wid } = await resolveChatId(id);
  return wid;
}

// — Старт WPPConnect —
wppconnect
  .create({
    session: 'my-session',
    executablePath: '/usr/bin/chromium-browser',
    catchQR: (base64Qr) => {
      qrCodeData = base64Qr;
      connectionStatus = 'qr';
    },
    statusFind: (statusSession) => {
      connectionStatus = statusSession;
      if (statusSession === 'inChat' || statusSession === 'browserClose') {
        qrCodeData = null;
      }
    },
    headless: true,
    useChrome: true,
    logQR: true,
    puppeteerOptions: { args: ['--no-sandbox', '--disable-setuid-sandbox'] }
  })
  .then((client) => {
    wppClient = client;
    console.log('[DEBUG] Attaching console listeners to browser page...');
    client.page.on('console', msg => {
      const text = msg.text();
      if (
        text.includes('Socket connection unsuccessful') ||
        text.includes('Waiting for another connection') ||
        text.includes('Converting to a string will drop content data') ||
        text.includes('JSHandle@object')
      ) return;
      console.log(`[BROWSER ${msg.type().toUpperCase()}] ${text}`);
    });

    client.page.on('pageerror', error => {
      console.error(`[BROWSER PAGEERROR] Uncaught exception: ${error.message}`);
    });
    start(client);
  })
  .catch((error) => console.error(error));

function start(client) {
  client.onMessage(async (message) => {
    try {
      await axios.post(PHP_WEBHOOK_URL, { type: 'message_new', message });
    } catch (e) {
      console.error('Webhook error:', e.message);
    }
  });

  client.onAck((ack) => console.log('Ack:', ack));
  // client.onTyping(...) was removed
}
// === API Endpoints ===

// Статус
app.get('/status', (req, res) => {
  res.json({ status: connectionStatus, qrcode: qrCodeData });
});

// Состояние клиента
app.get('/state', async (req, res) => {
  if (!wppClient) return res.status(500).json({ success: false });
  const state = await wppClient.getConnectionState();
  res.json({ success: true, state });
});

// Отправка сообщения
app.post('/send-message', async (req, res) => {
  const { chatId, message } = req.body;
  try {
    const wid = await ensureWid(chatId);
    const result = await wppClient.sendText(wid, message);
    res.json({ success: true, data: result });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// Отправка файла/изображения/видео
app.post('/send-file', async (req, res) => {
  const { chatId, filePath, caption } = req.body;
  try {
    const wid = await ensureWid(chatId);
    const result = await wppClient.sendFile(wid, filePath, path.basename(filePath), caption || '');
    res.json({ success: true, data: result });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Отправка аудио
app.post('/send-audio', async (req, res) => {
  const { chatId, filePath } = req.body;
  try {
    const wid = await ensureWid(chatId);
    const result = await wppClient.sendVoice(wid, filePath);
    res.json({ success: true, data: result });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Стикер
app.post('/send-sticker', async (req, res) => {
  const { chatId, filePath } = req.body;
  try {
    const wid = await ensureWid(chatId);
    const result = await wppClient.sendImageAsStickerGif(wid, filePath);
    res.json({ success: true, data: result });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Пересылка сообщений
app.post('/forward-message', async (req, res) => {
  const { to, messageId } = req.body;
  try {
    const wid = await ensureWid(to);
    const result = await wppClient.forwardMessage(wid, [messageId]);
    res.json({ success: true, data: result });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Удаление сообщения
app.post('/delete-message', async (req, res) => {
  const { chatId, messageId, everyone = true, deleteMediaInDevice = true } = req.body;
  try {
    const wid = await ensureWid(chatId);
    const onlyLocal = !everyone; // delete for everyone -> onlyLocal=false
    const result = await wppClient.deleteMessage(wid, [messageId], onlyLocal, deleteMediaInDevice);
    res.json({ success: true, data: result });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Реакция на сообщение
app.post('/react-message', async (req, res) => {
  const { messageId, reaction } = req.body;
  try {
    const result = await wppClient.setReactionMessage(messageId, reaction);
    res.json({ success: true, data: result });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});


function norm(val = '') {
  if (typeof val !== 'string') val = String(val || '');
  try { val = decodeURIComponent(val); } catch (_) { }
  return val.trim();
}

function clampLimit(limit) {
  // не меньше 1, по умолчанию 50, не больше 200
  return Math.max(1, Math.min(parseInt(limit, 10) || 50, 200));
}

// История сообщений с пагинацией
// История сообщений (ИСПРАВЛЕНО)
// GET /messages/:chatId
app.get('/messages/:chatId', async (req, res) => {
  if (!wppClient) return res.status(503).json({ success: false, message: 'Client not ready' });

  const limit = req.query.limit ?? 50;
  const direction = (req.query.direction === 'after') ? 'after' : 'before';

  const incoming = norm(req.params.chatId);
  const cursor = req.query.cursor ? norm(req.query.cursor) : undefined;

  console.warn('[messages:GET/:chatId] wid=%s limit=%s dir=%s cursor=%s',
    incoming, limit, direction, cursor);

  try {
    const wid = incoming.includes('@') ? incoming : await ensureWid(incoming);
    const n = clampLimit(limit);

    // --- быстрый путь ---
    try {
      const opts = { count: n, direction };
      if (cursor) {
        // библиотеке нужен «хвост» id, а не _serialized целиком
        opts.id = toLibCursor(cursor);
      }

      let msgs = await wppClient.getMessages(wid, opts);

      if (Array.isArray(msgs)) {


        // 1) сначала проверяем «залипшую» страницу до любых преобразований
        const sameId = (a, b) => toLibCursor(a) === toLibCursor(b);
        if (cursor && Array.isArray(msgs) && msgs.length) {
          const first = pickMsgId(msgs[0]);
          const last = pickMsgId(msgs[msgs.length - 1]);
          const stuck = direction === 'after'
            ? sameId(first, cursor)
            : sameId(last, cursor);
          if (stuck) throw new Error('inclusive/stuck page -> fallback');
        }

        // 2) нормализуем порядок
        stableSortByTimestampThenId(msgs);

        // 3) делаем курсор эксклюзивным (чтоб не повторялся на соседней странице)
        if (cursor) {
          const cur = toLibCursor(cursor);
          msgs = msgs.filter(m => toLibCursor(pickMsgId(m)) !== cur);
        }

        const prevCursor = msgs.length ? pickMsgId(msgs[0]) : null;
        const nextCursor = msgs.length ? pickMsgId(msgs[msgs.length - 1]) : null;

        return res.json({
          success: true,
          data: msgs,
          prevCursor,
          nextCursor,
          hasMoreNewer: Boolean(prevCursor),
          hasMoreOlder: Boolean(nextCursor)
        });
      }
    } catch (e1) {
      console.warn('[getMessages:...] failed for %s -> %s', wid, e1?.message || e1);
    }

    // --- fallback #1: "шагающий" через getMessages ---
    try {
      const walked = await pageViaWalking(wid, n, direction, cursor);
      return res.json({ success: true, ...walked });
    } catch (e2) {
      console.warn('[walk fallback] failed for %s -> %s', wid, e2?.message || e2);
    }
    // --- fallback #2 (legacy/heavy): загрузить всё и порезать окно ---
    let allMsgs = [];
    try {
      if (typeof wppClient.loadAndGetAllMessagesInChat === 'function') {
        allMsgs = await wppClient.loadAndGetAllMessagesInChat(wid, true, true);
      } else if (typeof wppClient.getAllMessagesInChat === 'function') {
        allMsgs = await wppClient.getAllMessagesInChat(wid, true, true);
      } else {
        throw new Error('No suitable method to fetch messages (fallback missing)');
      }
    } catch (heavyErr) {
      // если и heavy упал (твоя ошибка n.loadEarlierMsgs is not a function) — вернём пустую страницу,
      // чтобы не ронять весь endpoint
      console.warn('[heavy fallback] failed for %s -> %s', wid, heavyErr?.message || heavyErr);
      return res.json({
        success: true,
        data: [],
        prevCursor: null,
        nextCursor: null,
        hasMoreNewer: false,
        hasMoreOlder: false,
      });
    }

    stableSortByTimestampThenId(allMsgs);

    if (!cursor) {
      const win = allMsgs.slice(-n);
      const prevCursor = win.length ? pickMsgId(win[0]) : null;
      const nextCursor = win.length ? pickMsgId(win[win.length - 1]) : null;
      return res.json({
        success: true,
        data: win,
        prevCursor,
        nextCursor,
        hasMoreNewer: Boolean(prevCursor),
        hasMoreOlder: Boolean(nextCursor)
      });
    }

    const idx = allMsgs.findIndex(m => pickMsgId(m) === cursor);
    if (idx !== -1) {
      const payload = sliceWindow(allMsgs, idx, n, direction);
      return res.json({
        success: true,
        ...payload,
        hasMoreNewer: Boolean(payload.prevCursor),
        hasMoreOlder: Boolean(payload.nextCursor)
      });
    }

    const win = allMsgs.slice(-n);
    const prevCursor = win.length ? pickMsgId(win[0]) : null;
    const nextCursor = win.length ? pickMsgId(win[win.length - 1]) : null;
    return res.json({
      success: true,
      data: win,
      prevCursor,
      nextCursor,
      hasMoreNewer: Boolean(prevCursor),
      hasMoreOlder: Boolean(nextCursor)
    });

  } catch (e) {
    return res.status(500).json({ success: false, message: e.message });
  }
});



// GET /messages?chatId=...&limit=...&direction=...&cursor=...
// GET /messages?chatId=...&limit=...&direction=...&cursor=...
// GET /messages?chatId=... (также заменяет /messages/:chatId)
app.get('/messages', async (req, res) => {
  if (!wppClient) return res.status(503).json({ success: false, message: 'Client not ready' });

  const chatIdRaw = req.query.chatId || req.params.chatId;
  if (!chatIdRaw) return res.status(400).json({ success: false, message: 'chatId is required' });

  const limit = req.query.limit ?? 50;
  const direction = (req.query.direction === 'after') ? 'after' : 'before';
  const cursorRaw = req.query.cursor;

  const chatId = norm(chatIdRaw);
  const cursor = cursorRaw ? norm(cursorRaw) : undefined;

  console.warn('[messages:GET] wid=%s limit=%s dir=%s cursor=%s', chatId, limit, direction, cursor);

  try {
    const { wid } = await resolveChatId(chatId);
    const n = clampLimit(limit);

    try {
      const opts = makeCursorOpts({ count: n, direction, cursor });
      let msgs = await wppClient.getMessages(wid, opts);
      if (msgs && !Array.isArray(msgs) && Array.isArray(msgs.msgs)) msgs = msgs.msgs;
      if (Array.isArray(msgs)) msgs = msgs.filter(Boolean);

      // ⭐ НАЧАЛО ФИНАЛЬНОГО ИСПРАВЛЕНИЯ ⭐
      if (Array.isArray(msgs)) {
          msgs.forEach(msg => {
              if (!msg) return;
              const caption = msg.caption || '';
              const hasText = msg.body || msg.caption;

              if (caption) {
                  msg.body = caption;
              } 
              else if (!hasText || msg.type !== 'chat') {
                  switch (msg.type) {
                      case 'image':   msg.body = '[Изображение]'; break;
                      case 'video':   msg.body = '[Видео]'; break;
                      case 'sticker': msg.body = '[Стикер]'; break;
                      case 'ptt':     msg.body = '[Голосовое сообщение]'; break;
                      case 'document':msg.body = '[Документ]'; break;
                      case 'revoked': msg.body = '[Сообщение удалено]'; break;
                      default:
                          if (!msg.body) msg.body = '[Вложение]';
                          break;
                  }
              }
          });
      }
      // ⭐ КОНЕЦ ФИНАЛЬНОГО ИСПРАВЛЕНИЯ ⭐

      if (Array.isArray(msgs)) {
        stableSortByTimestampThenId(msgs);

        if (cursor) {
          const curSer = parseSerializedMessageId(cursor)?._serialized || String(cursor);
          msgs = msgs.filter(m => {
            const mid = pickMsgId(m);
            return (parseSerializedMessageId(mid)?._serialized || String(mid)) !== curSer;
          });
        }

        const prevCursor = msgs.length ? pickMsgId(msgs[0]) : null;
        const nextCursor = msgs.length ? pickMsgId(msgs[msgs.length - 1]) : null;

        const filled = msgs.length >= n;
        return res.json({
          success: true, data: msgs, prevCursor, nextCursor,
          hasMoreNewer: filled && direction === 'after',
          hasMoreOlder: filled && direction === 'before'
        });
      }
    } catch (e1) {
      console.warn('[getMessages:GET fast] failed for %s -> %s', wid, e1?.message || e1);
    }

    try {
      const walked = await pageViaWalking(wid, n, direction, cursor);
      return res.json({ success: true, ...walked });
    } catch (e2) {
      console.warn('[walk fallback:GET] failed for %s -> %s', wid, e2?.message || e2);
    }

    return res.json({
      success: true, data: [], prevCursor: null, nextCursor: null,
      hasMoreNewer: false, hasMoreOlder: false,
    });
  } catch (e) {
    return res.status(500).json({ success: false, message: e.message });
  }
});


// POST /messages
app.post('/messages', async (req, res) => {
  if (!wppClient) return res.status(503).json({ success: false, message: 'Client not ready' });

  const { chatId: chatIdRaw, limit = 50, direction: dirRaw = 'before', cursor: cursorRaw } = req.body || {};
  if (!chatIdRaw) return res.status(400).json({ success: false, message: 'chatId is required' });

  const direction = (dirRaw === 'after') ? 'after' : 'before';
  const chatId = norm(chatIdRaw);
  const cursor = cursorRaw ? norm(cursorRaw) : undefined;

  console.warn('[messages:POST] wid=%s limit=%s dir=%s cursor=%s', chatId, limit, direction, cursor);

  try {
    const { wid } = await resolveChatId(chatId);
    const n = clampLimit(limit);

    try {
      const opts = makeCursorOpts({ count: n, direction, cursor });
      let msgs = await wppClient.getMessages(wid, opts);
      if (msgs && !Array.isArray(msgs) && Array.isArray(msgs.msgs)) msgs = msgs.msgs;
      if (Array.isArray(msgs)) msgs = msgs.filter(Boolean);

      // ⭐ НАЧАЛО ФИНАЛЬНОГО ИСПРАВЛЕНИЯ ⭐
      if (Array.isArray(msgs)) {
          msgs.forEach(msg => {
              if (!msg) return;
              const caption = msg.caption || '';
              const hasText = msg.body || msg.caption;

              if (caption) {
                  msg.body = caption;
              } 
              else if (!hasText || msg.type !== 'chat') {
                  switch (msg.type) {
                      case 'image':   msg.body = '[Изображение]'; break;
                      case 'video':   msg.body = '[Видео]'; break;
                      case 'sticker': msg.body = '[Стикер]'; break;
                      case 'ptt':     msg.body = '[Голосовое сообщение]'; break;
                      case 'document':msg.body = '[Документ]'; break;
                      case 'revoked': msg.body = '[Сообщение удалено]'; break;
                      default:
                          if (!msg.body) msg.body = '[Вложение]';
                          break;
                  }
              }
          });
      }
      // ⭐ КОНЕЦ ФИНАЛЬНОГО ИСПРАВЛЕНИЯ ⭐

      if (Array.isArray(msgs)) {
        stableSortByTimestampThenId(msgs);

        if (cursor) {
          const curSer = parseSerializedMessageId(cursor)?._serialized || String(cursor);
          msgs = msgs.filter(m => {
            const mid = pickMsgId(m);
            return (parseSerializedMessageId(mid)?._serialized || String(mid)) !== curSer;
          });
        }

        const prevCursor = msgs.length ? pickMsgId(msgs[0]) : null;
        const nextCursor = msgs.length ? pickMsgId(msgs[msgs.length - 1]) : null;

        const filled = msgs.length >= n;
        return res.json({
          success: true, data: msgs, prevCursor, nextCursor,
          hasMoreNewer: filled && direction === 'after',
          hasMoreOlder: filled && direction === 'before'
        });
      }
    } catch (e1) {
      console.warn('[getMessages:POST fast] failed for %s -> %s', wid, e1?.message || e1);
    }

    try {
      const walked = await pageViaWalking(wid, n, direction, cursor);
      return res.json({ success: true, ...walked });
    } catch (e2) {
      console.warn('[walk fallback:POST] failed for %s -> %s', wid, e2?.message || e2);
    }

    return res.json({
      success: true, data: [], prevCursor: null, nextCursor: null,
      hasMoreNewer: false, hasMoreOlder: false,
    });
  } catch (e) {
    return res.status(500).json({ success: false, message: e.message });
  }
});



// Скачать медиа по messageId
// Скачать медиа по messageId
// Скачать медиа по messageId (ИСПРАВЛЕНО И УЛУЧШЕНО)
app.get('/media/:messageId', async (req, res) => {
  try {
    const messageId = decodeURIComponent(req.params.messageId || '').trim();
    if (!messageId) {
      return res.status(400).json({ success: false, message: 'messageId is required' });
    }

    console.log(`[media] Attempting to download media for messageId: ${messageId}`);
    const raw = await wppClient.downloadMedia(messageId);

    let buf = null;
    let mime = 'application/octet-stream';

    // --- Надёжная нормализация ответа ---
    if (Buffer.isBuffer(raw)) {
      buf = raw;
      if (raw.mimetype) mime = raw.mimetype; // Некоторые версии могут возвращать mimetype в буфере
    } else if (typeof raw === 'string') {
      // Вариант 1: Ответ - это строка base64 или data:uri
      if (raw.startsWith('data:')) {
        const parts = raw.split(';base64,');
        mime = parts[0].replace('data:', '');
        buf = Buffer.from(parts[1], 'base64');
      } else {
        // Попытка парсить как JSON, который может содержать base64 или URL
        try {
          const obj = JSON.parse(raw);
          if (obj.data) {
            mime = obj.mimetype || mime;
            buf = Buffer.from(obj.data, 'base64');
          } else if (obj.fileUrl) {
            const response = await axios.get(obj.fileUrl, { responseType: 'arraybuffer' });
            mime = response.headers['content-type'] || mime;
            buf = Buffer.from(response.data);
          }
        } catch (e) {
          // Если не JSON, возможно, это просто base64 строка
          buf = Buffer.from(raw, 'base64');
        }
      }
    } else if (raw && typeof raw === 'object') {
      // Вариант 2: Ответ - это объект
      if (typeof raw.data === 'string') {
        mime = raw.mimetype || mime;
        buf = Buffer.from(raw.data, 'base64');
      } else if (typeof raw.fileUrl === 'string') {
        const response = await axios.get(raw.fileUrl, { responseType: 'arraybuffer' });
        mime = response.headers['content-type'] || mime;
        buf = Buffer.from(response.data);
      }
    }

    if (!buf || buf.length === 0) {
      console.error(`[media] Unable to decode or find buffer for messageId: ${messageId}`);
      return res.status(502).json({ success: false, message: 'Unable to decode media from provider' });
    }

    // --- Определение MIME-типа, если он неизвестен ---
    if (mime === 'application/octet-stream') {
      const fileType = await fileTypeFromBuffer(buf);
      if (fileType) {
        mime = fileType.mime;
      }
    }

    // --- Отправка ответа с поддержкой Range-запросов (для стриминга видео/аудио) ---
    res.set('Content-Type', mime);
    res.set('Cache-Control', 'public, max-age=31536000'); // кэшировать на 1 год

    const size = buf.length;
    const range = req.headers.range;

    if (range) {
      let [start, end] = range.replace(/bytes=/, "").split("-");
      start = parseInt(start, 10);
      end = end ? parseInt(end, 10) : size - 1;

      if (!isNaN(start) && isNaN(end)) {
        end = size - 1;
      }
      if (isNaN(start) && !isNaN(end)) {
        start = size - end;
        end = size - 1;
      }

      if (start >= size || end >= size) {
        res.status(416).set("Content-Range", `bytes */${size}`);
        return res.end();
      }

      res.status(206);
      res.set("Content-Range", `bytes ${start}-${end}/${size}`);
      res.set("Content-Length", end - start + 1);
      res.set("Accept-Ranges", "bytes");
      return res.end(buf.subarray(start, end + 1));
    } else {
      res.set('Content-Length', size);
      return res.end(buf);
    }

  } catch (err) {
    console.error(`[media] CRITICAL ERROR for messageId: ${req.params.messageId}`, err);
    res.status(500).json({ success: false, message: err.message });
  }
});


// === Чаты / Контакты / Группы ===
app.get('/chats', async (req, res) => {
  try {
    const chats = await fetchChatsSafe(wppClient);
    res.json({ success: true, data: chats });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

app.get('/contacts', async (req, res) => {
  try {
    const contacts = await wppClient.getAllContacts();
    res.json({ success: true, data: contacts });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// Создать группу
app.post('/group-create', async (req, res) => {
  const { groupName, participants } = req.body;
  try {
    const memberWids = await Promise.all((participants || []).map(p => ensureWid(p)));
    const result = await wppClient.createGroup(groupName, memberWids);
    res.json({ success: true, data: result });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Добавить в группу
app.post('/group-add', async (req, res) => {
  const { groupId, participants } = req.body;
  try {
    const groupWid = await ensureWid(groupId);
    const memberWids = await Promise.all(participants.map(p => ensureWid(p)));
    const result = await wppClient.addParticipant(groupWid, memberWids);
    res.json({ success: true, data: result });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Удалить из группы
app.post('/group-remove', async (req, res) => {
  const { groupId, participants } = req.body;
  try {
    const groupWid = await ensureWid(groupId);
    const memberWids = await Promise.all(participants.map(p => ensureWid(p)));
    const result = await wppClient.removeParticipant(groupWid, memberWids);
    res.json({ success: true, data: result });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});


// Получить все группы (ИСПРАВЛЕНО)
app.get('/groups', async (req, res) => {
  try {
    const chats = await wppClient.listChats({ onlyGroups: true });
    res.json({ success: true, data: chats });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// Получить информацию о конкретном контакте
app.get('/contact/:contactId', async (req, res) => {
  try {
    const wid = await ensureWid(req.params.contactId);
    const contact = await wppClient.getContact(wid);
    res.json({ success: true, data: contact });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});


// Получить информацию о конкретном чате
app.get('/chat/:chatId', async (req, res) => {
  try {
    const wid = await ensureWid(req.params.chatId);
    const chat = await wppClient.getChatById(wid);
    res.json({ success: true, data: chat });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// Получить информацию о конкретном контакте
app.get('/contact/:contactId/photo', async (req, res) => {
  try {
    const wid = await ensureWid(req.params.contactId);
    const photoUrl = await wppClient.getProfilePicFromServer(wid);
    res.json({ success: true, data: photoUrl });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});



// Получить информацию о конкретной группе
app.get('/group/:groupId', async (req, res) => {
  try {
    const wid = await ensureWid(req.params.groupId);
    const groupInfo = await wppClient.getChatById(wid);
    res.json({ success: true, data: groupInfo });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// Отметить чат как прочитанный
app.post('/send-seen', async (req, res) => {
  const { chatId } = req.body;
  try {
    const wid = await ensureWid(chatId);
    const result = await wppClient.sendSeen(wid);
    res.json({ success: true, data: result });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Имитация "печатает..."
app.post('/typing', async (req, res) => {
  const { chatId, duration = 3000 } = req.body; // ms
  try {
    const wid = await ensureWid(chatId);
    await wppClient.startTyping(wid, duration);
    res.json({ success: true, message: 'Typing status sent' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});
// === Сессия ===
app.post('/logout', async (req, res) => {
  try {
    await wppClient.logout();
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.post('/kill', async (req, res) => {
  try {
    await wppClient.close();
    res.json({ success: true });
    process.exit(0);
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});


// Получить все чаты + аватар + последнее сообщение (ОПТИМИЗИРОВАННАЯ ВЕРСИЯ)
app.get('/chats-full', async (req, res) => {
  if (!wppClient) return res.status(503).json({ success: false, message: 'Client not ready' });

  // Опции запроса
  const onlyUsers = req.query.onlyUsers === '1';
  const onlyGroups = req.query.onlyGroups === '1';
  const withPic = req.query.pic !== '0'; // по умолчанию true
  const limitChats = parseInt(req.query.limit || '0', 10); // 0 = без лимита
  const concurrency = Math.max(1, Math.min(parseInt(req.query.concurrency || '6', 10), 12));

  try {
    // 1) Берём список чатов. Если listChats недоступен — фоллбек на getAllChats
    let chats = [];
    try {
      const opts = {};
      if (onlyUsers) opts.onlyUsers = true;
      if (onlyGroups) opts.onlyGroups = true;
      chats = await wppClient.listChats(opts);
      if (!Array.isArray(chats) || chats.length === 0) {
        throw new Error('listChats returned empty');
      }
    } catch {
      chats = await fetchChatsSafe(wppClient);
      if (onlyUsers) chats = chats.filter(c => !c.isGroup);
      if (onlyGroups) chats = chats.filter(c => c.isGroup);
    }

    if (limitChats > 0 && chats.length > limitChats) {
      chats = chats.slice(0, limitChats);
    }

    // Утилита "батчи" для параллельной обработки
    async function processInBatches(items, batchSize, worker) {
      const out = [];
      for (let i = 0; i < items.length; i += batchSize) {
        const slice = items.slice(i, i + batchSize);
        const part = await Promise.all(slice.map(worker));
        out.push(...part);
      }
      return out;
    }

    // --- Вспомогательные функции ---
    function safeName(chat) {
      return chat?.formattedTitle || chat?.name || chat?.contact?.pushname || chat?.contact?.name || chat?.id?.user || (chat?.id?._serialized || '');
    }

    function pickId(obj) {
      return obj?.id?._serialized || obj?.id || null;
    }

    function pickMsgId(m) {
      return m?.id?._serialized || m?.id?.id || (typeof m?.id === 'string' ? m.id : null) || null;
    }

    // --- Ключевая функция обработки одного чата с оптимизацией ---
    async function buildOne(chat) {
      const wid = pickId(chat);
      const type = chat?.isGroup ? 'group' : 'user';
      const name = safeName(chat);
      const unreadCount = chat?.unreadCount ?? 0;

      let lastMessage = null;
      const existingMsg = chat?.lastMessage;

      if (existingMsg) {
        let text = existingMsg.body || existingMsg.caption || '';

        // Если текста нет, создаем правильную подпись в зависимости от типа
        if (!text) {
          if (existingMsg.type === 'image') text = '[Изображение]';
          else if (existingMsg.type === 'video') text = '[Видео]';
          else if (existingMsg.type === 'sticker') text = '[Стикер]';
          else if (existingMsg.type === 'ptt') text = '[Голосовое сообщение]';
          else if (existingMsg.type === 'document') text = '[Документ]';
          else if (existingMsg.type === 'revoked') text = '[Сообщение удалено]';
          else text = '[Вложение]'; // Для всех остальных случаев
        }

        lastMessage = {
          id: pickMsgId(existingMsg),
          type: existingMsg.type || null,
          text: text, // Используем исправленный текст
          timestamp: existingMsg.timestamp || existingMsg.t || 0,
          fromMe: Boolean(existingMsg.fromMe),
          author: existingMsg.author || existingMsg.sender?.id || null
        };
      } else {
        // Если lastMessage не было в объекте чата, делаем запрос как раньше (fallback)
        try {
          let msgs = await wppClient.getMessages(wid, { count: 1 });
          if (msgs && !Array.isArray(msgs) && Array.isArray(msgs.msgs)) msgs = msgs.msgs;
          if (Array.isArray(msgs) && msgs.length) {
            const m = msgs[msgs.length - 1];
            let fallbackText = m.body || m.caption || '';
            if (!fallbackText) {
              if (m.type === 'image') fallbackText = '[Изображение]';
              else if (m.type === 'video') fallbackText = '[Видео]';
              else if (m.type === 'revoked') fallbackText = '[Сообщение удалено]';
              else fallbackText = '[Вложение]';
            }
            lastMessage = {
              id: pickMsgId(m),
              type: m.type || null,
              text: fallbackText,
              timestamp: m.timestamp || m.t || 0,
              fromMe: Boolean(m.fromMe),
              author: m.author || m.sender?.id || null
            };
          }
        } catch (_) { }
      }

      // Аватар (оставляем как есть, getProfilePicFromServer - самый надежный способ)
      let avatarUrl = null;
      if (withPic) {
        try {
          const pic = await wppClient.getProfilePicFromServer(wid);
          avatarUrl = pic?.imgFull || pic?.img || pic?.eurl || null;
        } catch (_) { }
      }

      return { id: wid, type, name, unreadCount, avatarUrl, lastMessage };
    }

    const data = await processInBatches(chats, concurrency, buildOne);

    // Отсортируем по времени последнего сообщения (свежие вверх)
    data.sort((a, b) => (b?.lastMessage?.timestamp ?? 0) - (a?.lastMessage?.timestamp ?? 0));

    return res.json({ success: true, data });
  } catch (e) {
    return res.status(500).json({ success: false, message: e.message });
  }
});

app.listen(PORT, HOST, () => {
  console.log(`WPPConnect server listening on http://${HOST}:${PORT}`);
});
