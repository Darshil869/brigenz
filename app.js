/**
 * Vintage Account Ledger - Core Application Logic
 */

// --- Default Configuration & State ---
const DEFAULT_CONFIG = {
    companyName: 'CR Garments Hindmata',
    dbMode: 'local', // 'local' or 'supabase'
    supabaseUrl: '',
    supabaseKey: ''
};

let config = { ...DEFAULT_CONFIG };
let parties = [];
let transactions = [];
let selectedPartyId = null;

// Filter state
let filterPreset = 'all'; // 'month', 'fiscal', 'all'
let filterStartDate = '';
let filterEndDate = '';

// SQL instructions text for modal helper
const SQL_SCHEMA_INSTRUCTIONS = `-- 1. Create Users Table
CREATE TABLE IF NOT EXISTS users (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    username TEXT UNIQUE NOT NULL,
    password TEXT NOT NULL,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT timezone('utc'::text, now()) NOT NULL
);

-- 2. Create Parties Table
CREATE TABLE IF NOT EXISTS parties (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name TEXT NOT NULL UNIQUE,
    user_id UUID REFERENCES users(id) ON DELETE CASCADE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT timezone('utc'::text, now()) NOT NULL
);

-- 3. Create Transactions Table
CREATE TABLE IF NOT EXISTS transactions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    party_id UUID REFERENCES parties(id) ON DELETE CASCADE NOT NULL,
    date DATE NOT NULL DEFAULT CURRENT_DATE,
    txn_type TEXT NOT NULL,
    bill_no TEXT,
    debit NUMERIC(15, 2) DEFAULT 0.00 NOT NULL,
    credit NUMERIC(15, 2) DEFAULT 0.00 NOT NULL,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT timezone('utc'::text, now()) NOT NULL
);

-- 4. Create indices for performance
CREATE INDEX IF NOT EXISTS idx_transactions_party_date ON transactions(party_id, date ASC, created_at ASC);

-- 5. Enable Row Level Security (RLS) policies
ALTER TABLE users ENABLE ROW LEVEL SECURITY;
ALTER TABLE parties ENABLE ROW LEVEL SECURITY;
ALTER TABLE transactions ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Allow public read access to users" ON users FOR SELECT USING (true);
CREATE POLICY "Allow public insert access to users" ON users FOR INSERT WITH CHECK (true);

CREATE POLICY "Allow public read access to parties" ON parties FOR SELECT USING (true);
CREATE POLICY "Allow public insert access to parties" ON parties FOR INSERT WITH CHECK (true);
CREATE POLICY "Allow public update access to parties" ON parties FOR UPDATE USING (true);
CREATE POLICY "Allow public delete access to parties" ON parties FOR DELETE USING (true);

CREATE POLICY "Allow public read access to transactions" ON transactions FOR SELECT USING (true);
CREATE POLICY "Allow public insert access to transactions" ON transactions FOR INSERT WITH CHECK (true);
CREATE POLICY "Allow public update access to transactions" ON transactions FOR UPDATE USING (true);
CREATE POLICY "Allow public delete access to transactions" ON transactions FOR DELETE USING (true);`;

// --- Utility: Indian Currency & Date Formatting ---
const rupeeFormatter = new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
});

function formatCurrency(amount) {
    return rupeeFormatter.format(amount);
}

function formatDate(dateString) {
    if (!dateString) return '';
    // Input is yyyy-mm-dd -> Output dd/mm/yyyy
    const parts = dateString.split('-');
    if (parts.length !== 3) return dateString;
    return `${parts[2]}/${parts[1]}/${parts[0]}`;
}

function generateUUID() {
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
        const r = Math.random() * 16 | 0, v = c == 'x' ? r : (r & 0x3 | 0x8);
        return v.toString(16);
    });
}

