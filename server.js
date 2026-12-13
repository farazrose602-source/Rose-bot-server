'use strict';
// Rose bot server: connects the Rose website (WebSocket) to real Minecraft Bedrock bots.
// Secrets are NOT in this file. Set ROSE_TOKEN in Render -> Environment.

const http = require('http');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const bedrock = require('bedrock-protocol');

const PORT = process.env.PORT || 8787;
const TOKEN = process.env.ROSE_TOKEN;
const MC_HOST = process.env.MC_HOST || 'play.lbsg.net';
const MC_PORT = parseInt(process.env.MC_PORT || '19132', 10);
const MC_VERSION = process.env.BEDROCK_VERSION || undefined; // leave empty to auto-detect
const MAX_BOTS = 20;

// What the bot types in the lobby to reach each game server.
// CHECK THESE against how you join SM25 / SM12 on Lifeboat, and change if needed.
const JOIN_COMMAND = {
  SM25: process.env.SM25_COMMAND || '/server SM25',
  SM12: process.env.SM12_COMMAND || '/server SM12',
};
const JOIN_DELAY_MS = 4000;

if (!TOKEN || TOKEN.length < 8) {
  console.error('Set ROSE_TOKEN (at least 8 characters) in the environment first.');
  process.exit(1);
}

const bots = new Map(); // id -> bot
const sockets = new Set(); // authenticated website connections

function sendAll(obj) {
  const s = JSON.stringify(obj);
  for (const ws of sockets) if (ws.readyState === 1) ws.send(s);
}
function sendTo(ws, obj) {
  if (ws.readyState === 1) ws.send(JSON.stringify(obj));
}
function safeEqual(a, b) {
  const x = crypto.createHash('sha256').update(String(a)).digest();
  const y = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
}
const log = (...a) => console.log(new Date().toISOString(), ...a);

function chatText(p) {
  try {
    if (p.type === 'chat') return `<${p.source_name}> ${p.message}`;
    let m = String(p.message || '');
    if (Array.isArray(p.parameters)) p.parameters.forEach((x, i) => { m = m.replace('%' + (i + 1), x); m = m.replace('%s', x); });
    return m;
  } catch (e) { return ''; }
}

function say(bot, msg) {
  // Sends chat. Messages starting with "/" are run as commands by the server.
  if (!bot.client || !bot.on) return false;
  bot.client.queue('text', {
    type: 'chat', needs_translation: false, source_name: bot.client.username || bot.name,
    xuid: '', platform_chat_id: '', filtered_message: '', message: String(msg).slice(0, 250),
  });
  return true;
}

function stopBot(id, silent) {
  const bot = bots.get(id);
  if (!bot) return;
  bot.stopping = true;
  clearTimeout(bot.joinTimer);
  try { bot.client && bot.client.close(); } catch (e) {}
  bots.delete(id);
  if (!silent) sendAll({ type: 'status', id, on: false });
}

