'use strict';

/*
 * অচেনা আড্ডা — anonymous 1-to-1 text chat server.
 *
 * One Node service serves the web page and the Socket.IO matching/chat,
 * so it deploys as a single service (Render / Railway / any VPS).
 *
 * Privacy model:
 * - No accounts. The browser keeps a random anonymous id in localStorage;
 *   it is only used to avoid rematching blocked/reported strangers.
 * - Chat messages live in memory only and are deleted when the chat ends.
 * - The ONLY exception is a reported chat: a copy is appended to
 *   data/reports.jsonl for safety review.
 */

const path = require('path');
const fs = require('fs');
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');

const PORT = process.env.PORT || 3000;
const REPORTS_PATH =
  process.env.REPORTS_PATH || path.join(__dirname, 'data', 'reports.jsonl');

const ALLOWED_INTERESTS = [
  'গান',
  'সিনেমা',
  'বই',
  'খেলা',
  'ভ্রমণ',
  'প্রযুক্তি',
  'পড়াশোনা',
  'আড্ডা',
];
const MAX_MESSAGE_LENGTH = 1000;
const MAX_TRANSCRIPT = 200;
const AVOID_REMATCH_MS = 30 * 1000;

// ---------------------------------------------------------------------------
// Word / personal-info filter
// ---------------------------------------------------------------------------

// Keep this list growing from real reports. Matching is case-insensitive and
// ignores separators people insert between letters (f.u.c.k, b a l, ...).
const BLOCKED_WORDS = [
  // English
  'fuck', 'fucker', 'fucking', 'bitch', 'bastard', 'asshole', 'dick',
  'pussy', 'whore', 'slut', 'porn', 'sexchat', 'nude', 'nudes',
  // Banglish transliterations
  'bal', 'baal', 'magi', 'magir', 'khanki', 'khankir', 'chod', 'choda',
  'chudi', 'chudbo', 'bokachoda', 'madarchod', 'bainchod', 'haramjada',
  'kuttar', 'shuarer', 'lanja',
  // Bangla script
  'বাল', 'মাগি', 'খানকি', 'চোদ', 'চোদা', 'চুদি', 'বোকাচোদা', 'মাদারচোদ',
  'বাইনচোদ', 'হারামজাদা', 'কুত্তার', 'শুয়োরের', 'ল্যাংটা', 'নেংটা',
];

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const blockedPatterns = BLOCKED_WORDS.map((word) => {
  const spaced = word.split('').map(escapeRegExp).join('[\\s._\\-*]*');
  return new RegExp(spaced, 'gi');
});

// Bangladeshi mobile numbers, with or without +880 and separators.
const PHONE_PATTERN =
  /(\+?880|0)[\s-]?1[3-9](?:[\s-]?\d){8}/g;
const EMAIL_PATTERN = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const URL_PATTERN = /(https?:\/\/|www\.)[^\s]+/gi;

/** Mask blocked words and personal info. Returns { text, changed }. */
function filterMessage(raw) {
  let text = raw;
  for (const pattern of blockedPatterns) {
    text = text.replace(pattern, '***');
  }
  text = text.replace(PHONE_PATTERN, '[নম্বর লুকানো হয়েছে]');
  text = text.replace(EMAIL_PATTERN, '[ইমেইল লুকানো হয়েছে]');
  text = text.replace(URL_PATTERN, '[লিংক লুকানো হয়েছে]');
  return { text, changed: text !== raw };
}

// ---------------------------------------------------------------------------
// State (all in memory — restart clears queues, chats and blocks)
// ---------------------------------------------------------------------------

/** socketId -> { anonId, interests:Set, partnerId, roomId, queuedAt, avoidAnonId, avoidUntil, messageTimes:number[] } */
const users = new Map();
/** socketIds waiting for a partner, in arrival order */
const queue = [];
/** roomId -> { members:[socketId, socketId], messages:[{from, text, at}] } */
const rooms = new Map();
/** anonId -> Set of blocked anonIds */
const blocks = new Map();

let roomCounter = 0;

function isBlocked(aAnonId, bAnonId) {
  return (
    (blocks.get(aAnonId) && blocks.get(aAnonId).has(bAnonId)) ||
    (blocks.get(bAnonId) && blocks.get(bAnonId).has(aAnonId))
  );
}

function addBlock(blockerAnonId, blockedAnonId) {
  if (!blocks.has(blockerAnonId)) blocks.set(blockerAnonId, new Set());
  blocks.get(blockerAnonId).add(blockedAnonId);
}

