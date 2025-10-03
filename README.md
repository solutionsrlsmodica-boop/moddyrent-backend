# Moddy Rent – Backend v2 (Stripe + Patente 18+ + Login Partner + Open/Close API)

## Novità
- **Login tabaccai (JWT)**: `POST /api/partner/login` (username: tab1/tab2, password da `.env`)
- **Apertura/Chiusura corsa via API**: `/api/partner/open`, `/api/partner/close`
- **Ricerca corsa**: `GET /api/partner/booking/:token`
- **Email token (opzionale)** con `nodemailer` (usa DEBUG_EMAIL in assenza dell'email cliente)

## Setup rapido
1. `npm install`
2. Configura `.env` (vedi `.env.example`): Stripe keys, JWT, CORS, URL di successo.
3. Avvia: `npm run dev` (porta 4242)
4. Webhook Stripe: `stripe listen --forward-to localhost:4242/webhooks/stripe`

## Partner demo
- `tab1 / tabacchi123`
- `tab2 / tabacchi123`

## Flusso
- Cliente paga e riceve **token** (webhook).
- Tabaccaio fa **login** e usa `/api/partner/open` per aprire con **token** (consegna chiavi/caschi).
- A rientro, `/api/partner/close` per chiudere (verifica chiavi/caschi e stato mezzo).
