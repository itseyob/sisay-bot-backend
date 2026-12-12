const express = require('express');
const cors = require('cors');
const bodyParser = require('body-parser');
const TelegramBot = require('node-telegram-bot-api');
const { Pool } = require('pg');
const crypto = require('crypto');
const { promisify } = require('util');
const scrypt = promisify(crypto.scrypt);

const app = express();
app.set('trust proxy', 1);

const loginFailures = new Map();
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_FAILURES = 5;
function loginAttemptKey(req, scope) { return scope + ':' + (req.ip || req.socket.remoteAddress || 'unknown'); }
function isLoginBlocked(req, scope) {
  const key = loginAttemptKey(req, scope);
  const record = loginFailures.get(key);
  if (!record) return false;
  if (Date.now() - record.startedAt >= LOGIN_WINDOW_MS) { loginFailures.delete(key); return false; }
  return record.count >= LOGIN_MAX_FAILURES;
}
function recordFailedLogin(req, scope) {
  const key = loginAttemptKey(req, scope), now = Date.now(), record = loginFailures.get(key);
  if (!record || now - record.startedAt >= LOGIN_WINDOW_MS) loginFailures.set(key, { startedAt: now, count: 1 });
  else record.count += 1;
}
function clearFailedLogins(req, scope) { loginFailures.delete(loginAttemptKey(req, scope)); }
setInterval(() => {
  const now = Date.now();
  for (const [key, value] of loginFailures) if (now - value.startedAt >= LOGIN_WINDOW_MS) loginFailures.delete(key);
}, 5 * 60 * 1000).unref?.();

const allowedOrigins = new Set((process.env.ALLOWED_ORIGINS || 'https://sisay-bot-backend-test.onrender.com').split(',').map(value => value.trim()).filter(Boolean));
const corsOptions = {
  origin(origin, callback) { if (!origin || allowedOrigins.has(origin)) return callback(null, true); return callback(null, false); },
  methods: ['GET', 'POST', 'PATCH', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
  optionsSuccessStatus: 204
};
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  if (req.secure || req.headers['x-forwarded-proto'] === 'https') res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  next();
});
app.use('/api', (req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });
app.use(cors(corsOptions));
app.use(express.json({ limit: '32kb' }));

const managerSessions = new Map();
const MANAGER_SESSION_TTL_MS = 2 * 60 * 60 * 1000;
function managerTokenKey(token) { return crypto.createHash('sha256').update(token).digest('hex'); }
function createManagerSession() {
  const token = crypto.randomBytes(32).toString('base64url');
  managerSessions.set(managerTokenKey(token), Date.now() + MANAGER_SESSION_TTL_MS);
  return token;
}
function managerAuth(req, res, next) {
  const authorization = req.headers.authorization || '';
  const token = authorization.replace(/^Bearer\s+/i, '');
  if (!token || token === authorization) return res.status(401).json({ error: 'Please sign in again.' });
  const key = managerTokenKey(token), expiresAt = managerSessions.get(key);
  if (!expiresAt || expiresAt <= Date.now()) {
    managerSessions.delete(key);
    return res.status(401).json({ error: 'Your manager session has expired. Please sign in again.' });
  }
  req.managerSessionKey = key;
  next();
}
setInterval(() => {
  const now = Date.now();
  for (const [key, expiresAt] of managerSessions) if (expiresAt <= now) managerSessions.delete(key);
}, 10 * 60 * 1000).unref?.();

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: {
    rejectUnauthorized: false
  }
});

// Automatically cancel orders that remain pending for more than five minutes.
async function expirePendingOrders() {
  try {
    const result = await pool.query(
      `UPDATE orders
       SET status = 'cancelled', updated_at = NOW()
       WHERE status = 'pending'
         AND created_at <= NOW() - INTERVAL '5 minutes'
       RETURNING order_number`
    );
    if (result.rowCount) {
      for (const row of result.rows) {
        await pool.query(
          `INSERT INTO activity_logs (actor_name, actor_role, action, details)
           VALUES ('System', 'system', 'order_auto_cancelled', $1::jsonb)`,
          [JSON.stringify({ orderNumber: row.order_number })]
        ).catch(error => console.error('Auto-cancellation activity log failed:', error.message));
      }
      console.log(`Automatically cancelled ${result.rowCount} order(s) after five minutes.`);
    }
  } catch (error) {
    console.error('Automatic order cancellation failed:', error.message);
  }
}

// Check every 15 seconds so old pending orders are cancelled promptly.
setInterval(expirePendingOrders, 15 * 1000);

// ========== DATABASE TABLES ==========
async function initializeDatabase() {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS menu_items (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        category TEXT NOT NULL,
        price NUMERIC(12, 2) NOT NULL,
        by_weight BOOLEAN DEFAULT FALSE,
        available BOOLEAN DEFAULT TRUE
      );

     CREATE TABLE IF NOT EXISTS orders (
       id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
       order_number TEXT UNIQUE NOT NULL,
       order_token TEXT UNIQUE NOT NULL,
       table_number INTEGER NOT NULL,
       session_token TEXT NOT NULL,
       total NUMERIC(12, 2) NOT NULL,
       status TEXT NOT NULL DEFAULT 'pending',
       created_at TIMESTAMPTZ DEFAULT NOW(),
       updated_at TIMESTAMPTZ DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS order_items (
        id BIGSERIAL PRIMARY KEY,
        order_id BIGINT REFERENCES orders(id) ON DELETE CASCADE,
        menu_item_id TEXT NOT NULL,
        item_name TEXT NOT NULL,
        quantity INTEGER NOT NULL,
        kg NUMERIC(5, 2),
        unit_price NUMERIC(12, 2) NOT NULL
      );

      CREATE TABLE IF NOT EXISTS table_sessions (
        table_number INTEGER PRIMARY KEY,
        session_token TEXT UNIQUE NOT NULL,
        active BOOLEAN DEFAULT TRUE,
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS staff_users (
        id BIGSERIAL PRIMARY KEY,
        username TEXT UNIQUE NOT NULL,
        display_name TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('waiter', 'staff', 'supervisor')),
        active BOOLEAN NOT NULL DEFAULT TRUE,
        must_change_password BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      ALTER TABLE staff_users ADD COLUMN IF NOT EXISTS permissions JSONB NOT NULL DEFAULT '[]'::jsonb;
      ALTER TABLE staff_users ADD COLUMN IF NOT EXISTS token_version INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE staff_users ADD COLUMN IF NOT EXISTS waiter_code TEXT;
      UPDATE staff_users SET waiter_code = 'W' || LPAD(id::text, 2, '0')
        WHERE role = 'waiter' AND waiter_code IS NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_staff_users_waiter_code_unique
        ON staff_users(waiter_code) WHERE waiter_code IS NOT NULL;
      ALTER TABLE table_sessions ADD COLUMN IF NOT EXISTS waiter_id BIGINT REFERENCES staff_users(id) ON DELETE SET NULL;
      ALTER TABLE table_sessions ADD COLUMN IF NOT EXISTS customer_code TEXT;
      UPDATE table_sessions SET customer_code = SUBSTRING(UPPER(MD5(RANDOM()::text || CLOCK_TIMESTAMP()::text)), 1, 6) WHERE customer_code IS NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_table_sessions_customer_code_unique ON table_sessions(customer_code);
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS waiter_id BIGINT REFERENCES staff_users(id) ON DELETE SET NULL;
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS waiter_name_snapshot TEXT;
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS waiter_code_snapshot TEXT;

      CREATE TABLE IF NOT EXISTS temporary_staff_permissions (
        id BIGSERIAL PRIMARY KEY,
        staff_id BIGINT NOT NULL REFERENCES staff_users(id) ON DELETE CASCADE,
        permission TEXT NOT NULL,
        granted_by TEXT NOT NULL DEFAULT 'Manager',
        expires_at TIMESTAMPTZ NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (staff_id, permission)
      );
      CREATE INDEX IF NOT EXISTS idx_temporary_staff_permissions_active ON temporary_staff_permissions(staff_id, expires_at);
      ALTER TABLE staff_users DROP CONSTRAINT IF EXISTS staff_users_role_check;
      UPDATE staff_users SET role = 'kitchen_staff' WHERE role = 'staff';
      ALTER TABLE staff_users ADD CONSTRAINT staff_users_role_check CHECK (role IN ('waiter', 'kitchen_staff', 'supervisor', 'staff'));
      UPDATE staff_users
      SET permissions = CASE role
        WHEN 'waiter' THEN '["view_tables","view_orders","update_orders","view_menu"]'::jsonb
        WHEN 'kitchen_staff' THEN '["view_orders","update_orders"]'::jsonb
        WHEN 'supervisor' THEN '["view_tables","manage_tables","view_orders","update_orders","view_menu","toggle_menu_availability","view_basic_analytics"]'::jsonb
        ELSE '["view_orders","update_orders"]'::jsonb
      END
      WHERE permissions = '[]'::jsonb;
      UPDATE staff_users SET permissions = permissions || '["view_own_performance"]'::jsonb WHERE NOT (permissions ? 'view_own_performance');
      UPDATE staff_users SET permissions = permissions || '["view_team_performance"]'::jsonb WHERE role = 'supervisor' AND NOT (permissions ? 'view_team_performance');

      ALTER TABLE orders ADD COLUMN IF NOT EXISTS handled_by_staff_id BIGINT REFERENCES staff_users(id) ON DELETE SET NULL;
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS handled_by_staff_name TEXT;

      CREATE TABLE IF NOT EXISTS activity_logs (
        id BIGSERIAL PRIMARY KEY,
        actor_staff_id BIGINT REFERENCES staff_users(id) ON DELETE SET NULL,
        actor_name TEXT NOT NULL,
        actor_role TEXT NOT NULL,
        action TEXT NOT NULL,
        details JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_activity_logs_created ON activity_logs(created_at DESC);

      CREATE TABLE IF NOT EXISTS cash_refunds (
        id BIGSERIAL PRIMARY KEY,
        order_id BIGINT NOT NULL REFERENCES orders(id),
        amount NUMERIC(12, 2) NOT NULL CHECK (amount > 0),
        reason TEXT NOT NULL,
        recorded_by TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS idx_orders_table
      ON orders(table_number);

      CREATE INDEX IF NOT EXISTS idx_orders_created
      ON orders(created_at);

      CREATE INDEX IF NOT EXISTS idx_order_items_order
      ON order_items(order_id);
    `);

    console.log('✅ Database tables initialized');
  } catch (err) {
    console.error('❌ Database initialization failed:', err.message);
  }
}

async function seedMenu() {
  try {
    for (const [id, item] of Object.entries(MENU)) {
      await pool.query(
        `INSERT INTO menu_items
          (id, name, category, price, by_weight, available)
         VALUES ($1, $2, $3, $4, $5, TRUE)
         ON CONFLICT (id) DO NOTHING`,
        [id, item.name, item.category, item.price, item.byWeight]
      );
    }

    console.log('✅ Menu seeded successfully');
  } catch (err) {
    console.error('❌ Menu seeding failed:', err.message);
  }
}
pool.query('SELECT NOW()')
  .then(() => console.log('✅ PostgreSQL connected successfully'))
  .catch(err => console.error('❌ PostgreSQL connection failed:', err.message));
// CORS and JSON parsing are configured once near the top of this file.

// ========== ENVIRONMENT VARIABLES (set on Render) ==========
const BOT_TOKEN = process.env.BOT_TOKEN;
const CHAT_ID = process.env.CHAT_ID;
const API_KEY = process.env.API_KEY; // optional, not used but kept for compatibility

let bot = null;
if (BOT_TOKEN && CHAT_ID) {
  bot = new TelegramBot(BOT_TOKEN, { polling: false });
  console.log('✅ Telegram bot enabled');
} else {
  console.warn('⚠️ Telegram disabled: missing BOT_TOKEN or CHAT_ID');
}

// ========== MENU DATA ==========
const MENU = {
  sp1: { name: "Combo", price: 2400, byWeight: false, category: "specials" },
  sp2: { name: "Beteseb", price: 1850, byWeight: false, category: "specials" },
  sp3: { name: "Sisay Special", price: 1295, byWeight: false, category: "specials" },
  sp4: { name: "Maheberawi", price: 1575, byWeight: false, category: "specials" },
  sp5: { name: "Emperor's Tibs", price: 1950, byWeight: false, category: "specials" },

  m1: { name: "Shekla Tibs", price: 1400, byWeight: true, category: "mains" },
  m2: { name: "Merek Tibs", price: 1350, byWeight: true, category: "mains" },
  m3: { name: "Dulet", price: 895, byWeight: true, category: "mains" },
  m4: { name: "Kikil", price: 675, byWeight: false, category: "mains" },
  m5: { name: "Gas Light", price: 950, byWeight: true, category: "mains" },

  v1: { name: "Shiro", price: 150, byWeight: false, category: "veg" },
  v2: { name: "Beyeaynet", price: 260, byWeight: false, category: "veg" },
  v3: { name: "Firfir", price: 120, byWeight: false, category: "veg" },
  v4: { name: "Misir", price: 130, byWeight: false, category: "veg" },
  v5: { name: "Pasta", price: 100, byWeight: false, category: "veg" },

  b1: { name: "Soda", price: 50, byWeight: false, category: "bev" },
  b2: { name: "Beer", price: 140, byWeight: false, category: "bev" },
  b3: { name: "Tea", price: 20, byWeight: false, category: "bev" },
  b4: { name: "Coffee", price: 30, byWeight: false, category: "bev" },
  b5: { name: "Macchiato", price: 40, byWeight: false, category: "bev" }
};

// Initialize database, then insert menu items
initializeDatabase().then(() => seedMenu());

// ========== In-memory storage ==========
let sessions = {};        // { table: { sessionToken, active, createdAt } }
let orders = [];
let nextOrderId = 1000;
let rateLimit = {};
const processedOrderTokens = new Map();

function isValidTable(table) {
  const value = Number(table);
  return Number.isInteger(value) && value >= 1 && value <= 20;
}

function checkRateLimit(table) {
  const now = Date.now();
  const last = rateLimit[table] || 0;
  if (now - last < 20000) return false;
  rateLimit[table] = now;
  return true;
}

async function sendTelegram(order) {
  if (!bot) return;
  const msg = `🆕 *New Order #${order.orderNumber}*\n🍽️ Table: ${order.table}\n📋 ${order.items.map(i => `${i.name} x${i.qty}`).join(', ')}\n💰 Total: ${order.total} br\n🕒 Status: ${order.status}`;
  try {
    await bot.sendMessage(CHAT_ID, msg, { parse_mode: 'Markdown' });
  } catch(e) { console.error('Telegram error:', e.message); }
}

// ========== MENU API ==========
app.get('/api/menu', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT id, name, category, price, by_weight, available
      FROM menu_items
      ORDER BY category, id
    `);

    const items = result.rows.map(item => ({
      id: item.id,
      name: item.name,
      category: item.category,
      price: Number(item.price),
      byWeight: item.by_weight,
      available: item.available
    }));

    res.json({ items });
  } catch (error) {
    console.error('Menu fetch error:', error);
    res.status(500).json({ error: 'Could not load menu' });
  }
});

// ========== CUSTOMER ENDPOINTS ==========

app.get('/api/validate-session', async (req, res) => {
  try {
    const table = Number(req.query.table);
    const { session } = req.query;

    if (!isValidTable(table) || !session) {
      return res.json({ valid: false });
    }

    const result = await pool.query(
      `SELECT 1 FROM table_sessions
       WHERE table_number = $1
       AND (customer_code = $2 OR session_token = $2)
       AND active = TRUE`,
      [table, session]
    );

    res.json({ valid: result.rowCount > 0 });
  } catch (error) {
    console.error('Session validation error:', error);
    res.status(500).json({ valid: false });
  }
});


app.post('/api/place-order', async (req, res) => {
  const { table, session, items, orderToken } = req.body;
  const tableNumber = Number(table);

  if (!isValidTable(tableNumber) || !session) {
    return res.status(400).json({ error: 'Invalid table or session' });
  }

  if (!Array.isArray(items) || items.length === 0 || items.length > 20) {
    return res.status(400).json({ error: 'Invalid order items' });
  }

  if (!orderToken || typeof orderToken !== 'string' || orderToken.length > 100) {
    return res.status(400).json({ error: 'Invalid order token' });
  }

  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    // Confirm the table is still active in the database.
    const sessionResult = await client.query(
      `SELECT ts.session_token AS "secureSessionToken", ts.waiter_id AS "waiterId", s.display_name AS "waiterName", s.waiter_code AS "waiterCode"
       FROM table_sessions ts
       LEFT JOIN staff_users s ON s.id = ts.waiter_id AND s.active = TRUE AND s.role = 'waiter'
       WHERE ts.table_number = $1 AND (ts.customer_code = $2 OR ts.session_token = $2) AND ts.active = TRUE
       FOR UPDATE OF ts`,
      [tableNumber, session]
    );

    if (sessionResult.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: 'Table not active' });
    }

    // Read authoritative prices and availability from PostgreSQL.
    const ids = [...new Set(items.map(item => item && item.id).filter(id => typeof id === 'string'))];
    if (ids.length === 0 || ids.length !== new Set(items.map(item => item && item.id)).size) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Invalid menu item' });
    }

    const menuResult = await client.query(
      `SELECT id, name, price, by_weight, available
       FROM menu_items
       WHERE id = ANY($1::text[])`,
      [ids]
    );
    const menuById = new Map(menuResult.rows.map(row => [row.id, row]));

    const verifiedItems = [];
    let total = 0;

    for (const item of items) {
      const menuItem = menuById.get(item.id);

      if (!menuItem || !menuItem.available) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'One or more items are unavailable' });
      }

      if (!Number.isInteger(item.qty) || item.qty < 1 || item.qty > 50) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Invalid item quantity' });
      }

      const basePrice = Number(menuItem.price);
      let kg = null;
      let lineTotal;

      if (menuItem.by_weight) {
        kg = Number(item.kg);
        if (![0.5, 1, 1.5, 2].includes(kg)) {
          await client.query('ROLLBACK');
          return res.status(400).json({ error: 'Invalid weight option' });
        }
        lineTotal = basePrice * kg * item.qty;
      } else {
        if (item.kg !== undefined && item.kg !== null) {
          await client.query('ROLLBACK');
          return res.status(400).json({ error: 'This item is not sold by weight' });
        }
        lineTotal = basePrice * item.qty;
      }

      total += lineTotal;
      verifiedItems.push({
        id: menuItem.id,
        name: menuItem.name,
        qty: item.qty,
        kg,
        price: basePrice,
        lineTotal
      });
    }

    const assignedWaiter = sessionResult.rows[0];
    const orderResult = await client.query(
      `INSERT INTO orders
         (order_number, order_token, table_number, session_token, total, status,
          waiter_id, waiter_name_snapshot, waiter_code_snapshot)
       VALUES ($1, $2, $3, $4, $5, 'pending', $6, $7, $8)
       RETURNING id, created_at, updated_at`,
      [`TMP-${orderToken}`, orderToken, tableNumber, assignedWaiter.secureSessionToken, total,
       assignedWaiter.waiterId || null, assignedWaiter.waiterName || null, assignedWaiter.waiterCode || null]
    );

    const orderId = orderResult.rows[0].id;
    if (!assignedWaiter.waiterId || !assignedWaiter.waiterCode) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'This table has no active assigned waiter. Please ask the manager for assistance.' });
    }
    const orderNumber = `ORD-${String(orderId).padStart(4, '0')}-T${String(tableNumber).padStart(2, '0')}-${assignedWaiter.waiterCode}`;
    await client.query('UPDATE orders SET order_number = $1 WHERE id = $2', [orderNumber, orderId]);

    for (const item of verifiedItems) {
      await client.query(
        `INSERT INTO order_items
           (order_id, menu_item_id, item_name, quantity, kg, unit_price)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [orderId, item.id, item.name, item.qty, item.kg, item.price]
      );
    }

    await client.query('COMMIT');

    const newOrder = {
      id: orderId,
      orderNumber,
      table: tableNumber,
      session,
      items: verifiedItems.map(item => ({
        id: item.id,
        name: item.name,
        qty: item.qty,
        ...(item.kg !== null ? { kg: item.kg } : {}),
        price: item.price * (item.kg !== null ? item.kg : 1)
      })),
      total,
      status: 'pending',
      createdAt: orderResult.rows[0].created_at,
      updatedAt: orderResult.rows[0].updated_at
    };

    // Telegram is optional; a notification failure must not undo a saved order.
    sendTelegram(newOrder).catch(error => console.error('Telegram notification failed:', error.message));

    return res.json({ ok: true, orderNumber });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});

    if (error.code === '23505' && error.constraint === 'orders_order_token_key') {
      return res.status(409).json({ error: 'Duplicate order' });
    }

    console.error('Place order error:', error);
    return res.status(500).json({ error: 'Could not place order' });
  } finally {
    client.release();
  }
});

app.get('/api/orders', async (req, res) => {
  try {
    const table = Number(req.query.table);
    const { session } = req.query;
    if (!isValidTable(table) || !session) return res.status(400).json({ orders: [] });

    const active = await pool.query(
      'SELECT session_token FROM table_sessions WHERE table_number = $1 AND (customer_code = $2 OR session_token = $2) AND active = TRUE',
      [table, session]
    );
    if (!active.rowCount) return res.status(403).json({ orders: [] });
    const secureSessionToken = active.rows[0].session_token;

    const result = await pool.query(
      `SELECT o.id, o.order_number AS "orderNumber", o.table_number AS "table",
              o.session_token AS session, o.total, o.status,
              o.created_at AS "createdAt", o.updated_at AS "updatedAt",
              COALESCE(
                json_agg(json_build_object(
                  'id', oi.menu_item_id,
                  'name', oi.item_name,
                  'qty', oi.quantity,
                  'kg', oi.kg,
                  'price', CASE WHEN oi.kg IS NOT NULL THEN oi.unit_price * oi.kg ELSE oi.unit_price END
                )) FILTER (WHERE oi.id IS NOT NULL),
                '[]'::json
              ) AS items
       FROM orders o
       LEFT JOIN order_items oi ON oi.order_id = o.id
       WHERE o.table_number = $1 AND o.session_token = $2
       GROUP BY o.id
       ORDER BY o.created_at DESC
       LIMIT 50`,
      [table, secureSessionToken]
    );
    res.json({ orders: result.rows });
  } catch (error) {
    console.error('Customer orders error:', error);
    res.status(500).json({ error: 'Could not load orders' });
  }
});

app.post('/api/cancel-order/:orderId', async (req, res) => {
  try {
    const { table, session } = req.body;
    const tableNumber = Number(table);
    const orderId = req.params.orderId;

    if (!isValidTable(tableNumber) || !session || !/^\d+$/.test(String(orderId))) {
      return res.status(400).json({ error: 'Invalid cancellation request' });
    }

    const sessionResult = await pool.query('SELECT session_token FROM table_sessions WHERE table_number = $1 AND (customer_code = $2 OR session_token = $2) AND active = TRUE', [tableNumber, session]);
    if (!sessionResult.rowCount) return res.status(403).json({ error: 'Table session is not active.' });

    const result = await pool.query(
      `UPDATE orders
       SET status = 'cancelled', updated_at = NOW()
       WHERE id = $1 AND table_number = $2 AND session_token = $3
         AND status = 'pending'
         AND created_at >= NOW() - INTERVAL '30 seconds'
       RETURNING id`,
      [orderId, tableNumber, sessionResult.rows[0].session_token]
    );

    if (!result.rowCount) return res.status(400).json({ error: 'Order cannot be cancelled' });
    await recordActivity({ actorName: 'Customer', actorRole: 'customer', action: 'order_cancelled_by_customer', details: { orderId: Number(orderId), table: tableNumber } });
    res.json({ ok: true });
  } catch (error) {
    console.error('Cancel order error:', error);
    res.status(500).json({ error: 'Could not cancel order' });
  }
});

