import express from 'express';
import http from 'node:http';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { WebSocketServer } from 'ws';
import { llm, isAbuse, intent } from './ai.js';

const { PORT = 3000, DB_FILE = 'krikbuzz.db', TICK_MS = 2800, ADMIN_EMAIL, ADMIN_PASSWORD } = process.env;
const SECRET = process.env.JWT_SECRET || crypto.randomBytes(32).toString('hex');
const db = new DatabaseSync(DB_FILE);
db.exec(`
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, email TEXT UNIQUE, name TEXT, pass TEXT, role TEXT);
CREATE TABLE IF NOT EXISTS balls(seq INTEGER PRIMARY KEY AUTOINCREMENT, cycle INT, innings INT, over INT, runs INT, batRuns INT, extra TEXT, wicket INT, batter TEXT, bowler TEXT, commentary TEXT);
CREATE TABLE IF NOT EXISTS preds(user INT, cycle INT, innings INT, over INT, bucket TEXT, points INT, UNIQUE(user,cycle,innings,over));
CREATE TABLE IF NOT EXISTS chat(id INTEGER PRIMARY KEY, user INT, name TEXT, text TEXT, at INT);`);
const all = (s, ...a) => db.prepare(s).all(...a);
const get = (s, ...a) => db.prepare(s).get(...a);
const run = (s, ...a) => db.prepare(s).run(...a);

const hash = (p, salt = crypto.randomBytes(16).toString('hex')) => `${salt}:${crypto.scryptSync(p, salt, 32).toString('hex')}`;
const sign = d => crypto.createHmac('sha256', SECRET).update(d).digest('base64url');
const session = u => {
  const d = Buffer.from(JSON.stringify({ id: u.id, exp: Date.now() + 864e5 })).toString('base64url');
  return { token: `${d}.${sign(d)}`, user: { id: u.id, email: u.email, name: u.name, role: u.role } };
};
function auth(req, res, next) {
  const [d, s] = (req.headers.authorization || '').replace('Bearer ', '').split('.');
  if (d && s === sign(d)) {
    const { id, exp } = JSON.parse(Buffer.from(d, 'base64url'));
    if (exp > Date.now()) req.user = get('SELECT * FROM users WHERE id=?', id);
  }
  req.user ? next() : res.status(401).json({ error: 'Log in first' });
}
if (ADMIN_EMAIL && ADMIN_PASSWORD)
  run("INSERT OR IGNORE INTO users(email,name,pass,role) VALUES(?,?,?,'admin')", ADMIN_EMAIL.toLowerCase(), 'Admin', hash(ADMIN_PASSWORD));

// Match state: a restart begins a new cycle
const OVERS = 5;
let pos = { cycle: (get('SELECT MAX(cycle) c FROM balls').c ?? 0) + 1, innings: 1, over: 1 };
const inningsBalls = () => all('SELECT * FROM balls WHERE cycle=? AND innings=? ORDER BY seq', pos.cycle, pos.innings);
const isLegal = b => !['wide', 'noball'].includes(b.extra);
function score() {
  const b = inningsBalls(), runs = b.reduce((n, x) => n + x.runs, 0), legal = b.filter(isLegal).length;
  return { innings: pos.innings, runs, wickets: b.reduce((n, x) => n + x.wicket, 0), overs: `${Math.floor(legal / 6)}.${legal % 6}`, runRate: legal ? +(runs * 6 / legal).toFixed(2) : 0 };
}
const after = p => p.over < OVERS ? { ...p, over: p.over + 1 } : p.innings === 1 ? { ...p, innings: 2, over: 1 } : { cycle: p.cycle + 1, innings: 1, over: 1 };
const started = () => !!get('SELECT 1 FROM balls WHERE cycle=? AND innings=? AND over=?', pos.cycle, pos.innings, pos.over);
const openOver = () => started() ? after(pos) : pos;

const app = express();
app.use(express.json({ limit: '5kb' }), express.static('public'));
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });
const send = msg => { const s = JSON.stringify(msg); for (const c of wss.clients) if (c.readyState === 1) c.send(s); };

