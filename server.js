const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const PORT = Number(process.argv[2] || process.env.PORT) || 3000;
const HTML_FILE = path.join(__dirname, 'gomoku.html');
const SIZE = 15;
const DIRS = [[0, 1], [1, 0], [1, 1], [1, -1]];
const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

const rooms = new Map();
const conns = new Set();

// ---------- 极简 WebSocket 帧编解码（RFC 6455 子集：文本/二进制/分片/close/ping/pong） ----------
function encodeFrame(data, opcode = 0x1) {
  const payload = Buffer.isBuffer(data) ? data : Buffer.from(data);
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function parseFrame(buf) {
  if (buf.length < 2) return null;
  const b0 = buf[0], b1 = buf[1];
  const fin = (b0 & 0x80) !== 0;
  const opcode = b0 & 0x0f;
  const masked = (b1 & 0x80) !== 0;
  let len = b1 & 0x7f;
  let off = 2;
  if (len === 126) {
    if (buf.length < 4) return null;
    len = buf.readUInt16BE(2);
    off = 4;
  } else if (len === 127) {
    if (buf.length < 10) return null;
    const big = buf.readBigUInt64BE(2);
    if (big > 1048576n) throw new Error('frame too large');
    len = Number(big);
    off = 10;
  }
  const maskOff = off;
  if (masked) off += 4;
  if (buf.length < off + len) return null;
  const payload = Buffer.from(buf.subarray(off, off + len));
  if (masked) {
    const mask = buf.subarray(maskOff, maskOff + 4);
    for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
  }
  return { fin, opcode, payload, consumed: off + len };
}

// ---------- 棋局逻辑（服务端权威裁决） ----------
const inBounds = (r, c) => r >= 0 && r < SIZE && c >= 0 && c < SIZE;
const emptyBoard = () => Array.from({ length: SIZE }, () => new Array(SIZE).fill(0));

function checkWin(board, r, c, p) {
  for (const [dr, dc] of DIRS) {
    const cells = [{ r, c }];
    for (const s of [1, -1]) {
      let nr = r + dr * s, nc = c + dc * s;
      while (inBounds(nr, nc) && board[nr][nc] === p) {
        cells.push({ r: nr, c: nc });
        nr += dr * s; nc += dc * s;
      }
    }
    if (cells.length >= 5) return cells;
  }
  return null;
}

function isFull(board) {
  return board.every(row => row.every(v => v));
}

// ---------- 房间管理 ----------
function genCode() {
  let code;
  do {
    code = '';
    for (let i = 0; i < 6; i++) code += CODE_CHARS[crypto.randomInt(CODE_CHARS.length)];
  } while (rooms.has(code));
  return code;
}

function createRoom(conn) {
  leaveRoom(conn);
  const room = {
    code: genCode(),
    players: [{ conn, color: 1 }],
    board: emptyBoard(),
    turn: 1,
    over: false,
    winner: 0,
    winCells: null,
    last: null,
    started: false
  };
  rooms.set(room.code, room);
  conn.room = room;
  conn.send({ t: 'room', code: room.code, color: 1 });
}

function joinRoom(conn, code) {
  if (typeof code !== 'string') return;
  code = code.trim().toUpperCase();
  const room = rooms.get(code);
  if (!room) { conn.send({ t: 'error', msg: '房间不存在' }); return; }
  if (room.players.some(p => p.conn === conn)) { conn.send({ t: 'error', msg: '你已在该房间中' }); return; }
  if (room.players.length >= 2) { conn.send({ t: 'error', msg: '房间已满' }); return; }
  leaveRoom(conn);
  room.players.push({ conn, color: 2 });
  conn.room = room;
  startGame(room);
}

function startGame(room) {
  room.board = emptyBoard();
  room.turn = 1;
  room.over = false;
  room.winner = 0;
  room.winCells = null;
  room.last = null;
  room.started = true;
  broadcastState(room);
}

function broadcastState(room) {
  for (const p of room.players) {
    p.conn.send({
      t: 'state',
      you: p.color,
      board: room.board,
      turn: room.turn,
      over: room.over,
      winner: room.winner,
      win: room.winCells,
      last: room.last
    });
  }
}

function findPlayer(conn) {
  if (!conn.room) return null;
  return conn.room.players.find(p => p.conn === conn) || null;
}

function handleMove(conn, msg) {
  const room = conn.room;
  const player = findPlayer(conn);
  if (!room || !player || !room.started || room.over) return;
  if (player.color !== room.turn) return;
  const r = msg.r, c = msg.c;
  if (!Number.isInteger(r) || !Number.isInteger(c) || !inBounds(r, c)) return;
  if (room.board[r][c]) return;
  room.board[r][c] = player.color;
  room.last = { r, c };
  const win = checkWin(room.board, r, c, player.color);
  if (win) {
    room.over = true;
    room.winner = player.color;
    room.winCells = win;
  } else if (isFull(room.board)) {
    room.over = true;
    room.winner = 0;
  } else {
    room.turn = 3 - room.turn;
  }
  broadcastState(room);
}

function handleRestart(conn) {
  const room = conn.room;
  if (!room || !room.started || !room.over) return;
  if (room.players.length !== 2) return;
  for (const p of room.players) p.color = 3 - p.color;
  startGame(room);
}

function handleResign(conn) {
  const room = conn.room;
  const player = findPlayer(conn);
  if (!room || !player || !room.started || room.over) return;
  room.over = true;
  room.winner = 3 - player.color;
  room.winCells = null;
  broadcastState(room);
}

function leaveRoom(conn) {
  const room = conn.room;
  if (!room) return;
  conn.room = null;
  room.players = room.players.filter(p => p.conn !== conn);
  for (const p of room.players) {
    p.conn.room = null;
    p.conn.send({ t: 'peerLeft' });
  }
  rooms.delete(room.code);
}

// ---------- 连接处理 ----------
function onMessage(conn, payload) {
  let msg;
  try { msg = JSON.parse(payload.toString('utf8')); } catch { return; }
  if (!msg || typeof msg.t !== 'string') return;
  switch (msg.t) {
    case 'create': createRoom(conn); break;
    case 'join': joinRoom(conn, msg.code); break;
    case 'move': handleMove(conn, msg); break;
    case 'restart': handleRestart(conn); break;
    case 'resign': handleResign(conn); break;
    case 'leave': leaveRoom(conn); break;
  }
}

function handleFrame(conn, frame) {
  switch (frame.opcode) {
    case 0x8: conn.close(); return;
    case 0x9:
      if (!conn.socket.destroyed) conn.socket.write(encodeFrame(frame.payload, 0xa));
      return;
    case 0xa: return;
    case 0x1:
    case 0x2:
      conn.fragParts = [frame.payload];
      if (frame.fin) onMessage(conn, Buffer.concat(conn.fragParts));
      return;
    case 0x0:
      conn.fragParts.push(frame.payload);
      if (frame.fin) onMessage(conn, Buffer.concat(conn.fragParts));
      return;
  }
}

function attachSocket(socket) {
  const conn = {
    socket,
    room: null,
    alive: true,
    fragParts: [],
    send(obj) {
      if (!socket.destroyed && socket.writable) socket.write(encodeFrame(JSON.stringify(obj)));
    },
    close() {
      try { socket.end(encodeFrame(Buffer.alloc(0), 0x8)); } catch {}
      socket.destroy();
    }
  };
  conns.add(conn);

  let buf = Buffer.alloc(0);
  socket.on('data', chunk => {
    buf = Buffer.concat([buf, chunk]);
    try {
      while (true) {
        const frame = parseFrame(buf);
        if (!frame) break;
        buf = buf.subarray(frame.consumed);
        conn.alive = true;
        handleFrame(conn, frame);
        if (socket.destroyed) return;
      }
    } catch {
      conn.close();
    }
  });
  socket.on('close', () => {
    conns.delete(conn);
    leaveRoom(conn);
  });
  socket.on('error', () => {});
}

// ---------- HTTP 服务 ----------
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/' || url.pathname === '/gomoku.html') {
    fs.readFile(HTML_FILE, (err, data) => {
      if (err) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('无法读取 gomoku.html，请确认它与 server.js 在同一目录');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(data);
    });
    return;
  }
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('404');
});

