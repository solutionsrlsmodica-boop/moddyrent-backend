import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import Stripe from 'stripe';
import bodyParser from 'body-parser';
import fs from 'fs';
import path from 'path';
import multer from 'multer';
import jwt from 'jsonwebtoken';
import nodemailer from 'nodemailer';

dotenv.config();
const app = express();
const PORT = process.env.PORT || 4242;
const stripe = new Stripe(process.env.STRIPE_SECRET_KEY || '', { apiVersion: '2024-06-20' });

app.use(cors({ origin: process.env.CORS_ORIGIN?.split(',') || ['http://localhost:5173','http://127.0.0.1:5173','http://localhost'] }));
app.use(express.json());
app.use(bodyParser.raw({ type: 'application/json' })); // for webhook
const jsonParser = bodyParser.json({ type: 'application/json' });

const DATA_DIR = path.join(process.cwd(), 'data');
const DATA_PATH = path.join(DATA_DIR, 'bookings.json');
const PARTNERS_PATH = path.join(DATA_DIR, 'partners.json');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR);
if (!fs.existsSync(DATA_PATH)) fs.writeFileSync(DATA_PATH, '[]', 'utf8');
if (!fs.existsSync(PARTNERS_PATH)) fs.writeFileSync(PARTNERS_PATH, JSON.stringify([
  { id:'tab1', name:'Tabacchi Centro Storico', username:'tab1', password: process.env.DEFAULT_PARTNER_PASSWORD || 'tabacchi123' },
  { id:'tab2', name:'Tabacchi Modica Alta', username:'tab2', password: process.env.DEFAULT_PARTNER_PASSWORD || 'tabacchi123' },
], null, 2), 'utf8');

function readBookings(){
  try { return JSON.parse(fs.readFileSync(DATA_PATH,'utf8')); } catch(e){ return []; }
}
function writeBookings(list){
  fs.writeFileSync(DATA_PATH, JSON.stringify(list, null, 2), 'utf8');
}
function readPartners(){
  try { return JSON.parse(fs.readFileSync(PARTNERS_PATH,'utf8')); } catch(e){ return []; }
}
function writePartners(list){
  fs.writeFileSync(PARTNERS_PATH, JSON.stringify(list, null, 2), 'utf8');
}

function calculatePrice(startISO, endISO, secondBattery){
  const s = new Date(startISO); const e = new Date(endISO);
  const hours = Math.max(0, (e.getTime()-s.getTime())/36e5);
  let total = 0;
  if (hours <= 3) total = 15;
  else if (hours <= 6) total = 20;
  else if (hours <= 24) total = 35;
  else if (hours <= 72) total = 95;
  else {
    const days = Math.ceil(hours/24);
    const extra = Math.max(0, days-3);
    total = 95 + extra*25;
  }
  if (secondBattery) total += 10;
  return Math.round(total*100)/100;
}

function generateToken(){
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let t = ''; for (let i=0;i<6;i++) t += chars[Math.floor(Math.random()*chars.length)];
  return t;
}

// Multer for uploads (license/id images)
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, path.join(process.cwd(),'uploads')),
  filename: (req, file, cb) => cb(null, Date.now() + '-' + file.originalname.replace(/\s+/g,'_'))
});
const upload = multer({ storage });

function isAdult(birthdate){ // YYYY-MM-DD
  if (!birthdate) return false;
  const [y,m,d] = birthdate.split('-').map(Number);
  const dob = new Date(y, (m||1)-1, d||1);
  const now = new Date();
  let age = now.getFullYear() - dob.getFullYear();
  const mDiff = now.getMonth() - dob.getMonth();
  if (mDiff < 0 || (mDiff === 0 && now.getDate() < dob.getDate())) age--;
  return age >= 18;
}

// ===== Stripe Checkout =====
app.post('/api/checkout', upload.fields([{ name:'idFront' }, { name:'idBack' }, { name:'licenseFront' }, { name:'licenseBack' }]), (req, res) => {
  const body = req.body;
  try {
    const { vehicleId, startISO, endISO, secondBattery, durationCode } = body;
    const customer = {
      name: body['customer[name]'] || body.customer?.name,
      phone: body['customer[phone]'] || body.customer?.phone,
      idDoc: body['customer[idDoc]'] || body.customer?.idDoc,
      licenseNumber: body['customer[licenseNumber]'] || body.customer?.licenseNumber,
      birthdate: body['customer[birthdate]'] || body.customer?.birthdate,
    };
    if (!isAdult(customer.birthdate)) return res.status(400).json({ error: 'Devi essere maggiorenne per noleggiare.' });
    if (!customer.licenseNumber) return res.status(400).json({ error: 'Patente obbligatoria.' });

    const price = calculatePrice(startISO, endISO, String(secondBattery)==='true' || secondBattery===true);

    const pending = {
      id: cryptoRandom(), vehicleId, startISO, endISO,
      secondBattery: String(secondBattery)==='true' || secondBattery===true,
      durationCode, customer,
      status: 'pending_payment', createdAt: new Date().toISOString()
    };

    const success = (process.env.SUCCESS_URL || 'http://localhost:5173/success.html') + '?session_id={CHECKOUT_SESSION_ID}';
    const cancel = process.env.CANCEL_URL || 'http://localhost:5173/scan.html';

    stripe.checkout.sessions.create({
      mode: 'payment',
      line_items: [{
        price_data: {
          currency: 'eur',
          product_data: { name: `Noleggio scooter – ${durationCode || 'personalizzato'}` },
          unit_amount: Math.round(price * 100),
        },
        quantity: 1,
      }],
      metadata: {
        vehicleId,
        startISO,
        endISO,
        secondBattery: pending.secondBattery ? 'true':'false',
        customer: JSON.stringify(pending.customer)
      },
      success_url: success,
      cancel_url: cancel,
    }).then(sess => {
      const list = readBookings();
      list.push({ ...pending, sessionId: sess.id, price });
      writeBookings(list);
      res.json({ url: sess.url });
    }).catch(err => {
      console.error(err);
      res.status(500).json({ error: 'Errore creazione pagamento' });
    });

  } catch (e){
    console.error(e);
    res.status(500).json({ error: 'Errore interno' });
  }
});

