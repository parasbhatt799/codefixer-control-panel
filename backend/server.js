require('dotenv').config();
const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const axios = require('axios');
const path = require('path');
const https = require('https');
const os = require('os');
const fs = require('fs');
const db = require('./database');
const whatsappService = require('./whatsapp');

const app = express();
const PORT = process.env.PORT || 5000;

// Custom HTTPS agent to bypass SSL verification for local self-signed https endpoints
const sslAgent = new https.Agent({
  rejectUnauthorized: false
});

// Increase JSON body limit to 10MB to support Base64 QR code image uploads
app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ limit: '10mb', extended: true }));
// Serve static frontend files
app.use(express.static(path.join(__dirname, '../frontend')));

// JWT Configuration
const jwt = require('jsonwebtoken');
const JWT_SECRET = process.env.JWT_SECRET || 'codefixer_superadmin_fallback_secret_key_2026';

// Auth Guard Middleware with Stateless Cryptographic JWT Verification
function authGuard(req, res, next) {
  // Allow public routes and CORS preflights:
  if (
    req.method === 'OPTIONS' ||
    req.path === '/auth/login' || 
    req.path === '/clients/my-status' || 
    (req.path === '/fund-requests' && req.method === 'POST') ||
    (req.path.startsWith('/fund-requests/') && req.path.endsWith('/invoice') && req.method === 'GET')
  ) {
    return next();
  }

  let token = req.headers['authorization'] || req.query.token;
  if (!token) {
    return res.status(401).json({ error: 'Unauthorized. Token missing. Please login.' });
  }

  if (typeof token === 'string' && token.startsWith('Bearer ')) {
    token = token.slice(7);
  }

  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    req.admin = decoded; // { id, username, role, iat, exp }
    return next();
  } catch (err) {
    return res.status(401).json({ error: 'Unauthorized. Session expired or invalid. Please login.' });
  }
}

// Role-Based Access Control Guard
function roleGuard(allowedRoles = ['super_admin']) {
  return (req, res, next) => {
    if (!req.admin || !allowedRoles.includes(req.admin.role)) {
      return res.status(403).json({ error: 'Forbidden: Insufficient role permissions for this operation.' });
    }
    next();
  };
}

// Apply authGuard on all api routes
app.use('/api', authGuard);

// Admin Alert Phone Numbers Storage (Multi-admin WhatsApp notification support)
const ADMIN_PHONES_FILE = path.join(__dirname, 'admin_phones.json');

function getAdminAlertPhones() {
  try {
    if (fs.existsSync(ADMIN_PHONES_FILE)) {
      const data = JSON.parse(fs.readFileSync(ADMIN_PHONES_FILE, 'utf8'));
      if (Array.isArray(data) && data.length > 0) return data;
    }
  } catch (e) {}

  const envPhones = process.env.ADMIN_WHATSAPP_PHONES || process.env.ADMIN_WHATSAPP_PHONE;
  if (envPhones) {
    return envPhones.split(',').map(s => s.trim()).filter(Boolean);
  }
  return [];
}

function saveAdminAlertPhones(phones) {
  fs.writeFileSync(ADMIN_PHONES_FILE, JSON.stringify(phones, null, 2), 'utf8');
}

// -------------------------------------------------------------
// AUTHENTICATION API ROUTES
// -------------------------------------------------------------

// Admin login verification (Validates username/password with Bcrypt & issues JWT)
app.post('/api/auth/login', async (req, res) => {
  const { username, password } = req.body;
  if (!username || !password) {
    return res.status(400).json({ error: 'Username and password are required' });
  }

  try {
    const admin = await db.validateAdmin(username, password);
    if (!admin) {
      return res.status(401).json({ error: 'Invalid username or password' });
    }

    const role = admin.role || 'super_admin';

    // Sign cryptographic 7-day JWT
    const token = jwt.sign(
      {
        id: admin.id,
        username: admin.username,
        role: role
      },
      JWT_SECRET,
      { expiresIn: '7d' }
    );

    // Record audit log
    db.logAuditAction({
      admin: admin.username,
      action: 'ADMIN_LOGIN',
      details: `Successful login with role: ${role}`,
      ip: req.ip || req.connection.remoteAddress
    }).catch(e => console.error('Audit log error:', e.message));

    res.json({
      success: true,
      token,
      username: admin.username,
      role: role
    });
  } catch (error) {
    res.status(500).json({ error: 'Failed to authenticate admin credentials' });
  }
});

// Admin logout
app.post('/api/auth/logout', (req, res) => {
  if (req.admin) {
    db.logAuditAction({
      admin: req.admin.username,
      action: 'ADMIN_LOGOUT',
      details: 'Admin logged out',
      ip: req.ip || req.connection.remoteAddress
    }).catch(e => console.error('Audit log error:', e.message));
  }
  res.json({ success: true, message: 'Logged out successfully' });
});

// Get current logged-in admin profile & role
app.get('/api/auth/me', (req, res) => {
  res.json({ admin: req.admin });
});

// Helper: Dispatch Webhook Status to Client Panel
async function sendWebhookToggle(client, is_active) {
  const payload = {
    is_active: is_active,
    timestamp: Date.now()
  };
  const payloadString = JSON.stringify(payload);
  
  const signature = crypto
    .createHmac('sha256', client.webhook_secret)
    .update(payloadString)
    .digest('hex');

  try {
    console.log(`Sending webhook status update to ${client.name} (${client.webhook_url}) | status = ${is_active}...`);
    const response = await axios.post(client.webhook_url, payload, {
      headers: {
        'Content-Type': 'application/json',
        'X-SuperAdmin-Signature': signature
      },
      httpsAgent: sslAgent,
      timeout: 4000 // 4 seconds timeout
    });
    return response.status === 200;
  } catch (error) {
    console.error(`Webhook dispatch failed for ${client.name}:`, error.message);
    return false;
  }
}

// -------------------------------------------------------------
// CLIENT PROFILE API ROUTES
// -------------------------------------------------------------

function buildApprovedFundsStats(fundRequests) {
  const now = new Date();
  const currentYear = now.getFullYear();
  const currentMonth = now.getMonth();
  const statsByClientId = {};
  let totalApprovedAmount = 0;
  let totalApprovedCount = 0;
  let thisMonthApprovedAmount = 0;

  (fundRequests || []).forEach(req => {
    if (req.status !== 'approved') return;
    const amount = parseFloat(req.amount) || 0;
    totalApprovedAmount += amount;
    totalApprovedCount += 1;

    const reqDate = req.created_at ? new Date(req.created_at) : null;
    const isThisMonth = reqDate && reqDate.getFullYear() === currentYear && reqDate.getMonth() === currentMonth;
    if (isThisMonth) {
      thisMonthApprovedAmount += amount;
    }

    if (req.client_id) {
      if (!statsByClientId[req.client_id]) {
        statsByClientId[req.client_id] = {
          approved_total: 0,
          approved_count: 0,
          approved_this_month: 0
        };
      }
      statsByClientId[req.client_id].approved_total += amount;
      statsByClientId[req.client_id].approved_count += 1;
      if (isThisMonth) {
        statsByClientId[req.client_id].approved_this_month += amount;
      }
    }
  });

  return {
    totalApprovedAmount,
    totalApprovedCount,
    thisMonthApprovedAmount,
    statsByClientId
  };
}