// --- Unified Database Interface (Supabase REST API / Local Storage) ---
const db = {
    async request(path, options = {}) {
        if (config.dbMode !== 'supabase') {
            throw new Error('Supabase mode is not active');
        }

        const url = `${config.supabaseUrl}/rest/v1/${path}`;
        const headers = {
            'apikey': config.supabaseKey,
            'Authorization': `Bearer ${config.supabaseKey}`,
            'Content-Type': 'application/json',
            ...options.headers
        };

        const response = await fetch(url, { ...options, headers });
        if (!response.ok) {
            const errText = await response.text();
            throw new Error(errText || `Supabase request failed: ${response.status}`);
        }

        // Empty response for DELETE/PATCH unless representation is requested
        if (response.status === 204) return null;
        return await response.json();
    },

    async testConnection(url, key) {
        const targetUrl = `${url}/rest/v1/parties?limit=1`;
        const headers = {
            'apikey': key,
            'Authorization': `Bearer ${key}`
        };
        const res = await fetch(targetUrl, { headers });
        if (!res.ok) {
            throw new Error(`Test failed with status ${res.status}`);
        }
        return true;
    },

    // --- Parties ---
    async getParties() {
        if (config.dbMode === 'supabase') {
            try {
                const userFilter = currentUser ? `&user_id=eq.${currentUser.id}` : '';
                return await this.request(`parties?select=*${userFilter}&order=name.asc`);
            } catch (err) {
                console.error('Supabase fetch parties failed, falling back to local', err);
            }
        }
        // Local Storage Fallback
        const local = localStorage.getItem('ledger_parties');
        let list = local ? JSON.parse(local) : [];
        if (currentUser) {
            list = list.filter(p => p.user_id === currentUser.id);
        }
        return list.sort((a, b) => a.name.localeCompare(b.name));
    },

    async createParty(name) {
        const newParty = {
            id: generateUUID(),
            name,
            user_id: currentUser ? currentUser.id : null,
            created_at: new Date().toISOString()
        };

        if (config.dbMode === 'supabase') {
            try {
                const res = await this.request('parties', {
                    method: 'POST',
                    body: JSON.stringify(newParty),
                    headers: { 'Prefer': 'return=representation' }
                });
                return res && res.length ? res[0] : newParty;
            } catch (err) {
                console.error('Supabase create party failed, falling back to local', err);
            }
        }

        // Local Storage Fallback
        const local = localStorage.getItem('ledger_parties');
        const current = local ? JSON.parse(local) : [];
        current.push(newParty);
        localStorage.setItem('ledger_parties', JSON.stringify(current));
        return newParty;
    },

    async deleteParty(id) {
        if (config.dbMode === 'supabase') {
            try {
                await this.request(`parties?id=eq.${id}`, { method: 'DELETE' });
                return;
            } catch (err) {
                console.error('Supabase delete party failed, falling back to local', err);
            }
        }

        // Local Storage Fallback (Delete party and all its transactions cascadingly)
        let currentParties = await this.getParties();
        currentParties = currentParties.filter(p => p.id !== id);
        localStorage.setItem('ledger_parties', JSON.stringify(currentParties));

        let currentTxns = localStorage.getItem('ledger_transactions');
        if (currentTxns) {
            let txns = JSON.parse(currentTxns);
            txns = txns.filter(t => t.party_id !== id);
            localStorage.setItem('ledger_transactions', JSON.stringify(txns));
        }
    },

    // --- Users ---
    async loginUser(username, password) {
        const user = PRESET_USERS[username];
        if (!user || user.password !== password) {
            throw new Error('Invalid username or password.');
        }
        if (config.dbMode === 'supabase' && config.supabaseUrl && config.supabaseKey) {
            try {
                const existing = await this.request(`users?id=eq.${user.id}&select=id`);
                if (!existing || existing.length === 0) {
                    await this.request('users', {
                        method: 'POST',
                        body: JSON.stringify({
                            id: user.id,
                            username: user.username,
                            password: user.password,
                            created_at: new Date().toISOString()
                        })
                    });
                }
            } catch (err) {
                console.error('Failed to seed user on login:', err);
            }
        }
        return { id: user.id, username: user.username };
    },

    // --- Transactions ---
    async getTransactions(partyId) {
        if (config.dbMode === 'supabase') {
            try {
                return await this.request(`transactions?party_id=eq.${partyId}&select=*&order=date.asc,created_at.asc`);
            } catch (err) {
                console.error('Supabase fetch transactions failed, falling back to local', err);
            }
        }

        // Local Storage Fallback
        const local = localStorage.getItem('ledger_transactions');
        const list = local ? JSON.parse(local) : [];
        return list
            .filter(t => t.party_id === partyId)
            .sort((a, b) => {
                const dateDiff = new Date(a.date) - new Date(b.date);
                if (dateDiff !== 0) return dateDiff;
                return new Date(a.created_at) - new Date(b.created_at);
            });
    },

    async addTransaction(partyId, date, txnType, billNo, debit, credit) {
        const newTxn = {
            id: generateUUID(),
            party_id: partyId,
            user_id: currentUser ? currentUser.id : null,
            date,
            txn_type: txnType,
            bill_no: billNo || '',
            debit: parseFloat(debit) || 0.00,
            credit: parseFloat(credit) || 0.00,
            created_at: new Date().toISOString()
        };

        if (config.dbMode === 'supabase') {
            try {
                const res = await this.request('transactions', {
                    method: 'POST',
                    body: JSON.stringify(newTxn),
                    headers: { 'Prefer': 'return=representation' }
                });
                return res && res.length ? res[0] : newTxn;
            } catch (err) {
                console.error('Supabase add transaction failed, falling back to local', err);
            }
        }

        // Local Storage Fallback
        const local = localStorage.getItem('ledger_transactions');
        const list = local ? JSON.parse(local) : [];
        list.push(newTxn);
        localStorage.setItem('ledger_transactions', JSON.stringify(list));
        return newTxn;
    },

    async deleteTransaction(id) {
        if (config.dbMode === 'supabase') {
            try {
                await this.request(`transactions?id=eq.${id}`, { method: 'DELETE' });
                return;
            } catch (err) {
                console.error('Supabase delete txn failed, falling back to local', err);
            }
        }

        // Local Storage Fallback
        const local = localStorage.getItem('ledger_transactions');
        if (local) {
            let list = JSON.parse(local);
            list = list.filter(t => t.id !== id);
            localStorage.setItem('ledger_transactions', JSON.stringify(list));
        }
    }
};

