/* Flapsters Arcade — Socket.io multiplayer + server-authoritative creator rewards
   Run: npm install && npm start   (then open http://localhost:3000)
   Set PORT env var to use a different port.                                  */
const http = require("http");
const fs = require("fs");
const path = require("path");
const { Server } = require("socket.io");

const PORT = Number(process.env.PORT) || 3000;
const ROOT = __dirname;
const STORE = path.join(ROOT, "flapsters-server.json");

const GRAV = 0.42, FLAP = -7.2, GAP = 160, GROUND = 540, SPEED = 2.8;
const REWARD_SECONDS = 300, REWARD_COINS = 25;
const TICK_MS = 33;

const MIME = {
  ".html": "text/html; charset=utf-8", ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8",
  ".png": "image/png", ".jpg": "image/jpeg", ".svg": "image/svg+xml", ".ico": "image/x-icon"
};

/* ---------- persistent state (creator coins, games, playtime) ---------- */
function blankStore() {
  return { coins: {}, creatorCoins: {}, logs: {}, playtime: {}, games: {} };
}
let store = blankStore();
try {
  if (fs.existsSync(STORE)) store = { ...blankStore(), ...JSON.parse(fs.readFileSync(STORE, "utf8")) };
} catch (e) { console.warn("Could not read saved state, starting fresh:", e.message); }

let saveTimer = null;
function persist() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      const tmp = STORE + ".tmp";
      fs.writeFileSync(tmp, JSON.stringify(store, null, 1));
      fs.renameSync(tmp, STORE);
    } catch (e) { console.warn("Could not save state:", e.message); }
  }, 700);
}

