'use strict';

/* অচেনা আড্ডা — browser side.
 * Views: home -> rules (18+ consent) -> waiting -> chat -> ended.
 * The browser keeps only a random anonymous id and the theme choice
 * in localStorage. No name, no account, no chat history is stored. */

const INTERESTS = ['গান', 'সিনেমা', 'বই', 'খেলা', 'ভ্রমণ', 'প্রযুক্তি', 'পড়াশোনা', 'আড্ডা'];
const BENGALI_DIGITS = ['০', '১', '২', '৩', '৪', '৫', '৬', '৭', '৮', '৯'];

const $ = (id) => document.getElementById(id);
const views = ['home', 'rules', 'waiting', 'chat', 'ended', 'info'];

function showView(name) {
  for (const view of views) {
    $('view-' + view).classList.toggle('hidden', view !== name);
  }
}

function toBengaliNumber(value) {
  return String(value).replace(/\d/g, (d) => BENGALI_DIGITS[Number(d)]);
}

// --- anonymous id + theme ---------------------------------------------------
function getAnonId() {
  let id = localStorage.getItem('ochhena-anon-id');
  if (!id) {
    id =
      window.crypto && crypto.randomUUID
        ? crypto.randomUUID()
        : 'anon-' + Date.now() + '-' + Math.random().toString(36).slice(2, 12);
    localStorage.setItem('ochhena-anon-id', id);
  }
  return id;
}

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  $('theme-toggle').textContent = theme === 'dark' ? '☀' : '☾';
  localStorage.setItem('ochhena-theme', theme);
}
applyTheme(localStorage.getItem('ochhena-theme') || 'dark');
$('theme-toggle').addEventListener('click', () => {
  applyTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
});

// --- interest chips -----------------------------------------------------------
const selectedInterests = new Set();
const chipsBox = $('interest-chips');
for (const interest of INTERESTS) {
  const chip = document.createElement('button');
  chip.type = 'button';
  chip.className = 'chip';
  chip.textContent = interest;
  chip.addEventListener('click', () => {
    if (selectedInterests.has(interest)) {
      selectedInterests.delete(interest);
      chip.classList.remove('selected');
    } else if (selectedInterests.size < 3) {
      selectedInterests.add(interest);
      chip.classList.add('selected');
    }
  });
  chipsBox.appendChild(chip);
}

// --- socket -------------------------------------------------------------------
const socket = io({ auth: { anonId: getAnonId() } });
let inChat = false;
let waitingTimer = null;
let waitingStartedAt = 0;

socket.on('online_count', ({ count }) => {
  $('online-count').textContent = toBengaliNumber(count) + ' জন এখন অনলাইনে';
});

socket.on('waiting', () => {
  inChat = false;
  showView('waiting');
  waitingStartedAt = Date.now();
  clearInterval(waitingTimer);
  const tick = () => {
    const seconds = Math.floor((Date.now() - waitingStartedAt) / 1000);
    $('waiting-time').textContent = toBengaliNumber(seconds) + ' সেকেন্ড ধরে অপেক্ষা';
    if (seconds >= 30) {
      $('waiting-text').textContent =
        'এই মুহূর্তে কেউ ফাঁকা নেই। অপেক্ষা করুন, অথবা কিছুক্ষণ পরে আবার চেষ্টা করুন।';
    }
  };
  tick();
  waitingTimer = setInterval(tick, 1000);
});

socket.on('matched', ({ sharedInterests }) => {
  clearInterval(waitingTimer);
  inChat = true;
  $('messages').innerHTML = '';
  $('shared-interests').textContent =
    sharedInterests && sharedInterests.length
      ? 'দুজনেরই পছন্দ: ' + sharedInterests.join(', ')
      : 'নাম-পরিচয় ছাড়াই কথা বলুন';
  addSystemMessage('অচেনা একজন যুক্ত হয়েছেন। হাই বলুন!');
  showView('chat');
  $('message-input').focus();
});

socket.on('message', ({ text }) => {
  hideTyping();
  addBubble(text, 'them');
});

socket.on('message_sent', ({ text }) => {
  addBubble(text, 'me');
});

socket.on('system_notice', ({ text }) => addSystemMessage(text));