// --- Local Backup & Migration Actions ---
function exportBackup() {
    const backup = {
        config: config,
        parties: localStorage.getItem('ledger_parties') ? JSON.parse(localStorage.getItem('ledger_parties')) : [],
        transactions: localStorage.getItem('ledger_transactions') ? JSON.parse(localStorage.getItem('ledger_transactions')) : []
    };

    const blob = new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `ledger_backup_${new Date().toISOString().split('T')[0]}.json`;
    a.click();
    URL.revokeObjectURL(url);
}

function importBackup(file, callback) {
    const reader = new FileReader();
    reader.onload = async function (event) {
        try {
            const data = JSON.parse(event.target.result);
            if (!data.parties || !data.transactions) {
                alert('Invalid backup file structure.');
                return;
            }

            // Confirm import will overwrite local storage
            if (confirm('Importing data will replace your current offline storage data. Continue?')) {
                localStorage.setItem('ledger_parties', JSON.stringify(data.parties));
                localStorage.setItem('ledger_transactions', JSON.stringify(data.transactions));
                if (data.config) {
                    localStorage.setItem('ledger_config', JSON.stringify(data.config));
                }
                alert('Backup imported successfully!');
                if (callback) callback();
            }
        } catch (e) {
            alert('Error parsing JSON backup file: ' + e.message);
        }
    };
    reader.readAsText(file);
}

// --- Date Range Helper Calculations ---
function getPresetDates(preset) {
    const today = new Date();
    let start = '';
    let end = '';

    if (preset === 'month') {
        const y = today.getFullYear();
        const m = today.getMonth();
        start = new Date(y, m, 1);
        end = new Date(y, m + 1, 0);
    } else if (preset === 'fiscal') {
        // Indian Fiscal year runs Apr 1st to Mar 31st
        const currentYear = today.getFullYear();
        const startYear = today.getMonth() >= 3 ? currentYear : currentYear - 1;
        start = new Date(startYear, 3, 1); // April 1st
        end = new Date(startYear + 1, 2, 31); // March 31st next year
    }

    return {
        start: start ? start.toISOString().split('T')[0] : '',
        end: end ? end.toISOString().split('T')[0] : ''
    };
}

// --- Application Core Logic Functions ---

// Load Config from localStorage
function loadConfiguration() {
    const local = localStorage.getItem('ledger_config');
    if (local) {
        config = { ...DEFAULT_CONFIG, ...JSON.parse(local) };
    } else {
        config = { ...DEFAULT_CONFIG };
    }
}

// Save Config to localStorage
function saveConfiguration(newConfig) {
    config = { ...config, ...newConfig };
    localStorage.setItem('ledger_config', JSON.stringify(config));
    updateConnectionBadge();
}

function updateConnectionBadge() {
    const badge = document.getElementById('connection-badge');
    const label = badge.querySelector('.label');

    badge.className = 'connection-badge';
    if (config.dbMode === 'supabase' && config.supabaseUrl && config.supabaseKey) {
        badge.classList.add('supabase');
        label.textContent = 'Supabase Sync';
    } else {
        badge.classList.add('local');
        label.textContent = 'Local Storage';
    }
}

