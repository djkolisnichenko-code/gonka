const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const crypto = require("crypto");
const path = require("path");

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: false }, maxHttpBufferSize: 1e5 });
const PORT = process.env.PORT || 3000;
app.use(express.static(path.join(__dirname, "public")));
// QR library served locally (no CDN). qrcode is pinned to 1.4.4: newer versions no longer ship a browser build.
const qrBrowserBuild = path.join(path.dirname(require.resolve("qrcode/package.json")), "build", "qrcode.min.js");
app.get("/vendor/qrcode.min.js", (_, res) => res.sendFile(qrBrowserBuild));
app.get("/health", (_, res) => res.json({ ok: true }));

const rooms = new Map();
const avatars = new Set(Array.from({length:20}, (_,i)=>String(i)));
const makeCode = () => Math.random().toString(36).slice(2,6).toUpperCase();
const cleanName = s => String(s || "").trim().replace(/[<>]/g,"").slice(0,24);

function publicState(room) {
  return {
    code: room.code, phase: room.phase, winnerId: room.winnerId,
    players: [...room.players.values()].map(p => ({
      id:p.id, name:p.name, avatar:p.avatar, progress:p.progress,
      loudness:p.loudness, connected:p.connected
    }))
  };
}
function broadcast(room) { io.to(room.code).emit("state", publicState(room)); }
function getRoom(socket) { return rooms.get(socket.data.room); }
function isHost(socket, room) { return !!room && socket.data.role === "host" && socket.data.hostToken === room.hostToken; }

io.on("connection", socket => {
  socket.on("create-room", (_, cb) => {
    let code;
    do { code = makeCode(); } while (rooms.has(code));
    const hostToken = crypto.randomBytes(24).toString("hex");
    const room = { code, hostToken, hostSocket:socket.id, players:new Map(), phase:"lobby", winnerId:null };
    rooms.set(code, room);
    socket.join(code); socket.data.room=code; socket.data.role="host"; socket.data.hostToken=hostToken;
    cb?.({ok:true, code, hostToken, state:publicState(room)});
  });

  socket.on("host-rejoin", ({code,hostToken}, cb) => {
    const room=rooms.get(String(code||"").toUpperCase());
    if (!room || room.hostToken !== hostToken) return cb?.({ok:false,error:"Невірний ключ ведучого."});
    socket.join(room.code); socket.data.room=room.code; socket.data.role="host"; socket.data.hostToken=hostToken;
    room.hostSocket=socket.id; cb?.({ok:true,state:publicState(room)}); broadcast(room);
  });

  socket.on("join-room", ({code,name,avatar}, cb) => {
    const room=rooms.get(String(code||"").toUpperCase());
    const safeName=cleanName(name);
    if (!room) return cb?.({ok:false,error:"Кімнату не знайдено. Перевір код."});
    if (!safeName) return cb?.({ok:false,error:"Введи ім'я."});
    if (!avatars.has(String(avatar))) return cb?.({ok:false,error:"Обери аватарку."});
    if (room.players.size>=150) return cb?.({ok:false,error:"У кімнаті вже 150 учасників."});
    if (room.phase==="racing" || room.phase==="finished") return cb?.({ok:false,error:"Гонка вже почалася. Дочекайся наступного заїзду."});
    const id=crypto.randomBytes(9).toString("hex");
    const player={id,socketId:socket.id,name:safeName,avatar:String(avatar),progress:0,loudness:0,connected:true,lastUpdate:0};
    room.players.set(id,player);
    socket.join(room.code); socket.data.room=room.code; socket.data.role="player"; socket.data.playerId=id;
    cb?.({ok:true,playerId:id,state:publicState(room)}); broadcast(room);
  });

  socket.on("start-race", (_, cb) => {
    const room=getRoom(socket);
    if (!isHost(socket,room)) return cb?.({ok:false,error:"Лише ведучий може почати гонку."});
    if (!room.players.size) return cb?.({ok:false,error:"Спочатку дочекайся учасників."});
    room.phase="racing"; room.winnerId=null;
    room.players.forEach(p=>{p.progress=0;p.loudness=0;});
    broadcast(room); cb?.({ok:true});
  });

  socket.on("voice", ({level}) => {
    const room=getRoom(socket); if (!room || room.phase!=="racing" || socket.data.role!=="player") return;
    const p=room.players.get(socket.data.playerId); if (!p || p.socketId!==socket.id) return;
    const now=Date.now(); if (now-p.lastUpdate<65) return; p.lastUpdate=now;
    const n=Math.max(0,Math.min(1,Number(level)||0));
    p.loudness=n;
    // Server-authoritative progress: voice level above noise floor advances the racer.
    if (n>0.035 && !room.winnerId) {
      p.progress=Math.min(100,p.progress + Math.pow(Math.max(0,(n-0.025)/0.975),1.25)*2.25);
      if (p.progress>=100) {
        p.progress=100; room.winnerId=p.id; room.phase="finished";
      }
    }
    room.dirty = true;
  });

  socket.on("remove-player", ({playerId}, cb) => {
    const room=getRoom(socket);
    if (!isHost(socket,room)) return cb?.({ok:false,error:"Недостатньо прав."});
    const p=room.players.get(playerId); if (!p) return cb?.({ok:false,error:"Гравця вже немає."});
    const target=io.sockets.sockets.get(p.socketId);
    if (target) { target.emit("removed"); target.leave(room.code); target.data.room=null; }
    room.players.delete(playerId);
    if (room.winnerId===playerId) { room.winnerId=null; room.phase="lobby"; }
    broadcast(room); cb?.({ok:true});
  });

  socket.on("restart-race", (_, cb) => {
    const room=getRoom(socket);
    if (!isHost(socket,room)) return cb?.({ok:false,error:"Недостатньо прав."});
    room.phase="lobby"; room.winnerId=null;
    room.players.forEach(p=>{p.progress=0;p.loudness=0;});
    broadcast(room); cb?.({ok:true});
  });

  socket.on("disconnect", () => {
    const room=getRoom(socket); if (!room) return;
    if (socket.data.role==="player") {
      const p=room.players.get(socket.data.playerId);
      if (p && p.socketId===socket.id) { p.connected=false; broadcast(room); }
    }
    if (socket.data.role==="host" && room.hostSocket===socket.id) {
      room.hostSocket=null;
    }
  });
});

setInterval(() => { for (const room of rooms.values()) { if (room.dirty) { room.dirty = false; broadcast(room); } } }, 100);

server.listen(PORT, "0.0.0.0", () => console.log(`Гонка крику працює на порті ${PORT}`));
