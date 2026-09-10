# CodeFixer Control Panel (Maintenance Super Admin Panel)

A centralized Super Admin Control Panel for monitoring, managing, and maintaining multiple client applications, domains, and subscriptions with automated WhatsApp alerts and audit logging.

---

## 🚀 Features

- **Client Panel Management**: Register, activate, deactivate, or put client web applications in maintenance mode.
- **Automated WhatsApp Alerts**: Real-time notifications for payment dues, maintenance alerts, and system state changes using WhatsApp Web integration.
- **Supabase Cloud Database**: Stores client configurations, activity logs, and status records with offline local fallback.
- **Audit Logging**: Comprehensive logging of super admin actions and system state transitions.
- **Responsive Admin UI**: Intuitive, single-page web interface with live status cards, search, filters, and management modals.

---

## 📁 Project Structure

```
├── backend/
│   ├── database.js          # Supabase client and query helpers
│   ├── server.js            # Express REST API routes & controllers
│   ├── whatsapp.js          # WhatsApp Web client automation
│   ├── .env.example         # Template for environment variables
│   └── package.json         # Node.js backend dependencies
├── frontend/
│   └── index.html           # Super Admin Single Page Application (SPA)
├── .gitignore
└── README.md
```

---

## 🛠️ Setup Instructions

### 1. Prerequisites
- **Node.js** (v18 or higher recommended)
- **npm** or **yarn**
- A **Supabase** project (or local database fallback)

### 2. Backend Setup
1. Open the `backend` directory:
   ```bash
   cd backend
   ```
2. Install dependencies:
   ```bash
   npm install
   ```
3. Create your `.env` file from `.env.example`:
   ```bash
   cp .env.example .env
   ```
4. Fill in your Supabase credentials and JWT secret in `.env`:
   ```env
   SUPABASE_URL=https://your-project.supabase.co
   SUPABASE_KEY=your-supabase-key
   PORT=5000
   JWT_SECRET=your_jwt_secret_key
   ```
5. Start the backend server:
   ```bash
   npm start
   ```

### 3. Frontend Setup
- Open `frontend/index.html` directly in your web browser, or serve it using any local static file server:
  ```bash
  # Example using python
  python -m http.server 3000 --directory frontend
  ```
  or using Live Server in VS Code.

---

## 🔒 Security & Privacy

- Sensitive files such as `.env`, WhatsApp session auth (`.wwebjs_auth/`), and runtime state are ignored via `.gitignore` to prevent leaking credentials or confidential client data.