function sharedInterests(a, b) {
  return [...a.interests].filter((interest) => b.interests.has(interest));
}

function canMatch(aId, bId, now) {
  const a = users.get(aId);
  const b = users.get(bId);
  if (!a || !b || aId === bId) return false;
  if (a.partnerId || b.partnerId) return false;
  if (a.anonId === b.anonId) return false; // same browser, two tabs
  if (isBlocked(a.anonId, b.anonId)) return false;
  // After "next", do not immediately rematch the same stranger.
  if (a.avoidAnonId === b.anonId && now < a.avoidUntil) return false;
  if (b.avoidAnonId === a.anonId && now < b.avoidUntil) return false;
  return true;
}

function removeFromQueue(socketId) {
  const index = queue.indexOf(socketId);
  if (index !== -1) queue.splice(index, 1);
}

/**
 * Try to pair `socketId` with someone already waiting.
 * Among eligible waiters, prefer the most shared interests,
 * then whoever has waited longest.
 */
function tryMatch(socketId) {
  const me = users.get(socketId);
  if (!me || me.partnerId) return false;
  const now = Date.now();

  let bestId = null;
  let bestScore = -1;
  let bestQueuedAt = Infinity;
  for (const candidateId of queue) {
    if (!canMatch(socketId, candidateId, now)) continue;
    const candidate = users.get(candidateId);
    const score = sharedInterests(me, candidate).length;
    if (score > bestScore || (score === bestScore && candidate.queuedAt < bestQueuedAt)) {
      bestId = candidateId;
      bestScore = score;
      bestQueuedAt = candidate.queuedAt;
    }
  }
  if (!bestId) return false;

  const partner = users.get(bestId);
  removeFromQueue(socketId);
  removeFromQueue(bestId);

  roomCounter += 1;
  const roomId = `room-${roomCounter}`;
  rooms.set(roomId, { members: [socketId, bestId], messages: [] });
  me.partnerId = bestId;
  me.roomId = roomId;
  partner.partnerId = socketId;
  partner.roomId = roomId;

  const shared = sharedInterests(me, partner);
  io.to(socketId).emit('matched', { sharedInterests: shared });
  io.to(bestId).emit('matched', { sharedInterests: shared });
  return true;
}

/** End the current chat of `socketId` (if any) and notify the partner. */
function endChat(socketId, reason) {
  const me = users.get(socketId);
  if (!me || !me.partnerId) return null;
  const partnerId = me.partnerId;
  const roomId = me.roomId;
  const partner = users.get(partnerId);

  me.partnerId = null;
  me.roomId = null;
  if (partner) {
    partner.partnerId = null;
    partner.roomId = null;
    io.to(partnerId).emit('partner_left', { reason });
  }
  const room = rooms.get(roomId);
  rooms.delete(roomId); // transcript deleted here, unless already reported
  return { partnerId, partner, room };
}

function broadcastOnlineCount() {
  io.emit('online_count', { count: users.size });
}

function saveReport(report) {
  fs.mkdirSync(path.dirname(REPORTS_PATH), { recursive: true });
  fs.appendFileSync(REPORTS_PATH, JSON.stringify(report) + '\n', 'utf8');
}

// ---------------------------------------------------------------------------
// HTTP + Socket.IO
// ---------------------------------------------------------------------------

const app = express();
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
});
app.use(express.static(path.join(__dirname, 'public')));
app.get('/health', (req, res) => {
  res.json({ ok: true, online: users.size, waiting: queue.length });
});

const server = http.createServer(app);
const io = new Server(server, {
  maxHttpBufferSize: 16 * 1024, // text only; reject anything big
});