// ========== INDIVIDUAL STAFF AUTHENTICATION ==========
const STAFF_SESSION_SECRET = process.env.STAFF_SESSION_SECRET;
const STAFF_ROLES = ['waiter', 'kitchen_staff', 'supervisor', 'staff'];
const STAFF_PERMISSION_KEYS = [
  'view_tables', 'manage_tables', 'view_orders', 'update_orders',
  'view_menu', 'toggle_menu_availability', 'view_basic_analytics',
  'view_own_performance', 'view_team_performance'
];
const ROLE_DEFAULT_PERMISSIONS = {
  waiter: ['view_tables', 'view_orders', 'update_orders', 'view_menu', 'view_own_performance'],
  kitchen_staff: ['view_orders', 'update_orders', 'view_own_performance'],
  supervisor: [...STAFF_PERMISSION_KEYS],
  staff: ['view_orders', 'update_orders', 'view_own_performance']
};
function normalizePermissions(role, permissions) {
  const source = Array.isArray(permissions) ? permissions : (ROLE_DEFAULT_PERMISSIONS[role] || []);
  const normalized = [...new Set(source.filter(permission => STAFF_PERMISSION_KEYS.includes(permission)))];
  if (normalized.includes('manage_tables') && !normalized.includes('view_tables')) normalized.push('view_tables');
  if (normalized.includes('toggle_menu_availability') && !normalized.includes('view_menu')) normalized.push('view_menu');
  if (normalized.includes('update_orders') && !normalized.includes('view_orders')) normalized.push('view_orders');
  return normalized;
}
async function getEffectiveStaffPermissions(user) {
  const base = normalizePermissions(user.role, user.permissions);
  const result = await pool.query('SELECT permission FROM temporary_staff_permissions WHERE staff_id = $1 AND expires_at > NOW()', [user.id]);
  return normalizePermissions(user.role, [...base, ...result.rows.map(row => row.permission)]);
}
async function recordActivity({ staffUser = null, actorName, actorRole, action, details = {} }) {
  try {
    await pool.query(
      'INSERT INTO activity_logs (actor_staff_id, actor_name, actor_role, action, details) VALUES ($1, $2, $3, $4, $5::jsonb)',
      [staffUser ? staffUser.id : null, actorName || (staffUser && staffUser.display_name) || 'Manager',
       actorRole || (staffUser && staffUser.role) || 'manager', action, JSON.stringify(details)]
    );
  } catch (error) {
    console.error('Activity log write failed:', error.message);
  }
}

async function hashStaffPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = await scrypt(password, salt, 64);
  return salt + ':' + derived.toString('hex');
}
async function verifyStaffPassword(password, stored) {
  const [salt, hash] = String(stored || '').split(':');
  if (!salt || !hash) return false;
  const derived = await scrypt(password, salt, 64);
  const expected = Buffer.from(hash, 'hex');
  return expected.length === derived.length && crypto.timingSafeEqual(expected, derived);
}
function createStaffToken(user) {
  const payload = Buffer.from(JSON.stringify({
    id: user.id, username: user.username, ver: Number(user.token_version || 0),
    exp: Math.floor(Date.now() / 1000) + 12 * 60 * 60
  })).toString('base64url');
  const signature = crypto.createHmac('sha256', STAFF_SESSION_SECRET).update(payload).digest('base64url');
  return payload + '.' + signature;
}
function verifyStaffToken(token) {
  if (!STAFF_SESSION_SECRET || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const expected = crypto.createHmac('sha256', STAFF_SESSION_SECRET).update(parts[0]).digest();
  let supplied;
  try { supplied = Buffer.from(parts[1], 'base64url'); } catch { return null; }
  if (expected.length !== supplied.length || !crypto.timingSafeEqual(expected, supplied)) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    if (!payload.id || !payload.exp || payload.exp <= Math.floor(Date.now() / 1000)) return null;
    return payload;
  } catch { return null; }
}
app.post('/api/staff/login', async (req, res) => {
  try {
    if (!STAFF_SESSION_SECRET) return res.status(503).json({ error: 'Staff login is not configured on this server.' });
    if (isLoginBlocked(req, 'staff')) return res.status(429).json({ error: 'Too many sign-in attempts. Please wait 15 minutes before trying again.' });
    const username = typeof req.body.username === 'string' ? req.body.username.trim().toLowerCase() : '';
    const password = typeof req.body.password === 'string' ? req.body.password : '';
    if (!username || !password || username.length > 50) return res.status(400).json({ error: 'Enter your username and password.' });
    const result = await pool.query(
      'SELECT id, username, display_name, password_hash, role, permissions, active, must_change_password, token_version FROM staff_users WHERE username = $1',
      [username]
    );
    const user = result.rows[0];
    if (!user || !user.active || !(await verifyStaffPassword(password, user.password_hash))) {
      recordFailedLogin(req, 'staff');
      return res.status(401).json({ error: 'Incorrect username or password.' });
    }
    clearFailedLogins(req, 'staff');
    await recordActivity({ staffUser: user, action: 'staff_login' });
    res.json({
      ok: true, token: createStaffToken(user),
      user: { id: user.id, username: user.username, displayName: user.display_name, role: user.role, permissions: await getEffectiveStaffPermissions(user), mustChangePassword: user.must_change_password }
    });
  } catch (error) {
    console.error('Staff login error:', error);
    res.status(500).json({ error: 'Could not sign in.' });
  }
});
app.post('/api/staff/change-password', async (req, res) => {
  try {
    const token = verifyStaffToken((req.headers.authorization || '').replace(/^Bearer\s+/i, ''));
    if (!token) return res.status(401).json({ error: 'Your session expired. Please sign in again.' });
    const password = typeof req.body.password === 'string' ? req.body.password : '';
    if (password.length < 10 || password.length > 200) return res.status(400).json({ error: 'Use a password with at least 10 characters.' });
    const passwordHash = await hashStaffPassword(password);
    const result = await pool.query(
      'UPDATE staff_users SET password_hash = $1, must_change_password = FALSE, token_version = token_version + 1, updated_at = NOW() WHERE id = $2 AND active = TRUE RETURNING token_version',
      [passwordHash, token.id]
    );
    if (!result.rowCount) return res.status(401).json({ error: 'Staff account is inactive.' });
    await recordActivity({ actorName: token.username, actorRole: 'staff', action: 'staff_password_changed', details: { staffId: token.id } });
    res.json({ ok: true, token: createStaffToken({ id: token.id, username: token.username, token_version: result.rows[0].token_version }) });
  } catch (error) {
    console.error('Staff password change error:', error);
    res.status(500).json({ error: 'Could not change password.' });
  }
});
const requireStaffPermission = permission => (req, res, next) => {
  if (!req.staffUser || !req.staffUser.permissions.includes(permission)) return res.status(403).json({ error: 'Your account does not have permission for this action. Ask the manager if you need access.' });
  next();
};
const adminAuth = async (req, res, next) => {
  try {
    const token = verifyStaffToken((req.headers.authorization || '').replace(/^Bearer\s+/i, ''));
    if (!token) return res.status(401).json({ error: 'Please sign in again.' });
    const result = await pool.query(
      'SELECT id, username, display_name, role, permissions, active, must_change_password, token_version FROM staff_users WHERE id = $1',
      [token.id]
    );
    const user = result.rows[0];
    if (!user || !user.active) return res.status(401).json({ error: 'This staff account is inactive.' });
    if (Number(user.token_version) !== Number(token.ver || 0)) return res.status(401).json({ error: 'Your session has been revoked. Please sign in again.' });
    if (user.must_change_password) return res.status(403).json({ error: 'Change your temporary password before continuing.', mustChangePassword: true });
    if (!STAFF_ROLES.includes(user.role)) return res.status(403).json({ error: 'This account does not have staff access.' });
    user.permissions = await getEffectiveStaffPermissions(user);
    req.staffUser = user;
    next();
  } catch (error) {
    console.error('Staff authorization error:', error);
    res.status(500).json({ error: 'Could not verify staff access.' });
  }
};

// Staff can never add dishes or edit existing names/prices. Menu availability is permission-controlled.
app.get('/api/admin/menu', adminAuth, requireStaffPermission('view_menu'), async (req, res) => {
  try {
    const result = await pool.query(
      'SELECT id, name, category, price, by_weight, available FROM menu_items ORDER BY category, id'
    );
    res.json({ items: result.rows.map(item => ({
      id: item.id,
      name: item.name,
      category: item.category,
      price: Number(item.price),
      byWeight: item.by_weight,
      available: item.available
    })) });
  } catch (error) {
    console.error('Staff menu fetch error:', error);
    res.status(500).json({ error: 'Could not load menu' });
  }
});

// Staff accounts cannot create or edit menu items.
app.patch('/api/admin/menu/:id/availability', adminAuth, requireStaffPermission('toggle_menu_availability'), async (req, res) => {
  try {
    const { available } = req.body;
    if (typeof available !== 'boolean') {
      return res.status(400).json({ error: 'Invalid availability value' });
    }
    const result = await pool.query(
      'UPDATE menu_items SET available = $1 WHERE id = $2 RETURNING id',
      [available, req.params.id]
    );
    if (!result.rowCount) return res.status(404).json({ error: 'Menu item not found' });
    await recordActivity({ staffUser: req.staffUser, action: 'menu_availability_changed', details: { menuItemId: req.params.id, available } });
    res.json({ ok: true });
  } catch (error) {
    console.error('Change menu availability error:', error);
    res.status(500).json({ error: 'Could not change menu availability' });
  }
});



app.post('/api/admin/activate-table', adminAuth, requireStaffPermission('manage_tables'), async (req, res) => {
  try {
    const table = Number(req.body.table);

    if (!isValidTable(table)) {
      return res.status(400).json({ error: 'Invalid table' });
    }

    const sessionToken = crypto.randomBytes(32).toString('hex').toUpperCase();
    const customerCode = crypto.randomBytes(4).toString('hex').slice(0, 6).toUpperCase();

    await pool.query(
      `INSERT INTO table_sessions (table_number, session_token, customer_code, active, updated_at)
       VALUES ($1, $2, $3, TRUE, NOW())
       ON CONFLICT (table_number)
       DO UPDATE SET
         session_token = EXCLUDED.session_token,
         customer_code = EXCLUDED.customer_code,
         active = TRUE,
         updated_at = NOW()`,
      [table, sessionToken, customerCode]
    );

    await recordActivity({ staffUser: req.staffUser, action: 'table_activated', details: { table } });
    res.json({
      ok: true,
      session: customerCode,
      qrUrl: `/customer.html?table=${table}&session=${customerCode}`
    });
  } catch (error) {
    console.error('Activate table error:', error);
    res.status(500).json({ error: 'Could not activate table' });
  }
});

app.post('/api/admin/deactivate-table', adminAuth, requireStaffPermission('manage_tables'), async (req, res) => {
  try {
    const table = Number(req.body.table);

    if (!isValidTable(table)) {
      return res.status(400).json({ error: 'Invalid table' });
    }

    await pool.query(
      `UPDATE table_sessions
       SET active = FALSE, updated_at = NOW()
       WHERE table_number = $1`,
      [table]
    );

    await recordActivity({ staffUser: req.staffUser, action: 'table_deactivated', details: { table } });
    res.json({ ok: true });
  } catch (error) {
    console.error('Deactivate table error:', error);
    res.status(500).json({ error: 'Could not deactivate table' });
  }
});

app.get('/api/admin/tables', adminAuth, requireStaffPermission('view_tables'), async (req, res) => {
  try {
    const result = await pool.query(
      'SELECT table_number, customer_code, active FROM table_sessions'
    );

    const tableStatus = {};

    for (let i = 1; i <= 20; i++) {
      tableStatus[i] = { active: false };
    }

    for (const row of result.rows) {
      tableStatus[row.table_number] = row.active
        ? { active: true, session: row.customer_code }
        : { active: false };
    }

    res.json({ tables: tableStatus });
  } catch (error) {
    console.error('Get tables error:', error);
    res.status(500).json({ error: 'Could not load tables' });
  }
});

app.get('/api/admin/orders', adminAuth, requireStaffPermission('view_orders'), async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT o.id, o.order_number AS "orderNumber", o.table_number AS "table",
              o.total, o.status, o.created_at AS "createdAt",
              COALESCE(
                json_agg(json_build_object(
                  'id', oi.menu_item_id,
                  'name', oi.item_name,
                  'qty', oi.quantity,
                  'kg', oi.kg,
                  'price', CASE WHEN oi.kg IS NOT NULL THEN oi.unit_price * oi.kg ELSE oi.unit_price END
                )) FILTER (WHERE oi.id IS NOT NULL),
                '[]'::json
              ) AS items
       FROM orders o
       LEFT JOIN order_items oi ON oi.order_id = o.id
       WHERE o.status NOT IN ('cancelled', 'served', 'rejected')
       GROUP BY o.id
       ORDER BY o.created_at ASC
       LIMIT 100`
    );
    res.json({ orders: result.rows });
  } catch (error) {
    console.error('Admin orders error:', error);
    res.status(500).json({ error: 'Could not load orders' });
  }
});

app.post('/api/admin/update-status', adminAuth, requireStaffPermission('update_orders'), async (req, res) => {
  try {
    const { orderId, status } = req.body;
    const allowedStatuses = ['approved', 'preparing', 'ready', 'served', 'rejected'];
    if (!/^\d+$/.test(String(orderId)) || !allowedStatuses.includes(status)) {
      return res.status(400).json({ error: 'Invalid order status update' });
    }

    const result = await pool.query(
      'UPDATE orders SET status = $1, updated_at = NOW(), handled_by_staff_id = $3, handled_by_staff_name = $4 WHERE id = $2 RETURNING id',
      [status, orderId, req.staffUser.id, req.staffUser.display_name]
    );
    if (!result.rowCount) return res.status(404).json({ error: 'Order not found' });
    await recordActivity({ staffUser: req.staffUser, action: 'order_status_changed', details: { orderId: Number(orderId), status } });
    res.json({ ok: true });
  } catch (error) {
    console.error('Update order status error:', error);
    res.status(500).json({ error: 'Could not update order status' });
  }
});

app.get('/api/admin/analytics', adminAuth, requireStaffPermission('view_basic_analytics'), async (req, res) => {
  try {
    const summary = await pool.query(
      `SELECT COUNT(*)::int AS "todayOrders",
              COALESCE(SUM(total), 0)::numeric AS revenue
       FROM orders
       WHERE created_at::date = CURRENT_DATE
         AND status <> 'cancelled'`
    );
    const popular = await pool.query(
      `SELECT oi.item_name AS name, SUM(oi.quantity)::int AS quantity
       FROM order_items oi
       JOIN orders o ON o.id = oi.order_id
       WHERE o.created_at::date = CURRENT_DATE
         AND o.status <> 'cancelled'
       GROUP BY oi.item_name
       ORDER BY quantity DESC
       LIMIT 3`
    );
    res.json({
      todayOrders: summary.rows[0].todayOrders,
      revenue: Number(summary.rows[0].revenue),
      topItems: popular.rows.map(row => row.name)
    });
  } catch (error) {
    console.error('Analytics error:', error);
    res.status(500).json({ error: 'Could not load analytics' });
  }
});

// ========== MANAGER ENDPOINTS ==========
// Configure MANAGER_PASSWORD privately in the Test Render environment.
const MANAGER_PASSWORD = process.env.MANAGER_PASSWORD;
function safeSecretEquals(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false;
  const providedBuffer = Buffer.from(provided), expectedBuffer = Buffer.from(expected);
  return providedBuffer.length === expectedBuffer.length && crypto.timingSafeEqual(providedBuffer, expectedBuffer);
}
app.post('/api/manager/login', (req, res) => {
  if (!MANAGER_PASSWORD) return res.status(503).json({ error: 'Manager login is not configured on this server.' });
  if (isLoginBlocked(req, 'manager')) return res.status(429).json({ error: 'Too many sign-in attempts. Please wait 15 minutes before trying again.' });
  if (!safeSecretEquals(req.body.password, MANAGER_PASSWORD)) {
    recordFailedLogin(req, 'manager');
    return res.status(401).json({ error: 'Incorrect manager password.' });
  }
  clearFailedLogins(req, 'manager');
  res.json({ ok: true, token: createManagerSession(), expiresInSeconds: MANAGER_SESSION_TTL_MS / 1000 });
});
app.post('/api/manager/logout', managerAuth, (req, res) => {
  managerSessions.delete(req.managerSessionKey);
  res.json({ ok: true });
});

app.post('/api/manager/menu', managerAuth, async (req, res) => {
  try {
    const { name, category, price, byWeight } = req.body;
    const allowedCategories = ['breakfast', 'specials', 'mains', 'veg', 'bev'];
    const cleanName = typeof name === 'string' ? name.trim() : '';
    const numericPrice = Number(price);
    if (!cleanName || cleanName.length > 100 || !allowedCategories.includes(category) ||
        !Number.isFinite(numericPrice) || numericPrice <= 0 || numericPrice > 100000000 ||
        typeof byWeight !== 'boolean') {
      return res.status(400).json({ error: 'Enter a valid dish name, category, price and price type.' });
    }
    const id = 'item_' + crypto.randomBytes(6).toString('hex');
    await pool.query(
      'INSERT INTO menu_items (id, name, category, price, by_weight, available) VALUES ($1, $2, $3, $4, $5, TRUE)',
      [id, cleanName, category, numericPrice, byWeight]
    );
    await recordActivity({ action: 'menu_item_added', details: { menuItemId: id, name: cleanName, price: numericPrice } });
    res.json({ ok: true, id });
  } catch (error) {
    console.error('Manager add menu item error:', error);
    res.status(500).json({ error: 'Could not add the menu item.' });
  }
});
app.patch('/api/manager/menu/:id/availability', managerAuth, async (req, res) => {
  try {
    if (typeof req.body.available !== 'boolean') return res.status(400).json({ error: 'Invalid availability value.' });
    const result = await pool.query(
      'UPDATE menu_items SET available = $1 WHERE id = $2 RETURNING id',
      [req.body.available, req.params.id]
    );
    if (!result.rowCount) return res.status(404).json({ error: 'Menu item not found.' });
    await recordActivity({ action: 'menu_availability_changed', details: { menuItemId: req.params.id, available: req.body.available } });
    res.json({ ok: true });
  } catch (error) {
    console.error('Manager menu availability error:', error);
    res.status(500).json({ error: 'Could not change menu availability.' });
  }
});

app.get('/api/manager/tables', managerAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT ts.table_number, ts.customer_code, ts.active, ts.waiter_id AS "waiterId",
              s.display_name AS "waiterName", s.waiter_code AS "waiterCode"
       FROM table_sessions ts LEFT JOIN staff_users s ON s.id = ts.waiter_id`
    );
    const tables = {};
    for (let i = 1; i <= 20; i++) tables[i] = { active: false, waiterId: null, waiterName: null, waiterCode: null };
    for (const row of result.rows) tables[row.table_number] = {
      active: row.active, session: row.active ? row.customer_code : null,
      waiterId: row.waiterId, waiterName: row.waiterName, waiterCode: row.waiterCode
    };
    const waitersResult = await pool.query("SELECT id, display_name AS name, waiter_code AS code FROM staff_users WHERE role = 'waiter' AND active = TRUE AND waiter_code IS NOT NULL ORDER BY display_name");
    res.json({ tables, waiters: waitersResult.rows });
  } catch (error) {
    console.error('Manager tables error:', error);
    res.status(500).json({ error: 'Could not load tables.' });
  }
});
app.post('/api/manager/tables/:table/activate', managerAuth, async (req, res) => {
  try {
    const table = Number(req.params.table);
    if (!isValidTable(table)) return res.status(400).json({ error: 'Invalid table.' });
    const sessionToken = crypto.randomBytes(32).toString('hex').toUpperCase();
    const customerCode = crypto.randomBytes(4).toString('hex').slice(0, 6).toUpperCase();
    await pool.query(`INSERT INTO table_sessions (table_number, session_token, customer_code, active, updated_at) VALUES ($1, $2, $3, TRUE, NOW()) ON CONFLICT (table_number) DO UPDATE SET session_token = EXCLUDED.session_token, customer_code = EXCLUDED.customer_code, active = TRUE, updated_at = NOW()`, [table, sessionToken, customerCode]);
    await recordActivity({ action: 'table_activated', details: { table } });
    res.json({ ok: true, session: customerCode, qrUrl: `/customer.html?table=${table}&session=${customerCode}` });
  } catch (error) {
    console.error('Manager activate table error:', error);
    res.status(500).json({ error: 'Could not activate table.' });
  }
});
app.patch('/api/manager/tables/:table/assignment', managerAuth, async (req, res) => {
  try {
    const table = Number(req.params.table), waiterId = Number(req.body.waiterId);
    if (!isValidTable(table) || !Number.isSafeInteger(waiterId) || waiterId < 1) return res.status(400).json({ error: 'Choose a valid table and waiter.' });
    const waiter = await pool.query("SELECT id, display_name, waiter_code FROM staff_users WHERE id = $1 AND role = 'waiter' AND active = TRUE", [waiterId]);
    if (!waiter.rowCount || !waiter.rows[0].waiter_code) return res.status(400).json({ error: 'Choose an active waiter with an assigned code.' });
    const assigned = await pool.query('UPDATE table_sessions SET waiter_id = $1, updated_at = NOW() WHERE table_number = $2 RETURNING table_number', [waiterId, table]);
    if (!assigned.rowCount) return res.status(404).json({ error: 'Activate this table before assigning a waiter.' });
    await recordActivity({ action: 'table_waiter_assigned', details: { table, waiterId, waiterName: waiter.rows[0].display_name, waiterCode: waiter.rows[0].waiter_code } });
    res.json({ ok: true });
  } catch (error) {
    console.error('Table waiter assignment error:', error);
    res.status(500).json({ error: 'Could not assign waiter to table.' });
  }
});
app.post('/api/manager/tables/:table/deactivate', managerAuth, async (req, res) => {
  try {
    const table = Number(req.params.table);
    if (!isValidTable(table)) return res.status(400).json({ error: 'Invalid table.' });
    await pool.query('UPDATE table_sessions SET active = FALSE, updated_at = NOW() WHERE table_number = $1', [table]);
    await recordActivity({ action: 'table_deactivated', details: { table } });
    res.json({ ok: true });
  } catch (error) {
    console.error('Manager deactivate table error:', error);
    res.status(500).json({ error: 'Could not deactivate table.' });
  }
});
app.get('/api/manager/operations-orders', managerAuth, async (req, res) => {
  try {
    const result = await pool.query(`SELECT o.id, o.order_number AS "orderNumber", o.table_number AS "table", o.total, o.status, o.created_at AS "createdAt",
      o.waiter_name_snapshot AS "waiterName", o.waiter_code_snapshot AS "waiterCode",
      COALESCE(json_agg(json_build_object('id', oi.menu_item_id, 'name', oi.item_name, 'qty', oi.quantity, 'kg', oi.kg, 'price', CASE WHEN oi.kg IS NOT NULL THEN oi.unit_price * oi.kg ELSE oi.unit_price END)) FILTER (WHERE oi.id IS NOT NULL), '[]'::json) AS items
      FROM orders o LEFT JOIN order_items oi ON oi.order_id = o.id
      WHERE o.status NOT IN ('cancelled', 'served', 'rejected') GROUP BY o.id ORDER BY o.created_at ASC LIMIT 100`);
    res.json({ orders: result.rows });
  } catch (error) {
    console.error('Manager operations orders error:', error);
    res.status(500).json({ error: 'Could not load active orders.' });
  }
});
app.post('/api/manager/operations-orders/:id/status', managerAuth, async (req, res) => {
  try {
    const status = req.body.status;
    const allowed = ['approved', 'preparing', 'ready', 'served', 'rejected'];
    if (!/^\d+$/.test(String(req.params.id)) || !allowed.includes(status)) return res.status(400).json({ error: 'Invalid order status update.' });
    const result = await pool.query('UPDATE orders SET status = $1, updated_at = NOW() WHERE id = $2 RETURNING id', [status, req.params.id]);
    if (!result.rowCount) return res.status(404).json({ error: 'Order not found.' });
    await recordActivity({ action: 'order_status_changed', details: { orderId: Number(req.params.id), status } });
    res.json({ ok: true });
  } catch (error) {
    console.error('Manager order status error:', error);
    res.status(500).json({ error: 'Could not update order status.' });
  }
});
app.get('/api/manager/menu', managerAuth, async (req, res) => {
  try {
    const result = await pool.query('SELECT id, name, category, price, by_weight, available FROM menu_items ORDER BY category, name');
    res.json({ items: result.rows.map(item => ({ id:item.id, name:item.name, category:item.category, price:Number(item.price), byWeight:item.by_weight, available:item.available })) });
  } catch (error) {
    console.error('Manager menu fetch error:', error);
    res.status(500).json({ error: 'Could not load menu items.' });
  }
});
app.patch('/api/manager/menu/:id', managerAuth, async (req, res) => {
  try {
    const cleanName = typeof req.body.name === 'string' ? req.body.name.trim() : '';
    const price = Number(req.body.price);
    const category = req.body.category;
    const byWeight = req.body.byWeight;
    const allowedCategories = ['breakfast', 'specials', 'mains', 'veg', 'bev'];
    if (!cleanName || cleanName.length > 100 || !Number.isFinite(price) || price <= 0 || price > 100000000 || !allowedCategories.includes(category) || typeof byWeight !== 'boolean') return res.status(400).json({ error: 'Enter a valid menu name, price, category and price type.' });
    const result = await pool.query('UPDATE menu_items SET name = $1, price = $2, category = $3, by_weight = $4 WHERE id = $5 RETURNING id', [cleanName, price, category, byWeight, req.params.id]);
    if (!result.rowCount) return res.status(404).json({ error: 'Menu item not found.' });
    await recordActivity({ action: 'menu_item_edited', details: { menuItemId: req.params.id, name: cleanName, price, category, byWeight } });
    res.json({ ok: true });
  } catch (error) {
    console.error('Manager menu update error:', error);
    res.status(500).json({ error: 'Could not update menu item.' });
  }
});