server.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'];
  if ((req.headers.upgrade || '').toLowerCase() !== 'websocket' || !key) {
    socket.destroy();
    return;
  }
  const accept = crypto.createHash('sha1')
    .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
    .digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n'
  );
  socket.setNoDelay(true);
  attachSocket(socket);
});

// 心跳：30 秒发一次 ping，连续一个周期无任何响应则断开
setInterval(() => {
  for (const conn of conns) {
    if (!conn.alive) { conn.close(); continue; }
    conn.alive = false;
    try { conn.socket.write(encodeFrame(Buffer.alloc(0), 0x9)); } catch {}
  }
}, 30000).unref();

function getLanAddresses() {
  const out = [];
  const ifaces = os.networkInterfaces();
  for (const name of Object.keys(ifaces)) {
    for (const info of ifaces[name] || []) {
      if (info.family === 'IPv4' && !info.internal) out.push(info.address);
    }
  }
  return out;
}

server.listen(PORT, '0.0.0.0', () => {
  console.log('');
  console.log('  五子棋联机服务已启动');
  console.log('  本机访问:     http://localhost:' + PORT);
  const addrs = getLanAddresses();
  for (const a of addrs) console.log('  局域网访问:   http://' + a + ':' + PORT);
  if (!addrs.length) console.log('  未检测到局域网地址，请检查网络连接');
  console.log('  同一 Wi-Fi 下的好友打开局域网地址即可一起玩');
  console.log('  按 Ctrl+C 停止服务');
  console.log('');
});