io.on('connection', (socket) => {
  const rawAnonId = socket.handshake.auth && socket.handshake.auth.anonId;
  const anonId =
    typeof rawAnonId === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(rawAnonId)
      ? rawAnonId
      : `guest-${socket.id}`;

  users.set(socket.id, {
    anonId,
    interests: new Set(),
    partnerId: null,
    roomId: null,
    queuedAt: 0,
    avoidAnonId: null,
    avoidUntil: 0,
    messageTimes: [],
  });
  broadcastOnlineCount();

  socket.on('join_queue', (payload) => {
    const me = users.get(socket.id);
    if (!me || me.partnerId) return;
    const interests = Array.isArray(payload && payload.interests)
      ? payload.interests.filter((i) => ALLOWED_INTERESTS.includes(i)).slice(0, 3)
      : [];
    me.interests = new Set(interests);
    if (!queue.includes(socket.id)) {
      me.queuedAt = Date.now();
      queue.push(socket.id);
    }
    if (!tryMatch(socket.id)) {
      socket.emit('waiting');
    }
  });

  socket.on('leave_queue', () => {
    removeFromQueue(socket.id);
  });

  socket.on('message', (payload) => {
    const me = users.get(socket.id);
    if (!me || !me.partnerId) return;
    const raw = typeof (payload && payload.text) === 'string' ? payload.text.trim() : '';
    if (!raw) return;
    if (raw.length > MAX_MESSAGE_LENGTH) {
      socket.emit('system_notice', { text: 'বার্তা অনেক লম্বা, ছোট করে লিখুন।' });
      return;
    }

    // Simple rate limit: at most 8 messages in any 5-second window.
    const now = Date.now();
    me.messageTimes = me.messageTimes.filter((t) => now - t < 5000);
    if (me.messageTimes.length >= 8) {
      socket.emit('system_notice', { text: 'একটু ধীরে লিখুন।' });
      return;
    }
    me.messageTimes.push(now);

    const { text, changed } = filterMessage(raw);
    const room = rooms.get(me.roomId);
    if (room && room.messages.length < MAX_TRANSCRIPT) {
      room.messages.push({ from: me.anonId, text, at: new Date(now).toISOString() });
    }
    io.to(me.partnerId).emit('message', { text, at: now });
    socket.emit('message_sent', { text, at: now, filtered: changed });
    if (changed) {
      socket.emit('system_notice', {
        text: 'নিয়ম অনুযায়ী বার্তার কিছু অংশ লুকানো হয়েছে। ব্যক্তিগত তথ্য শেয়ার করবেন না।',
      });
    }
  });

  socket.on('typing', (payload) => {
    const me = users.get(socket.id);
    if (!me || !me.partnerId) return;
    io.to(me.partnerId).emit('typing', { isTyping: Boolean(payload && payload.isTyping) });
  });

  // "পরের জন" — leave this stranger, avoid rematching them for a while,
  // and go straight back into the queue.
  socket.on('next', () => {
    const me = users.get(socket.id);
    if (!me) return;
    const ended = endChat(socket.id, 'next');
    if (ended && ended.partner) {
      me.avoidAnonId = ended.partner.anonId;
      me.avoidUntil = Date.now() + AVOID_REMATCH_MS;
    }
    removeFromQueue(socket.id);
    me.queuedAt = Date.now();
    queue.push(socket.id);
    if (!tryMatch(socket.id)) {
      socket.emit('waiting');
    }
  });

  socket.on('end_chat', () => {
    endChat(socket.id, 'ended');
    removeFromQueue(socket.id);
  });

  socket.on('block', () => {
    const me = users.get(socket.id);
    if (!me || !me.partnerId) return;
    const partner = users.get(me.partnerId);
    if (partner) addBlock(me.anonId, partner.anonId);
    endChat(socket.id, 'blocked');
    socket.emit('blocked_done');
  });

  socket.on('report', (payload) => {
    const me = users.get(socket.id);
    if (!me || !me.partnerId) return;
    const partner = users.get(me.partnerId);
    const room = rooms.get(me.roomId);
    const reason =
      typeof (payload && payload.reason) === 'string'
        ? payload.reason.slice(0, 200)
        : '';
    try {
      saveReport({
        at: new Date().toISOString(),
        reporterAnonId: me.anonId,
        reportedAnonId: partner ? partner.anonId : null,
        reason,
        messages: room ? room.messages : [],
      });
    } catch (error) {
      console.error('Could not save report:', error.message);
    }
    if (partner) addBlock(me.anonId, partner.anonId);
    endChat(socket.id, 'reported');
    socket.emit('report_done');
  });

  socket.on('disconnect', () => {
    endChat(socket.id, 'disconnected');
    removeFromQueue(socket.id);
    users.delete(socket.id);
    broadcastOnlineCount();
  });
});

// People who pressed "next" may be waiting out the avoid-rematch window;
// retry matching periodically so they pair up once it expires.
setInterval(() => {
  for (const socketId of [...queue]) {
    tryMatch(socketId);
  }
}, 2000).unref();

if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`অচেনা আড্ডা চলছে: http://localhost:${PORT}`);
  });
}

module.exports = { app, server, io, filterMessage, ALLOWED_INTERESTS };