// Replay is synchronous, so no live ball can slip in between it and joining the broadcast set
wss.on('connection', (ws, req) => {
  const q = new URL(req.url, 'http://x').searchParams;
  if (q.get('matchId') !== 'demo') return ws.close(1008, 'Unknown match');
  for (const b of all('SELECT * FROM balls WHERE seq>? ORDER BY seq', Number(q.get('since')) || 0))
    ws.send(JSON.stringify({ type: 'ball', ...b }));
});

let queue = Promise.resolve(), waiting = 0;
function comment(b) {
  if (waiting > 10) return; // keep the template line if the LLM falls behind
  waiting++;
  queue = queue.then(async () => {
    const text = await llm('Write one short cricket commentary line using only the given ball data. Invent no names or numbers.', JSON.stringify(b));
    if (text) { run('UPDATE balls SET commentary=? WHERE seq=?', text, b.seq); send({ type: 'commentary', seq: b.seq, commentary: text }); }
  }).catch(console.error).finally(() => waiting--);
}

const BAT = ['Aarav', 'Vihaan', 'Kabir', 'Ishaan', 'Rohan', 'Dev', 'Arjun', 'Neel', 'Yash', 'Sam', 'Om'];
const BOWL = ['Farhan', 'Joseph', 'Manpreet', 'Kiran', 'Tanvir'];
function bowl() {
  const before = score(), r = Math.random();
  const extra = r < 0.04 ? 'wide' : r < 0.06 ? 'noball' : '';
  const wicket = !extra && Math.random() < 0.06 ? 1 : 0;
  const batRuns = extra || wicket ? 0 : [0, 0, 0, 1, 1, 1, 2, 4, 6][Math.floor(Math.random() * 9)];
  const b = { cycle: pos.cycle, innings: pos.innings, over: pos.over, runs: batRuns + (extra ? 1 : 0), batRuns, extra, wicket,
    batter: BAT[before.wickets], bowler: BOWL[pos.over - 1] };
  b.commentary = `${b.bowler} to ${b.batter}: ${wicket ? 'OUT!' : extra || `${batRuns} run(s)`}`;
  b.seq = Number(run(`INSERT INTO balls(${Object.keys(b)}) VALUES(${Object.keys(b).map(() => '?')})`, ...Object.values(b)).lastInsertRowid);
  const now = score(), balls = inningsBalls();
  send({ type: 'ball', ...b, score: now });
  comment(b);
  const overBalls = balls.filter(x => x.over === pos.over);
  const allOut = now.wickets >= 10;
  if (overBalls.filter(isLegal).length === 6 || allOut) {
    const total = overBalls.reduce((n, x) => n + x.runs, 0);
    const actual = total <= 5 ? 0 : total <= 10 ? 1 : 2;
    run(`UPDATE preds SET points = CASE abs((CASE bucket WHEN '0-5' THEN 0 WHEN '6-10' THEN 1 ELSE 2 END) - ?) WHEN 0 THEN 10 WHEN 1 THEN 3 ELSE 0 END
      WHERE cycle=? AND innings=? AND over=?`, actual, pos.cycle, pos.innings, pos.over);
    pos = allOut ? after({ ...pos, over: OVERS }) : after(pos);
    send({ type: 'over', open: openOver() });
  }
  return b;
}

app.get('/api/health', (req, res) => res.json({ status: 'ok' }));
app.post('/api/auth/signup', (req, res) => {
  const { email, password, name } = req.body ?? {};
  if (![email, password, name].every(v => typeof v === 'string' && v.trim()) || password.length < 8)
    return res.status(400).json({ error: 'Name, email and a password of 8+ characters are required' });
  try { run("INSERT INTO users(email,name,pass,role) VALUES(?,?,?,'fan')", email.toLowerCase(), name.slice(0, 30), hash(password)); }
  catch { return res.status(409).json({ error: 'Email already registered' }); }
  res.status(201).json(session(get('SELECT * FROM users WHERE email=?', email.toLowerCase())));
});
app.post('/api/auth/login', (req, res) => {
  const { email, password } = req.body ?? {};
  const u = get('SELECT * FROM users WHERE email=?', String(email).toLowerCase());
  if (!u || hash(String(password), u.pass.split(':')[0]) !== u.pass) return res.status(401).json({ error: 'Wrong email or password' });
  res.json(session(u));
});
app.get('/api/matches', (req, res) => res.json({ matches: [{ id: 'demo', title: 'Demo match', status: 'live', score: score(), open: openOver(),
  since: (get('SELECT MIN(seq) s FROM balls WHERE cycle=?', pos.cycle).s ?? 1) - 1 }] }));