// Get all client configurations (enriched with per-portal approved fund totals)
app.get('/api/clients', async (req, res) => {
  try {
    const [clients, fundRequests] = await Promise.all([
      db.getClients(),
      db.getFundRequestsSummary()
    ]);
    const { statsByClientId } = buildApprovedFundsStats(fundRequests);
    const enriched = clients.map(client => {
      const s = statsByClientId[client.id] || {
        approved_total: 0,
        approved_count: 0,
        approved_this_month: 0
      };
      return {
        ...client,
        approved_total: s.approved_total,
        approved_count: s.approved_count,
        approved_this_month: s.approved_this_month
      };
    });
    res.json(enriched);
  } catch (error) {
    res.status(500).json({ error: 'Failed to retrieve clients from Supabase' });
  }
});

// Get active status and active payment QR code details for a client panel (Dynamic Lookup by UUID or Domain!)
app.get('/api/clients/my-status', async (req, res) => {
  const clientId = req.headers['x-client-identifier'];
  const clientDomain = req.headers['x-client-domain'] || req.query.domain;
  
  if (!clientId && !clientDomain) {
    return res.status(400).json({ error: 'Missing X-Client-Identifier or X-Client-Domain/domain parameter' });
  }

  try {
    let client = null;
    
    // 1. Try fetching by Client ID (if it is a valid UUID)
    if (clientId) {
      const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(clientId);
      if (isUuid) {
        client = await db.getClientById(clientId);
      }
    }

    // 2. Fallback: Try fetching by Domain matching
    if (!client && clientDomain) {
      const cleanDomain = clientDomain.trim().replace(/\/$/, '').toLowerCase();
      const clients = await db.getClients();
      client = clients.find(c => {
        const dbDomain = c.domain.trim().replace(/\/$/, '').toLowerCase();
        return dbDomain.includes(cleanDomain) || cleanDomain.includes(dbDomain);
      });
    }

    if (!client) {
      return res.status(404).json({ error: 'Client not registered' });
    }

    // Fetch currently active payment QR code configuration and recent fund requests
    const [activePayment, fundRequests] = await Promise.all([
      db.getActivePaymentMethod(),
      db.getFundRequestsByClientId(client.id)
    ]);

    res.json({
      client_id: client.id, // Dynamically resolved Client UUID
      name: client.name,
      domain: client.domain,
      is_active: client.is_active,
      expires_at: client.expires_at,
      grace_days: client.grace_days,
      monthly_fee: client.monthly_fee,
      half_yearly_fee: client.half_yearly_fee,
      yearly_fee: client.yearly_fee,
      
      // Active payment configuration
      active_payment_method: activePayment ? {
        name: activePayment.name,
        upi_id: activePayment.upi_id,
        qr_image_data: activePayment.qr_image_data
      } : null,

      // Client's recent fund/payment requests
      fund_requests: fundRequests.map(item => ({
        id: item.id,
        transaction_id: item.transaction_id,
        status: item.status,
        amount: item.amount,
        plan_type: item.plan_type,
        created_at: item.created_at
      }))
    });
  } catch (error) {
    console.error('my-status lookup failed:', error.message);
    res.status(500).json({ error: 'Failed to retrieve status and QR configuration' });
  }
});

// Add a new client
app.post('/api/clients', async (req, res) => {
  const { name, domain, webhook_url, webhook_secret, monthly_fee, half_yearly_fee, yearly_fee, grace_days, expires_at, phone } = req.body;
  
  if (!name || !domain || !webhook_url) {
    return res.status(400).json({ error: 'Name, Domain, and Webhook URL are required' });
  }

  try {
    const newClient = await db.addClient({
      name,
      domain,
      webhook_url,
      webhook_secret,
      monthly_fee,
      half_yearly_fee,
      yearly_fee,
      grace_days,
      expires_at,
      phone
    });

    db.logAuditAction({
      admin: req.admin?.username || 'admin',
      action: 'CLIENT_CREATED',
      client_name: newClient.name,
      details: `Created client: ${newClient.name} (${newClient.domain})`,
      ip: req.ip || req.connection.remoteAddress
    }).catch(() => {});

    res.status(201).json(newClient);
  } catch (error) {
    res.status(500).json({ error: 'Failed to add client to Supabase' });
  }
});

// Toggle Client Status and Dispatch Webhook
app.post('/api/clients/:id/toggle', async (req, res) => {
  const { id } = req.params;
  const { is_active } = req.body;

  if (is_active === undefined) {
    return res.status(400).json({ error: 'is_active field is required' });
  }

  const client = await db.getClientById(id);
  if (!client) {
    return res.status(404).json({ error: 'Client not found' });
  }

  // Update in database (un-synced status temporarily)
  await db.updateClientStatus(id, is_active);

  // Dispatch webhook request to client server
  const success = await sendWebhookToggle(client, is_active);

  db.logAuditAction({
    admin: req.admin?.username || 'admin',
    action: is_active ? 'CLIENT_ACTIVATED' : 'CLIENT_SUSPENDED',
    client_name: client.name,
    details: `Status set to ${is_active ? 'Active 🟢' : 'Suspended 🛑'}. Webhook synced: ${success}`,
    ip: req.ip || req.connection.remoteAddress
  }).catch(() => {});

  if (success) {
    const now = new Date().toISOString();
    const updatedClient = await db.updateClientStatus(id, is_active, now);
    return res.json({ 
      success: true, 
      message: 'Status updated and client synchronized successfully',
      client: updatedClient 
    });
  } else {
    const updatedClient = await db.getClientById(id);
    return res.json({
      success: false,
      error: 'Webhook sync failed. Status updated locally but client panel is out-of-sync.',
      client: updatedClient
    });
  }
});

// Update a client's configuration details
app.put('/api/clients/:id', async (req, res) => {
  const { id } = req.params;
  const { name, domain, webhook_url, webhook_secret, monthly_fee, half_yearly_fee, yearly_fee, grace_days, expires_at, phone } = req.body;

  if (!name || !domain || !webhook_url || !webhook_secret) {
    return res.status(400).json({ error: 'Name, Domain, Webhook URL, and Webhook Secret are required' });
  }

  try {
    const client = await db.getClientById(id);
    if (!client) {
      return res.status(404).json({ error: 'Client not found' });
    }
    const updatedClient = await db.updateClient(id, {
      name,
      domain,
      webhook_url,
      webhook_secret,
      monthly_fee,
      half_yearly_fee,
      yearly_fee,
      grace_days,
      expires_at,
      phone
    });

    db.logAuditAction({
      admin: req.admin?.username || 'admin',
      action: 'CLIENT_UPDATED',
      client_name: updatedClient.name,
      details: `Updated subscription & grace parameters (Grace: ${grace_days}d)`,
      ip: req.ip || req.connection.remoteAddress
    }).catch(() => {});

    res.json({ success: true, message: 'Client updated successfully', client: updatedClient });
  } catch (error) {
    res.status(500).json({ error: 'Failed to update client details in Supabase' });
  }
});

