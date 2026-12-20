'use strict';

/* Smoke test: starts the real server, connects fake strangers and checks
 * matching, message filtering, "next" avoid-rematch, and reporting. */

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { io } = require('socket.io-client');

const PORT = 3107;
const URL = `http://localhost:${PORT}`;
const reportsPath = path.join(os.tmpdir(), `ochhena-reports-${Date.now()}.jsonl`);

let failures = 0;
function check(name, condition) {
  console.log(`${condition ? 'PASS' : 'FAIL'}  ${name}`);
  if (!condition) failures += 1;
}
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function once(socket, event, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout waiting for ${event}`)), timeoutMs);
    socket.once(event, (payload) => {
      clearTimeout(timer);
      resolve(payload);
    });
  });
}
function connect(anonId) {
  return io(URL, { auth: { anonId }, transports: ['websocket'] });
}

async function main() {
  const server = spawn('node', ['server.js'], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, PORT: String(PORT), REPORTS_PATH: reportsPath },
    stdio: 'pipe',
  });
  try {
    await wait(900);

    const health = await fetch(`${URL}/health`).then((r) => r.json());
    check('health endpoint', health.ok === true);

    const a = connect('anon-aaaa-1111');
    const b = connect('anon-bbbb-2222');
    await Promise.all([once(a, 'connect'), once(b, 'connect')]);

    // Matching with a shared interest
    const aMatched = once(a, 'matched');
    const bMatched = once(b, 'matched');
    a.emit('join_queue', { interests: ['গান', 'বই'] });
    await wait(150);
    b.emit('join_queue', { interests: ['গান'] });
    const [aMatch, bMatch] = await Promise.all([aMatched, bMatched]);
    check('two strangers matched', true);
    check(
      'shared interest reported',
      aMatch.sharedInterests.includes('গান') && bMatch.sharedInterests.includes('গান')
    );

    // Phone numbers are masked before delivery
    const bGetsMessage = once(b, 'message');
    a.emit('message', { text: 'আমার নম্বর 01712-345678 কল করো' });
    const delivered = await bGetsMessage;
    check('phone number masked', !delivered.text.includes('01712'));

    // Blocked words are masked
    const aGetsMessage = once(a, 'message');
    b.emit('message', { text: 'তুমি একটা বোকাচোদা' });
    const delivered2 = await aGetsMessage;
    check('blocked word masked', !delivered2.text.includes('বোকাচোদা'));

    // "Next" must not immediately rematch the same stranger
    let rematched = false;
    a.on('matched', () => { rematched = true; });
    const bLeft = once(b, 'partner_left');
    a.emit('next');
    await bLeft;
    check('partner notified on next', true);
    b.emit('join_queue', { interests: [] });
    await wait(1500);
    check('no immediate rematch after next', rematched === false);

    // A third stranger matches someone, then a report is saved + blocks
    const c = connect('anon-cccc-3333');
    await once(c, 'connect');
    const cMatched = once(c, 'matched');
    c.emit('join_queue', { interests: [] });
    await cMatched;
    check('third stranger matched', true);

    const reportDone = once(c, 'report_done');
    c.emit('report', { reason: 'পরীক্ষা' });
    await reportDone;
    await wait(200);
    const saved = fs.existsSync(reportsPath) ? fs.readFileSync(reportsPath, 'utf8') : '';
    check('report saved to file', saved.includes('anon-cccc-3333'));

    a.close(); b.close(); c.close();
  } finally {
    server.kill();
    if (fs.existsSync(reportsPath)) fs.unlinkSync(reportsPath);
  }

  console.log(failures === 0 ? '\nসব পরীক্ষা পাস।' : `\n${failures}টি পরীক্ষা ব্যর্থ।`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error('FAIL ', error.message);
  process.exit(1);
});