let typingHideTimer = null;
socket.on('typing', ({ isTyping }) => {
  if (isTyping) {
    $('typing').classList.remove('hidden');
    clearTimeout(typingHideTimer);
    typingHideTimer = setTimeout(hideTyping, 2500);
  } else {
    hideTyping();
  }
});
function hideTyping() {
  $('typing').classList.add('hidden');
}

socket.on('partner_left', () => {
  if (!inChat) return;
  inChat = false;
  hideTyping();
  showEnded('অচেনা জন চলে গেছেন', 'কথোপকথনটি মুছে ফেলা হয়েছে। নতুন কারো সঙ্গে কথা বলুন।');
});

socket.on('report_done', () => {
  inChat = false;
  showEnded(
    'রিপোর্ট পাঠানো হয়েছে',
    'ধন্যবাদ। চ্যাটটি নিরাপত্তা যাচাইয়ের জন্য রাখা হয়েছে এবং ওই ব্যক্তির সঙ্গে আর জোড়া বাঁধা হবে না।'
  );
});

socket.on('blocked_done', () => {
  inChat = false;
  showEnded('ব্লক করা হয়েছে', 'ওই ব্যক্তির সঙ্গে আর কখনো জোড়া বাঁধা হবে না।');
});

socket.on('disconnect', () => {
  $('online-count').textContent = 'সংযোগ বিচ্ছিন্ন';
  if (inChat) {
    inChat = false;
    showEnded('সংযোগ বিচ্ছিন্ন হয়েছে', 'ইন্টারনেট সংযোগ পরীক্ষা করে আবার চেষ্টা করুন।');
  }
});

// --- chat UI --------------------------------------------------------------------
function addBubble(text, who) {
  const bubble = document.createElement('div');
  bubble.className = 'bubble ' + who;
  bubble.textContent = text; // textContent: no HTML injection from strangers
  $('messages').appendChild(bubble);
  $('messages').scrollTop = $('messages').scrollHeight;
}

function addSystemMessage(text) {
  const line = document.createElement('p');
  line.className = 'system-msg';
  line.textContent = text;
  $('messages').appendChild(line);
  $('messages').scrollTop = $('messages').scrollHeight;
}

function showEnded(title, text) {
  clearInterval(waitingTimer);
  $('ended-title').textContent = title;
  $('ended-text').textContent = text;
  showView('ended');
}

const input = $('message-input');
function sendMessage() {
  const text = input.value.trim();
  if (!text || !inChat) return;
  socket.emit('message', { text });
  socket.emit('typing', { isTyping: false });
  input.value = '';
  input.style.height = 'auto';
  input.focus();
}
$('send-btn').addEventListener('click', sendMessage);
input.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    sendMessage();
  }
});

let typingSentAt = 0;
input.addEventListener('input', () => {
  input.style.height = 'auto';
  input.style.height = Math.min(input.scrollHeight, 110) + 'px';
  const now = Date.now();
  if (inChat && now - typingSentAt > 1200) {
    typingSentAt = now;
    socket.emit('typing', { isTyping: input.value.length > 0 });
  }
});

// --- flow buttons -----------------------------------------------------------------
function joinQueue() {
  $('waiting-text').textContent = 'আরেকজন এলেই চ্যাট শুরু হবে।';
  socket.emit('join_queue', { interests: [...selectedInterests] });
  showView('waiting');
}

$('start-btn').addEventListener('click', () => showView('rules'));
$('rules-back').addEventListener('click', () => showView('home'));
$('consent-check').addEventListener('change', (event) => {
  $('consent-btn').disabled = !event.target.checked;
});
$('consent-btn').addEventListener('click', joinQueue);

$('cancel-wait-btn').addEventListener('click', () => {
  socket.emit('leave_queue');
  clearInterval(waitingTimer);
  showView('home');
});

$('next-btn').addEventListener('click', () => {
  inChat = false;
  hideTyping();
  socket.emit('next');
  showView('waiting');
});

$('end-btn').addEventListener('click', () => {
  inChat = false;
  socket.emit('end_chat');
  showEnded('চ্যাট শেষ করেছেন', 'কথোপকথনটি মুছে ফেলা হয়েছে।');
});

$('block-btn').addEventListener('click', () => {
  if (window.confirm('এই ব্যক্তিকে ব্লক করবেন? তাঁর সঙ্গে আর কখনো জোড়া বাঁধা হবে না।')) {
    socket.emit('block');
  }
});