function day() { return new Date().toISOString().slice(0, 10); }
function clean(s, n = 24) { return String(s == null ? "" : s).replace(/[<>&"']/g, "").trim().slice(0, n); }
function num(v, lo, hi, def) { let x = Number(v); return isFinite(x) ? Math.max(lo, Math.min(hi, x)) : def; }
function logFor(uid, icon, html) {
  if (!store.logs[uid]) store.logs[uid] = [];
  store.logs[uid].unshift({ icon, html, ts: Date.now() });
  store.logs[uid] = store.logs[uid].slice(0, 60);
}
function uidState(uid) {
  return {
    uid, coins: store.coins[uid] || 0, creatorCoins: store.creatorCoins[uid] || 0,
    logs: store.logs[uid] || [], games: Object.values(store.games).filter(g => g.creator === uid)
  };
}
function pushCreator(uid) {
  if (uid) io.to("u:" + uid).emit("creator:update", uidState(uid));
}
function pushGames() {
  io.emit("games:update", Object.values(store.games).sort((a, b) => b.createdAt - a.createdAt));
}

/* ---------- static file server ---------- */
const server = http.createServer((req, res) => {
  let rel = decodeURIComponent((req.url || "/").split("?")[0].split("#")[0]);
  if (rel === "/") rel = "/index.html";
  if (rel === "/flapsters-server.json" || rel.endsWith(".tmp")) { res.writeHead(403); return res.end("Forbidden"); }
  const fp = path.resolve(ROOT, "." + rel);
  if (!fp.startsWith(path.resolve(ROOT))) { res.writeHead(403); return res.end("Forbidden"); }
  fs.readFile(fp, (err, data) => {
    if (err) { res.writeHead(404); return res.end("Not found"); }
    res.writeHead(200, { "Content-Type": MIME[path.extname(fp)] || "application/octet-stream" });
    res.end(data);
  });
});
const io = new Server(server, {
  maxHttpBufferSize: 1e6,
  cors: { origin: "*", methods: ["GET", "POST"] }
});

/* ---------- multiplayer rooms ---------- */
const rooms = new Map();

function roomSnapshot(r) {
  return {
    code: r.code, host: r.host, running: r.running, over: r.over,
    groundX: r.groundX, tick: r.tick, board: r.board || [],
    birds: Object.values(r.birds), pipes: r.pipes
  };
}
function roomPlayers(r) {
  return Object.values(r.players).map(p => ({ ...p, isHost: p.id === r.host }));
}
function broadcastPlayers(r) {
  io.to("r:" + r.code).emit("room:players", { code: r.code, host: r.host, players: roomPlayers(r) });
}
function broadcastState(r) {
  io.to("r:" + r.code).emit("room:state", roomSnapshot(r));
}
function newBird(p, i) {
  return {
    id: p.id, name: p.name, equip: p.equip || null,
    x: 96 + (i % 5) * 12, y: 250, v: 0, alive: true, score: 0,
    label: p.name.slice(0, 6), palette: i % 2 ? "pink" : null
  };
}
function newPipe() { return { x: 420, top: 70 + Math.random() * 190, scoredBy: {} }; }
function restartRound(r) {
  if (!r || !Object.keys(r.players).length) return;
  r.pipes = [newPipe()];
  r.birds = {};
  Object.values(r.players).forEach((p, i) => { r.birds[p.id] = newBird(p, i); });
  r.running = true; r.over = false; r.board = []; r.lastT = Date.now();
  broadcastState(r);
}
function stepRoom(r) {
  if (!r.running || !Object.keys(r.players).length) return;
  const now = Date.now();
  const dt = Math.min((now - r.lastT) / 16.667, 2.2) || 1;
  r.lastT = now; r.tick += dt;
  r.groundX = (r.groundX + SPEED * dt) % 40;

  r.pipes.forEach(p => {
    p.x -= SPEED * dt;
    Object.values(r.birds).forEach(b => {
      if (b.alive && !p.scoredBy[b.id] && p.x + 65 < b.x) { p.scoredBy[b.id] = true; b.score++; }
    });
  });
  r.pipes = r.pipes.filter(p => p.x > -80);
  if (!r.pipes.length || r.pipes[r.pipes.length - 1].x < 190) r.pipes.push(newPipe());

  Object.values(r.birds).forEach(b => {
    if (!b.alive) return;
    b.v += GRAV * dt; b.y += b.v * dt;
    const hit = b.y > 525 || b.y < 12 || r.pipes.some(p =>
      b.x + 15 > p.x + 4 && b.x - 15 < p.x + 61 && (b.y - 14 < p.top || b.y + 14 > p.top + GAP));
    if (hit) b.alive = false;
  });

  if (!Object.values(r.birds).some(b => b.alive)) {
    r.running = false; r.over = true;
    r.board = Object.values(r.birds).sort((a, b) => b.score - a.score)
      .map(b => ({ id: b.id, name: b.name, score: b.score }));
    io.to("r:" + r.code).emit("room:roundEnd", { board: r.board });
    broadcastState(r);
    clearTimeout(r.restartTimer);
    r.restartTimer = setTimeout(() => restartRound(r), 2600);
    return;
  }
}
setInterval(() => {
  rooms.forEach(r => {
    stepRoom(r);
    broadcastState(r);
  });
}, TICK_MS);

function leaveRoom(socket) {
  const code = socket.data.room;
  if (!code) return;
  socket.leave("r:" + code);
  socket.data.room = null;
  const r = rooms.get(code);
  if (!r) return;
  delete r.players[socket.id];
  delete r.birds[socket.id];
  if (!Object.keys(r.players).length) {
    clearTimeout(r.restartTimer);
    rooms.delete(code);
    return;
  }
  if (r.host === socket.id) {
    r.host = Object.keys(r.players)[0];
    io.to("r:" + code).emit("room:host", { code, id: r.host, name: r.players[r.host].name });
  }
  broadcastPlayers(r);
}

/* ---------- active play sessions & 5-minute creator payouts ---------- */
function stopPlay(socket) {
  const p = socket.data.play;
  if (p) {
    socket.emit("play:state", { gameId: p.gameId, seconds: p.seconds, rewarded: p.rewarded, active: false });
  }
  socket.data.play = null;
}
setInterval(() => {
  const now = Date.now();
  io.sockets.sockets.forEach(socket => {
    const p = socket.data.play;
    if (!p) return;
    if (now - p.lastPing > 9000) { stopPlay(socket); return; }
    if (!p.visible || !p.active) { p.lastPing = now; return; }
    const g = store.games[p.gameId];
    if (!g) { stopPlay(socket); return; }
    const key = p.gameId + "|" + p.uid + "|" + day();
    const rec = store.playtime[key] || { seconds: 0, rewarded: false };
    rec.seconds++; rec.player = p.name; rec.ts = now;
    store.playtime[key] = rec;
    p.seconds = rec.seconds; p.rewarded = !!rec.rewarded;
    g.totalSeconds = (g.totalSeconds || 0) + 1;

    if (rec.seconds > REWARD_SECONDS && !rec.rewarded && g.creator !== p.uid) {
      rec.rewarded = true; p.rewarded = true;
      store.coins[g.creator] = (store.coins[g.creator] || 0) + REWARD_COINS;
      store.creatorCoins[g.creator] = (store.creatorCoins[g.creator] || 0) + REWARD_COINS;
      g.coinsEarned = (g.coinsEarned || 0) + REWARD_COINS;
      g.qualifying = (g.qualifying || 0) + 1;
      logFor(g.creator, "💰", "<b>+" + REWARD_COINS + " 🪙</b> from " + clean(p.name, 16) +
        " playing " + clean(g.name, 28) + " for " + fmt(rec.seconds));
      persist();
      pushCreator(g.creator);
      pushGames();
      io.to("u:" + g.creator).emit("reward", {
        amount: REWARD_COINS, player: p.name, gameName: g.name, seconds: rec.seconds
      });
    }
    socket.emit("play:state", {
      gameId: p.gameId, seconds: rec.seconds, rewarded: !!rec.rewarded, active: true
    });
  });
}, 1000);
function fmt(s) { return String(Math.floor(s / 60)).padStart(2, "0") + ":" + String(Math.floor(s % 60)).padStart(2, "0"); }

/* ---------- socket events ---------- */
io.on("connection", socket => {
  socket.on("hello", m => {
    m = m || {};
    const uid = clean(m.uid, 40) || ("u_" + socket.id);
    socket.data.uid = uid;
    socket.join("u:" + uid);
    if (typeof store.coins[uid] !== "number") {
      store.coins[uid] = Math.max(0, Math.floor(num(m.coins, 0, 1e9, 0)));
      persist();
    }
    socket.emit("you", uidState(uid));
    socket.emit("games:update", Object.values(store.games).sort((a, b) => b.createdAt - a.createdAt));
  });

  socket.on("room:join", m => {
    m = m || {};
    leaveRoom(socket);
    stopPlay(socket);
    const code = clean(m.code, 10).toUpperCase().replace(/[^A-Z0-9]/g, "") || "FLAP1";
    if (!rooms.has(code)) {
      rooms.set(code, {
        code, host: socket.id, players: {}, birds: {}, pipes: [],
        running: false, over: false, board: [], groundX: 0, tick: 0, lastT: Date.now()
      });
    }
    const r = rooms.get(code);
    const name = clean(m.name, 16) || "Flapster";
    r.players[socket.id] = { id: socket.id, uid: clean(m.uid, 40), name, equip: m.equip || null };
    socket.data.room = code;
    socket.join("r:" + code);
    if (!r.host) r.host = socket.id;
    r.birds[socket.id] = newBird(r.players[socket.id], Object.keys(r.players).length - 1);
    restartRound(r);
    socket.emit("room:joined", {
      code, isHost: r.host === socket.id, players: roomPlayers(r), state: roomSnapshot(r)
    });
    broadcastPlayers(r);
  });

  socket.on("room:flap", () => {
    const r = rooms.get(socket.data.room);
    if (!r || !r.running) return;
    const b = r.birds[socket.id];
    if (b && b.alive) b.v = FLAP;
  });

  socket.on("room:restart", () => {
    const r = rooms.get(socket.data.room);
    if (!r) return;
    if (r.host !== socket.id && r.running) return;
    restartRound(r);
  });

  socket.on("room:leave", leaveRoom);

  socket.on("game:publish", m => {
    m = m || {};
    const g = m.game || {};
    const uid = socket.data.uid || clean(m.uid, 40);
    if (!uid) return;
    const id = clean(g.id, 40) || ("g_" + Math.random().toString(36).slice(2, 9));
    const game = {
      id, name: clean(g.name, 28) || "My Sky Game",
      bg: ["sky", "sunset", "night", "forest", "pink"].includes(g.bg) ? g.bg : "sky",
      gravity: num(g.gravity, 0.2, 0.8, 0.42),
      speed: num(g.speed, 1, 6, 2.8),
      objects: Array.isArray(g.objects) ? g.objects.slice(0, 200).map(o => ({
        type: clean(o.type, 12), x: num(o.x, 0, 600, 300), y: num(o.y, 0, 350, 150)
      })) : [],
      creator: uid, creatorName: clean(m.name, 16) || "Flapster",
      createdAt: Number(g.createdAt) || Date.now(),
      plays: 0, totalSeconds: 0, qualifying: 0, coinsEarned: 0
    };
    store.games[id] = game;
    persist();
    pushGames();
  });

  socket.on("game:delete", m => {
    const id = clean(m && m.id, 40);
    const g = store.games[id];
    if (!g || g.creator !== socket.data.uid) return;
    delete store.games[id];
    persist();
    pushGames();
  });

  socket.on("play:start", m => {
    m = m || {};
    stopPlay(socket);
    const g = store.games[clean(m.gameId, 40)];
    if (!g) return;
    const uid = socket.data.uid || clean(m.uid, 40);
    if (!uid) return;
    g.plays = (g.plays || 0) + 1;
    if (g.creator !== uid) {
      logFor(g.creator, "▶", "<b>" + clean(m.name, 16) + "</b> started playing " + clean(g.name, 28));
      pushCreator(g.creator);
    }
    const key = g.id + "|" + uid + "|" + day();
    const rec = store.playtime[key] || { seconds: 0, rewarded: false };
    socket.data.play = {
      gameId: g.id, uid, name: clean(m.name, 16) || "Flapster",
      seconds: rec.seconds, rewarded: !!rec.rewarded,
      active: true, visible: true, lastPing: Date.now()
    };
    socket.emit("play:state", { gameId: g.id, seconds: rec.seconds, rewarded: !!rec.rewarded, active: true });
    pushGames();
  });

  socket.on("play:ping", m => {
    const p = socket.data.play;
    if (!p) return;
    p.lastPing = Date.now();
    if (m && typeof m.visible === "boolean") p.visible = m.visible;
    if (m && typeof m.active === "boolean") p.active = m.active;
  });
  socket.on("play:stop", stopPlay);

  socket.on("run:coins", m => {
    const uid = socket.data.uid;
    if (!uid) return;
    const earned = Math.floor(num(m && m.earned, 0, 500, 0));
    if (!earned) return;
    store.coins[uid] = (store.coins[uid] || 0) + earned;
    persist();
    socket.emit("you", uidState(uid));
  });

  socket.on("disconnect", () => { leaveRoom(socket); stopPlay(socket); });
});

server.listen(PORT, () => {
  console.log("🐤 Flapsters server running at http://localhost:" + PORT);
  console.log("   Share that URL with friends for live rooms & 5-minute creator coin rewards.");
});
