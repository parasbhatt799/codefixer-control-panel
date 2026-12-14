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

## 📡 Client Status & Payment Request API

### `GET /api/clients/my-status`
Public endpoint used by client panels to check subscription status, active payment QR details, and recent fund/payment request statuses (`pending`, `approved`, `rejected`) without requiring a Super Admin JWT login.

**Headers:**
- `X-Client-Identifier`: Registered Client UUID *(or `X-Client-Domain` / `?domain=...`)*

**Example Response:**
```json
{
  "client_id": "294f29f9-8dfb-4b38-a452-ab2478593ad2",
  "name": "Payverse",
  "domain": "https://example.com/",
  "is_active": true,
  "expires_at": "2026-10-25T14:07:21.962Z",
  "grace_days": 3,
  "monthly_fee": 1000,
  "half_yearly_fee": 5000,
  "yearly_fee": 10000,
  "active_payment_method": {
    "name": "GPay Business QR",
    "upi_id": "example@okhdfcbank",
    "qr_image_data": "data:image/png;base64,..."
  },
  "fund_requests": [
    {
      "id": "8e1c2b3a-4d5e-6f70-8192-aabbccddeeff",
      "transaction_id": "TXN129381029",
      "status": "pending",
      "amount": 1000,
      "plan_type": "monthly",
      "created_at": "2026-12-14T10:00:00.000Z"
    }
  ]
}
```
> Returns up to the 20 most recent `fund_requests` for that client ordered by `created_at` descending.

---

## 🔒 Security & Privacy

- Sensitive files such as `.env`, WhatsApp session auth (`.wwebjs_auth/`), and runtime state are ignored via `.gitignore` to prevent leaking credentials or confidential client data.