app.get('/api/manager/orders', managerAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id, order_number AS "orderNumber", table_number AS "table", total, status, created_at AS "createdAt"
       FROM orders ORDER BY created_at DESC LIMIT 100`
    );
    res.json({ orders: result.rows });
  } catch (error) {
    console.error('Manager order list error:', error);
    res.status(500).json({ error: 'Could not load recent orders.' });
  }
});
app.get('/api/staff/performance', adminAuth, async (req, res) => {
  try {
    const requestedDays = Number.parseInt(req.query.days || '10', 10);
    const maxDays = req.staffUser.role === 'supervisor' ? 35 : 10;
    const days = Number.isInteger(requestedDays) ? Math.max(1, Math.min(maxDays, requestedDays)) : maxDays;
    const ownDays = Math.min(10, days);
    const canViewOwn = req.staffUser.permissions.includes('view_own_performance');
    const canViewTeam = req.staffUser.role === 'supervisor' && req.staffUser.permissions.includes('view_team_performance');
    if (!canViewOwn && !canViewTeam) return res.status(403).json({ error: 'Performance statistics are not enabled for your account.' });
    const own = await pool.query(
      "WITH handled AS (SELECT DISTINCT (details->>'orderId')::bigint AS order_id FROM activity_logs WHERE actor_staff_id = $1 AND action = 'order_status_changed' AND created_at >= NOW() - ($2::int * INTERVAL '1 day') AND details->>'orderId' IS NOT NULL) SELECT COUNT(*)::int AS handled_orders, COUNT(*) FILTER (WHERE o.status = 'served')::int AS completed, COUNT(*) FILTER (WHERE o.status = 'cancelled')::int AS cancelled, COUNT(*) FILTER (WHERE o.status = 'rejected')::int AS rejected, COALESCE(SUM(o.total) FILTER (WHERE o.status NOT IN ('cancelled','rejected')),0)::numeric AS sales, COALESCE(AVG(EXTRACT(EPOCH FROM (o.updated_at - o.created_at))) FILTER (WHERE o.status = 'served'),0)::numeric AS avg_completion_seconds FROM handled h JOIN orders o ON o.id = h.order_id",
      [req.staffUser.id, ownDays]
    );
    let team = [];
    if (canViewTeam) {
      const result = await pool.query(
        "WITH handled AS (SELECT DISTINCT actor_staff_id, (details->>'orderId')::bigint AS order_id FROM activity_logs WHERE actor_staff_id IS NOT NULL AND action = 'order_status_changed' AND created_at >= NOW() - ($1::int * INTERVAL '1 day') AND details->>'orderId' IS NOT NULL) SELECT s.display_name AS name, COUNT(*)::int AS handled_orders, COUNT(*) FILTER (WHERE o.status = 'served')::int AS completed, COUNT(*) FILTER (WHERE o.status IN ('cancelled','rejected'))::int AS cancelled, COALESCE(SUM(o.total) FILTER (WHERE o.status NOT IN ('cancelled','rejected')),0)::numeric AS sales FROM handled h JOIN orders o ON o.id = h.order_id JOIN staff_users s ON s.id = h.actor_staff_id GROUP BY h.actor_staff_id, s.display_name ORDER BY handled_orders DESC",
        [days]
      );
      team = result.rows.map(row => ({ name: row.name, handledOrders: row.handled_orders, completed: row.completed, cancelled: row.cancelled, sales: Number(row.sales) }));
    }
    const row = own.rows[0];
    res.json({
      days, maxDays, role: req.staffUser.role,
      own: { handledOrders: row.handled_orders, completed: row.completed, cancelled: row.cancelled, rejected: row.rejected, sales: Number(row.sales), avgCompletionSeconds: Math.round(Number(row.avg_completion_seconds)) },
      team
    });
  } catch (error) {
    console.error('Staff performance error:', error);
    res.status(500).json({ error: 'Could not load performance statistics.' });
  }
});

app.get('/api/manager/analytics', managerAuth, async (req, res) => {
  try {
    const validDate = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value + 'T00:00:00Z'));
    const today = new Date().toISOString().slice(0,10);
    const from = validDate(req.query.from) ? req.query.from : new Date(Date.now() - 29 * 86400000).toISOString().slice(0,10);
    const to = validDate(req.query.to) ? req.query.to : today;
    if (from > to || to > today) return res.status(400).json({ error: 'Choose a valid date range ending today or earlier.' });
    const fromTs = from + 'T00:00:00Z';
    const toTs = new Date(Date.parse(to + 'T00:00:00Z') + 86400000).toISOString();
    const params = [fromTs, toTs];
    const summary = await pool.query(
      'SELECT COUNT(*) FILTER (WHERE status <> \'cancelled\')::int AS "todayOrders", COALESCE(SUM(total) FILTER (WHERE status NOT IN (\'cancelled\', \'rejected\')), 0)::numeric AS revenue, COUNT(*) FILTER (WHERE status = \'cancelled\')::int AS cancellations, COUNT(*) FILTER (WHERE status = \'served\')::int AS fulfilled, COALESCE(AVG(EXTRACT(EPOCH FROM (updated_at - created_at))) FILTER (WHERE status = \'served\'), 0)::numeric AS "avgFulfillmentSeconds" FROM orders WHERE created_at >= $1::timestamptz AND created_at < $2::timestamptz',
      params
    );
    const top = await pool.query(
      'SELECT oi.item_name AS name, SUM(oi.quantity)::int AS quantity FROM order_items oi JOIN orders o ON o.id = oi.order_id WHERE o.created_at >= $1::timestamptz AND o.created_at < $2::timestamptz AND o.status NOT IN (\'cancelled\', \'rejected\') GROUP BY oi.item_name ORDER BY quantity DESC LIMIT 5', params
    );
    const peak = await pool.query(
      'SELECT EXTRACT(HOUR FROM created_at)::int AS hour, COUNT(*)::int AS orders FROM orders WHERE created_at >= $1::timestamptz AND created_at < $2::timestamptz GROUP BY EXTRACT(HOUR FROM created_at) ORDER BY orders DESC LIMIT 3', params
    );
    const byStaff = await pool.query(
      "WITH handled AS (SELECT DISTINCT actor_staff_id, (details->>'orderId')::bigint AS order_id FROM activity_logs WHERE actor_staff_id IS NOT NULL AND action = 'order_status_changed' AND created_at >= $1::timestamptz AND created_at < $2::timestamptz AND details->>'orderId' IS NOT NULL) SELECT s.display_name AS name, COUNT(*)::int AS orders, COALESCE(SUM(o.total) FILTER (WHERE o.status NOT IN ('cancelled','rejected')),0)::numeric AS sales FROM handled h JOIN orders o ON o.id = h.order_id JOIN staff_users s ON s.id = h.actor_staff_id GROUP BY h.actor_staff_id, s.display_name ORDER BY orders DESC LIMIT 100", params
    );
    res.json({ from, to, ...summary.rows[0], revenue: Number(summary.rows[0].revenue),
      avgFulfillmentSeconds: Math.round(Number(summary.rows[0].avgFulfillmentSeconds)),
      topItems: top.rows, peakHours: peak.rows,
      staffPerformance: byStaff.rows.map(row => ({...row, sales:Number(row.sales)})) });
  } catch (error) {
    console.error('Manager analytics error:', error);
    res.status(500).json({ error: 'Could not load manager reports.' });
  }
});
app.get('/api/manager/activity', managerAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id, actor_name AS "actorName", actor_role AS "actorRole",
              action, details, created_at AS "createdAt"
       FROM activity_logs ORDER BY created_at DESC LIMIT 200`
    );
    res.json({ activities: result.rows });
  } catch (error) {
    console.error('Manager activity log error:', error);
    res.status(500).json({ error: 'Could not load activity history.' });
  }
});
// Manager records cash refunds only. This system does not process electronic payments.
app.get('/api/manager/refunds', managerAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT r.id, o.order_number AS "orderNumber", o.table_number AS "table",
              r.amount, r.reason, r.recorded_by AS "recordedBy", r.created_at AS "createdAt"
       FROM cash_refunds r JOIN orders o ON o.id = r.order_id
       ORDER BY r.created_at DESC LIMIT 100`
    );
    res.json({ refunds: result.rows });
  } catch (error) {
    console.error('Cash refund list error:', error);
    res.status(500).json({ error: 'Could not load cash refund records.' });
  }
});
app.post('/api/manager/refunds', managerAuth, async (req, res) => {
  try {
    const orderId = Number(req.body.orderId);
    const amount = Number(req.body.amount);
    const reason = typeof req.body.reason === 'string' ? req.body.reason.trim() : '';
    const recordedBy = 'Manager';
    if (!Number.isSafeInteger(orderId) || orderId < 1 || !Number.isFinite(amount) || amount <= 0 || amount > 100000000 || !reason || reason.length > 300) {
      return res.status(400).json({ error: 'Enter a valid order ID, refund amount and reason.' });
    }
    const order = await pool.query('SELECT id, total FROM orders WHERE id = $1', [orderId]);
    if (!order.rowCount) return res.status(404).json({ error: 'Order not found.' });
    const already = await pool.query('SELECT COALESCE(SUM(amount), 0)::numeric AS total FROM cash_refunds WHERE order_id = $1', [orderId]);
    if (Number(already.rows[0].total) + amount > Number(order.rows[0].total)) {
      return res.status(400).json({ error: 'Total recorded cash refunds cannot exceed the order total.' });
    }
    await pool.query(
      'INSERT INTO cash_refunds (order_id, amount, reason, recorded_by) VALUES ($1, $2, $3, $4)',
      [orderId, amount, reason, recordedBy]
    );
    await recordActivity({ action: 'cash_refund_recorded', details: { orderId, amount, reason, recordedBy } });
    res.status(201).json({ ok: true });
  } catch (error) {
    console.error('Cash refund record error:', error);
    res.status(500).json({ error: 'Could not record cash refund.' });
  }
});

// Manager-only staff account administration. Temporary passwords are shown only once.
app.get('/api/manager/staff', managerAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT s.id, s.username, s.display_name AS "displayName", s.role, s.waiter_code AS "waiterCode", s.permissions, s.active, s.created_at AS "createdAt",
        COALESCE((SELECT json_agg(json_build_object('permission', t.permission, 'expiresAt', t.expires_at) ORDER BY t.expires_at)
          FROM temporary_staff_permissions t WHERE t.staff_id = s.id AND t.expires_at > NOW()), '[]'::json) AS "temporaryPermissions"
       FROM staff_users s ORDER BY s.created_at DESC`
    );
    res.json({ staff: result.rows });
  } catch (error) {
    console.error('Manager staff list error:', error);
    res.status(500).json({ error: 'Could not load staff accounts.' });
  }
});
app.post('/api/manager/staff', managerAuth, async (req, res) => {
  try {
    const username = typeof req.body.username === 'string' ? req.body.username.trim().toLowerCase() : '';
    const displayName = typeof req.body.displayName === 'string' ? req.body.displayName.trim() : '';
    const password = typeof req.body.password === 'string' ? req.body.password : '';
    const role = req.body.role;
    const permissions = req.body.permissions === undefined ? ROLE_DEFAULT_PERMISSIONS[role] : normalizePermissions(role, req.body.permissions);
    if (!/^[a-z0-9._-]{3,50}$/.test(username) || !displayName || displayName.length > 100 ||
        password.length < 10 || password.length > 200 || !STAFF_ROLES.includes(role) ||
        (req.body.permissions !== undefined && !Array.isArray(req.body.permissions)) || !Array.isArray(permissions)) {
      return res.status(400).json({ error: 'Enter a valid username, name, role and temporary password of at least 10 characters.' });
    }
    const passwordHash = await hashStaffPassword(password);
    const result = await pool.query(
      'INSERT INTO staff_users (username, display_name, password_hash, role, permissions, must_change_password) VALUES ($1, $2, $3, $4, $5::jsonb, TRUE) RETURNING id, username, display_name AS "displayName", role, permissions, active',
      [username, displayName, passwordHash, role, JSON.stringify(permissions)]
    );
    if (role === 'waiter') {
      const waiterCode = `W${String(result.rows[0].id).padStart(2, '0')}`;
      await pool.query('UPDATE staff_users SET waiter_code = $1 WHERE id = $2', [waiterCode, result.rows[0].id]);
      result.rows[0].waiterCode = waiterCode;
    }
    await recordActivity({ action: 'staff_account_created', details: { staffId: result.rows[0].id, username, role, permissions } });
    res.status(201).json({ ok: true, staff: result.rows[0] });
  } catch (error) {
    if (error.code === '23505') return res.status(409).json({ error: 'That username is already in use.' });
    console.error('Create staff account error:', error);
    res.status(500).json({ error: 'Could not create staff account.' });
  }
});
app.patch('/api/manager/staff/:id/waiter-code', managerAuth, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const waiterCode = typeof req.body.waiterCode === 'string' ? req.body.waiterCode.trim().toUpperCase() : '';
    if (!Number.isSafeInteger(id) || id < 1 || !/^[A-Z0-9]{2,8}$/.test(waiterCode)) {
      return res.status(400).json({ error: 'Use 2 to 8 letters or numbers for the waiter code.' });
    }
    const result = await pool.query(
      "UPDATE staff_users SET waiter_code = $1, updated_at = NOW() WHERE id = $2 AND role = 'waiter' RETURNING id, display_name",
      [waiterCode, id]
    );
    if (!result.rowCount) return res.status(404).json({ error: 'Waiter account not found.' });
    await recordActivity({ action: 'waiter_code_changed', details: { staffId: id, waiterCode } });
    res.json({ ok: true, waiterCode });
  } catch (error) {
    if (error.code === '23505') return res.status(409).json({ error: 'That waiter code is already in use.' });
    console.error('Waiter code update error:', error);
    res.status(500).json({ error: 'Could not update waiter code.' });
  }
});
app.patch('/api/manager/staff/:id', managerAuth, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const { displayName, role, active } = req.body;
    const permissions = req.body.permissions === undefined
      ? (role === undefined ? undefined : ROLE_DEFAULT_PERMISSIONS[role])
      : normalizePermissions(role || 'waiter', req.body.permissions);
    if (!Number.isSafeInteger(id) || id < 1 ||
        (displayName !== undefined && (typeof displayName !== 'string' || !displayName.trim() || displayName.trim().length > 100)) ||
        (role !== undefined && !STAFF_ROLES.includes(role)) ||
        (active !== undefined && typeof active !== 'boolean') ||
        (req.body.permissions !== undefined && !Array.isArray(req.body.permissions))) {
      return res.status(400).json({ error: 'Invalid staff account changes.' });
    }
    const result = await pool.query(
      "UPDATE staff_users SET display_name = COALESCE($1, display_name), role = COALESCE($2, role), active = COALESCE($3, active), permissions = COALESCE($4::jsonb, permissions), waiter_code = CASE WHEN COALESCE($2, role) = 'waiter' THEN COALESCE(waiter_code, 'W' || LPAD(id::text, 2, '0')) ELSE NULL END, token_version = CASE WHEN $2 IS NOT NULL OR $3 = FALSE OR $4 IS NOT NULL THEN token_version + 1 ELSE token_version END, updated_at = NOW() WHERE id = $5 RETURNING id",
      [displayName === undefined ? null : displayName.trim(), role === undefined ? null : role, active === undefined ? null : active, permissions === undefined ? null : JSON.stringify(permissions), id]
    );
    if (!result.rowCount) return res.status(404).json({ error: 'Staff account not found.' });
    if (role !== undefined && role !== 'waiter' || active === false) {
      await pool.query('UPDATE table_sessions SET waiter_id = NULL, updated_at = NOW() WHERE waiter_id = $1', [id]);
    }
    await recordActivity({ action: 'staff_account_updated', details: { staffId: id, role: role || null, active: active === undefined ? null : active, permissions: permissions === undefined ? null : permissions } });
    res.json({ ok: true });
  } catch (error) {
    console.error('Update staff account error:', error);
    res.status(500).json({ error: 'Could not update staff account.' });
  }
});
app.post('/api/manager/staff/:id/temporary-permissions', managerAuth, async (req, res) => {
  try {
    const id = Number(req.params.id), permission = req.body.permission, durationHours = Number(req.body.durationHours);
    const allowedDurations = [4, 8, 12, 24, 168];
    if (!Number.isSafeInteger(id) || id < 1 || !STAFF_PERMISSION_KEYS.includes(permission) || !allowedDurations.includes(durationHours)) {
      return res.status(400).json({ error: 'Choose a valid permission and duration.' });
    }
    const staff = await pool.query('SELECT id, username FROM staff_users WHERE id = $1 AND active = TRUE', [id]);
    if (!staff.rowCount) return res.status(404).json({ error: 'Active staff account not found.' });
    const result = await pool.query(
      `INSERT INTO temporary_staff_permissions (staff_id, permission, granted_by, expires_at)
       VALUES ($1, $2, 'Manager', NOW() + ($3::text || ' hours')::interval)
       ON CONFLICT (staff_id, permission)
       DO UPDATE SET granted_by = 'Manager', expires_at = EXCLUDED.expires_at, created_at = NOW()
       RETURNING permission, expires_at AS "expiresAt"`,
      [id, permission, durationHours]
    );
    await recordActivity({ action: 'temporary_staff_permission_granted', details: { staffId: id, username: staff.rows[0].username, permission, durationHours, expiresAt: result.rows[0].expiresAt } });
    res.status(201).json({ ok: true, temporaryPermission: result.rows[0] });
  } catch (error) {
    console.error('Temporary staff permission error:', error);
    res.status(500).json({ error: 'Could not grant temporary permission.' });
  }
});
app.delete('/api/manager/staff/:id/temporary-permissions/:permission', managerAuth, async (req, res) => {
  try {
    const id = Number(req.params.id), permission = req.params.permission;
    if (!Number.isSafeInteger(id) || id < 1 || !STAFF_PERMISSION_KEYS.includes(permission)) return res.status(400).json({ error: 'Invalid temporary permission.' });
    const result = await pool.query('DELETE FROM temporary_staff_permissions WHERE staff_id = $1 AND permission = $2 RETURNING permission', [id, permission]);
    if (!result.rowCount) return res.status(404).json({ error: 'Temporary permission not found.' });
    await recordActivity({ action: 'temporary_staff_permission_revoked', details: { staffId: id, permission } });
    res.json({ ok: true });
  } catch (error) {
    console.error('Temporary staff permission revocation error:', error);
    res.status(500).json({ error: 'Could not revoke temporary permission.' });
  }
});

app.post('/api/manager/staff/:id/reset-password', managerAuth, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: 'Invalid staff account.' });
    const temporaryPassword = crypto.randomBytes(9).toString('base64url');
    const passwordHash = await hashStaffPassword(temporaryPassword);
    const result = await pool.query(
      'UPDATE staff_users SET password_hash = $1, must_change_password = TRUE, token_version = token_version + 1, updated_at = NOW() WHERE id = $2 RETURNING id',
      [passwordHash, id]
    );
    if (!result.rowCount) return res.status(404).json({ error: 'Staff account not found.' });
    await recordActivity({ action: 'staff_password_reset', details: { staffId: id } });
    res.json({ ok: true, temporaryPassword });
  } catch (error) {
    console.error('Reset staff password error:', error);
    res.status(500).json({ error: 'Could not reset staff password.' });
  }
});

// Serve static frontend files
app.use(express.static('public'));