// Calculate Outstanding Balances for Sidebar Items
async function updateSidebarBalances() {
    const allParties = await db.getParties();
    const listEl = document.getElementById('party-list');
    const query = document.getElementById('party-search').value.toLowerCase();

    const itemsToAppend = [];

    for (let party of allParties) {
        if (query && !party.name.toLowerCase().includes(query)) {
            continue;
        }

        const txns = await db.getTransactions(party.id);
        let netBalance = 0; // Credits increase our debt, Debits decrease it
        txns.forEach(t => {
            netBalance += (t.credit - t.debit);
        });

        const item = document.createElement('li');
        item.className = `party-item ${selectedPartyId === party.id ? 'active' : ''}`;
        item.setAttribute('data-id', party.id);

        let balText = '';
        let balClass = '';
        if (netBalance > 0) {
            balText = formatCurrency(netBalance);
            balClass = 'cr';
        } else if (netBalance < 0) {
            balText = formatCurrency(netBalance);
            balClass = 'dr';
        } else {
            balText = '₹ 0.00';
            balClass = '';
        }

        item.innerHTML = `
            <div class="party-name-container">
                <span class="party-name-lbl" title="${party.name}">${party.name}</span>
                <span class="party-bal-lbl ${balClass}">${balText}</span>
            </div>
            <button class="party-delete-icon btn-delete-row" title="Delete Party" data-id="${party.id}">
                <svg viewBox="0 0 24 24" width="16" height="16">
                    <path fill="currentColor" d="M19,4H15.5L14.5,3H9.5L8.5,4H5V6H19M6,19A2,2 0 0,0 8,21H16A2,2 0 0,0 18,19V7H6V19Z"/>
                </svg>
            </button>
        `;

        // Select Party on click (excluding delete button)
        item.addEventListener('click', (e) => {
            if (e.target.closest('.party-delete-icon')) {
                return;
            }
            selectParty(party.id);
        });

        // Delete Party Icon click
        item.querySelector('.party-delete-icon').addEventListener('click', async (e) => {
            e.stopPropagation();
            if (confirm(`Are you sure you want to delete "${party.name}" and all its transaction history?`)) {
                await db.deleteParty(party.id);
                if (selectedPartyId === party.id) {
                    selectedPartyId = null;
                    document.getElementById('ledger-view').classList.add('d-none');
                    document.getElementById('empty-state').classList.remove('d-none');
                }
                updateSidebarBalances();
            }
        });

        itemsToAppend.push(item);
    }

    listEl.innerHTML = '';
    itemsToAppend.forEach(item => listEl.appendChild(item));
}

// Select Active Party
async function selectParty(partyId) {
    selectedPartyId = partyId;

    // Close sidebar drawer on mobile
    document.body.classList.remove('sidebar-open');

    // Highlight active in sidebar
    document.querySelectorAll('.party-item').forEach(item => {
        if (item.getAttribute('data-id') === partyId) {
            item.classList.add('active');
        } else {
            item.classList.remove('active');
        }
    });

    const activeParty = (await db.getParties()).find(p => p.id === partyId);
    if (!activeParty) return;

    // Display Ledger Panel
    document.getElementById('empty-state').classList.add('d-none');
    document.getElementById('ledger-view').classList.remove('d-none');

    // Update Header labels
    document.getElementById('selected-party-name').textContent = activeParty.name;
    document.getElementById('print-party-name').textContent = activeParty.name;

    // Load Transactions & Render
    loadTransactionsAndRender();
}

