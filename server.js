import express from 'express';
import session from 'express-session';
import multer from 'multer';
import path from 'path';
import { fileURLToPath } from 'url';
import bcrypt from 'bcrypt';
import cookieParser from 'cookie-parser';
import methodOverride from 'method-override';
import http from 'http';
import { Server as SocketIOServer } from 'socket.io';
import db from './db.js';
import expressLayouts from 'express-ejs-layouts';
import fs from 'fs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const server = http.createServer(app);
const io = new SocketIOServer(server);

const uploadsDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir);

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadsDir),
  filename: (req, file, cb) => {
    const ts = Date.now();
    const ext = path.extname(file.originalname);
    cb(null, `${ts}-${Math.random().toString(36).slice(2)}${ext}`);
  }
});
const upload = multer({ storage });

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.use(expressLayouts);
app.set('layout', 'layout');
app.use(express.urlencoded({ extended: true }));
app.use(express.json());
app.use(cookieParser());
app.use(methodOverride('_method'));
app.use('/public', express.static(path.join(__dirname, 'public')));
app.use('/uploads', express.static(uploadsDir));

app.use(session({ secret: 'minigram-secret', resave: false, saveUninitialized: false }));

function requireAuth(req, res, next) {
  if (!req.session.user) return res.redirect('/login');
  next();
}

const findUserByUsername = db.prepare('SELECT * FROM users WHERE username = ?');
const insertUser = db.prepare('INSERT INTO users (username, password_hash) VALUES (?, ?)');
const insertPost = db.prepare('INSERT INTO posts (user_id, image_path, caption) VALUES (?, ?, ?)');
const listPosts = db.prepare('SELECT posts.*, users.username, users.id as user_id FROM posts JOIN users ON users.id = posts.user_id ORDER BY posts.created_at DESC LIMIT 100');
const insertMessage = db.prepare('INSERT INTO messages (user_id, text) VALUES (?, ?)');
const lastMessages = db.prepare('SELECT messages.*, users.username FROM messages JOIN users ON users.id = messages.user_id ORDER BY messages.created_at DESC LIMIT 50');

// DM statements
const createConversationStmt = db.prepare('INSERT INTO conversations DEFAULT VALUES');
const addMemberStmt = db.prepare('INSERT OR IGNORE INTO conversation_members (conversation_id, user_id) VALUES (?, ?)');
const findConversationBetweenStmt = db.prepare(`
  SELECT c.id FROM conversations c
  JOIN conversation_members m1 ON m1.conversation_id = c.id
  JOIN conversation_members m2 ON m2.conversation_id = c.id
  WHERE m1.user_id = ? AND m2.user_id = ?
  LIMIT 1
`);
const listConversationsForUserStmt = db.prepare(`
  SELECT c.id, u.id as other_id, u.username as other_username, MAX(dm.created_at) as last_at
  FROM conversations c
  JOIN conversation_members cm ON cm.conversation_id = c.id
  JOIN conversation_members cm2 ON cm2.conversation_id = c.id
  JOIN users u ON u.id = cm2.user_id
  LEFT JOIN dm_messages dm ON dm.conversation_id = c.id
  WHERE cm.user_id = ? AND cm2.user_id != ?
  GROUP BY c.id, other_id, other_username
  ORDER BY last_at DESC
`);
const createDMStmt = db.prepare('INSERT INTO dm_messages (conversation_id, user_id, text) VALUES (?, ?, ?)');
const getMessagesForConversationStmt = db.prepare('SELECT dm.*, u.username FROM dm_messages dm JOIN users u ON u.id = dm.user_id WHERE dm.conversation_id = ? ORDER BY dm.created_at ASC');
const isMemberStmt = db.prepare('SELECT 1 FROM conversation_members WHERE conversation_id = ? AND user_id = ? LIMIT 1');

app.get('/', (req, res) => res.redirect('/feed'));

app.get('/register', (req, res) => res.render('auth_register', { user: req.session.user }));

app.post('/register', async (req, res) => {
  const { username, password } = req.body;
  if (!username || !password) return res.status(400).send('Champs manquants');
  const existing = findUserByUsername.get(username);
  if (existing) return res.status(400).send('Nom d\'utilisateur déjà pris');
  const hash = await bcrypt.hash(password, 10);
  insertUser.run(username, hash);
  res.redirect('/login');
});

