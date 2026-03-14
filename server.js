require('dotenv').config();
const express = require('express');
const { Pool } = require('pg');
const cookieParser = require('cookie-parser');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(cookieParser());
app.use(express.static(path.join(__dirname, 'public')));

const pool = new Pool({
  user: process.env.DB_USER,
  host: process.env.DB_HOST,
  database: process.env.DB_NAME,
  password: process.env.DB_PASSWORD,
  port: process.env.DB_PORT,
  ssl: {
    rejectUnauthorized: false
  }
})
module.exports = pool

app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public', 'login.html')));

const authenticatePIN = (req, res, next) => {
    if (req.cookies.auth_token === process.env.APP_PIN) next();
    else {
        if (req.path.startsWith('/api/')) res.status(401).json({ success: false, message: 'Sesi habis.' });
        else res.redirect('/');
    }
};

app.get('/dashboard', authenticatePIN, (req, res) => res.sendFile(path.join(__dirname,'public', 'dashboard.html')));

app.post('/api/login', (req, res) => {
    if (req.body.pin === process.env.APP_PIN) {
        res.cookie('auth_token', req.body.pin, { httpOnly: true, maxAge: 24 * 60 * 60 * 1000 });
        res.json({ success: true });
    } else res.status(401).json({ success: false, message: 'PIN salah!' });
});

app.get('/api/summary', authenticatePIN, async (req, res) => {
    try {
        const wallets = await pool.query('SELECT wallet_type, balance FROM wallets');
        res.json({ success: true, wallets: wallets.rows });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put('/api/wallets/sync', authenticatePIN, async (req, res) => {
    const { balance, type } = req.body;
    try {
        await pool.query(`UPDATE wallets SET balance = $1 WHERE wallet_type = $2`, [balance, type]);
        res.json({ success: true });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// ==========================================
// API ORDERS (LOGIKA GRAB REVISI FINAL)
// ==========================================
app.get('/api/orders', authenticatePIN, async (req, res) => {
    try {
        const orders = await pool.query('SELECT * FROM orders ORDER BY order_date DESC LIMIT 50');
        res.json({ success: true, data: orders.rows });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/orders', authenticatePIN, async (req, res) => {
    const { order_type, is_combined, nominal_tunai, nominal_nontunai, pendapatan_driver } = req.body;
    const client = await pool.connect();
    
    try {
        await client.query('BEGIN');
        
        const totalArgo = nominal_tunai + nominal_nontunai;
        const potonganGrab = totalArgo - pendapatan_driver; // Margin aplikator
        
        // LOGIKA MUTASI DOMPET (SANGAT KRUSIAL)
        // Selisih = Hak Driver (Pendapatan) dikurangi Uang Tunai yang udah dipegang
        const selisih = pendapatan_driver - nominal_tunai;
        
        let mutasiCashApp = 0;
        let mutasiCreditApp = 0;

        if (selisih > 0) {
            // Driver pegang tunai LEBIH KECIL dari haknya -> Grab harus bayar sisanya ke Dompet Tunai
            mutasiCashApp = selisih; 
        } else if (selisih < 0) {
            // Driver pegang tunai LEBIH BESAR dari haknya -> Grab nyedot sisa duitnya dari Saldo Kredit
            mutasiCreditApp = selisih; // Nilainya negatif
        }

        await client.query(
            `INSERT INTO orders (order_type, is_combined, nominal_tunai, nominal_nontunai, pendapatan_driver, potongan_grab, mutasi_cash_app, mutasi_credit_app) 
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
            [order_type, is_combined, nominal_tunai, nominal_nontunai, pendapatan_driver, potonganGrab, mutasiCashApp, mutasiCreditApp]
        );

        // Eksekusi Update Tabel Wallets
        if (nominal_tunai > 0) await client.query(`UPDATE wallets SET balance = balance + $1 WHERE wallet_type = 'CASH_HAND'`, [nominal_tunai]);
        if (mutasiCashApp > 0) await client.query(`UPDATE wallets SET balance = balance + $1 WHERE wallet_type = 'CASH_APP'`, [mutasiCashApp]);
        if (mutasiCreditApp < 0) await client.query(`UPDATE wallets SET balance = balance + $1 WHERE wallet_type = 'CREDIT_APP'`, [mutasiCreditApp]);

        await client.query('COMMIT');
        res.json({ success: true });
    } catch (err) {
        await client.query('ROLLBACK');
        res.status(500).json({ error: err.message });
    } finally {
        client.release();
    }
});

app.delete('/api/orders/:id', authenticatePIN, async (req, res) => {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const orderRes = await client.query('SELECT * FROM orders WHERE id = $1', [req.params.id]);
        if (orderRes.rows.length === 0) throw new Error('Not found');
        const o = orderRes.rows[0];

        // ROLLBACK MUTASI KEMBALI SEPERTI SEMULA
        if (o.nominal_tunai > 0) await client.query(`UPDATE wallets SET balance = balance - $1 WHERE wallet_type = 'CASH_HAND'`, [o.nominal_tunai]);
        if (o.mutasi_cash_app > 0) await client.query(`UPDATE wallets SET balance = balance - $1 WHERE wallet_type = 'CASH_APP'`, [o.mutasi_cash_app]);
        if (o.mutasi_credit_app < 0) await client.query(`UPDATE wallets SET balance = balance - $1 WHERE wallet_type = 'CREDIT_APP'`, [o.mutasi_credit_app]);

        await client.query('DELETE FROM orders WHERE id = $1', [req.params.id]);
        await client.query('COMMIT');
        res.json({ success: true });
    } catch (err) {
        await client.query('ROLLBACK');
        res.status(500).json({ error: err.message });
    } finally { client.release(); }
});

// ==========================================
// API BUDGETS
// ==========================================
app.get('/api/budgets', authenticatePIN, async (req, res) => {
    try {
        const budgets = await pool.query('SELECT * FROM budgets ORDER BY transaction_date DESC LIMIT 50');
        res.json({ success: true, data: budgets.rows });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/budgets', authenticatePIN, async (req, res) => {
    const { transaction_date, transaction_type, category, amount, wallet_affected, notes } = req.body;
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        await client.query(
            `INSERT INTO budgets (transaction_date, transaction_type, category, amount, wallet_affected, notes) 
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [transaction_date, transaction_type, category, amount, wallet_affected, notes]
        );
        const amountChange = transaction_type === 'INCOME' ? amount : -amount;
        await client.query(`UPDATE wallets SET balance = balance + $1 WHERE wallet_type = $2`, [amountChange, wallet_affected]);
        await client.query('COMMIT');
        res.json({ success: true });
    } catch (err) {
        await client.query('ROLLBACK');
        res.status(500).json({ error: err.message });
    } finally { client.release(); }
});

app.delete('/api/budgets/:id', authenticatePIN, async (req, res) => {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const budgetRes = await client.query('SELECT * FROM budgets WHERE id = $1', [req.params.id]);
        if (budgetRes.rows.length === 0) throw new Error('Not found');
        const b = budgetRes.rows[0];
        const amountChange = b.transaction_type === 'INCOME' ? -b.amount : b.amount;
        await client.query(`UPDATE wallets SET balance = balance + $1 WHERE wallet_type = $2`, [amountChange, b.wallet_affected]);
        await client.query('DELETE FROM budgets WHERE id = $1', [req.params.id]);
        await client.query('COMMIT');
        res.json({ success: true });
    } catch (err) {
        await client.query('ROLLBACK');
        res.status(500).json({ error: err.message });
    } finally { client.release(); }
});

app.listen(PORT, () => console.log(`🚀 Server running on http://localhost:${PORT}`));