// Redirect root to staff panel
app.get('/', (req, res) => {
  res.redirect('/staff.html');
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`🚀 Server running on port ${PORT}`));

       )
       SELECT COUNT(*)::int AS "handledOrders",
              COUNT(*) FILTER (WHERE o.status = 'served')::int AS completed,
              COUNT(*) FILTER (WHERE o.status = 'cancelled')::int AS cancelled,
              COUNT(*) FILTER (WHERE o.status = 'rejected')::int AS rejected,
              COALESCE(SUM(o.total) FILTER (WHERE o.status NOT IN ('cancelled','rejected')),0)::numeric AS sales,
              COALESCE(AVG(EXTRACT(EPOCH FROM (o.updated_at - o.created_at))) FILTER (WHERE o.status = 'served'),0)::numeric AS "avgCompletionSeconds"
       FROM handled h JOIN orders o ON o.id = h.order_id`,
      [req.staffUser.id, ownDays]
    );
    let team = [];
    if (canViewTeam) {
      const result = await pool.query(
        `SELECT COALESCE(handled_by_staff_name, s.display_name, 'Unknown') AS name,
                COUNT(*)::int AS "handledOrders",
                COUNT(*) FILTER (WHERE o.status = 'served')::int AS completed,
                COUNT(*) FILTER (WHERE o.status IN ('cancelled','rejected'))::int AS cancelled,
                COALESCE(SUM(o.total) FILTER (WHERE o.status NOT IN ('cancelled','rejected')),0)::numeric AS sales
         FROM orders o LEFT JOIN staff_users s ON s.id = o.handled_by_staff_id
         WHERE o.handled_by_staff_id IS NOT NULL AND o.created_at >= NOW() - ($1::int * INTERVAL '1 day')
         GROUP BY o.handled_by_staff_id, handled_by_staff_name, s.display_name
         ORDER BY "handledOrders" DESC`,
        [days]
      );
      team = result.rows.map(row => ({ ...row, sales: Number(row.sales) }));
    }
    const row = own.rows[0];
    res.json({
      days, maxDays, role: req.staffUser.role,
      own: { ...row, sales: Number(row.sales), avgCompletionSeconds: Math.round(Number(row.avgCompletionSeconds)) },
      team
    });
  } catch (error) {
    console.error('Staff performance error:', error);
    res.status(500).json({ error: 'Could not load performance statistics.' });
  }
});

app.get('/api/manager/analytics', managerAuth, async (req, res) => {
  try {
    const validDate = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value + 'T00:00:00Z'));
    const today = new Date().toISOString().slice(0,10);
    const from = validDate(req.query.from) ? req.query.from : new Date(Date.now() - 29 * 86400000).toISOString().slice(0,10);
    const to = validDate(req.query.to) ? req.query.to : today;
    if (from > to || to > today) return res.status(400).json({ error: 'Choose a valid date range ending today or earlier.' });
    const fromTs = from + 'T00:00:00Z';
    const toTs = new Date(Date.parse(to + 'T00:00:00Z') + 86400000).toISOString();
    const params = [fromTs, toTs];
    const summary = await pool.query(
      'SELECT COUNT(*) FILTER (WHERE status <> \'cancelled\')::int AS "todayOrders", COALESCE(SUM(total) FILTER (WHERE status NOT IN (\'cancelled\', \'rejected\')), 0)::numeric AS revenue, COUNT(*) FILTER (WHERE status = \'cancelled\')::int AS cancellations, COUNT(*) FILTER (WHERE status = \'served\')::int AS fulfilled, COALESCE(AVG(EXTRACT(EPOCH FROM (updated_at - created_at))) FILTER (WHERE status = \'served\'), 0)::numeric AS "avgFulfillmentSeconds" FROM orders WHERE created_at >= $1::timestamptz AND created_at < $2::timestamptz',
      params
    );
    const top = await pool.query(
      'SELECT oi.item_name AS name, SUM(oi.quantity)::int AS quantity FROM order_items oi JOIN orders o ON o.id = oi.order_id WHERE o.created_at >= $1::timestamptz AND o.created_at < $2::timestamptz AND o.status NOT IN (\'cancelled\', \'rejected\') GROUP BY oi.item_name ORDER BY quantity DESC LIMIT 5', params
    );
    const peak = await pool.query(
      'SELECT EXTRACT(HOUR FROM created_at)::int AS hour, COUNT(*)::int AS orders FROM orders WHERE created_at >= $1::timestamptz AND created_at < $2::timestamptz GROUP BY EXTRACT(HOUR FROM created_at) ORDER BY orders DESC LIMIT 3', params
    );
    const byStaff = await pool.query(
      'SELECT COALESCE(handled_by_staff_name, \'Not assigned\') AS name, COUNT(*)::int AS orders, COALESCE(SUM(total) FILTER (WHERE status NOT IN (\'cancelled\',\'rejected\')),0)::numeric AS sales FROM orders WHERE created_at >= $1::timestamptz AND created_at < $2::timestamptz GROUP BY handled_by_staff_name ORDER BY orders DESC LIMIT 100', params
    );
    res.json({ from, to, ...summary.rows[0], revenue: Number(summary.rows[0].revenue),
      avgFulfillmentSeconds: Math.round(Number(summary.rows[0].avgFulfillmentSeconds)),
      topItems: top.rows, peakHours: peak.rows,
      staffPerformance: byStaff.rows.map(row => ({...row, sales:Number(row.sales)})) });
  } catch (error) {
    console.error('Manager analytics error:', error);
    res.status(500).json({ error: 'Could not load manager reports.' });
  }
});
app.get('/api/manager/activity', managerAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id, actor_name AS "actorName", actor_role AS "actorRole",
              action, details, created_at AS "createdAt"
       FROM activity_logs ORDER BY created_at DESC LIMIT 200`
    );
    res.json({ activities: result.rows });
  } catch (error) {
    console.error('Manager activity log error:', error);
    res.status(500).json({ error: 'Could not load activity history.' });
  }
});
// Manager records cash refunds only. This system does not process electronic payments.
app.get('/api/manager/refunds', managerAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT r.id, o.order_number AS "orderNumber", o.table_number AS "table",
              r.amount, r.reason, r.recorded_by AS "recordedBy", r.created_at AS "createdAt"
       FROM cash_refunds r JOIN orders o ON o.id = r.order_id
       ORDER BY r.created_at DESC LIMIT 100`
    );
    res.json({ refunds: result.rows });
  } catch (error) {
    console.error('Cash refund list error:', error);
    res.status(500).json({ error: 'Could not load cash refund records.' });
  }
});
app.post('/api/manager/refunds', managerAuth, async (req, res) => {
  try {
    const orderId = Number(req.body.orderId);
    const amount = Number(req.body.amount);
    const reason = typeof req.body.reason === 'string' ? req.body.reason.trim() : '';
    const recordedBy = 'Manager';
    if (!Number.isSafeInteger(orderId) || orderId < 1 || !Number.isFinite(amount) || amount <= 0 || amount > 100000000 || !reason || reason.length > 300) {
      return res.status(400).json({ error: 'Enter a valid order ID, refund amount and reason.' });
    }
    const order = await pool.query('SELECT id, total FROM orders WHERE id = $1', [orderId]);
    if (!order.rowCount) return res.status(404).json({ error: 'Order not found.' });
    const already = await pool.query('SELECT COALESCE(SUM(amount), 0)::numeric AS total FROM cash_refunds WHERE order_id = $1', [orderId]);
    if (Number(already.rows[0].total) + amount > Number(order.rows[0].total)) {
      return res.status(400).json({ error: 'Total recorded cash refunds cannot exceed the order total.' });
    }
    await pool.query(
      'INSERT INTO cash_refunds (order_id, amount, reason, recorded_by) VALUES ($1, $2, $3, $4)',
      [orderId, amount, reason, recordedBy]
    );
    await recordActivity({ action: 'cash_refund_recorded', details: { orderId, amount, reason, recordedBy } });
    res.status(201).json({ ok: true });
  } catch (error) {
    console.error('Cash refund record error:', error);
    res.status(500).json({ error: 'Could not record cash refund.' });
  }
});

// Manager-only staff account administration. Temporary passwords are shown only once.
app.get('/api/manager/staff', managerAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT s.id, s.username, s.display_name AS "displayName", s.role, s.waiter_code AS "waiterCode", s.permissions, s.active, s.created_at AS "createdAt",
        COALESCE((SELECT json_agg(json_build_object('permission', t.permission, 'expiresAt', t.expires_at) ORDER BY t.expires_at)
          FROM temporary_staff_permissions t WHERE t.staff_id = s.id AND t.expires_at > NOW()), '[]'::json) AS "temporaryPermissions"
       FROM staff_users s ORDER BY s.created_at DESC`
    );
    res.json({ staff: result.rows });
  } catch (error) {
    console.error('Manager staff list error:', error);
    res.status(500).json({ error: 'Could not load staff accounts.' });
  }
});
app.post('/api/manager/staff', managerAuth, async (req, res) => {
  try {
    const username = typeof req.body.username === 'string' ? req.body.username.trim().toLowerCase() : '';
    const displayName = typeof req.body.displayName === 'string' ? req.body.displayName.trim() : '';
    const password = typeof req.body.password === 'string' ? req.body.password : '';
    const role = req.body.role;
    const permissions = req.body.permissions === undefined ? ROLE_DEFAULT_PERMISSIONS[role] : normalizePermissions(role, req.body.permissions);
    if (!/^[a-z0-9._-]{3,50}$/.test(username) || !displayName || displayName.length > 100 ||
        password.length < 10 || password.length > 200 || !STAFF_ROLES.includes(role) ||
        (req.body.permissions !== undefined && !Array.isArray(req.body.permissions)) || !Array.isArray(permissions)) {
      return res.status(400).json({ error: 'Enter a valid username, name, role and temporary password of at least 10 characters.' });
    }
    const passwordHash = await hashStaffPassword(password);
    const result = await pool.query(
      'INSERT INTO staff_users (username, display_name, password_hash, role, permissions, must_change_password) VALUES ($1, $2, $3, $4, $5::jsonb, TRUE) RETURNING id, username, display_name AS "displayName", role, permissions, active',
      [username, displayName, passwordHash, role, JSON.stringify(permissions)]
    );
    if (role === 'waiter') {
      const waiterCode = `W${String(result.rows[0].id).padStart(2, '0')}`;
      await pool.query('UPDATE staff_users SET waiter_code = $1 WHERE id = $2', [waiterCode, result.rows[0].id]);
      result.rows[0].waiterCode = waiterCode;
    }
    await recordActivity({ action: 'staff_account_created', details: { staffId: result.rows[0].id, username, role, permissions } });
    res.status(201).json({ ok: true, staff: result.rows[0] });
  } catch (error) {
    if (error.code === '23505') return res.status(409).json({ error: 'That username is already in use.' });
    console.error('Create staff account error:', error);
    res.status(500).json({ error: 'Could not create staff account.' });
  }
});
app.patch('/api/manager/staff/:id/waiter-code', managerAuth, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const waiterCode = typeof req.body.waiterCode === 'string' ? req.body.waiterCode.trim().toUpperCase() : '';
    if (!Number.isSafeInteger(id) || id < 1 || !/^[A-Z0-9]{2,8}$/.test(waiterCode)) {
      return res.status(400).json({ error: 'Use 2 to 8 letters or numbers for the waiter code.' });
    }
    const result = await pool.query(
      "UPDATE staff_users SET waiter_code = $1, updated_at = NOW() WHERE id = $2 AND role = 'waiter' RETURNING id, display_name",
      [waiterCode, id]
    );
    if (!result.rowCount) return res.status(404).json({ error: 'Waiter account not found.' });
    await recordActivity({ action: 'waiter_code_changed', details: { staffId: id, waiterCode } });
    res.json({ ok: true, waiterCode });
  } catch (error) {
    if (error.code === '23505') return res.status(409).json({ error: 'That waiter code is already in use.' });
    console.error('Waiter code update error:', error);
    res.status(500).json({ error: 'Could not update waiter code.' });
  }
});
app.patch('/api/manager/staff/:id', managerAuth, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const { displayName, role, active } = req.body;
    const permissions = req.body.permissions === undefined
      ? (role === undefined ? undefined : ROLE_DEFAULT_PERMISSIONS[role])
      : normalizePermissions(role || 'waiter', req.body.permissions);
    if (!Number.isSafeInteger(id) || id < 1 ||
        (displayName !== undefined && (typeof displayName !== 'string' || !displayName.trim() || displayName.trim().length > 100)) ||
        (role !== undefined && !STAFF_ROLES.includes(role)) ||
        (active !== undefined && typeof active !== 'boolean') ||
        (req.body.permissions !== undefined && !Array.isArray(req.body.permissions))) {
      return res.status(400).json({ error: 'Invalid staff account changes.' });
    }
    const result = await pool.query(
      "UPDATE staff_users SET display_name = COALESCE($1, display_name), role = COALESCE($2, role), active = COALESCE($3, active), permissions = COALESCE($4::jsonb, permissions), waiter_code = CASE WHEN COALESCE($2, role) = 'waiter' THEN COALESCE(waiter_code, 'W' || LPAD(id::text, 2, '0')) ELSE NULL END, token_version = CASE WHEN $2 IS NOT NULL OR $3 = FALSE OR $4 IS NOT NULL THEN token_version + 1 ELSE token_version END, updated_at = NOW() WHERE id = $5 RETURNING id",
      [displayName === undefined ? null : displayName.trim(), role === undefined ? null : role, active === undefined ? null : active, permissions === undefined ? null : JSON.stringify(permissions), id]
    );
    if (!result.rowCount) return res.status(404).json({ error: 'Staff account not found.' });
    if (role !== undefined && role !== 'waiter' || active === false) {
      await pool.query('UPDATE table_sessions SET waiter_id = NULL, updated_at = NOW() WHERE waiter_id = $1', [id]);
    }
    await recordActivity({ action: 'staff_account_updated', details: { staffId: id, role: role || null, active: active === undefined ? null : active, permissions: permissions === undefined ? null : permissions } });
    res.json({ ok: true });
  } catch (error) {
    console.error('Update staff account error:', error);
    res.status(500).json({ error: 'Could not update staff account.' });
  }
});
app.post('/api/manager/staff/:id/temporary-permissions', managerAuth, async (req, res) => {
  try {
    const id = Number(req.params.id), permission = req.body.permission, durationHours = Number(req.body.durationHours);
    const allowedDurations = [4, 8, 12, 24, 168];
    if (!Number.isSafeInteger(id) || id < 1 || !STAFF_PERMISSION_KEYS.includes(permission) || !allowedDurations.includes(durationHours)) {
      return res.status(400).json({ error: 'Choose a valid permission and duration.' });
    }
    const staff = await pool.query('SELECT id, username FROM staff_users WHERE id = $1 AND active = TRUE', [id]);
    if (!staff.rowCount) return res.status(404).json({ error: 'Active staff account not found.' });
    const result = await pool.query(
      `INSERT INTO temporary_staff_permissions (staff_id, permission, granted_by, expires_at)
       VALUES ($1, $2, 'Manager', NOW() + ($3::text || ' hours')::interval)
       ON CONFLICT (staff_id, permission)
       DO UPDATE SET granted_by = 'Manager', expires_at = EXCLUDED.expires_at, created_at = NOW()
       RETURNING permission, expires_at AS "expiresAt"`,
      [id, permission, durationHours]
    );
    await recordActivity({ action: 'temporary_staff_permission_granted', details: { staffId: id, username: staff.rows[0].username, permission, durationHours, expiresAt: result.rows[0].expiresAt } });
    res.status(201).json({ ok: true, temporaryPermission: result.rows[0] });
  } catch (error) {
    console.error('Temporary staff permission error:', error);
    res.status(500).json({ error: 'Could not grant temporary permission.' });
  }
});
app.delete('/api/manager/staff/:id/temporary-permissions/:permission', managerAuth, async (req, res) => {
  try {
    const id = Number(req.params.id), permission = req.params.permission;
    if (!Number.isSafeInteger(id) || id < 1 || !STAFF_PERMISSION_KEYS.includes(permission)) return res.status(400).json({ error: 'Invalid temporary permission.' });
    const result = await pool.query('DELETE FROM temporary_staff_permissions WHERE staff_id = $1 AND permission = $2 RETURNING permission', [id, permission]);
    if (!result.rowCount) return res.status(404).json({ error: 'Temporary permission not found.' });
    await recordActivity({ action: 'temporary_staff_permission_revoked', details: { staffId: id, permission } });
    res.json({ ok: true });
  } catch (error) {
    console.error('Temporary staff permission revocation error:', error);
    res.status(500).json({ error: 'Could not revoke temporary permission.' });
  }
});

app.post('/api/manager/staff/:id/reset-password', managerAuth, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: 'Invalid staff account.' });
    const temporaryPassword = crypto.randomBytes(9).toString('base64url');
    const passwordHash = await hashStaffPassword(temporaryPassword);
    const result = await pool.query(
      'UPDATE staff_users SET password_hash = $1, must_change_password = TRUE, token_version = token_version + 1, updated_at = NOW() WHERE id = $2 RETURNING id',
      [passwordHash, id]
    );
    if (!result.rowCount) return res.status(404).json({ error: 'Staff account not found.' });
    await recordActivity({ action: 'staff_password_reset', details: { staffId: id } });
    res.json({ ok: true, temporaryPassword });
  } catch (error) {
    console.error('Reset staff password error:', error);
    res.status(500).json({ error: 'Could not reset staff password.' });
  }
});

// Serve static frontend files
app.use(express.static('public'));