// ===== Stripe Webhook =====
app.post('/webhooks/stripe', (req, res) => {
  const sig = req.headers['stripe-signature'];
  let event;
  try {
    event = stripe.webhooks.constructEvent(req.body, sig, process.env.STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    console.error('Webhook signature verification failed.', err.message);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  if (event.type === 'checkout.session.completed') {
    const session = event.data.object;
    const list = readBookings();
    const idx = list.findIndex(b => b.sessionId === session.id);
    if (idx >= 0) {
      const token = generateToken();
      list[idx].status = 'pagato';
      list[idx].paidAt = new Date().toISOString();
      list[idx].token = token;
      writeBookings(list);
      // Email token (optional)
      if (process.env.MAIL_FROM && process.env.MAIL_HOST){
        try {
          const transporter = nodemailer.createTransport({
            host: process.env.MAIL_HOST,
            port: Number(process.env.MAIL_PORT || 587),
            secure: false,
            auth: { user: process.env.MAIL_USER, pass: process.env.MAIL_PASS }
          });
          const customer = list[idx].customer;
          if (customer?.phone || process.env.DEBUG_EMAIL){ // we don't have email in demo; use DEBUG_EMAIL
            await transporter.sendMail({
              from: process.env.MAIL_FROM,
              to: process.env.DEBUG_EMAIL || 'demo@example.com',
              subject: 'Moddy Rent – Codice corsa',
              text: `Il tuo codice corsa: ${token}`
            });
          }
        } catch(e){ console.warn('Email non inviata (config mancante)'); }
      }
    }
  }
  res.json({ received: true });
});

// ===== Partner auth (JWT semplice) =====
function auth(req, res, next){
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'No token' });
  try {
    const payload = jwt.verify(token, process.env.JWT_SECRET || 'devsecret');
    req.user = payload;
    next();
  } catch(e){
    return res.status(401).json({ error: 'Invalid token' });
  }
}

app.post('/api/partner/login', jsonParser, (req,res)=>{
  const { username, password } = req.body;
  const partners = readPartners();
  const found = partners.find(p => p.username === username && p.password === password);
  if (!found) return res.status(401).json({ error: 'Credenziali errate' });
  const token = jwt.sign({ sub: found.id, name: found.name, role: 'partner' }, process.env.JWT_SECRET || 'devsecret', { expiresIn: '12h' });
  res.json({ token, partner: { id: found.id, name: found.name } });
});

// ===== Partner operations =====
app.post('/api/partner/open', auth, jsonParser, (req,res)=>{
  const { token, vehicleId, helmetsOut, keysOut } = req.body;
  const list = readBookings();
  const idx = list.findIndex(b => b.token === token);
  if (idx < 0) return res.status(404).json({ error: 'Codice non trovato' });
  list[idx].status = 'ritirato';
  list[idx].vehicleId = vehicleId;
  list[idx].helmetsOut = Number(helmetsOut||0);
  list[idx].keysOut = !!keysOut;
  list[idx].openedBy = req.user.sub;
  list[idx].openedAt = new Date().toISOString();
  writeBookings(list);
  res.json({ ok:true, booking:list[idx] });
});

app.post('/api/partner/close', auth, jsonParser, (req,res)=>{
  const { token, state, helmetsIn, keysIn } = req.body;
  const list = readBookings();
  const idx = list.findIndex(b => b.token === token);
  if (idx < 0) return res.status(404).json({ error: 'Codice non trovato' });
  list[idx].status = 'consegnato';
  list[idx].returnState = state || 'ok';
  list[idx].helmetsIn = Number(helmetsIn||0);
  list[idx].keysIn = !!keysIn;
  list[idx].closedBy = req.user.sub;
  list[idx].returnAt = new Date().toISOString();
  writeBookings(list);
  res.json({ ok:true, booking:list[idx] });
});

// Query booking by token (per partner)
app.get('/api/partner/booking/:token', auth, (req,res)=>{
  const t = req.params.token.toUpperCase();
  const list = readBookings();
  const found = list.find(b => b.token === t);
  if (!found) return res.status(404).json({ error: 'Codice non trovato' });
  res.json(found);
});

// Poll booking by session id (frontend success page)
app.get('/api/session/:id', jsonParser, (req, res) => {
  const id = req.params.id;
  const list = readBookings();
  const found = list.find(b => b.sessionId === id);
  if (!found) return res.status(404).json({ error: 'Sessione non trovata' });
  res.json(found);
});

// Helpers
function cryptoRandom(){ return (Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2)); }

app.listen(PORT, () => console.log(`Moddy Rent backend v2 running on http://localhost:${PORT}`));