// Update custom key-value notes for a client (stored in Supabase `notes` jsonb column)
app.put('/api/clients/:id/notes', async (req, res) => {
  const { id } = req.params;
  const { notes } = req.body;

  if (!Array.isArray(notes)) {
    return res.status(400).json({ error: 'notes must be an array of { label, value } objects' });
  }

  try {
    const client = await db.getClientById(id);
    if (!client) {
      return res.status(404).json({ error: 'Client not found' });
    }

    const updatedClient = await db.updateClientNotes(id, notes);

    db.logAuditAction({
      admin: req.admin?.username || 'admin',
      action: 'CLIENT_UPDATED',
      client_name: updatedClient.name,
      details: `Updated custom notes (${updatedClient.notes.length} fields)`,
      ip: req.ip || req.connection.remoteAddress
    }).catch(() => {});

    res.json({ success: true, message: 'Client notes updated successfully', client: updatedClient });
  } catch (error) {
    res.status(500).json({ error: `Failed to update client notes in Supabase: ${error.message}` });
  }
});

// Delete a client (Protected: super_admin only)
app.delete('/api/clients/:id', roleGuard(['super_admin']), async (req, res) => {
  const { id } = req.params;
  try {
    const client = await db.getClientById(id);
    if (!client) {
      return res.status(404).json({ error: 'Client not found' });
    }
    await db.deleteClient(id);

    db.logAuditAction({
      admin: req.admin?.username || 'admin',
      action: 'CLIENT_DELETED',
      client_name: client.name,
      details: `Permanently deleted client: ${client.name}`,
      ip: req.ip || req.connection.remoteAddress
    }).catch(() => {});

    res.json({ success: true, message: 'Client deleted successfully' });
  } catch (error) {
    res.status(500).json({ error: 'Failed to delete client from Supabase' });
  }
});


// -------------------------------------------------------------
// FUND REQUESTS API ROUTES
// -------------------------------------------------------------

// List all fund/payment requests (metadata only; receipt fetched on demand)
app.get('/api/fund-requests', async (req, res) => {
  try {
    const requests = await db.getFundRequests();
    res.json(requests);
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch fund requests from Supabase' });
  }
});

// Fetch receipt_url on demand for a single fund request (keeps bulk list lightweight)
app.get('/api/fund-requests/:id/receipt', async (req, res) => {
  try {
    const request = await db.getFundRequestById(req.params.id);
    if (!request) {
      return res.status(404).json({ error: 'Fund request not found' });
    }
    res.json({ receipt_url: request.receipt_url || '' });
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch receipt' });
  }
});

// Submit a new fund/payment request (called by client panel when suspended)
app.post('/api/fund-requests', async (req, res) => {
  const { client_id, amount, transaction_id, receipt_url, plan_type } = req.body;

  if (!client_id || !amount || !transaction_id || !receipt_url) {
    return res.status(400).json({ error: 'client_id, amount, transaction_id, and receipt_url are required' });
  }

  try {
    const client = await db.getClientById(client_id);
    if (!client) {
      return res.status(404).json({ error: 'Invalid client_id' });
    }

    const newRequest = await db.addFundRequest({
      client_id,
      amount,
      transaction_id,
      receipt_url,
      plan_type // 'monthly', 'half_yearly', 'yearly'
    });

    // Alert Super Admin(s) on WhatsApp (supports multiple admin numbers)
    let adminPhoneList = getAdminAlertPhones();
    if (adminPhoneList.length === 0 && whatsappService.userInfo?.phone) {
      adminPhoneList = [whatsappService.userInfo.phone];
    }

    if (adminPhoneList.length > 0) {
      const planLabel = plan_type === 'yearly' ? 'Yearly' : (plan_type === 'half_yearly' ? '6-Month' : 'Monthly');
      const adminAlertMsg = `💰 *New Payment Request Submitted!*\n\n` +
        `• *Client:* ${client.name}\n` +
        `• *Plan:* ${planLabel}\n` +
        `• *Amount:* ₹${amount}\n` +
        `• *Transaction ID:* ${transaction_id}\n\n` +
        `Please review and approve in the Super Admin Panel.\n\n` +
        `*CodeFixer Team*`;

      for (const phone of adminPhoneList) {
        whatsappService.sendTextMessage(phone, adminAlertMsg)
          .catch(e => console.error(`[WhatsApp Admin Alert Error for ${phone}]:`, e.message));
      }
    }

    res.status(201).json(newRequest);
  } catch (error) {
    res.status(500).json({ error: 'Failed to submit fund request to Supabase' });
  }
});

// Approve a payment/fund request and extend client subscription (with Advance Payment Logic)
app.post('/api/fund-requests/:id/approve', async (req, res) => {
  const { id } = req.params;

  try {
    const request = await db.getFundRequestById(id);
    if (!request) {
      return res.status(404).json({ error: 'Fund request not found' });
    }

    if (request.status !== 'pending') {
      return res.status(400).json({ error: `Request is already ${request.status}` });
    }

    const client = await db.getClientById(request.client_id);
    if (!client) {
      return res.status(404).json({ error: 'Client associated with this request not found' });
    }

    // ADVANCE PAYMENT CALCULATION:
    let daysToAdd = 30; // default monthly
    if (request.plan_type === 'half_yearly') daysToAdd = 180;
    if (request.plan_type === 'yearly') daysToAdd = 365;

    const currentExpires = new Date(client.expires_at);
    const now = new Date();

    const baseDate = currentExpires > now ? currentExpires : now;
    const newExpires = new Date(baseDate.getTime() + (daysToAdd * 24 * 60 * 60 * 1000));

    // 1. Update expires_at date in Supabase
    await db.updateClient(client.id, {
      ...client,
      expires_at: newExpires.toISOString()
    });

    // 2. Set client status to active in database
    await db.updateClientStatus(client.id, true);

    // 3. Mark fund request as approved
    const updatedRequest = await db.updateFundRequestStatus(id, 'approved');

    // 4. Dispatch webhook to client panel to turn it back ON
    const success = await sendWebhookToggle(client, true);
    if (success) {
      await db.updateClientStatus(client.id, true, new Date().toISOString());
    }

    // 5. Send Payment Approval Confirmation WhatsApp to Client
    if (client.phone) {
      const planName = request.plan_type === 'yearly' ? 'Yearly Plan' : (request.plan_type === 'half_yearly' ? '6-Month Plan' : 'Monthly Plan');
      const clientMsg = `✅ *Payment Approved & Service Active!*\n\n` +
        `Hello *${client.name}*,\n\n` +
        `Your payment of *₹${request.amount}* for the *${planName}* has been verified and approved successfully.\n\n` +
        `📅 *New Expiry Date:* ${newExpires.toLocaleDateString('en-US', { day: 'numeric', month: 'short', year: 'numeric' })}\n` +
        `⏳ *Extension Added:* +${daysToAdd} days\n` +
        `🟢 *Status:* Active (Service fully operational)\n\n` +
        `Thank you for your business!\n` +
        `*CodeFixer Team*`;
      whatsappService.sendTextMessage(client.phone, clientMsg).catch(e => console.error('[WhatsApp Client Approval Error]:', e.message));
    }

    db.logAuditAction({
      admin: req.admin?.username || 'admin',
      action: 'PAYMENT_APPROVED',
      client_name: client.name,
      details: `Approved ₹${request.amount} for ${planName} (UTR: ${request.transaction_id}). Extended by ${daysToAdd} days.`,
      ip: req.ip || req.connection.remoteAddress
    }).catch(() => {});

    res.json({
      success: true,
      message: `Request approved. Client extended by ${daysToAdd} days. New expiry: ${newExpires.toLocaleString()}`,
      request: updatedRequest
    });

  } catch (error) {
    console.error('Approval execution error:', error.message);
    res.status(500).json({ error: 'Failed to execute approval process' });
  }
});