// Redirect root to staff panel
app.get('/', (req, res) => {
  res.redirect('/staff.html');
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`🚀 Server running on port ${PORT}`));

        )
        SELECT s.display_name AS name,
               COUNT(*)::int AS "handledOrders",
               COUNT(*) FILTER (WHERE o.status = 'served')::int AS completed,
               COUNT(*) FILTER (WHERE o.status IN ('cancelled','rejected'))::int AS cancelled,
               COALESCE(SUM(o.total) FILTER (WHERE o.status NOT IN ('cancelled','rejected')),0)::numeric AS sales
        FROM handled h JOIN orders o ON o.id = h.order_id
        JOIN staff_users s ON s.id = h.actor_staff_id
        GROUP BY h.actor_staff_id, s.display_name
        ORDER BY "handledOrders" DESC`,
        [days]
      );
      team = result.rows.map(row => ({ ...row, sales: Number(row.sales) }));
    }
    const row = own.rows[0];
    res.json({
      days, maxDays, role: req.staffUser.role,
      own: { ...row, sales: Number(row.sales), avgCompletionSeconds: Math.round(Number(row.avgCompletionSeconds)) },
      team
    });
  } catch (error) {
    console.error('Staff performance error:', error);
    res.status(500).json({ error: 'Could not load performance statistics.' });
  }
});

app.get('/api/manager/analytics', managerAuth, async (req, res) => {
  try {
    const validDate = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value + 'T00:00:00Z'));
    const today = new Date().toISOString().slice(0,10);
    const from = validDate(req.query.from) ? req.query.from : new Date(Date.now() - 29 * 86400000).toISOString().slice(0,10);
    const to = validDate(req.query.to) ? req.query.to : today;
    if (from > to || to > today) return res.status(400).json({ error: 'Choose a valid date range ending today or earlier.' });
    const fromTs = from + 'T00:00:00Z';
    const toTs = new Date(Date.parse(to + 'T00:00:00Z') + 86400000).toISOString();
    const params = [fromTs, toTs];
    const summary = await pool.query(
      'SELECT COUNT(*) FILTER (WHERE status <> \'cancelled\')::int AS "todayOrders", COALESCE(SUM(total) FILTER (WHERE status NOT IN (\'cancelled\', \'rejected\')), 0)::numeric AS revenue, COUNT(*) FILTER (WHERE status = \'cancelled\')::int AS cancellations, COUNT(*) FILTER (WHERE status = \'served\')::int AS fulfilled, COALESCE(AVG(EXTRACT(EPOCH FROM (updated_at - created_at))) FILTER (WHERE status = \'served\'), 0)::numeric AS "avgFulfillmentSeconds" FROM orders WHERE created_at >= $1::timestamptz AND created_at < $2::timestamptz',
      params
    );
    const top = await pool.query(
      'SELECT oi.item_name AS name, SUM(oi.quantity)::int AS quantity FROM order_items oi JOIN orders o ON o.id = oi.order_id WHERE o.created_at >= $1::timestamptz AND o.created_at < $2::timestamptz AND o.status NOT IN (\'cancelled\', \'rejected\') GROUP BY oi.item_name ORDER BY quantity DESC LIMIT 5', params
    );
    const peak = await pool.query(
      'SELECT EXTRACT(HOUR FROM created_at)::int AS hour, COUNT(*)::int AS orders FROM orders WHERE created_at >= $1::timestamptz AND created_at < $2::timestamptz GROUP BY EXTRACT(HOUR FROM created_at) ORDER BY orders DESC LIMIT 3', params
    );
    const byStaff = await pool.query(
      'SELECT COALESCE(handled_by_staff_name, \'Not assigned\') AS name, COUNT(*)::int AS orders, COALESCE(SUM(total) FILTER (WHERE status NOT IN (\'cancelled\',\'rejected\')),0)::numeric AS sales FROM orders WHERE created_at >= $1::timestamptz AND created_at < $2::timestamptz GROUP BY handled_by_staff_name ORDER BY orders DESC LIMIT 100', params
    );
    res.json({ from, to, ...summary.rows[0], revenue: Number(summary.rows[0].revenue),
      avgFulfillmentSeconds: Math.round(Number(summary.rows[0].avgFulfillmentSeconds)),
      topItems: top.rows, peakHours: peak.rows,
      staffPerformance: byStaff.rows.map(row => ({...row, sales:Number(row.sales)})) });
  } catch (error) {
    console.error('Manager analytics error:', error);
    res.status(500).json({ error: 'Could not load manager reports.' });
  }
});
app.get('/api/manager/activity', managerAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id, actor_name AS "actorName", actor_role AS "actorRole",
              action, details, created_at AS "createdAt"
       FROM activity_logs ORDER BY created_at DESC LIMIT 200`
    );
    res.json({ activities: result.rows });
  } catch (error) {
    console.error('Manager activity log error:', error);
    res.status(500).json({ error: 'Could not load activity history.' });
  }
});
// Manager records cash refunds only. This system does not process electronic payments.
app.get('/api/manager/refunds', managerAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT r.id, o.order_number AS "orderNumber", o.table_number AS "table",
              r.amount, r.reason, r.recorded_by AS "recordedBy", r.created_at AS "createdAt"
       FROM cash_refunds r JOIN orders o ON o.id = r.order_id
       ORDER BY r.created_at DESC LIMIT 100`
    );
    res.json({ refunds: result.rows });
  } catch (error) {
    console.error('Cash refund list error:', error);
    res.status(500).json({ error: 'Could not load cash refund records.' });
  }
});
app.post('/api/manager/refunds', managerAuth, async (req, res) => {
  try {
    const orderId = Number(req.body.orderId);
    const amount = Number(req.body.amount);
    const reason = typeof req.body.reason === 'string' ? req.body.reason.trim() : '';
    const recordedBy = 'Manager';
    if (!Number.isSafeInteger(orderId) || orderId < 1 || !Number.isFinite(amount) || amount <= 0 || amount > 100000000 || !reason || reason.length > 300) {
      return res.status(400).json({ error: 'Enter a valid order ID, refund amount and reason.' });
    }
    const order = await pool.query('SELECT id, total FROM orders WHERE id = $1', [orderId]);
    if (!order.rowCount) return res.status(404).json({ error: 'Order not found.' });
    const already = await pool.query('SELECT COALESCE(SUM(amount), 0)::numeric AS total FROM cash_refunds WHERE order_id = $1', [orderId]);
    if (Number(already.rows[0].total) + amount > Number(order.rows[0].total)) {
      return res.status(400).json({ error: 'Total recorded cash refunds cannot exceed the order total.' });
    }
    await pool.query(
      'INSERT INTO cash_refunds (order_id, amount, reason, recorded_by) VALUES ($1, $2, $3, $4)',
      [orderId, amount, reason, recordedBy]
    );
    await recordActivity({ action: 'cash_refund_recorded', details: { orderId, amount, reason, recordedBy } });
    res.status(201).json({ ok: true });
  } catch (error) {
    console.error('Cash refund record error:', error);
    res.status(500).json({ error: 'Could not record cash refund.' });
  }
});

// Manager-only staff account administration. Temporary passwords are shown only once.
app.get('/api/manager/staff', managerAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT s.id, s.username, s.display_name AS "displayName", s.role, s.waiter_code AS "waiterCode", s.permissions, s.active, s.created_at AS "createdAt",
        COALESCE((SELECT json_agg(json_build_object('permission', t.permission, 'expiresAt', t.expires_at) ORDER BY t.expires_at)
          FROM temporary_staff_permissions t WHERE t.staff_id = s.id AND t.expires_at > NOW()), '[]'::json) AS "temporaryPermissions"
       FROM staff_users s ORDER BY s.created_at DESC`
    );
    res.json({ staff: result.rows });
  } catch (error) {
    console.error('Manager staff list error:', error);
    res.status(500).json({ error: 'Could not load staff accounts.' });
  }
});
app.post('/api/manager/staff', managerAuth, async (req, res) => {
  try {
    const username = typeof req.body.username === 'string' ? req.body.username.trim().toLowerCase() : '';
    const displayName = typeof req.body.displayName === 'string' ? req.body.displayName.trim() : '';
    const password = typeof req.body.password === 'string' ? req.body.password : '';
    const role = req.body.role;
    const permissions = req.body.permissions === undefined ? ROLE_DEFAULT_PERMISSIONS[role] : normalizePermissions(role, req.body.permissions);
    if (!/^[a-z0-9._-]{3,50}$/.test(username) || !displayName || displayName.length > 100 ||
        password.length < 10 || password.length > 200 || !STAFF_ROLES.includes(role) ||
        (req.body.permissions !== undefined && !Array.isArray(req.body.permissions)) || !Array.isArray(permissions)) {
      return res.status(400).json({ error: 'Enter a valid username, name, role and temporary password of at least 10 characters.' });
    }
    const passwordHash = await hashStaffPassword(password);
    const result = await pool.query(
      'INSERT INTO staff_users (username, display_name, password_hash, role, permissions, must_change_password) VALUES ($1, $2, $3, $4, $5::jsonb, TRUE) RETURNING id, username, display_name AS "displayName", role, permissions, active',
      [username, displayName, passwordHash, role, JSON.stringify(permissions)]
    );
    if (role === 'waiter') {
      const waiterCode = `W${String(result.rows[0].id).padStart(2, '0')}`;
      await pool.query('UPDATE staff_users SET waiter_code = $1 WHERE id = $2', [waiterCode, result.rows[0].id]);
      result.rows[0].waiterCode = waiterCode;
    }
    await recordActivity({ action: 'staff_account_created', details: { staffId: result.rows[0].id, username, role, permissions } });
    res.status(201).json({ ok: true, staff: result.rows[0] });
  } catch (error) {
    if (error.code === '23505') return res.status(409).json({ error: 'That username is already in use.' });
    console.error('Create staff account error:', error);
    res.status(500).json({ error: 'Could not create staff account.' });
  }
});
app.patch('/api/manager/staff/:id/waiter-code', managerAuth, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const waiterCode = typeof req.body.waiterCode === 'string' ? req.body.waiterCode.trim().toUpperCase() : '';
    if (!Number.isSafeInteger(id) || id < 1 || !/^[A-Z0-9]{2,8}$/.test(waiterCode)) {
      return res.status(400).json({ error: 'Use 2 to 8 letters or numbers for the waiter code.' });
    }
    const result = await pool.query(
      "UPDATE staff_users SET waiter_code = $1, updated_at = NOW() WHERE id = $2 AND role = 'waiter' RETURNING id, display_name",
      [waiterCode, id]
    );
    if (!result.rowCount) return res.status(404).json({ error: 'Waiter account not found.' });
    await recordActivity({ action: 'waiter_code_changed', details: { staffId: id, waiterCode } });
    res.json({ ok: true, waiterCode });
  } catch (error) {
    if (error.code === '23505') return res.status(409).json({ error: 'That waiter code is already in use.' });
    console.error('Waiter code update error:', error);
    res.status(500).json({ error: 'Could not update waiter code.' });
  }
});
app.patch('/api/manager/staff/:id', managerAuth, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const { displayName, role, active } = req.body;
    const permissions = req.body.permissions === undefined
      ? (role === undefined ? undefined : ROLE_DEFAULT_PERMISSIONS[role])
      : normalizePermissions(role || 'waiter', req.body.permissions);
    if (!Number.isSafeInteger(id) || id < 1 ||
        (displayName !== undefined && (typeof displayName !== 'string' || !displayName.trim() || displayName.trim().length > 100)) ||
        (role !== undefined && !STAFF_ROLES.includes(role)) ||
        (active !== undefined && typeof active !== 'boolean') ||
        (req.body.permissions !== undefined && !Array.isArray(req.body.permissions))) {
      return res.status(400).json({ error: 'Invalid staff account changes.' });
    }
    const result = await pool.query(
      "UPDATE staff_users SET display_name = COALESCE($1, display_name), role = COALESCE($2, role), active = COALESCE($3, active), permissions = COALESCE($4::jsonb, permissions), waiter_code = CASE WHEN COALESCE($2, role) = 'waiter' THEN COALESCE(waiter_code, 'W' || LPAD(id::text, 2, '0')) ELSE NULL END, token_version = CASE WHEN $2 IS NOT NULL OR $3 = FALSE OR $4 IS NOT NULL THEN token_version + 1 ELSE token_version END, updated_at = NOW() WHERE id = $5 RETURNING id",
      [displayName === undefined ? null : displayName.trim(), role === undefined ? null : role, active === undefined ? null : active, permissions === undefined ? null : JSON.stringify(permissions), id]
    );
    if (!result.rowCount) return res.status(404).json({ error: 'Staff account not found.' });
    if (role !== undefined && role !== 'waiter' || active === false) {
      await pool.query('UPDATE table_sessions SET waiter_id = NULL, updated_at = NOW() WHERE waiter_id = $1', [id]);
    }
    await recordActivity({ action: 'staff_account_updated', details: { staffId: id, role: role || null, active: active === undefined ? null : active, permissions: permissions === undefined ? null : permissions } });
    res.json({ ok: true });
  } catch (error) {
    console.error('Update staff account error:', error);
    res.status(500).json({ error: 'Could not update staff account.' });
  }
});
app.post('/api/manager/staff/:id/temporary-permissions', managerAuth, async (req, res) => {
  try {
    const id = Number(req.params.id), permission = req.body.permission, durationHours = Number(req.body.durationHours);
    const allowedDurations = [4, 8, 12, 24, 168];
    if (!Number.isSafeInteger(id) || id < 1 || !STAFF_PERMISSION_KEYS.includes(permission) || !allowedDurations.includes(durationHours)) {
      return res.status(400).json({ error: 'Choose a valid permission and duration.' });
    }
    const staff = await pool.query('SELECT id, username FROM staff_users WHERE id = $1 AND active = TRUE', [id]);
    if (!staff.rowCount) return res.status(404).json({ error: 'Active staff account not found.' });
    const result = await pool.query(
      `INSERT INTO temporary_staff_permissions (staff_id, permission, granted_by, expires_at)
       VALUES ($1, $2, 'Manager', NOW() + ($3::text || ' hours')::interval)
       ON CONFLICT (staff_id, permission)
       DO UPDATE SET granted_by = 'Manager', expires_at = EXCLUDED.expires_at, created_at = NOW()
       RETURNING permission, expires_at AS "expiresAt"`,
      [id, permission, durationHours]
    );
    await recordActivity({ action: 'temporary_staff_permission_granted', details: { staffId: id, username: staff.rows[0].username, permission, durationHours, expiresAt: result.rows[0].expiresAt } });
    res.status(201).json({ ok: true, temporaryPermission: result.rows[0] });
  } catch (error) {
    console.error('Temporary staff permission error:', error);
    res.status(500).json({ error: 'Could not grant temporary permission.' });
  }
});
app.delete('/api/manager/staff/:id/temporary-permissions/:permission', managerAuth, async (req, res) => {
  try {
    const id = Number(req.params.id), permission = req.params.permission;
    if (!Number.isSafeInteger(id) || id < 1 || !STAFF_PERMISSION_KEYS.includes(permission)) return res.status(400).json({ error: 'Invalid temporary permission.' });
    const result = await pool.query('DELETE FROM temporary_staff_permissions WHERE staff_id = $1 AND permission = $2 RETURNING permission', [id, permission]);
    if (!result.rowCount) return res.status(404).json({ error: 'Temporary permission not found.' });
    await recordActivity({ action: 'temporary_staff_permission_revoked', details: { staffId: id, permission } });
    res.json({ ok: true });
  } catch (error) {
    console.error('Temporary staff permission revocation error:', error);
    res.status(500).json({ error: 'Could not revoke temporary permission.' });
  }
});

app.post('/api/manager/staff/:id/reset-password', managerAuth, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: 'Invalid staff account.' });
    const temporaryPassword = crypto.randomBytes(9).toString('base64url');
    const passwordHash = await hashStaffPassword(temporaryPassword);
    const result = await pool.query(
      'UPDATE staff_users SET password_hash = $1, must_change_password = TRUE, token_version = token_version + 1, updated_at = NOW() WHERE id = $2 RETURNING id',
      [passwordHash, id]
    );
    if (!result.rowCount) return res.status(404).json({ error: 'Staff account not found.' });
    await recordActivity({ action: 'staff_password_reset', details: { staffId: id } });
    res.json({ ok: true, temporaryPassword });
  } catch (error) {
    console.error('Reset staff password error:', error);
    res.status(500).json({ error: 'Could not reset staff password.' });
  }
});

// Serve static frontend files
app.use(express.static('public'));

// Redirect root to staff panel
app.get('/', (req, res) => {
  res.redirect('/staff.html');
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`🚀 Server running on port ${PORT}`));

       )
       SELECT COUNT(*)::int AS "handledOrders",
              COUNT(*) FILTER (WHERE o.status = 'served')::int AS completed,
              COUNT(*) FILTER (WHERE o.status = 'cancelled')::int AS cancelled,
              COUNT(*) FILTER (WHERE o.status = 'rejected')::int AS rejected,
              COALESCE(SUM(o.total) FILTER (WHERE o.status NOT IN ('cancelled','rejected')),0)::numeric AS sales,
              COALESCE(AVG(EXTRACT(EPOCH FROM (o.updated_at - o.created_at))) FILTER (WHERE o.status = 'served'),0)::numeric AS "avgCompletionSeconds"
       FROM handled h JOIN orders o ON o.id = h.order_id`,
      [req.staffUser.id, ownDays]
    );
    let team = [];
    if (canViewTeam) {
      const result = await pool.query(
        `SELECT COALESCE(handled_by_staff_name, s.display_name, 'Unknown') AS name,
                COUNT(*)::int AS "handledOrders",
                COUNT(*) FILTER (WHERE o.status = 'served')::int AS completed,
                COUNT(*) FILTER (WHERE o.status IN ('cancelled','rejected'))::int AS cancelled,
                COALESCE(SUM(o.total) FILTER (WHERE o.status NOT IN ('cancelled','rejected')),0)::numeric AS sales
         FROM orders o LEFT JOIN staff_users s ON s.id = o.handled_by_staff_id
         WHERE o.handled_by_staff_id IS NOT NULL AND o.created_at >= NOW() - ($1::int * INTERVAL '1 day')
         GROUP BY o.handled_by_staff_id, handled_by_staff_name, s.display_name
         ORDER BY "handledOrders" DESC`,
        [days]
      );
      team = result.rows.map(row => ({ ...row, sales: Number(row.sales) }));
    }
    const row = own.rows[0];
    res.json({
      days, maxDays, role: req.staffUser.role,
      own: { ...row, sales: Number(row.sales), avgCompletionSeconds: Math.round(Number(row.avgCompletionSeconds)) },
      team
    });
  } catch (error) {
    console.error('Staff performance error:', error);
    res.status(500).json({ error: 'Could not load performance statistics.' });
  }
});

app.get('/api/manager/analytics', managerAuth, async (req, res) => {
  try {
    const validDate = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value + 'T00:00:00Z'));
    const today = new Date().toISOString().slice(0,10);
    const from = validDate(req.query.from) ? req.query.from : new Date(Date.now() - 29 * 86400000).toISOString().slice(0,10);
    const to = validDate(req.query.to) ? req.query.to : today;
    if (from > to || to > today) return res.status(400).json({ error: 'Choose a valid date range ending today or earlier.' });
    const fromTs = from + 'T00:00:00Z';
    const toTs = new Date(Date.parse(to + 'T00:00:00Z') + 86400000).toISOString();
    const params = [fromTs, toTs];
    const summary = await pool.query(
      'SELECT COUNT(*) FILTER (WHERE status <> \'cancelled\')::int AS "todayOrders", COALESCE(SUM(total) FILTER (WHERE status NOT IN (\'cancelled\', \'rejected\')), 0)::numeric AS revenue, COUNT(*) FILTER (WHERE status = \'cancelled\')::int AS cancellations, COUNT(*) FILTER (WHERE status = \'served\')::int AS fulfilled, COALESCE(AVG(EXTRACT(EPOCH FROM (updated_at - created_at))) FILTER (WHERE status = \'served\'), 0)::numeric AS "avgFulfillmentSeconds" FROM orders WHERE created_at >= $1::timestamptz AND created_at < $2::timestamptz',
      params
    );
    const top = await pool.query(
      'SELECT oi.item_name AS name, SUM(oi.quantity)::int AS quantity FROM order_items oi JOIN orders o ON o.id = oi.order_id WHERE o.created_at >= $1::timestamptz AND o.created_at < $2::timestamptz AND o.status NOT IN (\'cancelled\', \'rejected\') GROUP BY oi.item_name ORDER BY quantity DESC LIMIT 5', params
    );
    const peak = await pool.query(
      'SELECT EXTRACT(HOUR FROM created_at)::int AS hour, COUNT(*)::int AS orders FROM orders WHERE created_at >= $1::timestamptz AND created_at < $2::timestamptz GROUP BY EXTRACT(HOUR FROM created_at) ORDER BY orders DESC LIMIT 3', params
    );
    const byStaff = await pool.query(
      'SELECT COALESCE(handled_by_staff_name, \'Not assigned\') AS name, COUNT(*)::int AS orders, COALESCE(SUM(total) FILTER (WHERE status NOT IN (\'cancelled\',\'rejected\')),0)::numeric AS sales FROM orders WHERE created_at >= $1::timestamptz AND created_at < $2::timestamptz GROUP BY handled_by_staff_name ORDER BY orders DESC LIMIT 100', params
    );
    res.json({ from, to, ...summary.rows[0], revenue: Number(summary.rows[0].revenue),
      avgFulfillmentSeconds: Math.round(Number(summary.rows[0].avgFulfillmentSeconds)),
      topItems: top.rows, peakHours: peak.rows,
      staffPerformance: byStaff.rows.map(row => ({...row, sales:Number(row.sales)})) });
  } catch (error) {
    console.error('Manager analytics error:', error);
    res.status(500).json({ error: 'Could not load manager reports.' });
  }
});
app.get('/api/manager/activity', managerAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id, actor_name AS "actorName", actor_role AS "actorRole",
              action, details, created_at AS "createdAt"
       FROM activity_logs ORDER BY created_at DESC LIMIT 200`
    );
    res.json({ activities: result.rows });
  } catch (error) {
    console.error('Manager activity log error:', error);
    res.status(500).json({ error: 'Could not load activity history.' });
  }
});
// Manager records cash refunds only. This system does not process electronic payments.
app.get('/api/manager/refunds', managerAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT r.id, o.order_number AS "orderNumber", o.table_number AS "table",
              r.amount, r.reason, r.recorded_by AS "recordedBy", r.created_at AS "createdAt"
       FROM cash_refunds r JOIN orders o ON o.id = r.order_id
       ORDER BY r.created_at DESC LIMIT 100`
    );
    res.json({ refunds: result.rows });
  } catch (error) {
    console.error('Cash refund list error:', error);
    res.status(500).json({ error: 'Could not load cash refund records.' });
  }
});
app.post('/api/manager/refunds', managerAuth, async (req, res) => {
  try {
    const orderId = Number(req.body.orderId);
    const amount = Number(req.body.amount);
    const reason = typeof req.body.reason === 'string' ? req.body.reason.trim() : '';
    const recordedBy = 'Manager';
    if (!Number.isSafeInteger(orderId) || orderId < 1 || !Number.isFinite(amount) || amount <= 0 || amount > 100000000 || !reason || reason.length > 300) {
      return res.status(400).json({ error: 'Enter a valid order ID, refund amount and reason.' });
    }
    const order = await pool.query('SELECT id, total FROM orders WHERE id = $1', [orderId]);
    if (!order.rowCount) return res.status(404).json({ error: 'Order not found.' });
    const already = await pool.query('SELECT COALESCE(SUM(amount), 0)::numeric AS total FROM cash_refunds WHERE order_id = $1', [orderId]);
    if (Number(already.rows[0].total) + amount > Number(order.rows[0].total)) {
      return res.status(400).json({ error: 'Total recorded cash refunds cannot exceed the order total.' });
    }
    await pool.query(
      'INSERT INTO cash_refunds (order_id, amount, reason, recorded_by) VALUES ($1, $2, $3, $4)',
      [orderId, amount, reason, recordedBy]
    );
    await recordActivity({ action: 'cash_refund_recorded', details: { orderId, amount, reason, recordedBy } });
    res.status(201).json({ ok: true });
  } catch (error) {
    console.error('Cash refund record error:', error);
    res.status(500).json({ error: 'Could not record cash refund.' });
  }
});

// Manager-only staff account administration. Temporary passwords are shown only once.
app.get('/api/manager/staff', managerAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT s.id, s.username, s.display_name AS "displayName", s.role, s.waiter_code AS "waiterCode", s.permissions, s.active, s.created_at AS "createdAt",
        COALESCE((SELECT json_agg(json_build_object('permission', t.permission, 'expiresAt', t.expires_at) ORDER BY t.expires_at)
          FROM temporary_staff_permissions t WHERE t.staff_id = s.id AND t.expires_at > NOW()), '[]'::json) AS "temporaryPermissions"
       FROM staff_users s ORDER BY s.created_at DESC`
    );
    res.json({ staff: result.rows });
  } catch (error) {
    console.error('Manager staff list error:', error);
    res.status(500).json({ error: 'Could not load staff accounts.' });
  }
});
app.post('/api/manager/staff', managerAuth, async (req, res) => {
  try {
    const username = typeof req.body.username === 'string' ? req.body.username.trim().toLowerCase() : '';
    const displayName = typeof req.body.displayName === 'string' ? req.body.displayName.trim() : '';
    const password = typeof req.body.password === 'string' ? req.body.password : '';
    const role = req.body.role;
    const permissions = req.body.permissions === undefined ? ROLE_DEFAULT_PERMISSIONS[role] : normalizePermissions(role, req.body.permissions);
    if (!/^[a-z0-9._-]{3,50}$/.test(username) || !displayName || displayName.length > 100 ||
        password.length < 10 || password.length > 200 || !STAFF_ROLES.includes(role) ||
        (req.body.permissions !== undefined && !Array.isArray(req.body.permissions)) || !Array.isArray(permissions)) {
      return res.status(400).json({ error: 'Enter a valid username, name, role and temporary password of at least 10 characters.' });
    }
    const passwordHash = await hashStaffPassword(password);
    const result = await pool.query(
      'INSERT INTO staff_users (username, display_name, password_hash, role, permissions, must_change_password) VALUES ($1, $2, $3, $4, $5::jsonb, TRUE) RETURNING id, username, display_name AS "displayName", role, permissions, active',
      [username, displayName, passwordHash, role, JSON.stringify(permissions)]
    );
    if (role === 'waiter') {
      const waiterCode = `W${String(result.rows[0].id).padStart(2, '0')}`;
      await pool.query('UPDATE staff_users SET waiter_code = $1 WHERE id = $2', [waiterCode, result.rows[0].id]);
      result.rows[0].waiterCode = waiterCode;
    }
    await recordActivity({ action: 'staff_account_created', details: { staffId: result.rows[0].id, username, role, permissions } });
    res.status(201).json({ ok: true, staff: result.rows[0] });
  } catch (error) {
    if (error.code === '23505') return res.status(409).json({ error: 'That username is already in use.' });
    console.error('Create staff account error:', error);
    res.status(500).json({ error: 'Could not create staff account.' });
  }
});
app.patch('/api/manager/staff/:id/waiter-code', managerAuth, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const waiterCode = typeof req.body.waiterCode === 'string' ? req.body.waiterCode.trim().toUpperCase() : '';
    if (!Number.isSafeInteger(id) || id < 1 || !/^[A-Z0-9]{2,8}$/.test(waiterCode)) {
      return res.status(400).json({ error: 'Use 2 to 8 letters or numbers for the waiter code.' });
    }
    const result = await pool.query(
      "UPDATE staff_users SET waiter_code = $1, updated_at = NOW() WHERE id = $2 AND role = 'waiter' RETURNING id, display_name",
      [waiterCode, id]
    );
    if (!result.rowCount) return res.status(404).json({ error: 'Waiter account not found.' });
    await recordActivity({ action: 'waiter_code_changed', details: { staffId: id, waiterCode } });
    res.json({ ok: true, waiterCode });
  } catch (error) {
    if (error.code === '23505') return res.status(409).json({ error: 'That waiter code is already in use.' });
    console.error('Waiter code update error:', error);
    res.status(500).json({ error: 'Could not update waiter code.' });
  }
});
app.patch('/api/manager/staff/:id', managerAuth, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const { displayName, role, active } = req.body;
    const permissions = req.body.permissions === undefined
      ? (role === undefined ? undefined : ROLE_DEFAULT_PERMISSIONS[role])
      : normalizePermissions(role || 'waiter', req.body.permissions);
    if (!Number.isSafeInteger(id) || id < 1 ||
        (displayName !== undefined && (typeof displayName !== 'string' || !displayName.trim() || displayName.trim().length > 100)) ||
        (role !== undefined && !STAFF_ROLES.includes(role)) ||
        (active !== undefined && typeof active !== 'boolean') ||
        (req.body.permissions !== undefined && !Array.isArray(req.body.permissions))) {
      return res.status(400).json({ error: 'Invalid staff account changes.' });
    }
    const result = await pool.query(
      "UPDATE staff_users SET display_name = COALESCE($1, display_name), role = COALESCE($2, role), active = COALESCE($3, active), permissions = COALESCE($4::jsonb, permissions), waiter_code = CASE WHEN COALESCE($2, role) = 'waiter' THEN COALESCE(waiter_code, 'W' || LPAD(id::text, 2, '0')) ELSE NULL END, token_version = CASE WHEN $2 IS NOT NULL OR $3 = FALSE OR $4 IS NOT NULL THEN token_version + 1 ELSE token_version END, updated_at = NOW() WHERE id = $5 RETURNING id",
      [displayName === undefined ? null : displayName.trim(), role === undefined ? null : role, active === undefined ? null : active, permissions === undefined ? null : JSON.stringify(permissions), id]
    );
    if (!result.rowCount) return res.status(404).json({ error: 'Staff account not found.' });
    if (role !== undefined && role !== 'waiter' || active === false) {
      await pool.query('UPDATE table_sessions SET waiter_id = NULL, updated_at = NOW() WHERE waiter_id = $1', [id]);
    }
    await recordActivity({ action: 'staff_account_updated', details: { staffId: id, role: role || null, active: active === undefined ? null : active, permissions: permissions === undefined ? null : permissions } });
    res.json({ ok: true });
  } catch (error) {
    console.error('Update staff account error:', error);
    res.status(500).json({ error: 'Could not update staff account.' });
  }
});
app.post('/api/manager/staff/:id/temporary-permissions', managerAuth, async (req, res) => {
  try {
    const id = Number(req.params.id), permission = req.body.permission, durationHours = Number(req.body.durationHours);
    const allowedDurations = [4, 8, 12, 24, 168];
    if (!Number.isSafeInteger(id) || id < 1 || !STAFF_PERMISSION_KEYS.includes(permission) || !allowedDurations.includes(durationHours)) {
      return res.status(400).json({ error: 'Choose a valid permission and duration.' });
    }
    const staff = await pool.query('SELECT id, username FROM staff_users WHERE id = $1 AND active = TRUE', [id]);
    if (!staff.rowCount) return res.status(404).json({ error: 'Active staff account not found.' });
    const result = await pool.query(
      `INSERT INTO temporary_staff_permissions (staff_id, permission, granted_by, expires_at)
       VALUES ($1, $2, 'Manager', NOW() + ($3::text || ' hours')::interval)
       ON CONFLICT (staff_id, permission)
       DO UPDATE SET granted_by = 'Manager', expires_at = EXCLUDED.expires_at, created_at = NOW()
       RETURNING permission, expires_at AS "expiresAt"`,
      [id, permission, durationHours]
    );
    await recordActivity({ action: 'temporary_staff_permission_granted', details: { staffId: id, username: staff.rows[0].username, permission, durationHours, expiresAt: result.rows[0].expiresAt } });
    res.status(201).json({ ok: true, temporaryPermission: result.rows[0] });
  } catch (error) {
    console.error('Temporary staff permission error:', error);
    res.status(500).json({ error: 'Could not grant temporary permission.' });
  }
});
app.delete('/api/manager/staff/:id/temporary-permissions/:permission', managerAuth, async (req, res) => {
  try {
    const id = Number(req.params.id), permission = req.params.permission;
    if (!Number.isSafeInteger(id) || id < 1 || !STAFF_PERMISSION_KEYS.includes(permission)) return res.status(400).json({ error: 'Invalid temporary permission.' });
    const result = await pool.query('DELETE FROM temporary_staff_permissions WHERE staff_id = $1 AND permission = $2 RETURNING permission', [id, permission]);
    if (!result.rowCount) return res.status(404).json({ error: 'Temporary permission not found.' });
    await recordActivity({ action: 'temporary_staff_permission_revoked', details: { staffId: id, permission } });
    res.json({ ok: true });
  } catch (error) {
    console.error('Temporary staff permission revocation error:', error);
    res.status(500).json({ error: 'Could not revoke temporary permission.' });
  }
});

