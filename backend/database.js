const { createClient } = require('@supabase/supabase-js');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');

const supabaseUrl = process.env.SUPABASE_URL;
const supabaseKey = process.env.SUPABASE_KEY;

const supabase = createClient(supabaseUrl, supabaseKey);

const fs = require('fs');
const path = require('path');
const CONTACTS_FILE = path.join(__dirname, 'client_contacts.json');
const AUDIT_LOGS_FILE = path.join(__dirname, 'audit_logs.json');

function getLocalAuditLogs() {
  try {
    if (fs.existsSync(AUDIT_LOGS_FILE)) {
      return JSON.parse(fs.readFileSync(AUDIT_LOGS_FILE, 'utf8'));
    }
  } catch (e) {}
  return [];
}

function saveLocalAuditLog(logEntry) {
  try {
    const logs = getLocalAuditLogs();
    logs.unshift(logEntry);
    if (logs.length > 200) logs.length = 200;
    fs.writeFileSync(AUDIT_LOGS_FILE, JSON.stringify(logs, null, 2), 'utf8');
  } catch (e) {
    console.error('Failed to save local audit log:', e.message);
  }
}

function getContactsMap() {
  try {
    if (fs.existsSync(CONTACTS_FILE)) {
      return JSON.parse(fs.readFileSync(CONTACTS_FILE, 'utf8'));
    }
  } catch (e) {
    console.error('Error reading client_contacts.json:', e.message);
  }
  return {};
}

function saveContactPhone(clientId, phone) {
  try {
    const contacts = getContactsMap();
    contacts[clientId] = phone ? phone.toString().trim() : '';
    fs.writeFileSync(CONTACTS_FILE, JSON.stringify(contacts, null, 2), 'utf8');
  } catch (e) {
    console.error('Error writing client_contacts.json:', e.message);
  }
}

function deleteContactPhone(clientId) {
  try {
    const contacts = getContactsMap();
    if (contacts[clientId]) {
      delete contacts[clientId];
      fs.writeFileSync(CONTACTS_FILE, JSON.stringify(contacts, null, 2), 'utf8');
    }
  } catch (e) {
    console.error('Error deleting from client_contacts.json:', e.message);
  }
}

