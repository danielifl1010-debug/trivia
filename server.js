// שרת משחק הטריוויה
const express = require('express');
const http = require('http');
const https = require('https');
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

  // ---------- המרת טקסט לקובץ שמע MP3 חינמי עבור ימות המשיח ----------
  const fetchTtsBuffer = text => new Promise((resolve, reject) => {
    const url = `https://translate.google.com/translate_tts?ie=UTF-8&tl=iw&client=tw-ob&q=${encodeURIComponent(text)}`;
    https.get(url, { headers: { 'User-Agent': 'Mozilla/5.0' } }, r => {
      if (r.statusCode !== 200) return reject(new Error('TTS status ' + r.statusCode));
      const chunks = [];
      r.on('data', c => chunks.push(c));
      r.on('end', () => resolve(Buffer.concat(chunks)));
    }).on('error', reject);
  });

  const splitTtsChunks = (text, maxLen = 170) => {
    const words = String(text || '').split(/\s+/);
    const chunks = [];
    let current = '';
    for (const w of words) {
      if ((current + ' ' + w).trim().length > maxLen) {
        if (current) chunks.push(current.trim());
        current = w;
      } else {
        current = (current + ' ' + w).trim();
      }
    }
    if (current) chunks.push(current.trim());
    return chunks;
  };

  app.get('/api/tts/:encodedText.mp3', async (req, res) => {
    try {
      const text = String(req.params.encodedText || '').trim();
      if (!text) return res.status(400).end();
      const parts = splitTtsChunks(text);
      const buffers = [];
      for (const part of parts) {
        buffers.push(await fetchTtsBuffer(part));
      }
      res.setHeader('Content-Type', 'audio/mpeg');
      res.send(Buffer.concat(buffers));
    } catch (e) {
      log.error('TTS Error:', e);
      res.status(500).end();
    }
  });

  // ---------- חיבור טלפוני לימות המשיח (ללא צורך ביחידות TTS) ----------
  const yemotCalls = new Map();
  const cleanYemot = str => String(str || '').replace(/[=&,"/?#\r\n]/g, ' ').replace(/\s+/g, ' ').trim();
  const buildAudioUrl = (req, text) => {
    const host = req.get('host');
    const proto = req.headers['x-forwarded-proto'] || req.protocol || 'https';
    return `${proto}://${host}/api/tts/${encodeURIComponent(cleanYemot(text))}.mp3`;
  };

  app.all('/api/yemot', async (req, res) => {
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    try {
      const data = { ...req.query, ...req.body };
      const callId = data.ApiCallId;
      if (!callId) {
        return res.send(`id_list_message=f-${buildAudioUrl(req, 'שגיאה בזיהוי השיחה')}&go_to_folder=hangup`);
      }

      if (data.ApiHangup === 'yes') {
        yemotCalls.delete(callId);
        return res.send('ok');
      }

      let session = yemotCalls.get(callId);

      // שלב א: הצגת רשימת החידונים השמורים לבחירת המתקשר
      if (!session) {
        const list = await store.list();
        if (!list || list.length === 0) {
          return res.send(`id_list_message=f-${buildAudioUrl(req, 'אין כרגע חידונים זמינים במערכת')}&go_to_folder=hangup`);
        }
        const quizzes = list.slice(0, 9);
        yemotCalls.set(callId, { stage: 'select', quizzes });

        const menu = quizzes.map((q, i) => `לחידון ${cleanYemot(q.title || q.name || 'ללא שם')} הקישו ${i + 1}`).join('. ');
        const audioUrl = buildAudioUrl(req, `ברוכים הבאים לטריוויה. ${menu}`);
        return res.send(`read=f-${audioUrl}=choice,no,1,1,7,Number,no,no`);
      }

      // שלב ב: טעינת החידון שנבחר
      if (session.stage === 'select') {
        const idx = parseInt(data.choice, 10) - 1;
        const selected = session.quizzes[idx];
        if (!selected) {
          const retryUrl = buildAudioUrl(req, 'בחירה לא תקינה, אנא הקישו שוב את מספר החידון');
          return res.send(`read=f-${retryUrl}=choice,no,1,1,7,Number,no,no`);
        }
        const fullQuiz = await store.get(selected.id || selected._id);
        const questions = (fullQuiz && fullQuiz.questions) || [];
        if (questions.length === 0) {
          yemotCalls.delete(callId);
          return res.send(`id_list_message=f-${buildAudioUrl(req, 'בחידון זה אין שאלות')}&go_to_folder=hangup`);
        }
        session = { stage: 'play', questions, step: 0, score: 0 };
        yemotCalls.set(callId, session);
      } else if (session.stage === 'play' && data.answer) {
        // בדיקת התשובה לשאלה הקודמת
        const prevQ = session.questions[session.step];
        const correctIdx = prevQ.correctIndex ?? prevQ.correct ?? prevQ.answerIndex ?? prevQ.correctOption;
        const userChoiceIdx = parseInt(data.answer, 10) - 1;
        const isCorrect = (typeof correctIdx === 'number' && userChoiceIdx === correctIdx) ||
                          (String(data.answer) === String(prevQ.correctOption));

        if (isCorrect) {
          session.score += 10;
          session.lastFeedback = 'תשובה נכונה! ';
        } else {
          session.lastFeedback = 'טעות. ';
        }
        session.step += 1;
      }

      // שלב ג: סיום החידון
      if (session.step >= session.questions.length) {
        const finalScore = session.score;
        const feedback = session.lastFeedback || '';
        yemotCalls.delete(callId);
        const endUrl = buildAudioUrl(req, `${feedback}המשחק הסתיים, צברת ${finalScore} נקודות מתוך ${session.questions.length * 10}`);
        return res.send(`id_list_message=f-${endUrl}&go_to_folder=hangup`);
      }

      // שלב ד: הקראת השאלה הבאה ואפשרויות התשובה
      const q = session.questions[session.step];
      const qText = cleanYemot(q.text || q.question || q.title);
      const rawOptions = q.options || q.answers || q.choices || [];
      const optionsText = rawOptions.map((opt, i) => {
        const optLabel = typeof opt === 'object' ? (opt.text || opt.label || '') : opt;
        return `ל${cleanYemot(optLabel)} הקישו ${i + 1}`;
      }).join('. ');

      const feedback = session.lastFeedback || '';
      session.lastFeedback = '';
      const promptUrl = buildAudioUrl(req, `${feedback}שאלה ${session.step + 1}: ${qText}. ${optionsText}`);
      return res.send(`read=f-${promptUrl}=answer,no,1,1,7,Number,no,no`);
    } catch (e) {
      log.error('Yemot API Error:', e);
      return res.send(`id_list_message=f-${buildAudioUrl(req, 'אירעה שגיאה במערכת')}&go_to_folder=hangup`);
    }
  });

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

  app.use('/api', api);
  app.use('/api', (req, res) => res.status(404).json({ error: 'לא נמצא' }));
  app.use((err, req, res, next) => {
    if (err.type === 'entity.too.large') return res.status(413).json({ error: 'החידון גדול מדי (יותר מדי תמונות)' });
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'נתונים לא תקינים' });
    log.error(err);
    res.status(500).json({ error: 'שגיאת שרת' });
  });

  const server = http.createServer(app);
  const io = new Server(server, { maxHttpBufferSize: 1e6, pingInterval: 10000, pingTimeout: 8000 });
  const game = attachGame(io, { store, isAdmin: h => auth.isAdminCookieHeader(h) });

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