app.post('/api/manager/staff/:id/reset-password', managerAuth, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: 'Invalid staff account.' });
    const temporaryPassword = crypto.randomBytes(9).toString('base64url');
    const passwordHash = await hashStaffPassword(temporaryPassword);
    const result = await pool.query(
      'UPDATE staff_users SET password_hash = $1, must_change_password = TRUE, token_version = token_version + 1, updated_at = NOW() WHERE id = $2 RETURNING id',
      [passwordHash, id]
    );
    if (!result.rowCount) return res.status(404).json({ error: 'Staff account not found.' });
    await recordActivity({ action: 'staff_password_reset', details: { staffId: id } });
    res.json({ ok: true, temporaryPassword });
  } catch (error) {
    console.error('Reset staff password error:', error);
    res.status(500).json({ error: 'Could not reset staff password.' });
  }
});

// Serve static frontend files
app.use(express.static('public'));

// Redirect root to staff panel
app.get('/', (req, res) => {
  res.redirect('/staff.html');
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`🚀 Server running on port ${PORT}`));
) SELECT s.display_name AS name, COUNT(*)::int AS orders, COALESCE(SUM(o.total) FILTER (WHERE o.status NOT IN ('cancelled','rejected')),0)::numeric AS sales FROM handled h JOIN orders o ON o.id = h.order_id JOIN staff_users s ON s.id = h.actor_staff_id GROUP BY h.actor_staff_id, s.display_name ORDER BY orders DESC LIMIT 100`, params
    );
    res.json({ from, to, ...summary.rows[0], revenue: Number(summary.rows[0].revenue),
      avgFulfillmentSeconds: Math.round(Number(summary.rows[0].avgFulfillmentSeconds)),
      topItems: top.rows, peakHours: peak.rows,
      staffPerformance: byStaff.rows.map(row => ({...row, sales:Number(row.sales)})) });
  } catch (error) {
    console.error('Manager analytics error:', error);
    res.status(500).json({ error: 'Could not load manager reports.' });
  }
});
app.get('/api/manager/activity', managerAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id, actor_name AS "actorName", actor_role AS "actorRole",
              action, details, created_at AS "createdAt"
       FROM activity_logs ORDER BY created_at DESC LIMIT 200`
    );
    res.json({ activities: result.rows });
  } catch (error) {
    console.error('Manager activity log error:', error);
    res.status(500).json({ error: 'Could not load activity history.' });
  }
});
// Manager records cash refunds only. This system does not process electronic payments.
app.get('/api/manager/refunds', managerAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT r.id, o.order_number AS "orderNumber", o.table_number AS "table",
              r.amount, r.reason, r.recorded_by AS "recordedBy", r.created_at AS "createdAt"
       FROM cash_refunds r JOIN orders o ON o.id = r.order_id
       ORDER BY r.created_at DESC LIMIT 100`
    );
    res.json({ refunds: result.rows });
  } catch (error) {
    console.error('Cash refund list error:', error);
    res.status(500).json({ error: 'Could not load cash refund records.' });
  }
});
app.post('/api/manager/refunds', managerAuth, async (req, res) => {
  try {
    const orderId = Number(req.body.orderId);
    const amount = Number(req.body.amount);
    const reason = typeof req.body.reason === 'string' ? req.body.reason.trim() : '';
    const recordedBy = 'Manager';
    if (!Number.isSafeInteger(orderId) || orderId < 1 || !Number.isFinite(amount) || amount <= 0 || amount > 100000000 || !reason || reason.length > 300) {
      return res.status(400).json({ error: 'Enter a valid order ID, refund amount and reason.' });
    }
    const order = await pool.query('SELECT id, total FROM orders WHERE id = $1', [orderId]);
    if (!order.rowCount) return res.status(404).json({ error: 'Order not found.' });
    const already = await pool.query('SELECT COALESCE(SUM(amount), 0)::numeric AS total FROM cash_refunds WHERE order_id = $1', [orderId]);
    if (Number(already.rows[0].total) + amount > Number(order.rows[0].total)) {
      return res.status(400).json({ error: 'Total recorded cash refunds cannot exceed the order total.' });
    }
    await pool.query(
      'INSERT INTO cash_refunds (order_id, amount, reason, recorded_by) VALUES ($1, $2, $3, $4)',
      [orderId, amount, reason, recordedBy]
    );
    await recordActivity({ action: 'cash_refund_recorded', details: { orderId, amount, reason, recordedBy } });
    res.status(201).json({ ok: true });
  } catch (error) {
    console.error('Cash refund record error:', error);
    res.status(500).json({ error: 'Could not record cash refund.' });
  }
});

// Manager-only staff account administration. Temporary passwords are shown only once.
app.get('/api/manager/staff', managerAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT s.id, s.username, s.display_name AS "displayName", s.role, s.waiter_code AS "waiterCode", s.permissions, s.active, s.created_at AS "createdAt",
        COALESCE((SELECT json_agg(json_build_object('permission', t.permission, 'expiresAt', t.expires_at) ORDER BY t.expires_at)
          FROM temporary_staff_permissions t WHERE t.staff_id = s.id AND t.expires_at > NOW()), '[]'::json) AS "temporaryPermissions"
       FROM staff_users s ORDER BY s.created_at DESC`
    );
    res.json({ staff: result.rows });
  } catch (error) {
    console.error('Manager staff list error:', error);
    res.status(500).json({ error: 'Could not load staff accounts.' });
  }
});
app.post('/api/manager/staff', managerAuth, async (req, res) => {
  try {
    const username = typeof req.body.username === 'string' ? req.body.username.trim().toLowerCase() : '';
    const displayName = typeof req.body.displayName === 'string' ? req.body.displayName.trim() : '';
    const password = typeof req.body.password === 'string' ? req.body.password : '';
    const role = req.body.role;
    const permissions = req.body.permissions === undefined ? ROLE_DEFAULT_PERMISSIONS[role] : normalizePermissions(role, req.body.permissions);
    if (!/^[a-z0-9._-]{3,50}$/.test(username) || !displayName || displayName.length > 100 ||
        password.length < 10 || password.length > 200 || !STAFF_ROLES.includes(role) ||
        (req.body.permissions !== undefined && !Array.isArray(req.body.permissions)) || !Array.isArray(permissions)) {
      return res.status(400).json({ error: 'Enter a valid username, name, role and temporary password of at least 10 characters.' });
    }
    const passwordHash = await hashStaffPassword(password);
    const result = await pool.query(
      'INSERT INTO staff_users (username, display_name, password_hash, role, permissions, must_change_password) VALUES ($1, $2, $3, $4, $5::jsonb, TRUE) RETURNING id, username, display_name AS "displayName", role, permissions, active',
      [username, displayName, passwordHash, role, JSON.stringify(permissions)]
    );
    if (role === 'waiter') {
      const waiterCode = `W${String(result.rows[0].id).padStart(2, '0')}`;
      await pool.query('UPDATE staff_users SET waiter_code = $1 WHERE id = $2', [waiterCode, result.rows[0].id]);
      result.rows[0].waiterCode = waiterCode;
    }
    await recordActivity({ action: 'staff_account_created', details: { staffId: result.rows[0].id, username, role, permissions } });
    res.status(201).json({ ok: true, staff: result.rows[0] });
  } catch (error) {
    if (error.code === '23505') return res.status(409).json({ error: 'That username is already in use.' });
    console.error('Create staff account error:', error);
    res.status(500).json({ error: 'Could not create staff account.' });
  }
});
app.patch('/api/manager/staff/:id/waiter-code', managerAuth, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const waiterCode = typeof req.body.waiterCode === 'string' ? req.body.waiterCode.trim().toUpperCase() : '';
    if (!Number.isSafeInteger(id) || id < 1 || !/^[A-Z0-9]{2,8}$/.test(waiterCode)) {
      return res.status(400).json({ error: 'Use 2 to 8 letters or numbers for the waiter code.' });
    }
    const result = await pool.query(
      "UPDATE staff_users SET waiter_code = $1, updated_at = NOW() WHERE id = $2 AND role = 'waiter' RETURNING id, display_name",
      [waiterCode, id]
    );
    if (!result.rowCount) return res.status(404).json({ error: 'Waiter account not found.' });
    await recordActivity({ action: 'waiter_code_changed', details: { staffId: id, waiterCode } });
    res.json({ ok: true, waiterCode });
  } catch (error) {
    if (error.code === '23505') return res.status(409).json({ error: 'That waiter code is already in use.' });
    console.error('Waiter code update error:', error);
    res.status(500).json({ error: 'Could not update waiter code.' });
  }
});
app.patch('/api/manager/staff/:id', managerAuth, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const { displayName, role, active } = req.body;
    const permissions = req.body.permissions === undefined
      ? (role === undefined ? undefined : ROLE_DEFAULT_PERMISSIONS[role])
      : normalizePermissions(role || 'waiter', req.body.permissions);
    if (!Number.isSafeInteger(id) || id < 1 ||
        (displayName !== undefined && (typeof displayName !== 'string' || !displayName.trim() || displayName.trim().length > 100)) ||
        (role !== undefined && !STAFF_ROLES.includes(role)) ||
        (active !== undefined && typeof active !== 'boolean') ||
        (req.body.permissions !== undefined && !Array.isArray(req.body.permissions))) {
      return res.status(400).json({ error: 'Invalid staff account changes.' });
    }
    const result = await pool.query(
      "UPDATE staff_users SET display_name = COALESCE($1, display_name), role = COALESCE($2, role), active = COALESCE($3, active), permissions = COALESCE($4::jsonb, permissions), waiter_code = CASE WHEN COALESCE($2, role) = 'waiter' THEN COALESCE(waiter_code, 'W' || LPAD(id::text, 2, '0')) ELSE NULL END, token_version = CASE WHEN $2 IS NOT NULL OR $3 = FALSE OR $4 IS NOT NULL THEN token_version + 1 ELSE token_version END, updated_at = NOW() WHERE id = $5 RETURNING id",
      [displayName === undefined ? null : displayName.trim(), role === undefined ? null : role, active === undefined ? null : active, permissions === undefined ? null : JSON.stringify(permissions), id]
    );
    if (!result.rowCount) return res.status(404).json({ error: 'Staff account not found.' });
    if (role !== undefined && role !== 'waiter' || active === false) {
      await pool.query('UPDATE table_sessions SET waiter_id = NULL, updated_at = NOW() WHERE waiter_id = $1', [id]);
    }
    await recordActivity({ action: 'staff_account_updated', details: { staffId: id, role: role || null, active: active === undefined ? null : active, permissions: permissions === undefined ? null : permissions } });
    res.json({ ok: true });
  } catch (error) {
    console.error('Update staff account error:', error);
    res.status(500).json({ error: 'Could not update staff account.' });
  }
});
app.post('/api/manager/staff/:id/temporary-permissions', managerAuth, async (req, res) => {
  try {
    const id = Number(req.params.id), permission = req.body.permission, durationHours = Number(req.body.durationHours);
    const allowedDurations = [4, 8, 12, 24, 168];
    if (!Number.isSafeInteger(id) || id < 1 || !STAFF_PERMISSION_KEYS.includes(permission) || !allowedDurations.includes(durationHours)) {
      return res.status(400).json({ error: 'Choose a valid permission and duration.' });
    }
    const staff = await pool.query('SELECT id, username FROM staff_users WHERE id = $1 AND active = TRUE', [id]);
    if (!staff.rowCount) return res.status(404).json({ error: 'Active staff account not found.' });
    const result = await pool.query(
      `INSERT INTO temporary_staff_permissions (staff_id, permission, granted_by, expires_at)
       VALUES ($1, $2, 'Manager', NOW() + ($3::text || ' hours')::interval)
       ON CONFLICT (staff_id, permission)
       DO UPDATE SET granted_by = 'Manager', expires_at = EXCLUDED.expires_at, created_at = NOW()
       RETURNING permission, expires_at AS "expiresAt"`,
      [id, permission, durationHours]
    );
    await recordActivity({ action: 'temporary_staff_permission_granted', details: { staffId: id, username: staff.rows[0].username, permission, durationHours, expiresAt: result.rows[0].expiresAt } });
    res.status(201).json({ ok: true, temporaryPermission: result.rows[0] });
  } catch (error) {
    console.error('Temporary staff permission error:', error);
    res.status(500).json({ error: 'Could not grant temporary permission.' });
  }
});
app.delete('/api/manager/staff/:id/temporary-permissions/:permission', managerAuth, async (req, res) => {
  try {
    const id = Number(req.params.id), permission = req.params.permission;
    if (!Number.isSafeInteger(id) || id < 1 || !STAFF_PERMISSION_KEYS.includes(permission)) return res.status(400).json({ error: 'Invalid temporary permission.' });
    const result = await pool.query('DELETE FROM temporary_staff_permissions WHERE staff_id = $1 AND permission = $2 RETURNING permission', [id, permission]);
    if (!result.rowCount) return res.status(404).json({ error: 'Temporary permission not found.' });
    await recordActivity({ action: 'temporary_staff_permission_revoked', details: { staffId: id, permission } });
    res.json({ ok: true });
  } catch (error) {
    console.error('Temporary staff permission revocation error:', error);
    res.status(500).json({ error: 'Could not revoke temporary permission.' });
  }
});

app.post('/api/manager/staff/:id/reset-password', managerAuth, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: 'Invalid staff account.' });
    const temporaryPassword = crypto.randomBytes(9).toString('base64url');
    const passwordHash = await hashStaffPassword(temporaryPassword);
    const result = await pool.query(
      'UPDATE staff_users SET password_hash = $1, must_change_password = TRUE, token_version = token_version + 1, updated_at = NOW() WHERE id = $2 RETURNING id',
      [passwordHash, id]
    );
    if (!result.rowCount) return res.status(404).json({ error: 'Staff account not found.' });
    await recordActivity({ action: 'staff_password_reset', details: { staffId: id } });
    res.json({ ok: true, temporaryPassword });
  } catch (error) {
    console.error('Reset staff password error:', error);
    res.status(500).json({ error: 'Could not reset staff password.' });
  }
});

// Serve static frontend files
app.use(express.static('public'));