$('report-btn').addEventListener('click', () => {
  const reason = window.prompt(
    'কী কারণে রিপোর্ট করছেন? (হয়রানি / যৌন বিষয়বস্তু / প্রতারণা / অন্য)',
    ''
  );
  if (reason !== null) {
    socket.emit('report', { reason });
  }
});

$('again-btn').addEventListener('click', joinQueue);
$('home-btn').addEventListener('click', () => showView('home'));

// --- info pages ---------------------------------------------------------------------
const INFO_PAGES = {
  help: `
    <h2>সাহায্য</h2>
    <p><strong>কীভাবে কাজ করে?</strong> চ্যাট শুরু করুন চাপুন, নিয়মে সম্মতি দিন,
    তারপর অপেক্ষা করা আরেকজনের সঙ্গে আপনাকে জোড়া বাঁধা হবে। আগ্রহ বেছে নিলে
    একই আগ্রহের মানুষ পাওয়ার সম্ভাবনা বাড়ে, তবে নিশ্চয়তা নেই।</p>
    <p><strong>কেউ আসছে না কেন?</strong> একই মুহূর্তে আরেকজনকে অনলাইনে থাকতে হয়।
    ফাঁকা সময়ে অপেক্ষা লম্বা হতে পারে।</p>
    <p><strong>অস্বস্তি লাগলে?</strong> পরের জন চাপুন, অথবা রিপোর্ট ও ব্লক করুন।
    রিপোর্ট করলে চ্যাটটি যাচাইয়ের জন্য রাখা হয় এবং ওই ব্যক্তির সঙ্গে আর জোড়া বাঁধা হয় না।</p>
    <p><strong>খরচ?</strong> সম্পূর্ণ ফ্রি। কোনো প্রিমিয়াম বা পেমেন্ট নেই।</p>`,
  terms: `
    <h2>শর্তাবলী</h2>
    <p>এই সেবা শুধু <strong>১৮ বছর বা তার বেশি</strong> বয়সীদের জন্য।</p>
    <ul>
      <li>হয়রানি, ঘৃণামূলক কথা, যৌন বিষয়বস্তু নিষেধ।</li>
      <li>প্রতারণা নিষেধ — টাকা, বিকাশ/নগদ/ব্যাংকের তথ্য চাওয়া যাবে না।</li>
      <li>নিজের বা অন্যের ব্যক্তিগত তথ্য (নাম, ঠিকানা, ফোন, সামাজিক মাধ্যম) দেওয়া যাবে না।</li>
      <li>স্প্যাম, বিজ্ঞাপন, বট বা স্ক্রিপ্ট ব্যবহার নিষেধ।</li>
    </ul>
    <p>নিয়ম ভাঙলে সতর্কবার্তা, চ্যাট বন্ধ বা স্থায়ী নিষেধাজ্ঞা দেওয়া হতে পারে।
    অচেনা ব্যক্তি আপনার পাঠানো যেকোনো কিছুর স্ক্রিনশট নিতে পারেন — সাবধানে লিখুন।</p>`,
  privacy: `
    <h2>গোপনীয়তা নীতি</h2>
    <p><strong>অ্যাকাউন্ট লাগে না।</strong> নাম, ইমেইল বা ফোন নম্বর নেওয়া হয় না।</p>
    <p><strong>চ্যাট সংরক্ষণ হয় না।</strong> বার্তা শুধু সার্ভারের মেমোরিতে থাকে এবং
    চ্যাট শেষ হলেই মুছে যায়। একমাত্র ব্যতিক্রম রিপোর্ট করা চ্যাট, যা নিরাপত্তা
    যাচাইয়ের জন্য সর্বোচ্চ ৩০ দিন রাখা হয়।</p>
    <p>ব্রাউজারে একটি এলোমেলো পরিচয় নম্বর রাখা হয়, যাতে ব্লক বা রিপোর্ট করা
    ব্যক্তির সঙ্গে আবার জোড়া না বাঁধে। এতে আপনার পরিচয় জানা যায় না।</p>
    <p>বিজ্ঞাপনের কুকি বা ট্র্যাকার ব্যবহার করা হয় না।</p>`,
};

document.querySelectorAll('[data-info]').forEach((button) => {
  button.addEventListener('click', () => {
    $('info-content').innerHTML = INFO_PAGES[button.dataset.info];
    showView('info');
  });
});
$('info-back').addEventListener('click', () => showView('home'));

showView('home');