// Reject a payment/fund request
app.post('/api/fund-requests/:id/reject', async (req, res) => {
  const { id } = req.params;

  try {
    const request = await db.getFundRequestById(id);
    if (!request) {
      return res.status(404).json({ error: 'Fund request not found' });
    }

    if (request.status !== 'pending') {
      return res.status(400).json({ error: `Request is already ${request.status}` });
    }

    const updatedRequest = await db.updateFundRequestStatus(id, 'rejected');

    db.logAuditAction({
      admin: req.admin?.username || 'admin',
      action: 'PAYMENT_REJECTED',
      client_name: 'Client ' + request.client_id,
      details: `Rejected payment request of ₹${request.amount} (UTR: ${request.transaction_id})`,
      ip: req.ip || req.connection.remoteAddress
    }).catch(() => {});

    res.json({ success: true, message: 'Request rejected successfully', request: updatedRequest });
  } catch (error) {
    res.status(500).json({ error: 'Failed to reject fund request' });
  }
});

// -------------------------------------------------------------
// INVOICE GENERATOR & ANALYTICS API ROUTES
// -------------------------------------------------------------

// Generate / View Printable HTML / JSON Invoice for a Payment Request
app.get('/api/fund-requests/:id/invoice', async (req, res) => {
  const { id } = req.params;

  try {
    const request = await db.getFundRequestById(id);
    if (!request) {
      return res.status(404).json({ error: 'Payment request not found' });
    }

    const client = await db.getClientById(request.client_id);
    const invoiceNumber = `INV-${new Date(request.created_at).getFullYear()}-${request.id.slice(0, 8).toUpperCase()}`;
    const invoiceDate = new Date(request.created_at).toLocaleDateString('en-US', { day: 'numeric', month: 'short', year: 'numeric' });
    const planLabel = request.plan_type === 'yearly' ? 'Yearly Subscription (12 Months)' : (request.plan_type === 'half_yearly' ? '6-Month Subscription (6 Months)' : 'Monthly Subscription (1 Month)');
    const amountNum = parseFloat(request.amount) || 0;

    // Support JSON format request
    if (req.query.format === 'json') {
      return res.json({
        invoiceNumber,
        invoiceDate,
        status: request.status,
        client: {
          name: client?.name || 'Client',
          domain: client?.domain || '',
          phone: client?.phone || ''
        },
        plan: planLabel,
        amount: amountNum,
        transactionId: request.transaction_id,
        receiptUrl: request.receipt_url
      });
    }

    // Return Standalone Printable HTML Invoice (with Live Interactive Inline Editing & GST toggle)
    const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Invoice #${invoiceNumber} - CodeFixer</title>
  <link href="https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700;800&display=swap" rel="stylesheet">
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; font-family: 'Plus Jakarta Sans', sans-serif; }
    body { background: #0b1120; color: #1e293b; display: flex; flex-direction: column; align-items: center; min-height: 100vh; padding: 2rem 1rem; }
    
    .actions-bar {
      width: 100%;
      max-width: 800px;
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 0.85rem;
      gap: 0.5rem;
      flex-wrap: wrap;
    }
    .actions-bar button {
      cursor: pointer;
      font-weight: 600;
      border: none;
      padding: 0.65rem 1.15rem;
      border-radius: 8px;
      font-size: 0.85rem;
      display: inline-flex;
      align-items: center;
      gap: 0.4rem;
      transition: all 0.2s ease;
    }
    .print-btn { background: #3b82f6; color: white; box-shadow: 0 4px 12px rgba(59, 130, 246, 0.4); }
    .print-btn:hover { background: #2563eb; }
    .close-btn { background: rgba(255, 255, 255, 0.1); color: #cbd5e1; }
    .close-btn:hover { background: rgba(255, 255, 255, 0.2); }

    .edit-banner {
      display: none;
      background: #1e293b;
      border: 1px solid #3b82f6;
      color: #93c5fd;
      padding: 0.75rem 1.25rem;
      border-radius: 10px;
      font-size: 0.85rem;
      margin-bottom: 1.25rem;
      width: 100%;
      max-width: 800px;
      align-items: center;
      justify-content: space-between;
      box-shadow: 0 4px 16px rgba(59, 130, 246, 0.2);
    }

    .is-editing .editable {
      outline: 2px dashed #3b82f6 !important;
      outline-offset: 3px;
      background: rgba(59, 130, 246, 0.05);
      border-radius: 4px;
      padding: 1px 4px;
      cursor: text;
    }
    .is-editing .editable:hover {
      background: rgba(59, 130, 246, 0.12);
    }

    .invoice-card {
      background: #ffffff;
      width: 100%;
      max-width: 800px;
      border-radius: 16px;
      box-shadow: 0 20px 40px rgba(0, 0, 0, 0.4);
      padding: 3rem;
      position: relative;
      transition: border 0.2s ease;
    }

    .header-row { display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 2px solid #f1f5f9; padding-bottom: 2rem; margin-bottom: 2rem; }
    .brand-logo { font-size: 1.8rem; font-weight: 800; color: #0f172a; letter-spacing: -0.5px; }
    .brand-logo span { color: #3b82f6; }
    .brand-sub { color: #64748b; font-size: 0.85rem; margin-top: 0.2rem; }

    .invoice-meta { text-align: right; }
    .invoice-title { font-size: 1.8rem; font-weight: 800; color: #0f172a; text-transform: uppercase; letter-spacing: 1px; }
    .invoice-no { font-size: 0.95rem; font-weight: 700; color: #3b82f6; margin-top: 0.2rem; }
    .invoice-date { font-size: 0.85rem; color: #64748b; margin-top: 0.2rem; }

    .details-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 2rem; margin-bottom: 2.5rem; }
    .details-box h4 { font-size: 0.75rem; text-transform: uppercase; color: #94a3b8; letter-spacing: 0.8px; margin-bottom: 0.5rem; font-weight: 700; }
    .details-box .entity-name { font-size: 1.1rem; font-weight: 700; color: #0f172a; }
    .details-box p { font-size: 0.85rem; color: #475569; line-height: 1.5; margin-top: 0.2rem; }

    .paid-stamp {
      position: absolute;
      top: 9.5rem;
      right: 3rem;
      border: 3px solid #10b981;
      color: #10b981;
      font-size: 1.2rem;
      font-weight: 800;
      padding: 0.35rem 1rem;
      border-radius: 8px;
      text-transform: uppercase;
      letter-spacing: 2px;
      transform: rotate(-10deg);
      background: rgba(16, 185, 129, 0.06);
    }

    table { width: 100%; border-collapse: collapse; margin-bottom: 2rem; }
    th { background: #f8fafc; color: #475569; font-size: 0.78rem; text-transform: uppercase; letter-spacing: 0.6px; font-weight: 700; padding: 0.85rem 1rem; text-align: left; border-bottom: 2px solid #e2e8f0; }
    td { padding: 1.2rem 1rem; font-size: 0.9rem; color: #1e293b; border-bottom: 1px solid #f1f5f9; }
    .text-right { text-align: right; }

    .summary-box { width: 330px; margin-left: auto; margin-bottom: 2.5rem; }
    .summary-row { display: flex; justify-content: space-between; padding: 0.4rem 0; font-size: 0.9rem; color: #64748b; }
    .summary-row.total { border-top: 2px solid #0f172a; padding-top: 0.75rem; margin-top: 0.5rem; font-size: 1.25rem; font-weight: 800; color: #0f172a; }

    .payment-info-box { background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px; padding: 1.25rem; font-size: 0.85rem; margin-bottom: 2rem; }
    .payment-info-box h5 { font-size: 0.8rem; font-weight: 700; color: #0f172a; margin-bottom: 0.5rem; text-transform: uppercase; letter-spacing: 0.5px; }

    .footer-note { text-align: center; border-top: 1px solid #f1f5f9; padding-top: 1.5rem; font-size: 0.8rem; color: #94a3b8; }

    @media print {
      body { background: white; padding: 0; }
      .actions-bar, .edit-banner { display: none !important; }
      .invoice-card { box-shadow: none; max-width: 100%; border-radius: 0; padding: 1.5cm; }
      .editable { outline: none !important; background: transparent !important; }
    }
  </style>
</head>
<body>
  <div class="actions-bar">
    <div style="display: flex; gap: 0.5rem; align-items: center; flex-wrap: wrap;">
      <button class="close-btn" onclick="window.close()">✕ Close</button>
      <button id="edit-toggle-btn" onclick="toggleEditMode()" style="background: rgba(59, 130, 246, 0.15); color: #60a5fa; border: 1px solid rgba(59, 130, 246, 0.3);">
        <span>✏️ Edit Details</span>
      </button>
      <button id="gst-toggle-btn" onclick="toggleGST()" style="background: rgba(168, 85, 247, 0.15); color: #c084fc; border: 1px solid rgba(168, 85, 247, 0.3);">
        <span>🧾 Add GST (18%)</span>
      </button>
    </div>
    <button class="print-btn" onclick="window.print()">🖨️ Print / Download PDF</button>
  </div>

  <div id="edit-banner" class="edit-banner">
    <span>✏️ <strong>Live Edit Mode:</strong> Click on any client name, address, GSTIN, description, or amount directly on the invoice to customize before printing!</span>
    <button onclick="toggleEditMode()" style="background: #3b82f6; color: white; border: none; padding: 0.3rem 0.75rem; border-radius: 6px; cursor: pointer; font-size: 0.8rem; font-weight: 700;">Done Editing ✓</button>
  </div>

  <div class="invoice-card">
    <div class="paid-stamp editable">PAID ✓</div>

    <div class="header-row">
      <div>
        <div class="brand-logo editable">Code<span>Fixer</span></div>
        <div class="brand-sub editable">Cloud Infrastructure & Software Panel Maintenance</div>
        <div class="brand-sub editable">Web: codefixer.in | Email: support@codefixer.in</div>
      </div>
      <div class="invoice-meta">
        <div class="invoice-title editable">Invoice</div>
        <div class="invoice-no editable">#${invoiceNumber}</div>
        <div class="invoice-date editable">Date: ${invoiceDate}</div>
      </div>
    </div>

    <div class="details-grid">
      <div class="details-box">
        <h4>Billed To:</h4>
        <div class="entity-name editable">${client?.name || 'Client'}</div>
        <p class="editable"><strong>Host:</strong> ${client?.domain || 'N/A'}</p>
        <p class="editable"><strong>Phone:</strong> ${client?.phone || 'N/A'}</p>
        <p class="editable"><strong>Client ID:</strong> ${request.client_id}</p>
        <p class="editable" style="color: #64748b; font-style: italic;">(Click to add GSTIN / Address)</p>
      </div>
      <div class="details-box" style="text-align: right;">
        <h4>Issued By:</h4>
        <div class="entity-name editable">CodeFixer Technologies</div>
        <p class="editable">Software Maintenance & System Hosting Solutions</p>
        <p class="editable">Automated Billing Department</p>
        <p class="editable" style="color: #64748b; font-style: italic;">GSTIN: Non-GST / Unregistered</p>
      </div>
    </div>

    <table>
      <thead>
        <tr>
          <th>Description</th>
          <th>Plan Type</th>
          <th class="text-right">Rate</th>
          <th class="text-right">Amount</th>
        </tr>
      </thead>
      <tbody>
        <tr>
          <td>
            <strong class="editable">System Maintenance & Server Hosting Subscription</strong>
            <div class="editable" style="font-size: 0.8rem; color: #64748b; margin-top: 0.2rem;">Full API synchronization, uptime monitoring & priority support for ${client?.name || 'domain'}.</div>
          </td>
          <td class="editable" id="plan-label-val">${planLabel}</td>
          <td class="text-right editable" id="rate-val">₹${amountNum.toLocaleString('en-IN')}</td>
          <td class="text-right editable" id="item-amount-val"><strong>₹${amountNum.toLocaleString('en-IN')}</strong></td>
        </tr>
      </tbody>
    </table>

    <div class="summary-box">
      <div class="summary-row">
        <span class="editable" id="subtotal-label">Subtotal:</span>
        <span class="editable" id="subtotal-val">₹${amountNum.toLocaleString('en-IN')}</span>
      </div>
      <div class="summary-row" id="tax-row">
        <span class="editable" id="tax-label">Taxes / Fees:</span>
        <span class="editable" id="tax-val">₹0.00 (Inclusive)</span>
      </div>
      <div class="summary-row total">
        <span class="editable">Total Paid:</span>
        <span class="editable" id="total-val">₹${amountNum.toLocaleString('en-IN')}</span>
      </div>
    </div>

    <div class="payment-info-box">
      <h5>Payment Verification Details</h5>
      <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 0.5rem; color: #475569;">
        <div class="editable"><strong>Transaction ID / UTR:</strong> <code style="background: #e2e8f0; padding: 0.1rem 0.35rem; border-radius: 4px; font-family: monospace;">${request.transaction_id}</code></div>
        <div class="editable"><strong>Payment Mode:</strong> UPI / QR Verification</div>
        <div class="editable"><strong>Payment Status:</strong> <span style="color: #10b981; font-weight: 700;">Verified & Approved</span></div>
        <div class="editable"><strong>Extension:</strong> Subscription Active</div>
      </div>
    </div>

    <div class="footer-note editable">
      Thank you for choosing CodeFixer! This is an electronically generated receipt that requires no physical signature.
    </div>
  </div>

  <script>
    let isEditing = false;
    let gstActive = false;
    const baseTotal = ${amountNum};

    function toggleEditMode() {
      isEditing = !isEditing;
      const banner = document.getElementById('edit-banner');
      const editBtn = document.getElementById('edit-toggle-btn');
      const editables = document.querySelectorAll('.editable');

      if (isEditing) {
        document.body.classList.add('is-editing');
        banner.style.display = 'flex';
        editBtn.style.background = '#10b981';
        editBtn.style.color = '#ffffff';
        editBtn.innerHTML = '<span>Done Editing ✓</span>';
        editables.forEach(el => el.setAttribute('contenteditable', 'true'));
      } else {
        document.body.classList.remove('is-editing');
        banner.style.display = 'none';
        editBtn.style.background = 'rgba(59, 130, 246, 0.15)';
        editBtn.style.color = '#60a5fa';
        editBtn.innerHTML = '<span>✏️ Edit Details</span>';
        editables.forEach(el => el.removeAttribute('contenteditable'));
      }
    }

    function toggleGST() {
      gstActive = !gstActive;
      const gstBtn = document.getElementById('gst-toggle-btn');
      const taxLabel = document.getElementById('tax-label');
      const taxVal = document.getElementById('tax-val');
      const subtotalVal = document.getElementById('subtotal-val');
      const totalVal = document.getElementById('total-val');
      const rateVal = document.getElementById('rate-val');
      const itemAmountVal = document.getElementById('item-amount-val');

      if (gstActive) {
        gstBtn.innerHTML = '<span>🧾 Remove GST</span>';
        gstBtn.style.background = 'rgba(239, 68, 68, 0.15)';
        gstBtn.style.color = '#f87171';
        
        // Base amount before 18% GST (9% CGST + 9% SGST)
        const base = Math.round((baseTotal / 1.18) * 100) / 100;
        const cgst = Math.round((base * 0.09) * 100) / 100;
        const sgst = Math.round((base * 0.09) * 100) / 100;
        const totalTax = Math.round((cgst + sgst) * 100) / 100;

        subtotalVal.innerText = '₹' + base.toLocaleString('en-IN');
        rateVal.innerText = '₹' + base.toLocaleString('en-IN');
        itemAmountVal.innerHTML = '<strong>₹' + base.toLocaleString('en-IN') + '</strong>';
        taxLabel.innerText = 'GST (CGST 9% + SGST 9%):';
        taxVal.innerText = '₹' + totalTax.toLocaleString('en-IN');
        totalVal.innerText = '₹' + baseTotal.toLocaleString('en-IN');
      } else {
        gstBtn.innerHTML = '<span>🧾 Add GST (18%)</span>';
        gstBtn.style.background = 'rgba(168, 85, 247, 0.15)';
        gstBtn.style.color = '#c084fc';

        subtotalVal.innerText = '₹' + baseTotal.toLocaleString('en-IN');
        rateVal.innerText = '₹' + baseTotal.toLocaleString('en-IN');
        itemAmountVal.innerHTML = '<strong>₹' + baseTotal.toLocaleString('en-IN') + '</strong>';
        taxLabel.innerText = 'Taxes / Fees:';
        taxVal.innerText = '₹0.00 (Inclusive)';
        totalVal.innerText = '₹' + baseTotal.toLocaleString('en-IN');
      }
    }
  </script>
</body>
</html>`;

    res.setHeader('Content-Type', 'text/html');
    res.send(html);
  } catch (error) {
    console.error('Invoice generation error:', error.message);
    res.status(500).json({ error: 'Failed to generate invoice' });
  }
});

// Comprehensive Revenue Analytics & Business Intelligence Engine
app.get('/api/analytics/summary', async (req, res) => {
  try {
    const [clients, fundRequests] = await Promise.all([
      db.getClients(),
      db.getFundRequestsSummary()
    ]);

    const approvedRequests = (fundRequests || []).filter(r => r.status === 'approved');

    const {
      totalApprovedAmount: allTimeRevenue,
      totalApprovedCount,
      thisMonthApprovedAmount: currentMonthRevenue,
      statsByClientId
    } = buildApprovedFundsStats(fundRequests);

    // Last Month Revenue
    const now = new Date();
    const currentYear = now.getFullYear();
    const currentMonth = now.getMonth(); // 0-11
    let lastMonthRevenue = 0;

    approvedRequests.forEach(r => {
      if (!r.created_at) return;
      const date = new Date(r.created_at);
      const amount = parseFloat(r.amount) || 0;
      if (
        (date.getFullYear() === currentYear && date.getMonth() === currentMonth - 1) ||
        (currentMonth === 0 && date.getFullYear() === currentYear - 1 && date.getMonth() === 11)
      ) {
        lastMonthRevenue += amount;
      }
    });

    const portalRevenue = clients
      .map(c => {
        const s = statsByClientId[c.id] || { approved_total: 0, approved_count: 0, approved_this_month: 0 };
        return {
          id: c.id,
          name: c.name,
          domain: c.domain,
          is_active: c.is_active,
          approved_total: s.approved_total,
          approved_count: s.approved_count,
          approved_this_month: s.approved_this_month
        };
      })
      .sort((a, b) => b.approved_total - a.approved_total || a.name.localeCompare(b.name));

    // 3. Monthly Recurring Revenue (MRR) & Annual Recurring Revenue (ARR)
    const activeClients = clients.filter(c => c.is_active);
    let mrr = 0;
    activeClients.forEach(c => {
      const monthlyFee = parseFloat(c.monthly_fee) || 0;
      mrr += monthlyFee;
    });
    const arr = mrr * 12;

    // 4. Historical Monthly Trend (Past 6 Months)
    const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const monthlyTrend = [];
    for (let i = 5; i >= 0; i--) {
      const d = new Date(currentYear, currentMonth - i, 1);
      const y = d.getFullYear();
      const m = d.getMonth();
      const label = `${monthNames[m]} ${y}`;

      let rev = 0;
      let count = 0;
      approvedRequests.forEach(r => {
        if (!r.created_at) return;
        const rDate = new Date(r.created_at);
        if (rDate.getFullYear() === y && rDate.getMonth() === m) {
          rev += parseFloat(r.amount) || 0;
          count++;
        }
      });
      monthlyTrend.push({ label, revenue: rev, count });
    }

    // 5. Plan Distribution (Counts & Revenue)
    const planCounts = { monthly: 0, half_yearly: 0, yearly: 0 };
    const planRevenue = { monthly: 0, half_yearly: 0, yearly: 0 };
    approvedRequests.forEach(r => {
      const p = r.plan_type || 'monthly';
      if (planCounts[p] !== undefined) {
        planCounts[p]++;
        planRevenue[p] += parseFloat(r.amount) || 0;
      } else {
        planCounts.monthly++;
        planRevenue.monthly += parseFloat(r.amount) || 0;
      }
    });

    // 6. Upcoming Renewal Timeline Calendar
    const renewalTimeline = clients
      .filter(c => c.expires_at)
      .map(c => {
        const expDate = new Date(c.expires_at);
        const diffMs = expDate.getTime() - now.getTime();
        const diffDays = Math.ceil(diffMs / (24 * 60 * 60 * 1000));

        let category = 'healthy';
        if (diffDays <= 0) category = 'overdue';
        else if (diffDays <= 3) category = 'urgent';
        else if (diffDays <= 7) category = 'week';
        else if (diffDays <= 30) category = 'month';

        return {
          id: c.id,
          name: c.name,
          domain: c.domain,
          phone: c.phone || '',
          expires_at: c.expires_at,
          days_left: diffDays,
          category,
          monthly_fee: c.monthly_fee,
          half_yearly_fee: c.half_yearly_fee,
          yearly_fee: c.yearly_fee,
          is_active: c.is_active
        };
      })
      .sort((a, b) => a.days_left - b.days_left);

    res.json({
      summary: {
        allTimeRevenue,
        totalApprovedCount,
        currentMonthRevenue,
        lastMonthRevenue,
        mrr,
        arr,
        totalClients: clients.length,
        activeClients: activeClients.length,
        suspendedClients: clients.length - activeClients.length
      },
      portalRevenue,
      monthlyTrend,
      planDistribution: {
        counts: planCounts,
        revenue: planRevenue
      },
      renewalTimeline
    });
  } catch (error) {
    console.error('Analytics summary error:', error.message);
    res.status(500).json({ error: 'Failed to generate analytics summary' });
  }
});

// Get Activity & Audit History Logs
app.get('/api/audit-logs', async (req, res) => {
  try {
    const limit = parseInt(req.query.limit) || 50;
    const logs = await db.getAuditLogs(limit);
    res.json(logs);
  } catch (error) {
    res.status(500).json({ error: 'Failed to retrieve audit logs' });
  }
});


// -------------------------------------------------------------
// QR CODE / UPI CONFIGURATIONS API ROUTES
// -------------------------------------------------------------

// Get all uploaded QR Code configuration profiles
app.get('/api/payment-methods', async (req, res) => {
  try {
    const methods = await db.getPaymentMethods();
    res.json(methods);
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch payment methods from Supabase' });
  }
});

// Create/Upload a new QR Code profile
app.post('/api/payment-methods', async (req, res) => {
  const { name, upi_id, qr_image_data, is_active } = req.body;

  if (!name || !upi_id || !qr_image_data) {
    return res.status(400).json({ error: 'Name, UPI ID, and QR image base64 data are required' });
  }

  try {
    const newMethod = await db.addPaymentMethod({
      name,
      upi_id,
      qr_image_data,
      is_active: is_active || false
    });
    res.status(201).json(newMethod);
  } catch (error) {
    res.status(500).json({ error: 'Failed to save QR configuration to Supabase' });
  }
});

// Activate a QR Code profile (and deactivate all others)
app.post('/api/payment-methods/:id/activate', async (req, res) => {
  const { id } = req.params;

  try {
    const activated = await db.activatePaymentMethod(id);
    res.json({ success: true, message: `Payment method "${activated.name}" is now active.`, activated });
  } catch (error) {
    res.status(500).json({ error: 'Failed to activate payment method' });
  }
});

// Delete a QR Code profile
app.delete('/api/payment-methods/:id', async (req, res) => {
  const { id } = req.params;

  try {
    await db.deletePaymentMethod(id);
    res.json({ success: true, message: 'Payment method deleted successfully' });
  } catch (error) {
    res.status(500).json({ error: 'Failed to delete payment method' });
  }
});


// -------------------------------------------------------------
// WHATSAPP AUTOMATION API ROUTES
// -------------------------------------------------------------

// Get WhatsApp connection status and current QR code
app.get('/api/whatsapp/status', (req, res) => {
  res.json(whatsappService.getStatus());
});

// Send a test WhatsApp message from Super Admin
app.post('/api/whatsapp/test', async (req, res) => {
  const { phone, message } = req.body;
  if (!phone || !message) {
    return res.status(400).json({ error: 'Phone number and message are required' });
  }
  const result = await whatsappService.sendTextMessage(phone, message);
  if (result.success) {
    res.json({ success: true, message: 'WhatsApp message sent successfully', messageId: result.messageId });
  } else {
    res.status(500).json({ success: false, error: result.error });
  }
});

// Logout / Unlink WhatsApp Web session
app.post('/api/whatsapp/logout', async (req, res) => {
  const result = await whatsappService.logout();
  res.json(result);
});

// Restart / Re-initialize WhatsApp Client
app.post('/api/whatsapp/restart', (req, res) => {
  whatsappService.initialize();
  res.json({ success: true, message: 'WhatsApp Client initialization triggered' });
});

// Get configured admin alert numbers
app.get('/api/whatsapp/admin-phones', (req, res) => {
  res.json({
    phones: getAdminAlertPhones(),
    linkedPhone: whatsappService.userInfo?.phone || ''
  });
});

// Update configured admin alert numbers
app.post('/api/whatsapp/admin-phones', (req, res) => {
  const { phones } = req.body;
  let phoneList = [];
  if (Array.isArray(phones)) {
    phoneList = phones.map(p => p.toString().trim()).filter(Boolean);
  } else if (typeof phones === 'string') {
    phoneList = phones.split(',').map(p => p.trim()).filter(Boolean);
  }

  saveAdminAlertPhones(phoneList);
  res.json({
    success: true,
    message: 'Admin alert phone numbers updated successfully',
    phones: phoneList
  });
});

// Test alert dispatch to all configured admin numbers
app.post('/api/whatsapp/test-admins', async (req, res) => {
  let adminPhoneList = getAdminAlertPhones();
  if (adminPhoneList.length === 0 && whatsappService.userInfo?.phone) {
    adminPhoneList = [whatsappService.userInfo.phone];
  }

  if (adminPhoneList.length === 0) {
    return res.status(400).json({ success: false, error: 'No admin phone numbers configured or connected.' });
  }

  const testMsg = `🔔 *CodeFixer Super Admin Notification Test*\n\n` +
    `Hello Admin!\n` +
    `This is a test notification confirming that this number is configured to receive automated payment and client alerts.\n\n` +
    `*CodeFixer Team*`;

  const results = [];
  for (const phone of adminPhoneList) {
    try {
      const sendRes = await whatsappService.sendTextMessage(phone, testMsg);
      results.push({ phone, success: sendRes.success, error: sendRes.error });
    } catch (e) {
      results.push({ phone, success: false, error: e.message });
    }
  }

  res.json({
    success: true,
    message: `Test alerts dispatched to ${adminPhoneList.length} admin number(s)`,
    results
  });
});

// -------------------------------------------------------------
// ADMIN NOTES / PROMPTS API ROUTES
// -------------------------------------------------------------

// List all saved prompts/notes
app.get('/api/notes', async (req, res) => {
  try {
    const notes = await db.getAdminNotes();
    res.json(notes);
  } catch (error) {
    res.status(500).json({ error: `Failed to fetch notes from Supabase: ${error.message}` });
  }
});

// Create a new prompt/note (preserving exact content formatting)
app.post('/api/notes', async (req, res) => {
  const { title, content } = req.body;
  if (!title || !String(title).trim() || content === undefined || content === null || String(content).length === 0) {
    return res.status(400).json({ error: 'Title and content are required' });
  }

  try {
    const created = await db.addAdminNote({ title, content });
    res.status(201).json(created);
  } catch (error) {
    res.status(500).json({ error: `Failed to save note to Supabase: ${error.message}` });
  }
});

// Update an existing prompt/note
app.put('/api/notes/:id', async (req, res) => {
  const { id } = req.params;
  const { title, content } = req.body;
  if (!title || !String(title).trim() || content === undefined || content === null || String(content).length === 0) {
    return res.status(400).json({ error: 'Title and content are required' });
  }

  try {
    const updated = await db.updateAdminNote(id, { title, content });
    if (!updated) {
      return res.status(404).json({ error: 'Note not found' });
    }
    res.json(updated);
  } catch (error) {
    res.status(500).json({ error: `Failed to update note in Supabase: ${error.message}` });
  }
});

// Delete a prompt/note
app.delete('/api/notes/:id', async (req, res) => {
  const { id } = req.params;
  try {
    await db.deleteAdminNote(id);
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: `Failed to delete note from Supabase: ${error.message}` });
  }
});


// -------------------------------------------------------------
// EXPIRY AUTO-SUSPENSION & WHATSAPP REMINDER SCHEDULER
// -------------------------------------------------------------

const NOTIF_LOG_FILE = path.join(__dirname, 'notification_history.json');

function getNotifLog() {
  try {
    if (fs.existsSync(NOTIF_LOG_FILE)) {
      return JSON.parse(fs.readFileSync(NOTIF_LOG_FILE, 'utf8'));
    }
  } catch (e) {
    console.error('Error reading notification log:', e.message);
  }
  return {};
}

function recordNotif(key) {
  try {
    const log = getNotifLog();
    log[key] = new Date().toISOString();
    fs.writeFileSync(NOTIF_LOG_FILE, JSON.stringify(log, null, 2), 'utf8');
  } catch (e) {
    console.error('Error recording notification log:', e.message);
  }
}

function startExpiryScheduler() {
  console.log('Expiry Auto-Suspension & WhatsApp Reminder Engine initialized (Checks run every 15 minutes).');
  
  setInterval(async () => {
    try {
      const clients = await db.getClients();
      const now = new Date();
      const notifLog = getNotifLog();
      const todayDateStr = now.toISOString().slice(0, 10); // YYYY-MM-DD

      for (const client of clients) {
        if (!client.expires_at) continue;

        const expiryDate = new Date(client.expires_at);
        const diffMs = expiryDate.getTime() - now.getTime();
        const diffDays = Math.ceil(diffMs / (24 * 60 * 60 * 1000));

        // 1. WhatsApp 5-Day Soft Reminder (when ~5 days left)
        if (diffDays <= 5 && diffDays > 2 && client.is_active && client.phone) {
          const key5d = `${client.id}_5d_${todayDateStr}`;
          if (!notifLog[key5d]) {
            const msg5d = `🔔 *Subscription Renewal Reminder*\n\n` +
              `Hello *${client.name}*,\n\n` +
              `This is a friendly reminder that your software subscription is scheduled to expire in *${diffDays} days* on *${expiryDate.toLocaleDateString('en-US', { day: 'numeric', month: 'short', year: 'numeric' })}*.\n\n` +
              `To maintain uninterrupted service and support, please renew your plan:\n` +
              `• *Monthly Plan:* ₹${client.monthly_fee}\n` +
              `• *6-Month Plan:* ₹${client.half_yearly_fee}\n` +
              `• *Yearly Plan:* ₹${client.yearly_fee}\n\n` +
              `You can submit your payment and transaction details directly on your client portal.\n\n` +
              `Thank you,\n` +
              `*CodeFixer Team*`;

            whatsappService.sendTextMessage(client.phone, msg5d)
              .then(res => { if (res.success) recordNotif(key5d); })
              .catch(e => console.error('[WhatsApp 5d Error]:', e.message));
          }
        }

        // 2. WhatsApp 2-Day Urgent Warning (when ~2 days or 1 day left)
        if (diffDays <= 2 && diffDays > 0 && client.is_active && client.phone) {
          const key2d = `${client.id}_2d_${todayDateStr}`;
          if (!notifLog[key2d]) {
            const msg2d = `⚠️ *URGENT: Subscription Expiring Soon*\n\n` +
              `Hello *${client.name}*,\n\n` +
              `Your account will expire in *${diffDays} day${diffDays > 1 ? 's' : ''}* on *${expiryDate.toLocaleDateString('en-US', { day: 'numeric', month: 'short', year: 'numeric' })}*.\n\n` +
              `Please renew your subscription promptly to avoid automated service suspension.\n\n` +
              `⏳ *Grace Period:* ${client.grace_days} day${client.grace_days === 1 ? '' : 's'}\n\n` +
              `Please log in to your portal and submit your renewal payment to keep your service running.\n\n` +
              `Thank you,\n` +
              `*CodeFixer Team*`;

            whatsappService.sendTextMessage(client.phone, msg2d)
              .then(res => { if (res.success) recordNotif(key2d); })
              .catch(e => console.error('[WhatsApp 2d Error]:', e.message));
          }
        }

        // 3. Check suspension deadline (expiry + grace_days)
        if (!client.is_active) continue;

        const graceBufferMs = client.grace_days * 24 * 60 * 60 * 1000;
        const suspensionDeadline = new Date(expiryDate.getTime() + graceBufferMs);

        if (now > suspensionDeadline) {
          console.log(`[Expiry Scheduler] Client ${client.name} subscription expired. Expiry: ${client.expires_at}, Grace: ${client.grace_days} days. Suspending...`);
          
          await db.updateClientStatus(client.id, false);

          const success = await sendWebhookToggle(client, false);
          if (success) {
            await db.updateClientStatus(client.id, false, new Date().toISOString());
          }

          // Send WhatsApp Suspension Alert
          if (client.phone) {
            const keySuspended = `${client.id}_suspended_${todayDateStr}`;
            if (!notifLog[keySuspended]) {
              const msgSuspended = `🛑 *Account Suspended - Action Required*\n\n` +
                `Hello *${client.name}*,\n\n` +
                `Your service subscription and grace period have ended. Your software panel access has been temporarily suspended.\n\n` +
                `To restore your access immediately, please scan the QR code displayed on your login screen and submit your renewal payment.\n\n` +
                `Thank you,\n` +
                `*CodeFixer Team*`;

              whatsappService.sendTextMessage(client.phone, msgSuspended)
                .then(res => { if (res.success) recordNotif(keySuspended); })
                .catch(e => console.error('[WhatsApp Suspended Alert Error]:', e.message));
            }
          }
        }
      }
    } catch (error) {
      console.error('Error in Expiry Scheduler interval check:', error.message);
    }
  }, 15 * 60 * 1000); 
}


// Start server, initialize scheduler, and initialize WhatsApp
app.listen(PORT, '0.0.0.0', () => {
  const interfaces = os.networkInterfaces();
  let localIp = 'localhost';
  for (const devName in interfaces) {
    const iface = interfaces[devName];
    for (let i = 0; i < iface.length; i++) {
      const alias = iface[i];
      if (alias.family === 'IPv4' && alias.address !== '127.0.0.1' && !alias.internal) {
        localIp = alias.address;
        break;
      }
    }
  }
  console.log(`Super Admin Backend running locally on:`);
  console.log(`- http://localhost:${PORT}`);
  console.log(`- http://${localIp}:${PORT}`);

  // Start background auto-suspension check
  startExpiryScheduler();

  // Initialize WhatsApp Web Automation
  whatsappService.initialize();
});
