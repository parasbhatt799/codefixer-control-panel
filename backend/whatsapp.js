const { Client, LocalAuth } = require('whatsapp-web.js');
const qrcode = require('qrcode');
const path = require('path');
const fs = require('fs');

class WhatsAppService {
  constructor() {
    this.client = null;
    this.qrCodeData = null; // Base64 data URL
    this.status = 'disconnected'; // 'disconnected', 'initializing', 'qr_ready', 'authenticated', 'connected', 'auth_failure'
    this.userInfo = null;
    this.lastQrTimestamp = null;
    this.isInitializing = false;
  }

  getChromePath() {
    if (process.env.PUPPETEER_EXECUTABLE_PATH && fs.existsSync(process.env.PUPPETEER_EXECUTABLE_PATH)) {
      return process.env.PUPPETEER_EXECUTABLE_PATH;
    }
    if (process.env.CHROME_PATH && fs.existsSync(process.env.CHROME_PATH)) {
      return process.env.CHROME_PATH;
    }

    const defaultPaths = [
      // Linux / Ubuntu paths
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium-browser',
      '/usr/bin/chromium',
      '/snap/bin/chromium',
      // Windows paths
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Google\\Chrome\\Application\\chrome.exe') : null
    ].filter(Boolean);

    for (const p of defaultPaths) {
      if (fs.existsSync(p)) {
        return p;
      }
    }
    return undefined;
  }

  initialize() {
    if (this.isInitializing || (this.client && this.status === 'connected')) {
      return;
    }

    this.isInitializing = true;
    this.status = 'initializing';
    this.qrCodeData = null;

    const chromePath = this.getChromePath();
    console.log(`[WhatsApp] Initializing WhatsApp Client. Chrome Path: ${chromePath || 'Default Puppeteer'}`);

    const puppeteerOpts = {
      headless: true,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-accelerated-2d-canvas',
        '--no-first-run',
        '--no-zygote',
        '--disable-gpu'
      ]
    };

    if (chromePath) {
      puppeteerOpts.executablePath = chromePath;
    }

    try {
      this.client = new Client({
        authStrategy: new LocalAuth({
          dataPath: path.join(__dirname, '.wwebjs_auth')
        }),
        puppeteer: puppeteerOpts
      });

      this.client.on('qr', async (qr) => {
        console.log('[WhatsApp] QR code received, generating image...');
        try {
          this.qrCodeData = await qrcode.toDataURL(qr);
          this.status = 'qr_ready';
          this.lastQrTimestamp = new Date();
          console.log('[WhatsApp] QR code data URL ready for scanning.');
        } catch (err) {
          console.error('[WhatsApp] Error converting QR to data URL:', err.message);
        }
      });

      this.client.on('ready', () => {
        console.log('[WhatsApp] WhatsApp Client is READY and CONNECTED!');
        this.status = 'connected';
        this.qrCodeData = null;
        this.isInitializing = false;
        try {
          const info = this.client.info;
          this.userInfo = {
            pushname: info?.pushname || 'Super Admin',
            phone: info?.wid?.user || '',
            platform: info?.platform || ''
          };
          console.log(`[WhatsApp] Connected as: ${this.userInfo.pushname} (${this.userInfo.phone})`);
        } catch (e) {
          console.error('[WhatsApp] Error fetching user info:', e.message);
        }
      });

      this.client.on('authenticated', () => {
        console.log('[WhatsApp] Client Authenticated successfully.');
        this.status = 'authenticated';
        this.qrCodeData = null;
      });

      this.client.on('auth_failure', (msg) => {
        console.error('[WhatsApp] Auth Failure:', msg);
        this.status = 'auth_failure';
        this.isInitializing = false;
        this.qrCodeData = null;
      });

      this.client.on('disconnected', (reason) => {
        console.warn('[WhatsApp] Client was disconnected:', reason);
        this.status = 'disconnected';
        this.qrCodeData = null;
        this.userInfo = null;
        this.isInitializing = false;
      });

      this.client.initialize().catch((err) => {
        console.error('[WhatsApp] Initialization error:', err.message);
        this.status = 'error';
        this.isInitializing = false;
      });
    } catch (error) {
      console.error('[WhatsApp] Fatal setup error:', error.message);
      this.status = 'error';
      this.isInitializing = false;
    }
  }

  getStatus() {
    if (this.client && this.client.info && this.status !== 'connected') {
      this.status = 'connected';
      this.userInfo = {
        pushname: this.client.info.pushname || 'Super Admin',
        phone: this.client.info.wid?.user || '',
        platform: this.client.info.platform || ''
      };
    }

    return {
      status: this.status,
      isConnected: this.status === 'connected' || (!!this.client?.info),
      qrCodeData: this.qrCodeData,
      userInfo: this.userInfo,
      lastQrTimestamp: this.lastQrTimestamp
    };
  }

  formatPhoneNumber(phone) {
    if (!phone) return null;
    let clean = phone.toString().replace(/\D/g, ''); // strip non-digits
    if (clean.length === 10) {
      clean = '91' + clean; // Default to India (+91) if 10 digits
    }
    if (!clean.endsWith('@c.us')) {
      clean = clean + '@c.us';
    }
    return clean;
  }

  async sendTextMessage(phone, message) {
    if ((this.status !== 'connected' && this.status !== 'authenticated') || !this.client) {
      console.warn('[WhatsApp] Cannot send message: WhatsApp is not connected.');
      return { success: false, error: 'WhatsApp is not connected. Please scan the QR code first.' };
    }

    const chatId = this.formatPhoneNumber(phone);
    if (!chatId) {
      return { success: false, error: 'Invalid phone number provided.' };
    }

    try {
      console.log(`[WhatsApp] Sending message to ${chatId}...`);
      const response = await this.client.sendMessage(chatId, message);
      const messageId = response?.id?._serialized || response?.id?.id || (typeof response?.id === 'string' ? response.id : 'sent_' + Date.now());
      console.log(`[WhatsApp] Message successfully sent to ${chatId}. Message ID: ${messageId}`);
      return { success: true, messageId: messageId };
    } catch (err) {
      console.error(`[WhatsApp] Failed to send message to ${chatId}:`, err.message);
      return { success: false, error: err.message };
    }
  }

  async logout() {
    if (this.client) {
      try {
        await this.client.logout();
      } catch (e) {
        console.error('[WhatsApp] Error during client logout:', e.message);
      }
      try {
        await this.client.destroy();
      } catch (e) {}
      this.client = null;
      this.status = 'disconnected';
      this.qrCodeData = null;
      this.userInfo = null;
      this.isInitializing = false;
      return { success: true };
    }
    return { success: false, error: 'No active client to logout' };
  }
}

module.exports = new WhatsAppService();