function startBot(id, name, sm) {
  if (!JOIN_COMMAND[sm]) return sendAll({ type: 'err', msg: 'Pick SM25 or SM12 first' });
  if (bots.has(id)) stopBot(id, true);
  if (bots.size >= MAX_BOTS) return sendAll({ type: 'err', msg: 'Bot limit reached' });

  const label = String(name || 'Bot').replace(/[^A-Za-z0-9_]/g, '').slice(0, 24) || 'Bot';
  const bot = { id, name: label, sm, client: null, on: false, stopping: false, players: new Map(), joinTimer: null };
  bots.set(id, bot);

  const opts = {
    host: MC_HOST,
    port: MC_PORT,
    username: label,              // used as the saved-sign-in name
    offline: false,               // real Microsoft sign-in (Lifeboat needs it)
    profilesFolder: './auth/' + label,
    onMsaCode: (d) => sendAll({ type: 'msa', id, uri: d.verification_uri, code: d.user_code }),
  };
  if (MC_VERSION) opts.version = MC_VERSION;

  let client;
  try {
    client = bedrock.createClient(opts);
  } catch (e) {
    bots.delete(id);
    return sendAll({ type: 'err', msg: 'Could not start ' + label + ': ' + e.message });
  }
  bot.client = client;

  client.on('spawn', () => {
    bot.on = true;
    sendAll({ type: 'status', id, on: true });
    sendAll({ type: 'chat', id, text: '[join] connected to Lifeboat, going to ' + sm });
    bot.joinTimer = setTimeout(() => say(bot, JOIN_COMMAND[sm]), JOIN_DELAY_MS);
  });

  client.on('text', (p) => {
    const t = chatText(p);
    if (t) sendAll({ type: 'chat', id, text: t });
  });

  client.on('player_list', (p) => {
    try {
      const r = p.records;
      (r.records || []).forEach((x) => {
        if (r.type === 'add') bot.players.set(x.uuid, x.username);
        else bot.players.delete(x.uuid);
      });
    } catch (e) {}
  });

  client.on('inventory_content', (p) => {
    try {
      if (p.window_id !== 'inventory' && p.window_id !== 0) return;
      const n = (p.input || []).filter((i) => i && i.network_id !== 0).length;
      sendAll({ type: 'inv', id, slots: n });
    } catch (e) {}
  });

  const ended = (why) => {
    if (bots.get(id) !== bot) return;
    clearTimeout(bot.joinTimer);
    bots.delete(id);
    sendAll({ type: 'status', id, on: false });
    if (!bot.stopping && why) sendAll({ type: 'chat', id, text: '[left] ' + why });
  };
  client.on('kick', (p) => ended('kicked: ' + (p && (p.message || p.reason) || 'unknown')));
  client.on('close', () => ended('connection closed'));
  client.on('error', (e) => {
    log('bot error', label, e && e.message);
    sendAll({ type: 'err', msg: label + ': ' + (e && e.message ? e.message : 'connection error') });
    ended('error');
  });
}

// ---- HTTP (Render needs a web page to answer) + WebSocket ----
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/plain' });
  res.end('Rose bot server is running');
});
const wss = new WebSocketServer({ server, maxPayload: 8 * 1024 * 1024 });

wss.on('connection', (ws) => {
  ws.authed = false;
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  const kill = setTimeout(() => { if (!ws.authed) ws.close(); }, 10000);

  ws.on('message', (raw) => {
    let m;
    try { m = JSON.parse(raw.toString()); } catch (e) { return; }

    if (!ws.authed) {
      if (m.type === 'hello' && safeEqual(m.token || '', TOKEN)) {
        ws.authed = true;
        clearTimeout(kill);
        sockets.add(ws);
        bots.forEach((b) => sendTo(ws, { type: 'status', id: b.id, on: b.on }));
      } else {
        sendTo(ws, { type: 'err', msg: 'Wrong token' });
        ws.close();
      }
      return;
    }

    const bot = bots.get(m.id);
    switch (m.type) {
      case 'start': startBot(m.id, m.name, m.sm); break;
      case 'stop': stopBot(m.id); break;
      case 'players':
        if (bot) sendTo(ws, { type: 'players', id: m.id, list: Array.from(bot.players.values()).filter(Boolean) });
        else sendTo(ws, { type: 'err', msg: 'Start the bot first' });
        break;
      case 'ai': // text typed in the panel is sent into game chat (or run as a command if it starts with /)
        if (!bot || !say(bot, m.text)) sendTo(ws, { type: 'err', msg: 'Bot is not in the game' });
        break;
      case 'schematic': case 'build': case 'cancelbuild':
        sendTo(ws, { type: 'err', msg: 'Building is not built into this server yet' });
        break;
    }
  });
  ws.on('close', () => { clearTimeout(kill); sockets.delete(ws); });
});

setInterval(() => {
  wss.clients.forEach((ws) => {
    if (!ws.isAlive) return ws.terminate();
    ws.isAlive = false;
    ws.ping();
  });
}, 25000);

process.on('uncaughtException', (e) => log('uncaught', e && e.stack));
process.on('unhandledRejection', (e) => log('unhandled', e && e.stack || e));

server.listen(PORT, () => log('Rose bot server listening on', PORT));
