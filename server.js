// שרת משחק הטריוויה
const express = require('express');
const http = require('http');
const path = require('path');
const QRCode = require('qrcode');
const { Server } = require('socket.io');
const { createStore } = require('./lib/store');
const { createAuth } = require('./lib/auth');
const { generateQuestions, AIError } = require('./lib/ai');
const { attachGame } = require('./lib/game');

async function createApp(env = process.env, { store: givenStore, fetchImpl, log = console } = {}) {
  const store = givenStore || await createStore({
    mongoUri: env.MONGODB_URI, dataDir: env.DATA_DIR || path.join(__dirname, 'data'), log,
  });
  const auth = createAuth({ password: env.ADMIN_PASSWORD, secret: env.SESSION_SECRET });

  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    next();
  });
  app.use(express.json({ limit: '15mb' }));
  app.use(express.urlencoded({ extended: true }));

  const page = name => (req, res) => res.sendFile(path.join(__dirname, 'public', name));
  app.get('/play', page('play.html'));
  app.get('/host', page('host.html'));
  app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));

  // ---------- API ----------
  const wrap = fn => (req, res) => Promise.resolve(fn(req, res)).catch(e => {
    log.error(e);
    res.status(500).json({ error: 'שגיאת שרת' });
  });

  app.get('/api/status', (req, res) => {
    res.json({
      authRequired: auth.enabled,
      loggedIn: auth.isAdminCookieHeader(req.headers.cookie),
      storage: store.mode,
      warning: store.warning || null,
      ai: !!(env.GEMINI_API_KEY || env.GROQ_API_KEY || env.OPENROUTER_API_KEY),
    });
  });
  app.post('/api/login', (req, res) => auth.login(req, res));
  app.post('/api/logout', (req, res) => auth.logout(req, res));

  const api = express.Router();
  api.use(auth.middleware);

  api.get('/quizzes', wrap(async (req, res) => res.json(await store.list())));
  api.get('/quizzes/:id', wrap(async (req, res) => {
    const q = await store.get(req.params.id);
    q ? res.json(q) : res.status(404).json({ error: 'החידון לא נמצא' });
  }));
  api.post('/quizzes', wrap(async (req, res) => res.json(await store.save(null, req.body))));
  api.put('/quizzes/:id', wrap(async (req, res) => {
    const q = await store.save(req.params.id, req.body);
    q ? res.json({ id: q.id, updatedAt: q.updatedAt }) : res.status(400).json({ error: 'מזהה לא תקין' });
  }));
  api.delete('/quizzes/:id', wrap(async (req, res) => {
    (await store.remove(req.params.id)) ? res.json({ ok: true }) : res.status(404).json({ error: 'החידון לא נמצא' });
  }));

  let aiBusy = 0;
  api.post('/generate', wrap(async (req, res) => {
    if (aiBusy >= 3) return res.status(429).json({ error: 'יש כבר יצירה בתהליך, נסה שוב בעוד רגע' });
    aiBusy++;
    try {
      res.json({ questions: await generateQuestions(req.body || {}, env, fetchImpl) });
    } catch (e) {
      if (e instanceof AIError) return res.status(e.status).json({ error: e.message });
      throw e;
    } finally { aiBusy--; }
  }));

  api.get('/qr', wrap(async (req, res) => {
    const code = String(req.query.code || '');
    if (!/^\d{4}$/.test(code)) return res.status(400).end();
    const url = `${req.protocol}://${req.get('host')}/play?code=${code}`;
    res.type('image/svg+xml').send(await QRCode.toString(url, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' }));
  }));

  const server = http.createServer(app);
  const io = new Server(server, { maxHttpBufferSize: 1e6, pingInterval: 10000, pingTimeout: 8000 });
  const game = attachGame(io, { store, isAdmin: h => auth.isAdminCookieHeader(h) });

  // ---------- חיבור טלפוני לימות המשיח ישירות למשחק החי על המסך ----------
  const yemotCalls = new Map();

  // איתור החדר הפעיל האחרון שפתוח על מסך המנחה
  const getActiveRoom = () => {
    const active = [...game.rooms.values()].filter(r => r.state !== 'ended');
    return active.length > 0 ? active[active.length - 1] : null;
  };

  // סנכרון רשימת השחקנים ומצב המענה למסך המנחה
  const syncHostPlayers = room => {
    if (!room.hostSocket) return;
    const list = [...room.players.values()].map(p => ({ name: p.name, online: !!(p.socketId || p.isPhone) }));
    io.to(room.hostSocket).emit('players', list);
  };

  const syncHostAnswered = room => {
    if (!room.hostSocket) return;
    let answered = 0;
    let playerCount = 0;
    const now = Date.now();
    for (const p of room.players.values()) {
      if (p.answer !== null) answered++;
      if (p.socketId || p.isPhone || p.answer !== null || now - (p.leftAt || 0) < 4000) playerCount++;
    }
    io.to(room.hostSocket).emit('answered', { answered, playerCount });
  };

  app.all('/api/yemot', (req, res) => {
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    try {
      const data = { ...req.query, ...req.body };
      const callId = data.ApiCallId;
      if (!callId) return res.send('go_to_folder=hangup');

      // טיפול בניתוק שיחה מצד המתקשר
      if (data.ApiHangup === 'yes') {
        const sess = yemotCalls.get(callId);
        if (sess) {
          const room = game.rooms.get(sess.roomCode);
          const p = room && room.players.get(sess.playerKey);
          if (p) {
            p.isPhone = false;
            p.leftAt = Date.now();
            syncHostPlayers(room);
          }
          yemotCalls.delete(callId);
        }
        return res.send('ok');
      }

      let sess = yemotCalls.get(callId);
      let room = sess ? game.rooms.get(sess.roomCode) : getActiveRoom();

      // אם אין משחק פתוח כרגע על מסך המנחה
      if (!room || room.state === 'ended') {
        yemotCalls.delete(callId);
        return res.send('go_to_folder=hangup');
      }

      // כניסה ראשונה לשיחה: רישום המתקשר כשחקן בחדר הפעיל על המסך
      if (!sess) {
        const rawPhone = String(data.ApiPhone || '').replace(/\D/g, '');
        const shortPhone = rawPhone ? rawPhone.slice(-4) : String(Math.floor(1000 + Math.random() * 9000));
        const playerKey = 'phone_' + (rawPhone || callId);
        const playerName = `טלפון ${shortPhone}`;

        let p = room.players.get(playerKey);
        if (!p) {
          p = {
            name: playerName,
            score: 0,
            answer: null,
            lastPoints: 0,
            socketId: null,
            isPhone: true,
            answers: [],
            joinedAt: Date.now(),
          };
          room.players.set(playerKey, p);
        } else {
          p.isPhone = true;
        }

        sess = { roomCode: room.code, playerKey, turn: 0 };
        yemotCalls.set(callId, sess);
        syncHostPlayers(room);

        // קליטה מיידית בלחיצת ספרה אחת (yes בסוף = בלי בקשת אישור)
        return res.send('read=f-000=ans_0,no,1,1,45,Number,no,yes');
      }

      // בדיקה אם התקבלה ספרה מהמתקשר
      const varName = `ans_${sess.turn}`;
      const pressed = data[varName];

      if (pressed !== undefined && pressed !== '') {
        const choice = parseInt(pressed, 10) - 1;
        const p = room.players.get(sess.playerKey);

        // רישום התשובה על המסך אם יש כרגע שאלה פעילה והשחקן טרם ענה עליה
        if (p && room.state === 'question' && p.answer === null && choice >= 0 && choice <= 3) {
          const q = room.questions[room.index];
          if (q && q.options[choice] && q.options[choice].trim()) {
            const now = Date.now();
            if (now <= room.endsAt + 1000) {
              p.answer = choice;
              if (choice === q.correct) {
                const ratio = Math.min(1, Math.max(0, (room.endsAt - now) / (q.time * 1000)));
                p.lastPoints = Math.round(500 + 500 * ratio);
                p.score += p.lastPoints;
              }
              syncHostAnswered(room);
            }
          }
        }
        sess.turn += 1;
      }

      // אם המשחק הסתיים בינתיים - מקריא את הציון הסופי ומנתק
      if (room.state === 'ended') {
        const p = room.players.get(sess.playerKey);
        const finalScore = p ? p.score : 0;
        yemotCalls.delete(callId);
        return res.send(`id_list_message=n-${finalScore}&go_to_folder=hangup`);
      }

      // המשך המתנה עם f-000 (ללא None שגורם לניתוק) וללא בקשת אישור (yes בסוף)
      return res.send(`read=f-000=ans_${sess.turn},no,1,1,45,Number,no,yes`);
    } catch (e) {
      log.error('Yemot API Error:', e);
      return res.send('go_to_folder=hangup');
    }
  });

  app.use('/api', api);
  app.use('/api', (req, res) => res.status(404).json({ error: 'לא נמצא' }));
  app.use((err, req, res, next) => {
    if (err.type === 'entity.too.large') return res.status(413).json({ error: 'החידון גדול מדי (יותר מדי תמונות)' });
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'נתונים לא תקינים' });
    log.error(err);
    res.status(500).json({ error: 'שגיאת שרת' });
  });

  return { app, server, io, store, game };
}

if (require.main === module) {
  createApp().then(({ server, store }) => {
    const PORT = process.env.PORT || 3000;
    server.listen(PORT, () => {
      console.log('השרת פועל על פורט ' + PORT);
      if (!process.env.ADMIN_PASSWORD) console.log('אזהרה: לא הוגדרה סיסמת מנחה (ADMIN_PASSWORD) - כל אחד יכול לנהל');
      if (store.warning) console.log('אזהרה: ' + store.warning);
    });
  }).catch(e => { console.error(e); process.exit(1); });
}

module.exports = { createApp };