app.param('id', (req, res, next, id) => id === 'demo' ? next() : res.status(404).json({ error: 'No such match' }));
app.get('/api/matches/:id/balls', (req, res) => res.json({ balls: all('SELECT * FROM balls WHERE seq>? ORDER BY seq', Number(req.query.since) || 0) }));
app.post('/api/matches/:id/predictions', auth, (req, res) => {
  const { innings, over, bucket } = req.body ?? {}, open = openOver();
  if (!['0-5', '6-10', '11+'].includes(bucket)) return res.status(400).json({ error: 'Invalid bucket' });
  if (innings !== open.innings || over !== open.over) return res.status(409).json({ error: 'That over is locked or not open yet' });
  try { run('INSERT INTO preds(user,cycle,innings,over,bucket) VALUES(?,?,?,?,?)', req.user.id, open.cycle, innings, over, bucket); }
  catch { return res.status(409).json({ error: 'You already predicted this over' }); }
  res.status(201).json({ ok: true });
});
app.get('/api/matches/:id/leaderboard', (req, res) => res.json({ leaderboard: all(
  'SELECT u.name, COALESCE(SUM(p.points),0) points FROM preds p JOIN users u ON u.id=p.user GROUP BY u.id ORDER BY points DESC LIMIT 20') }));
const hits = new Map();
app.post('/api/matches/:id/chat', auth, async (req, res) => {
  const text = typeof req.body?.text === 'string' ? req.body.text.trim().slice(0, 200) : '';
  if (!text) return res.status(400).json({ error: 'Type a message' });
  const recent = (hits.get(req.user.id) ?? []).filter(t => t > Date.now() - 10000);
  if (recent.length >= 5) return res.status(429).json({ error: 'Slow down: 5 messages per 10 seconds' });
  hits.set(req.user.id, [...recent, Date.now()]);
  if (await isAbuse(text)) return res.status(422).json({ error: 'Message blocked by moderation' });
  run('INSERT INTO chat(user,name,text,at) VALUES(?,?,?,?)', req.user.id, req.user.name, text, Date.now());
  send({ type: 'chat', name: req.user.name, text });
  res.status(201).json({ ok: true });
});
app.get('/api/matches/:id/chat', (req, res) => res.json({ messages: all('SELECT name,text FROM chat ORDER BY id DESC LIMIT 30').reverse() }));
// The LLM only picks the question type; every number comes from stored balls
app.post('/api/matches/:id/ask', auth, async (req, res) => {
  const kind = await intent(String(req.body?.question ?? '').slice(0, 200));
  const b = inningsBalls(), s = score();
  const top = (key, val) => {
    const t = {}; for (const x of b) t[x[key]] = (t[x[key]] ?? 0) + val(x);
    const max = Math.max(0, ...Object.values(t));
    return max ? `${Object.keys(t).filter(k => t[k] === max).join(', ')} (${max})` : 'nobody yet';
  };
  const answers = {
    score: () => `Innings ${s.innings}: ${s.runs}/${s.wickets} in ${s.overs} overs`,
    top_scorer: () => `Top scorer this innings: ${top('batter', x => x.batRuns)}`,
    top_wickets: () => `Most wickets this innings: ${top('bowler', x => x.wicket)}`,
    fours: () => `Fours this innings: ${b.filter(x => x.batRuns === 4).length}`,
    sixes: () => `Sixes this innings: ${b.filter(x => x.batRuns === 6).length}`
  };
  res.json({ answer: kind ? answers[kind]() : "I can't answer that from the match data. Ask about the score, top scorer, wickets, fours or sixes." });
});
app.post('/api/matches/:id/simulate', auth, (req, res) =>
  req.user.role === 'admin' ? res.json({ ball: bowl() }) : res.status(403).json({ error: 'Admin only' }));

server.listen(PORT, () => console.log(`http://localhost:${PORT}`));
setInterval(bowl, Number(TICK_MS));
