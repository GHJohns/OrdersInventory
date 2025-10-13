const express = require('express');
const cors = require('cors');
const items = require('./models/items');
const variants = require('./models/variants');
const db = require('./database/db'); // better-sqlite3 connection

const app = express();

// Middleware
app.use(cors());
app.use(express.json());

// =====================
// Ensure Tables
// =====================
db.prepare(`
  CREATE TABLE IF NOT EXISTS orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    customerName TEXT,
    totalQuantity INTEGER,
    createdAt DATETIME DEFAULT CURRENT_TIMESTAMP
  )
`).run();

db.prepare(`
  CREATE TABLE IF NOT EXISTS order_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    orderId INTEGER,
    itemId INTEGER,
    quantity INTEGER,
    FOREIGN KEY (orderId) REFERENCES orders(id),
    FOREIGN KEY (itemId) REFERENCES items(id)
  )
`).run();

db.prepare(`
  CREATE TABLE IF NOT EXISTS items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    itemNumber TEXT,
    name TEXT,
    inventory INTEGER,
    type TEXT,
    category TEXT,
    collection TEXT,
    style TEXT,
    special TEXT,
    imageURL TEXT
  )
`).run();

// Ensure `notes` column exists on orders (since the app uses it)
(function ensureNotesColumn() {
  try {
    const cols = db.prepare(`PRAGMA table_info(orders)`).all();
    const hasNotes = cols.some(c => String(c.name).toLowerCase() === 'notes');
    if (!hasNotes) {
      db.prepare(`ALTER TABLE orders ADD COLUMN notes TEXT`).run();
    }
  } catch (e) {
    console.error('Failed to ensure orders.notes column:', e);
  }
})();

// =====================
// Helpers
// =====================

// Return a single order with embedded items (joined by itemId -> items.id)
function getOrderWithItems(orderId) {
  const order = db.prepare(`SELECT * FROM orders WHERE id = ?`).get(orderId);
  if (!order) return null;

  const itemsForOrder = db.prepare(`
    SELECT 
      i.itemNumber      AS itemNumber,
      i.name            AS name,
      i.category        AS category,
      i.collection      AS collection,
      oi.quantity       AS quantity
    FROM order_items oi
    JOIN items i ON i.id = oi.itemId
    WHERE oi.orderId = ?
    ORDER BY oi.rowid ASC
  `).all(orderId);

  return { ...order, items: itemsForOrder };
}

// =====================
// Orders Routes
// =====================

// GET all orders with embedded items
app.get('/api/orders', (req, res) => {
  try {
    const rows = db.prepare('SELECT * FROM orders').all();

    const itemsStmt = db.prepare(`
      SELECT 
        i.itemNumber      AS itemNumber,
        i.name            AS name,
        i.category        AS category,
        i.collection      AS collection,
        oi.quantity       AS quantity
      FROM order_items oi
      JOIN items i ON i.id = oi.itemId
      WHERE oi.orderId = ?
      ORDER BY oi.rowid ASC
    `);

    const orders = rows.map(o => ({
      ...o,
      items: itemsStmt.all(o.id)
    }));

    res.json(orders);
  } catch (err) {
    console.error('GET /api/orders failed:', err);
    res.status(500).json({ error: 'Failed to fetch orders' });
  }
});

// GET single order with embedded items
app.get('/api/orders/:id', (req, res) => {
  try {
    const orderId = Number(req.params.id);
    const order = getOrderWithItems(orderId);
    if (!order) return res.status(404).json({ error: 'Order not found' });
    res.json(order);
  } catch (err) {
    console.error('GET /api/orders/:id failed:', err);
    res.status(500).json({ error: 'Failed to fetch order' });
  }
});

// Update an existing order in-place (same ID). If `touchTimestamp` is true, bump createdAt.
app.put('/api/orders/:id', (req, res) => {
  const orderId = Number(req.params.id);
  const { customerName, notes, items: payloadItems, touchTimestamp } = req.body || {};

  if (!orderId || !customerName || !Array.isArray(payloadItems) || payloadItems.length === 0) {
    return res.status(400).json({ error: 'Invalid payload: require customerName and non-empty items[]' });
  }

  try {
    const exists = db.prepare(`SELECT id FROM orders WHERE id = ?`).get(orderId);
    if (!exists) return res.status(404).json({ error: 'Order not found' });

    // Resolve itemNumber -> itemId and compute totalQuantity
    const findItem = db.prepare(`SELECT id FROM items WHERE itemNumber = ?`);
    const inserts = [];
    let totalQuantity = 0;

    for (const it of payloadItems) {
      const itemNumber = (it.itemNumber || '').trim();
      const quantity = Number(it.quantity) || 0;
      if (!itemNumber || quantity <= 0) continue;

      const found = findItem.get(itemNumber);
      if (!found) {
        return res.status(400).json({ error: `Item not found: ${itemNumber}` });
      }
      inserts.push({ itemId: found.id, quantity });
      totalQuantity += quantity;
    }

    if (inserts.length === 0) {
      return res.status(400).json({ error: 'No valid items after validation' });
    }

    const updateHeader = touchTimestamp
      ? db.prepare(`UPDATE orders SET customerName = ?, notes = ?, totalQuantity = ?, createdAt = datetime('now') WHERE id = ?`)
      : db.prepare(`UPDATE orders SET customerName = ?, notes = ?, totalQuantity = ? WHERE id = ?`);

    const deleteItems = db.prepare(`DELETE FROM order_items WHERE orderId = ?`);
    const insertItem  = db.prepare(`INSERT INTO order_items (orderId, itemId, quantity) VALUES (?, ?, ?)`);

    const tx = db.transaction(() => {
      updateHeader.run(customerName, notes || '', totalQuantity, orderId);
      deleteItems.run(orderId);
      for (const row of inserts) {
        insertItem.run(orderId, row.itemId, row.quantity);
      }
    });

    tx();

    const updated = getOrderWithItems(orderId);
    res.status(200).json(updated);
  } catch (err) {
    console.error('PUT /api/orders/:id failed:', err);
    res.status(500).json({ error: 'Failed to update order' });
  }
});