// Load Transactions, Calculate Opening/Running Balances, and Render Grid
async function loadTransactionsAndRender() {
    if (!selectedPartyId) return;

    const allTxns = await db.getTransactions(selectedPartyId);

    // Filter transactions by date range
    let filteredTxns = [];
    let priorTxns = [];

    allTxns.forEach(t => {
        const tDate = t.date; // yyyy-mm-dd

        const isAfterStart = !filterStartDate || tDate >= filterStartDate;
        const isBeforeEnd = !filterEndDate || tDate <= filterEndDate;

        if (isAfterStart && isBeforeEnd) {
            filteredTxns.push(t);
        } else if (filterStartDate && tDate < filterStartDate) {
            priorTxns.push(t);
        }
    });

    // Compute Opening Balance from prior transactions
    let openingBalance = 0;
    priorTxns.forEach(t => {
        openingBalance += (t.credit - t.debit);
    });

    // Render Table Rows
    const tbody = document.getElementById('ledger-rows');
    tbody.innerHTML = '';

    let runningBalance = openingBalance;
    let periodTotalDebit = 0;
    let periodTotalCredit = 0;

    // 1. Render Opening Balance Row if date range is active and opening balance !== 0
    if (filterStartDate && (openingBalance !== 0 || priorTxns.length > 0)) {
        const row = document.createElement('tr');
        row.className = 'opening-balance-row';

        const displayBal = formatCurrency(openingBalance);

        row.innerHTML = `
            <td class="col-date">${formatDate(filterStartDate)}</td>
            <td class="col-type">Opening Balance</td>
            <td class="col-bill"></td>
            <td class="col-debit monospace-val">${openingBalance < 0 ? formatCurrency(Math.abs(openingBalance)) : ''}</td>
            <td class="col-credit monospace-val">${openingBalance > 0 ? formatCurrency(openingBalance) : ''}</td>
            <td class="col-balance monospace-val ${openingBalance > 0 ? 'cr' : (openingBalance < 0 ? 'dr' : '')}">${displayBal}</td>
            <td class="col-actions no-print"></td>
        `;
        tbody.appendChild(row);
    }

    // 2. Render Filtered Transactions
    filteredTxns.forEach(t => {
        runningBalance += (t.credit - t.debit);
        periodTotalDebit += t.debit;
        periodTotalCredit += t.credit;

        const userMap = {
            '4c2b9a71-a4b5-4b1c-9bf7-2adbb6082e66': 'Madhuri',
            'e3b2c2d1-21cb-4b2a-88fa-05d5c0e1dbad': 'Chetan',
            'a5c2d3e4-f5b6-4c7a-8b9c-0d1e2f3a4b5c': 'Darshil'
        };
        const uploadedBy = userMap[t.user_id] || '';

        const row = document.createElement('tr');

        const displayBal = formatCurrency(runningBalance);

        row.innerHTML = `
            <td class="col-date">${formatDate(t.date)}</td>
            <td class="col-type">
                <div>${t.txn_type}</div>
                ${uploadedBy ? `<span class="uploaded-by-lbl">by ${uploadedBy}</span>` : ''}
            </td>
            <td class="col-bill">${t.bill_no || ''}</td>
            <td class="col-debit monospace-val">${t.debit > 0 ? formatCurrency(t.debit) : ''}</td>
            <td class="col-credit monospace-val">${t.credit > 0 ? formatCurrency(t.credit) : ''}</td>
            <td class="col-balance monospace-val ${runningBalance > 0 ? 'cr' : (runningBalance < 0 ? 'dr' : '')}">${displayBal}</td>
            <td class="col-actions no-print">
                <button class="btn-delete-row delete-txn-btn" title="Delete Transaction" data-id="${t.id}">
                    <svg viewBox="0 0 24 24" width="14" height="14">
                        <path fill="currentColor" d="M19,4H15.5L14.5,3H9.5L8.5,4H5V6H19M6,19A2,2 0 0,0 8,21H16A2,2 0 0,0 18,19V7H6V19Z"/>
                    </svg>
                </button>
            </td>
        `;

        row.querySelector('.delete-txn-btn').addEventListener('click', async () => {
            if (confirm('Are you sure you want to delete this ledger entry?')) {
                await db.deleteTransaction(t.id);
                loadTransactionsAndRender();
                updateSidebarBalances();
            }
        });

        tbody.appendChild(row);
    });

    // 3. Update Period Totals in Table Footer
    document.getElementById('footer-total-debit').textContent = formatCurrency(periodTotalDebit);
    document.getElementById('footer-total-credit').textContent = formatCurrency(periodTotalCredit);

    const closingBalText = formatCurrency(runningBalance);
    const closingClass = runningBalance > 0 ? 'cr' : (runningBalance < 0 ? 'dr' : '');
    const closingEl = document.getElementById('footer-closing-balance');
    closingEl.textContent = closingBalText;
    closingEl.className = `total-balance monospace-val ${closingClass}`;

    // 4. Update Header Balance
    const headerBalEl = document.getElementById('selected-party-balance');
    headerBalEl.textContent = closingBalText;
    headerBalEl.className = `balance-text ${closingClass}`;

    // 5. Update Printed Dates Duration in printable header
    const startLbl = filterStartDate ? formatDate(filterStartDate) : (allTxns.length ? formatDate(allTxns[0].date) : 'Beginning');
    const endLbl = filterEndDate ? formatDate(filterEndDate) : formatDate(new Date().toISOString().split('T')[0]);
    document.getElementById('print-start-date').textContent = startLbl;
    document.getElementById('print-end-date').textContent = endLbl;
}

// --- User Session & Auth UI Handling ---
let currentUser = null;