app.get('/login', (req, res) => res.render('auth_login', { user: req.session.user }));

app.post('/login', async (req, res) => {
  const { username, password } = req.body;
  const user = findUserByUsername.get(username);
  if (!user) return res.status(401).send('Utilisateur introuvable');
  const ok = await bcrypt.compare(password, user.password_hash);
  if (!ok) return res.status(401).send('Mot de passe incorrect');
  req.session.user = { id: user.id, username: user.username };
  res.redirect('/feed');
});

app.post('/logout', (req, res) => req.session.destroy(() => res.redirect('/login')));

app.get('/feed', (req, res) => {
  const posts = listPosts.all();
  res.render('feed', { user: req.session.user, posts });
});

app.get('/upload', requireAuth, (req, res) => res.render('upload', { user: req.session.user }));

app.post('/upload', requireAuth, upload.single('photo'), (req, res) => {
  if (!req.file) return res.status(400).send('Aucune image');
  insertPost.run(req.session.user.id, `/uploads/${req.file.filename}`, req.body.caption || '');
  res.redirect('/feed');
});

app.get('/chat', requireAuth, (req, res) => {
  const msgs = lastMessages.all().reverse();
  res.render('chat', { user: req.session.user, messages: msgs });
});

// Conversations list
app.get('/conversations', requireAuth, (req, res) => {
  const userId = req.session.user.id;
  const convs = listConversationsForUserStmt.all(userId, userId);
  res.render('conversations', { user: req.session.user, conversations: convs });
});

// Start or get 1:1 conversation
app.post('/conversations/start', requireAuth, (req, res) => {
  const userId = req.session.user.id;
  const { targetUserId } = req.body;
  if (!targetUserId) return res.status(400).send('targetUserId requis');

  const existing = findConversationBetweenStmt.get(userId, targetUserId);
  if (existing) return res.redirect(`/conversations/${existing.id}`);

  const info = createConversationStmt.run();
  const convId = info.lastInsertRowid;
  addMemberStmt.run(convId, userId);
  addMemberStmt.run(convId, targetUserId);
  return res.redirect(`/conversations/${convId}`);
});

// View conversation
app.get('/conversations/:id', requireAuth, (req, res) => {
  const userId = req.session.user.id;
  const convId = Number(req.params.id);
  if (!convId) return res.status(400).send('id invalide');

  const ok = isMemberStmt.get(convId, userId);
  if (!ok) return res.status(403).send('Accès refusé');

  const messages = getMessagesForConversationStmt.all(convId);
  const other = db.prepare(`
    SELECT u.id, u.username FROM conversation_members cm
    JOIN users u ON u.id = cm.user_id
    WHERE cm.conversation_id = ? AND cm.user_id != ?
    LIMIT 1
  `).get(convId, userId);

  res.render('conversation', { user: req.session.user, conversationId: convId, messages, other });
});

io.on('connection', (socket) => {
  socket.on('join', (username) => { socket.data.username = username; });

  socket.on('message', (payload) => {
    const { userId, text, username } = payload;
    if (!text || !userId) return;
    insertMessage.run(userId, text);
    io.emit('message', { username, text, created_at: new Date().toISOString() });
  });

  socket.on('join_room', (conversationId) => {
    socket.join(`conversation_${conversationId}`);
  });

  socket.on('dm_send', (payload) => {
    const { conversationId, userId, text } = payload;
    if (!text || !conversationId || !userId) return;
    const allowed = isMemberStmt.get(conversationId, userId);
    if (!allowed) return;

    createDMStmt.run(conversationId, userId, text);
    const u = db.prepare('SELECT username FROM users WHERE id = ?').get(userId);
    const message = { conversationId, userId, username: u ? u.username : 'inconnu', text, created_at: new Date().toISOString() };
    io.to(`conversation_${conversationId}`).emit('dm_receive', message);
  });

  socket.on('leave_room', (conversationId) => {
    socket.leave(`conversation_${conversationId}`);
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`MiniGram sur http://localhost:${PORT}`));