// Redirect root to staff panel
app.get('/', (req, res) => {
  res.redirect('/staff.html');
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`🚀 Server running on port ${PORT}`));

       )
       SELECT COUNT(*)::int AS "handledOrders",
              COUNT(*) FILTER (WHERE o.status = 'served')::int AS completed,
              COUNT(*) FILTER (WHERE o.status = 'cancelled')::int AS cancelled,
              COUNT(*) FILTER (WHERE o.status = 'rejected')::int AS rejected,
              COALESCE(SUM(o.total) FILTER (WHERE o.status NOT IN ('cancelled','rejected')),0)::numeric AS sales,
              COALESCE(AVG(EXTRACT(EPOCH FROM (o.updated_at - o.created_at))) FILTER (WHERE o.status = 'served'),0)::numeric AS "avgCompletionSeconds"
       FROM handled h JOIN orders o ON o.id = h.order_id`,
      [req.staffUser.id, ownDays]
    );
    let team = [];
    if (canViewTeam) {
      const result = await pool.query(
        `SELECT COALESCE(handled_by_staff_name, s.display_name, 'Unknown') AS name,
                COUNT(*)::int AS "handledOrders",
                COUNT(*) FILTER (WHERE o.status = 'served')::int AS completed,
                COUNT(*) FILTER (WHERE o.status IN ('cancelled','rejected'))::int AS cancelled,
                COALESCE(SUM(o.total) FILTER (WHERE o.status NOT IN ('cancelled','rejected')),0)::numeric AS sales
         FROM orders o LEFT JOIN staff_users s ON s.id = o.handled_by_staff_id
         WHERE o.handled_by_staff_id IS NOT NULL AND o.created_at >= NOW() - ($1::int * INTERVAL '1 day')
         GROUP BY o.handled_by_staff_id, handled_by_staff_name, s.display_name
         ORDER BY "handledOrders" DESC`,
        [days]
      );
      team = result.rows.map(row => ({ ...row, sales: Number(row.sales) }));
    }
    const row = own.rows[0];
    res.json({
      days, maxDays, role: req.staffUser.role,
      own: { ...row, sales: Number(row.sales), avgCompletionSeconds: Math.round(Number(row.avgCompletionSeconds)) },
      team
    });
  } catch (error) {
    console.error('Staff performance error:', error);
    res.status(500).json({ error: 'Could not load performance statistics.' });
  }
});

app.get('/api/manager/analytics', managerAuth, async (req, res) => {
  try {
    const validDate = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value + 'T00:00:00Z'));
    const today = new Date().toISOString().slice(0,10);
    const from = validDate(req.query.from) ? req.query.from : new Date(Date.now() - 29 * 86400000).toISOString().slice(0,10);
    const to = validDate(req.query.to) ? req.query.to : today;
    if (from > to || to > today) return res.status(400).json({ error: 'Choose a valid date range ending today or earlier.' });
    const fromTs = from + 'T00:00:00Z';
    const toTs = new Date(Date.parse(to + 'T00:00:00Z') + 86400000).toISOString();
    const params = [fromTs, toTs];
    const summary = await pool.query(
      'SELECT COUNT(*) FILTER (WHERE status <> \'cancelled\')::int AS "todayOrders", COALESCE(SUM(total) FILTER (WHERE status NOT IN (\'cancelled\', \'rejected\')), 0)::numeric AS revenue, COUNT(*) FILTER (WHERE status = \'cancelled\')::int AS cancellations, COUNT(*) FILTER (WHERE status = \'served\')::int AS fulfilled, COALESCE(AVG(EXTRACT(EPOCH FROM (updated_at - created_at))) FILTER (WHERE status = \'served\'), 0)::numeric AS "avgFulfillmentSeconds" FROM orders WHERE created_at >= $1::timestamptz AND created_at < $2::timestamptz',
      params
    );
    const top = await pool.query(
      'SELECT oi.item_name AS name, SUM(oi.quantity)::int AS quantity FROM order_items oi JOIN orders o ON o.id = oi.order_id WHERE o.created_at >= $1::timestamptz AND o.created_at < $2::timestamptz AND o.status NOT IN (\'cancelled\', \'rejected\') GROUP BY oi.item_name ORDER BY quantity DESC LIMIT 5', params
    );
    const peak = await pool.query(
      'SELECT EXTRACT(HOUR FROM created_at)::int AS hour, COUNT(*)::int AS orders FROM orders WHERE created_at >= $1::timestamptz AND created_at < $2::timestamptz GROUP BY EXTRACT(HOUR FROM created_at) ORDER BY orders DESC LIMIT 3', params
    );
    const byStaff = await pool.query(
      'SELECT COALESCE(handled_by_staff_name, \'Not assigned\') AS name, COUNT(*)::int AS orders, COALESCE(SUM(total) FILTER (WHERE status NOT IN (\'cancelled\',\'rejected\')),0)::numeric AS sales FROM orders WHERE created_at >= $1::timestamptz AND created_at < $2::timestamptz GROUP BY handled_by_staff_name ORDER BY orders DESC LIMIT 100', params
    );
    res.json({ from, to, ...summary.rows[0], revenue: Number(summary.rows[0].revenue),
      avgFulfillmentSeconds: Math.round(Number(summary.rows[0].avgFulfillmentSeconds)),
      topItems: top.rows, peakHours: peak.rows,
      staffPerformance: byStaff.rows.map(row => ({...row, sales:Number(row.sales)})) });
  } catch (error) {
    console.error('Manager analytics error:', error);
    res.status(500).json({ error: 'Could not load manager reports.' });
  }
});
app.get('/api/manager/activity', managerAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id, actor_name AS "actorName", actor_role AS "actorRole",
              action, details, created_at AS "createdAt"
       FROM activity_logs ORDER BY created_at DESC LIMIT 200`
    );
    res.json({ activities: result.rows });
  } catch (error) {
    console.error('Manager activity log error:', error);
    res.status(500).json({ error: 'Could not load activity history.' });
  }
});
// Manager records cash refunds only. This system does not process electronic payments.
app.get('/api/manager/refunds', managerAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT r.id, o.order_number AS "orderNumber", o.table_number AS "table",
              r.amount, r.reason, r.recorded_by AS "recordedBy", r.created_at AS "createdAt"
       FROM cash_refunds r JOIN orders o ON o.id = r.order_id
       ORDER BY r.created_at DESC LIMIT 100`
    );
    res.json({ refunds: result.rows });
  } catch (error) {
    console.error('Cash refund list error:', error);
    res.status(500).json({ error: 'Could not load cash refund records.' });
  }
});
app.post('/api/manager/refunds', managerAuth, async (req, res) => {
  try {
    const orderId = Number(req.body.orderId);
    const amount = Number(req.body.amount);
    const reason = typeof req.body.reason === 'string' ? req.body.reason.trim() : '';
    const recordedBy = 'Manager';
    if (!Number.isSafeInteger(orderId) || orderId < 1 || !Number.isFinite(amount) || amount <= 0 || amount > 100000000 || !reason || reason.length > 300) {
      return res.status(400).json({ error: 'Enter a valid order ID, refund amount and reason.' });
    }
    const order = await pool.query('SELECT id, total FROM orders WHERE id = $1', [orderId]);
    if (!order.rowCount) return res.status(404).json({ error: 'Order not found.' });
    const already = await pool.query('SELECT COALESCE(SUM(amount), 0)::numeric AS total FROM cash_refunds WHERE order_id = $1', [orderId]);
    if (Number(already.rows[0].total) + amount > Number(order.rows[0].total)) {
      return res.status(400).json({ error: 'Total recorded cash refunds cannot exceed the order total.' });
    }
    await pool.query(
      'INSERT INTO cash_refunds (order_id, amount, reason, recorded_by) VALUES ($1, $2, $3, $4)',
      [orderId, amount, reason, recordedBy]
    );
    await recordActivity({ action: 'cash_refund_recorded', details: { orderId, amount, reason, recordedBy } });
    res.status(201).json({ ok: true });
  } catch (error) {
    console.error('Cash refund record error:', error);
    res.status(500).json({ error: 'Could not record cash refund.' });
  }
});

// Manager-only staff account administration. Temporary passwords are shown only once.
app.get('/api/manager/staff', managerAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT s.id, s.username, s.display_name AS "displayName", s.role, s.waiter_code AS "waiterCode", s.permissions, s.active, s.created_at AS "createdAt",
        COALESCE((SELECT json_agg(json_build_object('permission', t.permission, 'expiresAt', t.expires_at) ORDER BY t.expires_at)
          FROM temporary_staff_permissions t WHERE t.staff_id = s.id AND t.expires_at > NOW()), '[]'::json) AS "temporaryPermissions"
       FROM staff_users s ORDER BY s.created_at DESC`
    );
    res.json({ staff: result.rows });
  } catch (error) {
    console.error('Manager staff list error:', error);
    res.status(500).json({ error: 'Could not load staff accounts.' });
  }
});
app.post('/api/manager/staff', managerAuth, async (req, res) => {
  try {
    const username = typeof req.body.username === 'string' ? req.body.username.trim().toLowerCase() : '';
    const displayName = typeof req.body.displayName === 'string' ? req.body.displayName.trim() : '';
    const password = typeof req.body.password === 'string' ? req.body.password : '';
    const role = req.body.role;
    const permissions = req.body.permissions === undefined ? ROLE_DEFAULT_PERMISSIONS[role] : normalizePermissions(role, req.body.permissions);
    if (!/^[a-z0-9._-]{3,50}$/.test(username) || !displayName || displayName.length > 100 ||
        password.length < 10 || password.length > 200 || !STAFF_ROLES.includes(role) ||
        (req.body.permissions !== undefined && !Array.isArray(req.body.permissions)) || !Array.isArray(permissions)) {
      return res.status(400).json({ error: 'Enter a valid username, name, role and temporary password of at least 10 characters.' });
    }
    const passwordHash = await hashStaffPassword(password);
    const result = await pool.query(
      'INSERT INTO staff_users (username, display_name, password_hash, role, permissions, must_change_password) VALUES ($1, $2, $3, $4, $5::jsonb, TRUE) RETURNING id, username, display_name AS "displayName", role, permissions, active',
      [username, displayName, passwordHash, role, JSON.stringify(permissions)]
    );
    if (role === 'waiter') {
      const waiterCode = `W${String(result.rows[0].id).padStart(2, '0')}`;
      await pool.query('UPDATE staff_users SET waiter_code = $1 WHERE id = $2', [waiterCode, result.rows[0].id]);
      result.rows[0].waiterCode = waiterCode;
    }
    await recordActivity({ action: 'staff_account_created', details: { staffId: result.rows[0].id, username, role, permissions } });
    res.status(201).json({ ok: true, staff: result.rows[0] });
  } catch (error) {
    if (error.code === '23505') return res.status(409).json({ error: 'That username is already in use.' });
    console.error('Create staff account error:', error);
    res.status(500).json({ error: 'Could not create staff account.' });
  }
});
app.patch('/api/manager/staff/:id/waiter-code', managerAuth, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const waiterCode = typeof req.body.waiterCode === 'string' ? req.body.waiterCode.trim().toUpperCase() : '';
    if (!Number.isSafeInteger(id) || id < 1 || !/^[A-Z0-9]{2,8}$/.test(waiterCode)) {
      return res.status(400).json({ error: 'Use 2 to 8 letters or numbers for the waiter code.' });
    }
    const result = await pool.query(
      "UPDATE staff_users SET waiter_code = $1, updated_at = NOW() WHERE id = $2 AND role = 'waiter' RETURNING id, display_name",
      [waiterCode, id]
    );
    if (!result.rowCount) return res.status(404).json({ error: 'Waiter account not found.' });
    await recordActivity({ action: 'waiter_code_changed', details: { staffId: id, waiterCode } });
    res.json({ ok: true, waiterCode });
  } catch (error) {
    if (error.code === '23505') return res.status(409).json({ error: 'That waiter code is already in use.' });
    console.error('Waiter code update error:', error);
    res.status(500).json({ error: 'Could not update waiter code.' });
  }
});
app.patch('/api/manager/staff/:id', managerAuth, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const { displayName, role, active } = req.body;
    const permissions = req.body.permissions === undefined
      ? (role === undefined ? undefined : ROLE_DEFAULT_PERMISSIONS[role])
      : normalizePermissions(role || 'waiter', req.body.permissions);
    if (!Number.isSafeInteger(id) || id < 1 ||
        (displayName !== undefined && (typeof displayName !== 'string' || !displayName.trim() || displayName.trim().length > 100)) ||
        (role !== undefined && !STAFF_ROLES.includes(role)) ||
        (active !== undefined && typeof active !== 'boolean') ||
        (req.body.permissions !== undefined && !Array.isArray(req.body.permissions))) {
      return res.status(400).json({ error: 'Invalid staff account changes.' });
    }
    const result = await pool.query(
      "UPDATE staff_users SET display_name = COALESCE($1, display_name), role = COALESCE($2, role), active = COALESCE($3, active), permissions = COALESCE($4::jsonb, permissions), waiter_code = CASE WHEN COALESCE($2, role) = 'waiter' THEN COALESCE(waiter_code, 'W' || LPAD(id::text, 2, '0')) ELSE NULL END, token_version = CASE WHEN $2 IS NOT NULL OR $3 = FALSE OR $4 IS NOT NULL THEN token_version + 1 ELSE token_version END, updated_at = NOW() WHERE id = $5 RETURNING id",
      [displayName === undefined ? null : displayName.trim(), role === undefined ? null : role, active === undefined ? null : active, permissions === undefined ? null : JSON.stringify(permissions), id]
    );
    if (!result.rowCount) return res.status(404).json({ error: 'Staff account not found.' });
    if (role !== undefined && role !== 'waiter' || active === false) {
      await pool.query('UPDATE table_sessions SET waiter_id = NULL, updated_at = NOW() WHERE waiter_id = $1', [id]);
    }
    await recordActivity({ action: 'staff_account_updated', details: { staffId: id, role: role || null, active: active === undefined ? null : active, permissions: permissions === undefined ? null : permissions } });
    res.json({ ok: true });
  } catch (error) {
    console.error('Update staff account error:', error);
    res.status(500).json({ error: 'Could not update staff account.' });
  }
});
app.post('/api/manager/staff/:id/temporary-permissions', managerAuth, async (req, res) => {
  try {
    const id = Number(req.params.id), permission = req.body.permission, durationHours = Number(req.body.durationHours);
    const allowedDurations = [4, 8, 12, 24, 168];
    if (!Number.isSafeInteger(id) || id < 1 || !STAFF_PERMISSION_KEYS.includes(permission) || !allowedDurations.includes(durationHours)) {
      return res.status(400).json({ error: 'Choose a valid permission and duration.' });
    }
    const staff = await pool.query('SELECT id, username FROM staff_users WHERE id = $1 AND active = TRUE', [id]);
    if (!staff.rowCount) return res.status(404).json({ error: 'Active staff account not found.' });
    const result = await pool.query(
      `INSERT INTO temporary_staff_permissions (staff_id, permission, granted_by, expires_at)
       VALUES ($1, $2, 'Manager', NOW() + ($3::text || ' hours')::interval)
       ON CONFLICT (staff_id, permission)
       DO UPDATE SET granted_by = 'Manager', expires_at = EXCLUDED.expires_at, created_at = NOW()
       RETURNING permission, expires_at AS "expiresAt"`,
      [id, permission, durationHours]
    );
    await recordActivity({ action: 'temporary_staff_permission_granted', details: { staffId: id, username: staff.rows[0].username, permission, durationHours, expiresAt: result.rows[0].expiresAt } });
    res.status(201).json({ ok: true, temporaryPermission: result.rows[0] });
  } catch (error) {
    console.error('Temporary staff permission error:', error);
    res.status(500).json({ error: 'Could not grant temporary permission.' });
  }
});
app.delete('/api/manager/staff/:id/temporary-permissions/:permission', managerAuth, async (req, res) => {
  try {
    const id = Number(req.params.id), permission = req.params.permission;
    if (!Number.isSafeInteger(id) || id < 1 || !STAFF_PERMISSION_KEYS.includes(permission)) return res.status(400).json({ error: 'Invalid temporary permission.' });
    const result = await pool.query('DELETE FROM temporary_staff_permissions WHERE staff_id = $1 AND permission = $2 RETURNING permission', [id, permission]);
    if (!result.rowCount) return res.status(404).json({ error: 'Temporary permission not found.' });
    await recordActivity({ action: 'temporary_staff_permission_revoked', details: { staffId: id, permission } });
    res.json({ ok: true });
  } catch (error) {
    console.error('Temporary staff permission revocation error:', error);
    res.status(500).json({ error: 'Could not revoke temporary permission.' });
  }
});

app.post('/api/manager/staff/:id/reset-password', managerAuth, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: 'Invalid staff account.' });
    const temporaryPassword = crypto.randomBytes(9).toString('base64url');
    const passwordHash = await hashStaffPassword(temporaryPassword);
    const result = await pool.query(
      'UPDATE staff_users SET password_hash = $1, must_change_password = TRUE, token_version = token_version + 1, updated_at = NOW() WHERE id = $2 RETURNING id',
      [passwordHash, id]
    );
    if (!result.rowCount) return res.status(404).json({ error: 'Staff account not found.' });
    await recordActivity({ action: 'staff_password_reset', details: { staffId: id } });
    res.json({ ok: true, temporaryPassword });
  } catch (error) {
    console.error('Reset staff password error:', error);
    res.status(500).json({ error: 'Could not reset staff password.' });
  }
});

// Serve static frontend files
app.use(express.static('public'));

// Redirect root to staff panel
app.get('/', (req, res) => {
  res.redirect('/staff.html');
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`🚀 Server running on port ${PORT}`));

        )
        SELECT s.display_name AS name,
               COUNT(*)::int AS "handledOrders",
               COUNT(*) FILTER (WHERE o.status = 'served')::int AS completed,
               COUNT(*) FILTER (WHERE o.status IN ('cancelled','rejected'))::int AS cancelled,
               COALESCE(SUM(o.total) FILTER (WHERE o.status NOT IN ('cancelled','rejected')),0)::numeric AS sales
        FROM handled h JOIN orders o ON o.id = h.order_id
        JOIN staff_users s ON s.id = h.actor_staff_id
        GROUP BY h.actor_staff_id, s.display_name
        ORDER BY "handledOrders" DESC`,
        [days]
      );
      team = result.rows.map(row => ({ ...row, sales: Number(row.sales) }));
    }
    const row = own.rows[0];
    res.json({
      days, maxDays, role: req.staffUser.role,
      own: { ...row, sales: Number(row.sales), avgCompletionSeconds: Math.round(Number(row.avgCompletionSeconds)) },
      team
    });
  } catch (error) {
    console.error('Staff performance error:', error);
    res.status(500).json({ error: 'Could not load performance statistics.' });
  }
});

app.get('/api/manager/analytics', managerAuth, async (req, res) => {
  try {
    const validDate = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value + 'T00:00:00Z'));
    const today = new Date().toISOString().slice(0,10);
    const from = validDate(req.query.from) ? req.query.from : new Date(Date.now() - 29 * 86400000).toISOString().slice(0,10);
    const to = validDate(req.query.to) ? req.query.to : today;
    if (from > to || to > today) return res.status(400).json({ error: 'Choose a valid date range ending today or earlier.' });
    const fromTs = from + 'T00:00:00Z';
    const toTs = new Date(Date.parse(to + 'T00:00:00Z') + 86400000).toISOString();
    const params = [fromTs, toTs];
    const summary = await pool.query(
      'SELECT COUNT(*) FILTER (WHERE status <> \'cancelled\')::int AS "todayOrders", COALESCE(SUM(total) FILTER (WHERE status NOT IN (\'cancelled\', \'rejected\')), 0)::numeric AS revenue, COUNT(*) FILTER (WHERE status = \'cancelled\')::int AS cancellations, COUNT(*) FILTER (WHERE status = \'served\')::int AS fulfilled, COALESCE(AVG(EXTRACT(EPOCH FROM (updated_at - created_at))) FILTER (WHERE status = \'served\'), 0)::numeric AS "avgFulfillmentSeconds" FROM orders WHERE created_at >= $1::timestamptz AND created_at < $2::timestamptz',
      params
    );
    const top = await pool.query(
      'SELECT oi.item_name AS name, SUM(oi.quantity)::int AS quantity FROM order_items oi JOIN orders o ON o.id = oi.order_id WHERE o.created_at >= $1::timestamptz AND o.created_at < $2::timestamptz AND o.status NOT IN (\'cancelled\', \'rejected\') GROUP BY oi.item_name ORDER BY quantity DESC LIMIT 5', params
    );
    const peak = await pool.query(
      'SELECT EXTRACT(HOUR FROM created_at)::int AS hour, COUNT(*)::int AS orders FROM orders WHERE created_at >= $1::timestamptz AND created_at < $2::timestamptz GROUP BY EXTRACT(HOUR FROM created_at) ORDER BY orders DESC LIMIT 3', params
    );
    const byStaff = await pool.query(
      'SELECT COALESCE(handled_by_staff_name, \'Not assigned\') AS name, COUNT(*)::int AS orders, COALESCE(SUM(total) FILTER (WHERE status NOT IN (\'cancelled\',\'rejected\')),0)::numeric AS sales FROM orders WHERE created_at >= $1::timestamptz AND created_at < $2::timestamptz GROUP BY handled_by_staff_name ORDER BY orders DESC LIMIT 100', params
    );
    res.json({ from, to, ...summary.rows[0], revenue: Number(summary.rows[0].revenue),
      avgFulfillmentSeconds: Math.round(Number(summary.rows[0].avgFulfillmentSeconds)),
      topItems: top.rows, peakHours: peak.rows,
      staffPerformance: byStaff.rows.map(row => ({...row, sales:Number(row.sales)})) });
  } catch (error) {
    console.error('Manager analytics error:', error);
    res.status(500).json({ error: 'Could not load manager reports.' });
  }
});
app.get('/api/manager/activity', managerAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id, actor_name AS "actorName", actor_role AS "actorRole",
              action, details, created_at AS "createdAt"
       FROM activity_logs ORDER BY created_at DESC LIMIT 200`
    );
    res.json({ activities: result.rows });
  } catch (error) {
    console.error('Manager activity log error:', error);
    res.status(500).json({ error: 'Could not load activity history.' });
  }
});
// Manager records cash refunds only. This system does not process electronic payments.
app.get('/api/manager/refunds', managerAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT r.id, o.order_number AS "orderNumber", o.table_number AS "table",
              r.amount, r.reason, r.recorded_by AS "recordedBy", r.created_at AS "createdAt"
       FROM cash_refunds r JOIN orders o ON o.id = r.order_id
       ORDER BY r.created_at DESC LIMIT 100`
    );
    res.json({ refunds: result.rows });
  } catch (error) {
    console.error('Cash refund list error:', error);
    res.status(500).json({ error: 'Could not load cash refund records.' });
  }
});
app.post('/api/manager/refunds', managerAuth, async (req, res) => {
  try {
    const orderId = Number(req.body.orderId);
    const amount = Number(req.body.amount);
    const reason = typeof req.body.reason === 'string' ? req.body.reason.trim() : '';
    const recordedBy = 'Manager';
    if (!Number.isSafeInteger(orderId) || orderId < 1 || !Number.isFinite(amount) || amount <= 0 || amount > 100000000 || !reason || reason.length > 300) {
      return res.status(400).json({ error: 'Enter a valid order ID, refund amount and reason.' });
    }
    const order = await pool.query('SELECT id, total FROM orders WHERE id = $1', [orderId]);
    if (!order.rowCount) return res.status(404).json({ error: 'Order not found.' });
    const already = await pool.query('SELECT COALESCE(SUM(amount), 0)::numeric AS total FROM cash_refunds WHERE order_id = $1', [orderId]);
    if (Number(already.rows[0].total) + amount > Number(order.rows[0].total)) {
      return res.status(400).json({ error: 'Total recorded cash refunds cannot exceed the order total.' });
    }
    await pool.query(
      'INSERT INTO cash_refunds (order_id, amount, reason, recorded_by) VALUES ($1, $2, $3, $4)',
      [orderId, amount, reason, recordedBy]
    );
    await recordActivity({ action: 'cash_refund_recorded', details: { orderId, amount, reason, recordedBy } });
    res.status(201).json({ ok: true });
  } catch (error) {
    console.error('Cash refund record error:', error);
    res.status(500).json({ error: 'Could not record cash refund.' });
  }
});

// Manager-only staff account administration. Temporary passwords are shown only once.
app.get('/api/manager/staff', managerAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT s.id, s.username, s.display_name AS "displayName", s.role, s.waiter_code AS "waiterCode", s.permissions, s.active, s.created_at AS "createdAt",
        COALESCE((SELECT json_agg(json_build_object('permission', t.permission, 'expiresAt', t.expires_at) ORDER BY t.expires_at)
          FROM temporary_staff_permissions t WHERE t.staff_id = s.id AND t.expires_at > NOW()), '[]'::json) AS "temporaryPermissions"
       FROM staff_users s ORDER BY s.created_at DESC`
    );
    res.json({ staff: result.rows });
  } catch (error) {
    console.error('Manager staff list error:', error);
    res.status(500).json({ error: 'Could not load staff accounts.' });
  }
});
app.post('/api/manager/staff', managerAuth, async (req, res) => {
  try {
    const username = typeof req.body.username === 'string' ? req.body.username.trim().toLowerCase() : '';
    const displayName = typeof req.body.displayName === 'string' ? req.body.displayName.trim() : '';
    const password = typeof req.body.password === 'string' ? req.body.password : '';
    const role = req.body.role;
    const permissions = req.body.permissions === undefined ? ROLE_DEFAULT_PERMISSIONS[role] : normalizePermissions(role, req.body.permissions);
    if (!/^[a-z0-9._-]{3,50}$/.test(username) || !displayName || displayName.length > 100 ||
        password.length < 10 || password.length > 200 || !STAFF_ROLES.includes(role) ||
        (req.body.permissions !== undefined && !Array.isArray(req.body.permissions)) || !Array.isArray(permissions)) {
      return res.status(400).json({ error: 'Enter a valid username, name, role and temporary password of at least 10 characters.' });
    }
    const passwordHash = await hashStaffPassword(password);
    const result = await pool.query(
      'INSERT INTO staff_users (username, display_name, password_hash, role, permissions, must_change_password) VALUES ($1, $2, $3, $4, $5::jsonb, TRUE) RETURNING id, username, display_name AS "displayName", role, permissions, active',
      [username, displayName, passwordHash, role, JSON.stringify(permissions)]
    );
    if (role === 'waiter') {
      const waiterCode = `W${String(result.rows[0].id).padStart(2, '0')}`;
      await pool.query('UPDATE staff_users SET waiter_code = $1 WHERE id = $2', [waiterCode, result.rows[0].id]);
      result.rows[0].waiterCode = waiterCode;
    }
    await recordActivity({ action: 'staff_account_created', details: { staffId: result.rows[0].id, username, role, permissions } });
    res.status(201).json({ ok: true, staff: result.rows[0] });
  } catch (error) {
    if (error.code === '23505') return res.status(409).json({ error: 'That username is already in use.' });
    console.error('Create staff account error:', error);
    res.status(500).json({ error: 'Could not create staff account.' });
  }
});
app.patch('/api/manager/staff/:id/waiter-code', managerAuth, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const waiterCode = typeof req.body.waiterCode === 'string' ? req.body.waiterCode.trim().toUpperCase() : '';
    if (!Number.isSafeInteger(id) || id < 1 || !/^[A-Z0-9]{2,8}$/.test(waiterCode)) {
      return res.status(400).json({ error: 'Use 2 to 8 letters or numbers for the waiter code.' });
    }
    const result = await pool.query(
      "UPDATE staff_users SET waiter_code = $1, updated_at = NOW() WHERE id = $2 AND role = 'waiter' RETURNING id, display_name",
      [waiterCode, id]
    );
    if (!result.rowCount) return res.status(404).json({ error: 'Waiter account not found.' });
    await recordActivity({ action: 'waiter_code_changed', details: { staffId: id, waiterCode } });
    res.json({ ok: true, waiterCode });
  } catch (error) {
    if (error.code === '23505') return res.status(409).json({ error: 'That waiter code is already in use.' });
    console.error('Waiter code update error:', error);
    res.status(500).json({ error: 'Could not update waiter code.' });
  }
});
app.patch('/api/manager/staff/:id', managerAuth, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const { displayName, role, active } = req.body;
    const permissions = req.body.permissions === undefined
      ? (role === undefined ? undefined : ROLE_DEFAULT_PERMISSIONS[role])
      : normalizePermissions(role || 'waiter', req.body.permissions);
    if (!Number.isSafeInteger(id) || id < 1 ||
        (displayName !== undefined && (typeof displayName !== 'string' || !displayName.trim() || displayName.trim().length > 100)) ||
        (role !== undefined && !STAFF_ROLES.includes(role)) ||
        (active !== undefined && typeof active !== 'boolean') ||
        (req.body.permissions !== undefined && !Array.isArray(req.body.permissions))) {
      return res.status(400).json({ error: 'Invalid staff account changes.' });
    }
    const result = await pool.query(
      "UPDATE staff_users SET display_name = COALESCE($1, display_name), role = COALESCE($2, role), active = COALESCE($3, active), permissions = COALESCE($4::jsonb, permissions), waiter_code = CASE WHEN COALESCE($2, role) = 'waiter' THEN COALESCE(waiter_code, 'W' || LPAD(id::text, 2, '0')) ELSE NULL END, token_version = CASE WHEN $2 IS NOT NULL OR $3 = FALSE OR $4 IS NOT NULL THEN token_version + 1 ELSE token_version END, updated_at = NOW() WHERE id = $5 RETURNING id",
      [displayName === undefined ? null : displayName.trim(), role === undefined ? null : role, active === undefined ? null : active, permissions === undefined ? null : JSON.stringify(permissions), id]
    );
    if (!result.rowCount) return res.status(404).json({ error: 'Staff account not found.' });
    if (role !== undefined && role !== 'waiter' || active === false) {
      await pool.query('UPDATE table_sessions SET waiter_id = NULL, updated_at = NOW() WHERE waiter_id = $1', [id]);
    }
    await recordActivity({ action: 'staff_account_updated', details: { staffId: id, role: role || null, active: active === undefined ? null : active, permissions: permissions === undefined ? null : permissions } });
    res.json({ ok: true });
  } catch (error) {
    console.error('Update staff account error:', error);
    res.status(500).json({ error: 'Could not update staff account.' });
  }
});
app.post('/api/manager/staff/:id/temporary-permissions', managerAuth, async (req, res) => {
  try {
    const id = Number(req.params.id), permission = req.body.permission, durationHours = Number(req.body.durationHours);
    const allowedDurations = [4, 8, 12, 24, 168];
    if (!Number.isSafeInteger(id) || id < 1 || !STAFF_PERMISSION_KEYS.includes(permission) || !allowedDurations.includes(durationHours)) {
      return res.status(400).json({ error: 'Choose a valid permission and duration.' });
    }
    const staff = await pool.query('SELECT id, username FROM staff_users WHERE id = $1 AND active = TRUE', [id]);
    if (!staff.rowCount) return res.status(404).json({ error: 'Active staff account not found.' });
    const result = await pool.query(
      `INSERT INTO temporary_staff_permissions (staff_id, permission, granted_by, expires_at)
       VALUES ($1, $2, 'Manager', NOW() + ($3::text || ' hours')::interval)
       ON CONFLICT (staff_id, permission)
       DO UPDATE SET granted_by = 'Manager', expires_at = EXCLUDED.expires_at, created_at = NOW()
       RETURNING permission, expires_at AS "expiresAt"`,
      [id, permission, durationHours]
    );
    await recordActivity({ action: 'temporary_staff_permission_granted', details: { staffId: id, username: staff.rows[0].username, permission, durationHours, expiresAt: result.rows[0].expiresAt } });
    res.status(201).json({ ok: true, temporaryPermission: result.rows[0] });
  } catch (error) {
    console.error('Temporary staff permission error:', error);
    res.status(500).json({ error: 'Could not grant temporary permission.' });
  }
});
app.delete('/api/manager/staff/:id/temporary-permissions/:permission', managerAuth, async (req, res) => {
  try {
    const id = Number(req.params.id), permission = req.params.permission;
    if (!Number.isSafeInteger(id) || id < 1 || !STAFF_PERMISSION_KEYS.includes(permission)) return res.status(400).json({ error: 'Invalid temporary permission.' });
    const result = await pool.query('DELETE FROM temporary_staff_permissions WHERE staff_id = $1 AND permission = $2 RETURNING permission', [id, permission]);
    if (!result.rowCount) return res.status(404).json({ error: 'Temporary permission not found.' });
    await recordActivity({ action: 'temporary_staff_permission_revoked', details: { staffId: id, permission } });
    res.json({ ok: true });
  } catch (error) {
    console.error('Temporary staff permission revocation error:', error);
    res.status(500).json({ error: 'Could not revoke temporary permission.' });
  }
});