// =====================
// Items Routes
// =====================
app.get('/api/items', (req, res) => {
  res.json(items.getAllItems());
});

app.get('/api/items/:id', (req, res) => {
  const item = items.getItemById(req.params.id);
  if (item) res.json(item);
  else res.status(404).json({ error: 'Item not found' });
});

app.post('/api/items', (req, res) => {
  try {
    const id = items.addItem(req.body);
    res.json({ id });
  } catch (err) {
    console.error('Error adding item:', err);
    res.status(500).json({ error: 'Failed to save item' });
  }
});

app.delete('/api/items/:id', (req, res) => {
  items.deleteItem(req.params.id);
  res.json({ success: true });
});

// =====================
// Variants Routes
// =====================
app.get('/api/variants', (req, res) => {
  res.json(variants.getAllVariants());
});

app.get('/api/variants/:id', (req, res) => {
  const variant = variants.getVariantById(req.params.id);
  if (variant) res.json(variant);
  else res.status(404).json({ error: 'Variant not found' });
});

app.post('/api/variants', (req, res) => {
  const id = variants.addVariant(req.body);
  res.json({ id });
});

app.put('/api/variants/:id', (req, res) => {
  variants.updateVariant(req.params.id, req.body);
  res.json({ success: true });
});

app.delete('/api/variants/:id', (req, res) => {
  variants.deleteVariant(req.params.id);
  res.json({ success: true });
});

// =====================
// Create New Order
// =====================
// NOTE: This route currently decrements inventory immediately, matching your existing code.
// If you want to move inventory deduction to a separate "process" step, we can change this later.
app.post('/api/orders', (req, res) => {
  const { customerName, items: orderItems, notes } = req.body;

  if (!Array.isArray(orderItems) || orderItems.length === 0) {
    return res.status(400).json({ error: 'No items in order' });
  }

  // Resolve itemNumbers to itemIds, compute totalQuantity
  const findItemId = db.prepare(`SELECT id FROM items WHERE itemNumber = ?`);
  const insertOrder = db.prepare(`
    INSERT INTO orders (customerName, totalQuantity, notes)
    VALUES (?, ?, ?)
  `);
  const insertOrderItem = db.prepare(`
    INSERT INTO order_items (orderId, itemId, quantity)
    VALUES (?, ?, ?)
  `);
  const updateInventory = db.prepare(`
    UPDATE items SET inventory = inventory - ? WHERE id = ?
  `);

  try {
    // Map to itemIds first (validate all)
    const mapped = [];
    let totalQuantity = 0;
    for (const item of orderItems) {
      const found = findItemId.get(item.itemNumber);
      if (!found) {
        return res.status(400).json({ error: `Item not found: ${item.itemNumber}` });
      }
      const qty = Number(item.quantity) || 0;
      if (qty <= 0) continue;
      totalQuantity += qty;
      mapped.push({ itemId: found.id, quantity: qty });
    }

    if (mapped.length === 0) {
      return res.status(400).json({ error: 'No valid items after validation' });
    }

    const tx = db.transaction(() => {
      const info = insertOrder.run(customerName || '', totalQuantity, notes || '');
      const orderId = info.lastInsertRowid;

      for (const row of mapped) {
        insertOrderItem.run(orderId, row.itemId, row.quantity);
        updateInventory.run(row.quantity, row.itemId);
      }

      // Return the new order id
      res.json({ success: true, id: orderId });
    });

    tx();
  } catch (err) {
    console.error('POST /api/orders failed:', err);
    res.status(500).json({ error: 'Failed to create order' });
  }
});

// =====================
// Delete Order Route
// =====================
app.delete('/api/orders/:id', (req, res) => {
  const id = Number(req.params.id);
  // If you need to restore inventory on delete, add it here.
  db.prepare('DELETE FROM order_items WHERE orderId = ?').run(id);
  db.prepare('DELETE FROM orders WHERE id = ?').run(id);
  res.json({ success: true });
});

// =====================
// Server Start
// =====================
const PORT = 5000;
app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});