const db = {
  // CLIENT METHODS
  getClients: async () => {
    const { data, error } = await supabase
      .from('clients')
      .select('*')
      .order('created_at', { ascending: true });

    if (error) {
      console.error('Error fetching clients from Supabase:', error.message);
      throw error;
    }

    const contacts = getContactsMap();
    return (data || []).map(client => ({
      ...client,
      phone: contacts[client.id] || client.phone || '',
      notes: Array.isArray(client.notes) ? client.notes : []
    }));
  },

  getClientById: async (id) => {
    const { data, error } = await supabase
      .from('clients')
      .select('*')
      .eq('id', id)
      .maybeSingle();

    if (error) {
      console.error(`Error fetching client ${id} from Supabase:`, error.message);
      return null;
    }
    if (!data) return null;

    const contacts = getContactsMap();
    return {
      ...data,
      phone: contacts[data.id] || data.phone || '',
      notes: Array.isArray(data.notes) ? data.notes : []
    };
  },

  addClient: async (clientData) => {
    const newClient = {
      name: clientData.name,
      domain: clientData.domain,
      webhook_url: clientData.webhook_url,
      webhook_secret: clientData.webhook_secret || crypto.randomBytes(16).toString('hex'),
      is_active: clientData.is_active !== undefined ? clientData.is_active : true,
      last_synced_at: null,
      monthly_fee: (clientData.monthly_fee !== undefined && clientData.monthly_fee !== null && clientData.monthly_fee !== '' && !isNaN(parseFloat(clientData.monthly_fee))) ? parseFloat(clientData.monthly_fee) : 1000,
      half_yearly_fee: (clientData.half_yearly_fee !== undefined && clientData.half_yearly_fee !== null && clientData.half_yearly_fee !== '' && !isNaN(parseFloat(clientData.half_yearly_fee))) ? parseFloat(clientData.half_yearly_fee) : 5000,
      yearly_fee: (clientData.yearly_fee !== undefined && clientData.yearly_fee !== null && clientData.yearly_fee !== '' && !isNaN(parseFloat(clientData.yearly_fee))) ? parseFloat(clientData.yearly_fee) : 10000,
      expires_at: clientData.expires_at || new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
      grace_days: (clientData.grace_days !== undefined && clientData.grace_days !== null && clientData.grace_days !== '' && !isNaN(parseInt(clientData.grace_days))) ? parseInt(clientData.grace_days) : 3
    };

    const { data, error } = await supabase
      .from('clients')
      .insert([newClient])
      .select()
      .single();

    if (error) {
      console.error('Error inserting client into Supabase:', error.message);
      throw error;
    }

    if (clientData.phone) {
      saveContactPhone(data.id, clientData.phone);
    }

    return {
      ...data,
      phone: clientData.phone || ''
    };
  },

  updateClientStatus: async (id, isActive, lastSyncedAt = null) => {
    const updates = { is_active: isActive };
    if (lastSyncedAt) {
      updates.last_synced_at = lastSyncedAt;
    }

    const { data, error } = await supabase
      .from('clients')
      .update(updates)
      .eq('id', id)
      .select()
      .single();

    if (error) {
      console.error(`Error updating client status in Supabase for ${id}:`, error.message);
      throw error;
    }

    const contacts = getContactsMap();
    return {
      ...data,
      phone: contacts[data.id] || data.phone || '',
      notes: Array.isArray(data.notes) ? data.notes : []
    };
  },

  updateClient: async (id, clientData) => {
    const updates = {
      name: clientData.name,
      domain: clientData.domain,
      webhook_url: clientData.webhook_url,
      webhook_secret: clientData.webhook_secret,
      monthly_fee: (clientData.monthly_fee !== undefined && clientData.monthly_fee !== null && clientData.monthly_fee !== '' && !isNaN(parseFloat(clientData.monthly_fee))) ? parseFloat(clientData.monthly_fee) : 1000,
      half_yearly_fee: (clientData.half_yearly_fee !== undefined && clientData.half_yearly_fee !== null && clientData.half_yearly_fee !== '' && !isNaN(parseFloat(clientData.half_yearly_fee))) ? parseFloat(clientData.half_yearly_fee) : 5000,
      yearly_fee: (clientData.yearly_fee !== undefined && clientData.yearly_fee !== null && clientData.yearly_fee !== '' && !isNaN(parseFloat(clientData.yearly_fee))) ? parseFloat(clientData.yearly_fee) : 10000,
      grace_days: (clientData.grace_days !== undefined && clientData.grace_days !== null && clientData.grace_days !== '' && !isNaN(parseInt(clientData.grace_days))) ? parseInt(clientData.grace_days) : 3
    };

    if (clientData.expires_at) {
      updates.expires_at = clientData.expires_at;
    }

    const { data, error } = await supabase
      .from('clients')
      .update(updates)
      .eq('id', id)
      .select()
      .single();

    if (error) {
      console.error(`Error updating client data in Supabase for ${id}:`, error.message);
      throw error;
    }

    if (clientData.phone !== undefined) {
      saveContactPhone(id, clientData.phone);
    }

    const contacts = getContactsMap();
    return {
      ...data,
      phone: contacts[id] || clientData.phone || '',
      notes: Array.isArray(data.notes) ? data.notes : []
    };
  },

  updateClientNotes: async (id, notes) => {
    const sanitizedNotes = Array.isArray(notes)
      ? notes
          .map(item => ({
            label: (item && item.label !== undefined ? String(item.label) : '').trim(),
            value: (item && item.value !== undefined ? String(item.value) : '').trim()
          }))
          .filter(item => item.label !== '' || item.value !== '')
      : [];

    const { data, error } = await supabase
      .from('clients')
      .update({ notes: sanitizedNotes })
      .eq('id', id)
      .select()
      .single();

    if (error) {
      console.error(`Error updating notes in Supabase for ${id}:`, error.message);
      throw error;
    }

    const contacts = getContactsMap();
    return {
      ...data,
      phone: contacts[data.id] || data.phone || '',
      notes: Array.isArray(data.notes) ? data.notes : []
    };
  },

  deleteClient: async (id) => {
    const { error } = await supabase
      .from('clients')
      .delete()
      .eq('id', id);

    if (error) {
      console.error(`Error deleting client ${id} from Supabase:`, error.message);
      throw error;
    }
    deleteContactPhone(id);
    return true;
  },

  // FUND REQUEST METHODS
  getFundRequests: async () => {
    const { data, error } = await supabase
      .from('fund_requests')
      .select('*, clients(name, domain)')
      .order('created_at', { ascending: false });

    if (error) {
      console.error('Error fetching fund requests from Supabase:', error.message);
      throw error;
    }
    return data;
  },

  getFundRequestsByClientId: async (clientId, limit = 20) => {
    const { data, error } = await supabase
      .from('fund_requests')
      .select('id, transaction_id, status, amount, plan_type, created_at')
      .eq('client_id', clientId)
      .order('created_at', { ascending: false })
      .limit(limit);

    if (error) {
      console.error(`Error fetching fund requests for client ${clientId} from Supabase:`, error.message);
      return [];
    }
    return data || [];
  },

  getFundRequestById: async (id) => {
    const { data, error } = await supabase
      .from('fund_requests')
      .select('*')
      .eq('id', id)
      .maybeSingle();

    if (error) {
      console.error(`Error fetching fund request ${id} from Supabase:`, error.message);
      return null;
    }
    return data;
  },

  addFundRequest: async (requestData) => {
    const newRequest = {
      client_id: requestData.client_id,
      amount: parseFloat(requestData.amount),
      transaction_id: requestData.transaction_id,
      receipt_url: requestData.receipt_url,
      plan_type: requestData.plan_type || 'monthly',
      status: 'pending'
    };

    const { data, error } = await supabase
      .from('fund_requests')
      .insert([newRequest])
      .select()
      .single();

    if (error) {
      console.error('Error inserting fund request into Supabase:', error.message);
      throw error;
    }
    return data;
  },

  updateFundRequestStatus: async (id, status) => {
    const { data, error } = await supabase
      .from('fund_requests')
      .update({ status })
      .eq('id', id)
      .select()
      .single();

    if (error) {
      console.error(`Error updating fund request ${id} status in Supabase:`, error.message);
      throw error;
    }
    return data;
  },

  // PAYMENT METHODS (QR CODE CONFIGURATIONS)
  getPaymentMethods: async () => {
    const { data, error } = await supabase
      .from('payment_methods')
      .select('*')
      .order('created_at', { ascending: true });

    if (error) {
      console.error('Error fetching payment methods from Supabase:', error.message);
      throw error;
    }
    return data;
  },

  getActivePaymentMethod: async () => {
    const { data, error } = await supabase
      .from('payment_methods')
      .select('*')
      .eq('is_active', true)
      .maybeSingle();

    if (error) {
      console.error('Error fetching active payment method from Supabase:', error.message);
      return null;
    }
    return data;
  },

  addPaymentMethod: async (methodData) => {
    const newMethod = {
      name: methodData.name,
      upi_id: methodData.upi_id,
      qr_image_data: methodData.qr_image_data,
      is_active: methodData.is_active !== undefined ? methodData.is_active : false
    };

    const { data, error } = await supabase
      .from('payment_methods')
      .insert([newMethod])
      .select()
      .single();

    if (error) {
      console.error('Error inserting payment method into Supabase:', error.message);
      throw error;
    }
    return data;
  },

  activatePaymentMethod: async (id) => {
    // 1. Deactivate other active payment methods
    const { error: deactivateError } = await supabase
      .from('payment_methods')
      .update({ is_active: false })
      .neq('id', id);

    if (deactivateError) {
      console.error('Error deactivating other payment methods in Supabase:', deactivateError.message);
      throw deactivateError;
    }

    // 2. Activate this specific method
    const { data, error: activateError } = await supabase
      .from('payment_methods')
      .update({ is_active: true })
      .eq('id', id)
      .select()
      .single();

    if (activateError) {
      console.error(`Error activating payment method ${id} in Supabase:`, activateError.message);
      throw activateError;
    }
    return data;
  },

  deletePaymentMethod: async (id) => {
    const { error } = await supabase
      .from('payment_methods')
      .delete()
      .eq('id', id);

    if (error) {
      console.error(`Error deleting payment method ${id} from Supabase:`, error.message);
      throw error;
    }
    return true;
  },

  validateAdmin: async (username, password) => {
    const { data: admin, error } = await supabase
      .from('admins')
      .select('*')
      .eq('username', username)
      .maybeSingle();

    if (error) {
      console.error('Error validating admin credentials:', error.message);
      throw error;
    }
    if (!admin) return null;

    // Check if stored password is a bcrypt hash
    const isHash = typeof admin.password === 'string' && (admin.password.startsWith('$2a$') || admin.password.startsWith('$2b$'));

    if (isHash) {
      const isValid = await bcrypt.compare(password, admin.password);
      if (!isValid) return null;
    } else {
      // Legacy plain text check & graceful auto-migration to Bcrypt
      if (admin.password !== password) return null;

      try {
        const salt = await bcrypt.genSalt(10);
        const hashedPassword = await bcrypt.hash(password, salt);
        await supabase.from('admins').update({ password: hashedPassword }).eq('id', admin.id);
        admin.password = hashedPassword;
        console.log(`[Security] Admin password for '${username}' automatically migrated to Bcrypt hash!`);
      } catch (err) {
        console.error('[Security] Auto-migration error:', err.message);
      }
    }

    if (!admin.role) admin.role = 'super_admin';
    return admin;
  },

  logAuditAction: async ({ admin, action, client_name, details, ip }) => {
    const logEntry = {
      id: 'log_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7),
      admin_username: admin || 'System',
      action,
      client_name: client_name || 'N/A',
      details: details || '',
      ip_address: ip || '127.0.0.1',
      created_at: new Date().toISOString()
    };

    try {
      const { error } = await supabase.from('audit_logs').insert([logEntry]);
      if (error) {
        saveLocalAuditLog(logEntry);
      }
    } catch (e) {
      saveLocalAuditLog(logEntry);
    }
    return logEntry;
  },

  getAuditLogs: async (limit = 50) => {
    try {
      const { data, error } = await supabase
        .from('audit_logs')
        .select('*')
        .order('created_at', { ascending: false })
        .limit(limit);
      if (!error && data && data.length > 0) {
        return data;
      }
    } catch (e) {}
    return getLocalAuditLogs().slice(0, limit);
  },

  // ADMIN NOTES / PROMPTS METHODS (Supabase `admin_notes` table)
  getAdminNotes: async () => {
    const { data, error } = await supabase
      .from('admin_notes')
      .select('*')
      .order('updated_at', { ascending: false });

    if (error) {
      console.error('Error fetching admin notes from Supabase:', error.message);
      throw error;
    }
    return data || [];
  },

  addAdminNote: async ({ title, content }) => {
    const now = new Date().toISOString();
    const { data, error } = await supabase
      .from('admin_notes')
      .insert([{
        title: String(title || '').trim(),
        content: String(content ?? ''),
        created_at: now,
        updated_at: now
      }])
      .select()
      .single();

    if (error) {
      console.error('Error adding admin note to Supabase:', error.message);
      throw error;
    }
    return data;
  },

  updateAdminNote: async (id, { title, content }) => {
    const { data, error } = await supabase
      .from('admin_notes')
      .update({
        title: String(title || '').trim(),
        content: String(content ?? ''),
        updated_at: new Date().toISOString()
      })
      .eq('id', id)
      .select()
      .maybeSingle();

    if (error) {
      console.error(`Error updating admin note ${id} in Supabase:`, error.message);
      throw error;
    }
    return data;
  },

  deleteAdminNote: async (id) => {
    const { error } = await supabase
      .from('admin_notes')
      .delete()
      .eq('id', id);

    if (error) {
      console.error(`Error deleting admin note ${id} from Supabase:`, error.message);
      throw error;
    }
    return true;
  }
};

module.exports = db;