app.post('/api/manager/staff/:id/reset-password', managerAuth, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: 'Invalid staff account.' });
    const temporaryPassword = crypto.randomBytes(9).toString('base64url');
    const passwordHash = await hashStaffPassword(temporaryPassword);
    const result = await pool.query(
      'UPDATE staff_users SET password_hash = $1, must_change_password = TRUE, token_version = token_version + 1, updated_at = NOW() WHERE id = $2 RETURNING id',
      [passwordHash, id]
    );
    if (!result.rowCount) return res.status(404).json({ error: 'Staff account not found.' });
    await recordActivity({ action: 'staff_password_reset', details: { staffId: id } });
    res.json({ ok: true, temporaryPassword });
  } catch (error) {
    console.error('Reset staff password error:', error);
    res.status(500).json({ error: 'Could not reset staff password.' });
  }
});

// Serve static frontend files
app.use(express.static('public'));

// Redirect root to staff panel
app.get('/', (req, res) => {
  res.redirect('/staff.html');
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`🚀 Server running on port ${PORT}`));

       )
       SELECT COUNT(*)::int AS "handledOrders",
              COUNT(*) FILTER (WHERE o.status = 'served')::int AS completed,
              COUNT(*) FILTER (WHERE o.status = 'cancelled')::int AS cancelled,
              COUNT(*) FILTER (WHERE o.status = 'rejected')::int AS rejected,
              COALESCE(SUM(o.total) FILTER (WHERE o.status NOT IN ('cancelled','rejected')),0)::numeric AS sales,
              COALESCE(AVG(EXTRACT(EPOCH FROM (o.updated_at - o.created_at))) FILTER (WHERE o.status = 'served'),0)::numeric AS "avgCompletionSeconds"
       FROM handled h JOIN orders o ON o.id = h.order_id`,
      [req.staffUser.id, ownDays]
    );
    let team = [];
    if (canViewTeam) {
      const result = await pool.query(
        `SELECT COALESCE(handled_by_staff_name, s.display_name, 'Unknown') AS name,
                COUNT(*)::int AS "handledOrders",
                COUNT(*) FILTER (WHERE o.status = 'served')::int AS completed,
                COUNT(*) FILTER (WHERE o.status IN ('cancelled','rejected'))::int AS cancelled,
                COALESCE(SUM(o.total) FILTER (WHERE o.status NOT IN ('cancelled','rejected')),0)::numeric AS sales
         FROM orders o LEFT JOIN staff_users s ON s.id = o.handled_by_staff_id
         WHERE o.handled_by_staff_id IS NOT NULL AND o.created_at >= NOW() - ($1::int * INTERVAL '1 day')
         GROUP BY o.handled_by_staff_id, handled_by_staff_name, s.display_name
         ORDER BY "handledOrders" DESC`,
        [days]
      );
      team = result.rows.map(row => ({ ...row, sales: Number(row.sales) }));
    }
    const row = own.rows[0];
    res.json({
      days, maxDays, role: req.staffUser.role,
      own: { ...row, sales: Number(row.sales), avgCompletionSeconds: Math.round(Number(row.avgCompletionSeconds)) },
      team
    });
  } catch (error) {
    console.error('Staff performance error:', error);
    res.status(500).json({ error: 'Could not load performance statistics.' });
  }
});

app.get('/api/manager/analytics', managerAuth, async (req, res) => {
  try {
    const validDate = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value + 'T00:00:00Z'));
    const today = new Date().toISOString().slice(0,10);
    const from = validDate(req.query.from) ? req.query.from : new Date(Date.now() - 29 * 86400000).toISOString().slice(0,10);
    const to = validDate(req.query.to) ? req.query.to : today;
    if (from > to || to > today) return res.status(400).json({ error: 'Choose a valid date range ending today or earlier.' });
    const fromTs = from + 'T00:00:00Z';
    const toTs = new Date(Date.parse(to + 'T00:00:00Z') + 86400000).toISOString();
    const params = [fromTs, toTs];
    const summary = await pool.query(
      'SELECT COUNT(*) FILTER (WHERE status <> \'cancelled\')::int AS "todayOrders", COALESCE(SUM(total) FILTER (WHERE status NOT IN (\'cancelled\', \'rejected\')), 0)::numeric AS revenue, COUNT(*) FILTER (WHERE status = \'cancelled\')::int AS cancellations, COUNT(*) FILTER (WHERE status = \'served\')::int AS fulfilled, COALESCE(AVG(EXTRACT(EPOCH FROM (updated_at - created_at))) FILTER (WHERE status = \'served\'), 0)::numeric AS "avgFulfillmentSeconds" FROM orders WHERE created_at >= $1::timestamptz AND created_at < $2::timestamptz',
      params
    );
    const top = await pool.query(
      'SELECT oi.item_name AS name, SUM(oi.quantity)::int AS quantity FROM order_items oi JOIN orders o ON o.id = oi.order_id WHERE o.created_at >= $1::timestamptz AND o.created_at < $2::timestamptz AND o.status NOT IN (\'cancelled\', \'rejected\') GROUP BY oi.item_name ORDER BY quantity DESC LIMIT 5', params
    );
    const peak = await pool.query(
      'SELECT EXTRACT(HOUR FROM created_at)::int AS hour, COUNT(*)::int AS orders FROM orders WHERE created_at >= $1::timestamptz AND created_at < $2::timestamptz GROUP BY EXTRACT(HOUR FROM created_at) ORDER BY orders DESC LIMIT 3', params
    );
    const byStaff = await pool.query(
      'SELECT COALESCE(handled_by_staff_name, \'Not assigned\') AS name, COUNT(*)::int AS orders, COALESCE(SUM(total) FILTER (WHERE status NOT IN (\'cancelled\',\'rejected\')),0)::numeric AS sales FROM orders WHERE created_at >= $1::timestamptz AND created_at < $2::timestamptz GROUP BY handled_by_staff_name ORDER BY orders DESC LIMIT 100', params
    );
    res.json({ from, to, ...summary.rows[0], revenue: Number(summary.rows[0].revenue),
      avgFulfillmentSeconds: Math.round(Number(summary.rows[0].avgFulfillmentSeconds)),
      topItems: top.rows, peakHours: peak.rows,
      staffPerformance: byStaff.rows.map(row => ({...row, sales:Number(row.sales)})) });
  } catch (error) {
    console.error('Manager analytics error:', error);
    res.status(500).json({ error: 'Could not load manager reports.' });
  }
});
app.get('/api/manager/activity', managerAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id, actor_name AS "actorName", actor_role AS "actorRole",
              action, details, created_at AS "createdAt"
       FROM activity_logs ORDER BY created_at DESC LIMIT 200`
    );
    res.json({ activities: result.rows });
  } catch (error) {
    console.error('Manager activity log error:', error);
    res.status(500).json({ error: 'Could not load activity history.' });
  }
});
// Manager records cash refunds only. This system does not process electronic payments.
app.get('/api/manager/refunds', managerAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT r.id, o.order_number AS "orderNumber", o.table_number AS "table",
              r.amount, r.reason, r.recorded_by AS "recordedBy", r.created_at AS "createdAt"
       FROM cash_refunds r JOIN orders o ON o.id = r.order_id
       ORDER BY r.created_at DESC LIMIT 100`
    );
    res.json({ refunds: result.rows });
  } catch (error) {
    console.error('Cash refund list error:', error);
    res.status(500).json({ error: 'Could not load cash refund records.' });
  }
});
app.post('/api/manager/refunds', managerAuth, async (req, res) => {
  try {
    const orderId = Number(req.body.orderId);
    const amount = Number(req.body.amount);
    const reason = typeof req.body.reason === 'string' ? req.body.reason.trim() : '';
    const recordedBy = 'Manager';
    if (!Number.isSafeInteger(orderId) || orderId < 1 || !Number.isFinite(amount) || amount <= 0 || amount > 100000000 || !reason || reason.length > 300) {
      return res.status(400).json({ error: 'Enter a valid order ID, refund amount and reason.' });
    }
    const order = await pool.query('SELECT id, total FROM orders WHERE id = $1', [orderId]);
    if (!order.rowCount) return res.status(404).json({ error: 'Order not found.' });
    const already = await pool.query('SELECT COALESCE(SUM(amount), 0)::numeric AS total FROM cash_refunds WHERE order_id = $1', [orderId]);
    if (Number(already.rows[0].total) + amount > Number(order.rows[0].total)) {
      return res.status(400).json({ error: 'Total recorded cash refunds cannot exceed the order total.' });
    }
    await pool.query(
      'INSERT INTO cash_refunds (order_id, amount, reason, recorded_by) VALUES ($1, $2, $3, $4)',
      [orderId, amount, reason, recordedBy]
    );
    await recordActivity({ action: 'cash_refund_recorded', details: { orderId, amount, reason, recordedBy } });
    res.status(201).json({ ok: true });
  } catch (error) {
    console.error('Cash refund record error:', error);
    res.status(500).json({ error: 'Could not record cash refund.' });
  }
});

// Manager-only staff account administration. Temporary passwords are shown only once.
app.get('/api/manager/staff', managerAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT s.id, s.username, s.display_name AS "displayName", s.role, s.waiter_code AS "waiterCode", s.permissions, s.active, s.created_at AS "createdAt",
        COALESCE((SELECT json_agg(json_build_object('permission', t.permission, 'expiresAt', t.expires_at) ORDER BY t.expires_at)
          FROM temporary_staff_permissions t WHERE t.staff_id = s.id AND t.expires_at > NOW()), '[]'::json) AS "temporaryPermissions"
       FROM staff_users s ORDER BY s.created_at DESC`
    );
    res.json({ staff: result.rows });
  } catch (error) {
    console.error('Manager staff list error:', error);
    res.status(500).json({ error: 'Could not load staff accounts.' });
  }
});
app.post('/api/manager/staff', managerAuth, async (req, res) => {
  try {
    const username = typeof req.body.username === 'string' ? req.body.username.trim().toLowerCase() : '';
    const displayName = typeof req.body.displayName === 'string' ? req.body.displayName.trim() : '';
    const password = typeof req.body.password === 'string' ? req.body.password : '';
    const role = req.body.role;
    const permissions = req.body.permissions === undefined ? ROLE_DEFAULT_PERMISSIONS[role] : normalizePermissions(role, req.body.permissions);
    if (!/^[a-z0-9._-]{3,50}$/.test(username) || !displayName || displayName.length > 100 ||
        password.length < 10 || password.length > 200 || !STAFF_ROLES.includes(role) ||
        (req.body.permissions !== undefined && !Array.isArray(req.body.permissions)) || !Array.isArray(permissions)) {
      return res.status(400).json({ error: 'Enter a valid username, name, role and temporary password of at least 10 characters.' });
    }
    const passwordHash = await hashStaffPassword(password);
    const result = await pool.query(
      'INSERT INTO staff_users (username, display_name, password_hash, role, permissions, must_change_password) VALUES ($1, $2, $3, $4, $5::jsonb, TRUE) RETURNING id, username, display_name AS "displayName", role, permissions, active',
      [username, displayName, passwordHash, role, JSON.stringify(permissions)]
    );
    if (role === 'waiter') {
      const waiterCode = `W${String(result.rows[0].id).padStart(2, '0')}`;
      await pool.query('UPDATE staff_users SET waiter_code = $1 WHERE id = $2', [waiterCode, result.rows[0].id]);
      result.rows[0].waiterCode = waiterCode;
    }
    await recordActivity({ action: 'staff_account_created', details: { staffId: result.rows[0].id, username, role, permissions } });
    res.status(201).json({ ok: true, staff: result.rows[0] });
  } catch (error) {
    if (error.code === '23505') return res.status(409).json({ error: 'That username is already in use.' });
    console.error('Create staff account error:', error);
    res.status(500).json({ error: 'Could not create staff account.' });
  }
});
app.patch('/api/manager/staff/:id/waiter-code', managerAuth, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const waiterCode = typeof req.body.waiterCode === 'string' ? req.body.waiterCode.trim().toUpperCase() : '';
    if (!Number.isSafeInteger(id) || id < 1 || !/^[A-Z0-9]{2,8}$/.test(waiterCode)) {
      return res.status(400).json({ error: 'Use 2 to 8 letters or numbers for the waiter code.' });
    }
    const result = await pool.query(
      "UPDATE staff_users SET waiter_code = $1, updated_at = NOW() WHERE id = $2 AND role = 'waiter' RETURNING id, display_name",
      [waiterCode, id]
    );
    if (!result.rowCount) return res.status(404).json({ error: 'Waiter account not found.' });
    await recordActivity({ action: 'waiter_code_changed', details: { staffId: id, waiterCode } });
    res.json({ ok: true, waiterCode });
  } catch (error) {
    if (error.code === '23505') return res.status(409).json({ error: 'That waiter code is already in use.' });
    console.error('Waiter code update error:', error);
    res.status(500).json({ error: 'Could not update waiter code.' });
  }
});
app.patch('/api/manager/staff/:id', managerAuth, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const { displayName, role, active } = req.body;
    const permissions = req.body.permissions === undefined
      ? (role === undefined ? undefined : ROLE_DEFAULT_PERMISSIONS[role])
      : normalizePermissions(role || 'waiter', req.body.permissions);
    if (!Number.isSafeInteger(id) || id < 1 ||
        (displayName !== undefined && (typeof displayName !== 'string' || !displayName.trim() || displayName.trim().length > 100)) ||
        (role !== undefined && !STAFF_ROLES.includes(role)) ||
        (active !== undefined && typeof active !== 'boolean') ||
        (req.body.permissions !== undefined && !Array.isArray(req.body.permissions))) {
      return res.status(400).json({ error: 'Invalid staff account changes.' });
    }
    const result = await pool.query(
      "UPDATE staff_users SET display_name = COALESCE($1, display_name), role = COALESCE($2, role), active = COALESCE($3, active), permissions = COALESCE($4::jsonb, permissions), waiter_code = CASE WHEN COALESCE($2, role) = 'waiter' THEN COALESCE(waiter_code, 'W' || LPAD(id::text, 2, '0')) ELSE NULL END, token_version = CASE WHEN $2 IS NOT NULL OR $3 = FALSE OR $4 IS NOT NULL THEN token_version + 1 ELSE token_version END, updated_at = NOW() WHERE id = $5 RETURNING id",
      [displayName === undefined ? null : displayName.trim(), role === undefined ? null : role, active === undefined ? null : active, permissions === undefined ? null : JSON.stringify(permissions), id]
    );
    if (!result.rowCount) return res.status(404).json({ error: 'Staff account not found.' });
    if (role !== undefined && role !== 'waiter' || active === false) {
      await pool.query('UPDATE table_sessions SET waiter_id = NULL, updated_at = NOW() WHERE waiter_id = $1', [id]);
    }
    await recordActivity({ action: 'staff_account_updated', details: { staffId: id, role: role || null, active: active === undefined ? null : active, permissions: permissions === undefined ? null : permissions } });
    res.json({ ok: true });
  } catch (error) {
    console.error('Update staff account error:', error);
    res.status(500).json({ error: 'Could not update staff account.' });
  }
});
app.post('/api/manager/staff/:id/temporary-permissions', managerAuth, async (req, res) => {
  try {
    const id = Number(req.params.id), permission = req.body.permission, durationHours = Number(req.body.durationHours);
    const allowedDurations = [4, 8, 12, 24, 168];
    if (!Number.isSafeInteger(id) || id < 1 || !STAFF_PERMISSION_KEYS.includes(permission) || !allowedDurations.includes(durationHours)) {
      return res.status(400).json({ error: 'Choose a valid permission and duration.' });
    }
    const staff = await pool.query('SELECT id, username FROM staff_users WHERE id = $1 AND active = TRUE', [id]);
    if (!staff.rowCount) return res.status(404).json({ error: 'Active staff account not found.' });
    const result = await pool.query(
      `INSERT INTO temporary_staff_permissions (staff_id, permission, granted_by, expires_at)
       VALUES ($1, $2, 'Manager', NOW() + ($3::text || ' hours')::interval)
       ON CONFLICT (staff_id, permission)
       DO UPDATE SET granted_by = 'Manager', expires_at = EXCLUDED.expires_at, created_at = NOW()
       RETURNING permission, expires_at AS "expiresAt"`,
      [id, permission, durationHours]
    );
    await recordActivity({ action: 'temporary_staff_permission_granted', details: { staffId: id, username: staff.rows[0].username, permission, durationHours, expiresAt: result.rows[0].expiresAt } });
    res.status(201).json({ ok: true, temporaryPermission: result.rows[0] });
  } catch (error) {
    console.error('Temporary staff permission error:', error);
    res.status(500).json({ error: 'Could not grant temporary permission.' });
  }
});
app.delete('/api/manager/staff/:id/temporary-permissions/:permission', managerAuth, async (req, res) => {
  try {
    const id = Number(req.params.id), permission = req.params.permission;
    if (!Number.isSafeInteger(id) || id < 1 || !STAFF_PERMISSION_KEYS.includes(permission)) return res.status(400).json({ error: 'Invalid temporary permission.' });
    const result = await pool.query('DELETE FROM temporary_staff_permissions WHERE staff_id = $1 AND permission = $2 RETURNING permission', [id, permission]);
    if (!result.rowCount) return res.status(404).json({ error: 'Temporary permission not found.' });
    await recordActivity({ action: 'temporary_staff_permission_revoked', details: { staffId: id, permission } });
    res.json({ ok: true });
  } catch (error) {
    console.error('Temporary staff permission revocation error:', error);
    res.status(500).json({ error: 'Could not revoke temporary permission.' });
  }
});

app.post('/api/manager/staff/:id/reset-password', managerAuth, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: 'Invalid staff account.' });
    const temporaryPassword = crypto.randomBytes(9).toString('base64url');
    const passwordHash = await hashStaffPassword(temporaryPassword);
    const result = await pool.query(
      'UPDATE staff_users SET password_hash = $1, must_change_password = TRUE, token_version = token_version + 1, updated_at = NOW() WHERE id = $2 RETURNING id',
      [passwordHash, id]
    );
    if (!result.rowCount) return res.status(404).json({ error: 'Staff account not found.' });
    await recordActivity({ action: 'staff_password_reset', details: { staffId: id } });
    res.json({ ok: true, temporaryPassword });
  } catch (error) {
    console.error('Reset staff password error:', error);
    res.status(500).json({ error: 'Could not reset staff password.' });
  }
});

// Serve static frontend files
app.use(express.static('public'));

// Redirect root to staff panel
app.get('/', (req, res) => {
  res.redirect('/staff.html');
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`🚀 Server running on port ${PORT}`));