const PRESET_USERS = {
    'Madhuri': { id: '4c2b9a71-a4b5-4b1c-9bf7-2adbb6082e66', username: 'Madhuri', password: 'madhuri@123' },
    'Chetan': { id: 'e3b2c2d1-21cb-4b2a-88fa-05d5c0e1dbad', username: 'Chetan', password: 'chetan@123' },
    'Darshil': { id: 'a5c2d3e4-f5b6-4c7a-8b9c-0d1e2f3a4b5c', username: 'Darshil', password: 'darshil@123' }
};

function initAuth() {
    const session = localStorage.getItem('ledger_active_user');
    const authOverlay = document.getElementById('auth-screen');

    if (session) {
        currentUser = JSON.parse(session);
        authOverlay.classList.add('d-none');
        ensureUserInSupabase(currentUser);
        updateSidebarBalances();
    } else {
        currentUser = null;
        authOverlay.classList.remove('d-none');
    }
}

async function ensureUserInSupabase(user) {
    if (config.dbMode !== 'supabase' || !config.supabaseUrl || !config.supabaseKey) return;
    try {
        const existing = await db.request(`users?id=eq.${user.id}&select=id`);
        if (!existing || existing.length === 0) {
            const presetUser = PRESET_USERS[user.username];
            if (presetUser) {
                await db.request('users', {
                    method: 'POST',
                    body: JSON.stringify({
                        id: presetUser.id,
                        username: presetUser.username,
                        password: presetUser.password,
                        created_at: new Date().toISOString()
                    })
                });
                console.log(`User ${user.username} seeded to Supabase.`);
            }
        }
    } catch (err) {
        console.error('Failed to ensure user in Supabase:', err);
    }
}

// --- Event Handlers & View Initialization ---


document.addEventListener('DOMContentLoaded', () => {
    // 1. Initial configuration load
    loadConfiguration();
    document.getElementById('print-company-name').textContent = config.companyName;
    document.getElementById('settings-company').value = config.companyName;
    document.getElementById('sql-instructions-block').value = SQL_SCHEMA_INSTRUCTIONS;
    updateConnectionBadge();

    // 2. Set default transaction form date to today
    const todayStr = new Date().toISOString().split('T')[0];
    document.getElementById('txn-date').value = todayStr;
    document.getElementById('txn-pay-date').value = todayStr;

    // Automatically sync payment date when transaction date changes
    document.getElementById('txn-date').addEventListener('change', () => {
        document.getElementById('txn-pay-date').value = document.getElementById('txn-date').value;
    });

    // 3. Initialize Sidebar list
    updateSidebarBalances();

    // 4. Search Filter
    document.getElementById('party-search').addEventListener('input', updateSidebarBalances);

    // 5. Add Party Form submit
    document.getElementById('add-party-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const input = document.getElementById('new-party-name');
        const name = input.value.trim();
        if (!name) return;

        try {
            const currentParties = await db.getParties();
            if (currentParties.some(p => p.name.toLowerCase() === name.toLowerCase())) {
                alert('A party with this name already exists.');
                return;
            }

            const newParty = await db.createParty(name);
            input.value = '';
            updateSidebarBalances();
            selectParty(newParty.id);
        } catch (err) {
            alert('Failed to add party: ' + err.message);
        }
    });

    // 6. Delete Active Party Button
    document.getElementById('delete-party-btn').addEventListener('click', async () => {
        if (!selectedPartyId) return;
        const activeParty = (await db.getParties()).find(p => p.id === selectedPartyId);
        if (confirm(`Are you sure you want to delete "${activeParty.name}" and all transactions?`)) {
            await db.deleteParty(selectedPartyId);
            selectedPartyId = null;
            document.getElementById('ledger-view').classList.add('d-none');
            document.getElementById('empty-state').classList.remove('d-none');
            updateSidebarBalances();
        }
    });

    // 7. Unified Form - Payment Fields input references
    const txnTypeSelect = document.getElementById('txn-type-select');
    const txnPayDateInput = document.getElementById('txn-pay-date');
    const txnPayAmountInput = document.getElementById('txn-pay-amount');

    // 8. Unified Form Submit Handler
    const addTxnForm = document.getElementById('add-txn-form');
    addTxnForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        if (!selectedPartyId) return;

        const date = document.getElementById('txn-date').value;
        const typeSelect = txnTypeSelect.value;
        const billNo = document.getElementById('txn-bill-no').value.trim();
        const payAmtVal = parseFloat(txnPayAmountInput.value);
        const payDate = txnPayDateInput.value || date;

        if (!date || !typeSelect || isNaN(payAmtVal) || payAmtVal <= 0) {
            alert('Please enter a valid Payment Amount.');
            return;
        }

        const isDebit = (typeSelect === 'Party To Party');
        const txnDate = isDebit ? payDate : date;
        const debit = isDebit ? payAmtVal : 0;
        const credit = isDebit ? 0 : payAmtVal;

        try {
            // Log the main transaction using the payment amount
            await db.addTransaction(selectedPartyId, txnDate, typeSelect, billNo, debit, credit);

            // Clear inputs
            document.getElementById('txn-bill-no').value = '';
            txnPayAmountInput.value = '';

            // Reset payment date to match new transaction date default
            txnPayDateInput.value = document.getElementById('txn-date').value;

            loadTransactionsAndRender();
            updateSidebarBalances();
        } catch (err) {
            alert('Failed to log transaction: ' + err.message);
        }
    });

    // 9. Filters - Date range pickers
    const startInput = document.getElementById('filter-start-date');
    const endInput = document.getElementById('filter-end-date');

    const triggerFilterRender = () => {
        filterStartDate = startInput.value;
        filterEndDate = endInput.value;
        loadTransactionsAndRender();
    };

    startInput.addEventListener('change', triggerFilterRender);
    endInput.addEventListener('change', triggerFilterRender);

    // 10. Filter Presets
    document.querySelectorAll('.btn-filter').forEach(btn => {
        btn.addEventListener('click', () => {
            document.querySelectorAll('.btn-filter').forEach(b => b.classList.remove('active'));
            btn.classList.add('active');

            const preset = btn.getAttribute('data-preset');
            filterPreset = preset;

            if (preset === 'all') {
                startInput.value = '';
                endInput.value = '';
            } else {
                const dates = getPresetDates(preset);
                startInput.value = dates.start;
                endInput.value = dates.end;
            }

            triggerFilterRender();
        });
    });

    // 11. Printing Statement Trigger
    document.getElementById('print-btn').addEventListener('click', () => {
        window.print();
    });

    // Mobile Drawer Triggers
    const toggleSidebar = () => {
        document.body.classList.toggle('sidebar-open');
    };

    document.getElementById('mobile-menu-btn').addEventListener('click', toggleSidebar);
    document.getElementById('mobile-empty-menu-btn').addEventListener('click', toggleSidebar);
    document.getElementById('sidebar-overlay').addEventListener('click', () => {
        document.body.classList.remove('sidebar-open');
    });

    // 11.1 CSV Download Trigger
    document.getElementById('download-csv-btn').addEventListener('click', () => {
        if (!selectedPartyId) return;

        const partyName = document.getElementById('selected-party-name').textContent.trim() || 'Statement';

        // Build CSV Content
        let csvContent = "\ufeffDate,Txn Type,Invoice/ Bill No.,Debit,Credit,Running Balance\n";

        // Read rendered table rows from the DOM
        const rows = document.querySelectorAll('#ledger-rows tr');
        rows.forEach(row => {
            const cells = row.querySelectorAll('td');
            if (cells.length >= 6) {
                const date = cells[0].textContent.trim();
                const txnType = cells[1].textContent.trim();
                const billNo = cells[2].textContent.trim();
                // Strip currency symbols and commas for CSV compatibility
                const debit = cells[3].textContent.trim().replace(/[₹,\s]/g, '');
                const credit = cells[4].textContent.trim().replace(/[₹,\s]/g, '');
                const balance = cells[5].textContent.trim().replace(/[₹,\s]/g, '');

                csvContent += `"${date}","${txnType}","${billNo}","${debit}","${credit}","${balance}"\n`;
            }
        });

        // Add Totals row
        const totalDebit = document.getElementById('footer-total-debit').textContent.trim().replace(/[₹,\s]/g, '');
        const totalCredit = document.getElementById('footer-total-credit').textContent.trim().replace(/[₹,\s]/g, '');
        const closingBal = document.getElementById('footer-closing-balance').textContent.trim().replace(/[₹,\s]/g, '');
        csvContent += `"Total","","", "${totalDebit}","${totalCredit}","${closingBal}"\n`;

        // Download CSV
        const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `${partyName.replace(/\s+/g, '_')}_statement_${new Date().toISOString().split('T')[0]}.csv`;
        a.click();
        URL.revokeObjectURL(url);
    });

    // 12. Settings Modal Events
    const modal = document.getElementById('settings-modal');
    const settingsBtn = document.getElementById('settings-trigger');
    const closeBtn = document.getElementById('settings-close');
    const cancelBtn = document.getElementById('settings-cancel');
    const saveBtn = document.getElementById('settings-save');
    const testConnBtn = document.getElementById('test-connection-btn');
    const connStatus = document.getElementById('connection-status');

    // Db mode selector conditional layout
    const dbModeSelect = document.getElementById('settings-db-mode');
    const supabaseFields = document.getElementById('supabase-config-fields');

    dbModeSelect.addEventListener('change', () => {
        if (dbModeSelect.value === 'supabase') {
            supabaseFields.classList.remove('d-none');
        } else {
            supabaseFields.classList.add('d-none');
        }
    });

    settingsBtn.addEventListener('click', () => {
        // Load settings to modal
        document.getElementById('settings-company').value = config.companyName;
        dbModeSelect.value = config.dbMode;
        document.getElementById('settings-supabase-url').value = config.supabaseUrl || '';
        document.getElementById('settings-supabase-key').value = config.supabaseKey || '';

        if (config.dbMode === 'supabase') {
            supabaseFields.classList.remove('d-none');
        } else {
            supabaseFields.classList.add('d-none');
        }

        connStatus.textContent = '';
        modal.classList.remove('d-none');
    });

    const closeModal = () => modal.classList.add('d-none');
    closeBtn.addEventListener('click', closeModal);
    cancelBtn.addEventListener('click', closeModal);

    // Save Settings
    saveBtn.addEventListener('click', async () => {
        const companyName = document.getElementById('settings-company').value.trim() || 'CR Garments Hindmata';
        const dbMode = dbModeSelect.value;
        const supabaseUrl = document.getElementById('settings-supabase-url').value.trim();
        const supabaseKey = document.getElementById('settings-supabase-key').value.trim();

        if (dbMode === 'supabase' && (!supabaseUrl || !supabaseKey)) {
            alert('Please fill out both Supabase URL and Key fields to use Supabase Sync.');
            return;
        }

        saveConfiguration({
            companyName,
            dbMode,
            supabaseUrl,
            supabaseKey
        });

        // Apply changes
        document.getElementById('print-company-name').textContent = companyName;

        closeModal();

        // Reload layout
        if (selectedPartyId) {
            selectParty(selectedPartyId);
        } else {
            updateSidebarBalances();
        }
    });

    // Test connection
    testConnBtn.addEventListener('click', async () => {
        const url = document.getElementById('settings-supabase-url').value.trim();
        const key = document.getElementById('settings-supabase-key').value.trim();

        if (!url || !key) {
            connStatus.textContent = 'Fill in URL and Key first.';
            connStatus.className = 'status-msg error';
            return;
        }

        connStatus.textContent = 'Testing connection...';
        connStatus.className = 'status-msg';

        try {
            await db.testConnection(url, key);
            connStatus.textContent = 'Success! Connection verified.';
            connStatus.className = 'status-msg success';
        } catch (err) {
            connStatus.textContent = 'Failed to connect: ' + err.message;
            connStatus.className = 'status-msg error';
        }
    });

    // Backup Export
    document.getElementById('export-backup-btn').addEventListener('click', exportBackup);

    // Backup Import file trigger
    document.getElementById('import-backup-file').addEventListener('change', (e) => {
        const file = e.target.files[0];
        if (!file) return;

        importBackup(file, () => {
            // Reset files field
            e.target.value = '';
            closeModal();
            loadConfiguration();
            document.getElementById('print-company-name').textContent = config.companyName;
            updateConnectionBadge();
            selectedPartyId = null;
            document.getElementById('ledger-view').classList.add('d-none');
            document.getElementById('empty-state').classList.remove('d-none');
            updateSidebarBalances();
        });
    });

    // 13. Auth UI Event Listeners
    const authForm = document.getElementById('auth-form');

    authForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        const username = document.getElementById('auth-username').value;
        const password = document.getElementById('auth-password').value;

        if (!username || !password) return;

        try {
            const user = await db.loginUser(username, password);

            // Log in user
            localStorage.setItem('ledger_active_user', JSON.stringify({ id: user.id, username: user.username }));
            initAuth();
            authForm.reset();
        } catch (err) {
            alert(err.message);
        }
    });

    // Logout Button Trigger
    document.getElementById('logout-btn').addEventListener('click', () => {
        if (confirm('Are you sure you want to log out?')) {
            localStorage.removeItem('ledger_active_user');
            currentUser = null;
            selectedPartyId = null;
            document.getElementById('ledger-view').classList.add('d-none');
            document.getElementById('empty-state').classList.remove('d-none');
            initAuth();
        }
    });

    // Initialize session check
    initAuth();
});
