/* Shared helpers for bank profit admin pages */
(function (global) {
  const ADMIN_PASSWORD = '1234';
  const SESSION_KEY = 'bankAdminAuth';

  const CAR_OPTIONS = [
    { label: 'Raize', key: 'Raize' },
    { label: 'Urban Cruiser', key: 'Urban_Cruiser' },
    { label: 'Yaris', key: 'Yaris' },
    { label: 'Corolla', key: 'Corolla' },
    { label: 'Corolla HEV', key: 'Corolla_HEV' },
    { label: 'Corolla Cross', key: 'Corolla_Cross' },
    { label: 'Camry', key: 'Camry' },
    { label: 'Camry HEV', key: 'Camry_HEV' },
    { label: 'Crown', key: 'Crown' },
    { label: 'GR86', key: 'GR86' },
    { label: 'Supra', key: 'Supra' },
    { label: 'RAV4', key: 'RAV4' },
    { label: 'Fortuner', key: 'Fortuner' },
    { label: 'Prado', key: 'Prado' },
    { label: 'Highlander', key: 'Highlander' },
    { label: 'Land Cruiser', key: 'Land_Cruiser' },
    { label: 'Innova', key: 'Innova' },
    { label: 'Veloz', key: 'Veloz' },
    { label: 'Hilux Double Cab', key: 'Hilux_DC' },
    { label: 'Hilux Single Cab', key: 'Hilux_SC' }
  ];

  const YEARS = ['2024', '2025', '2026'];

  function apiBaseUrl() {
    const { protocol, hostname, port } = global.location;
    const portSuffix = port && port !== '80' && port !== '443' ? `:${port}` : '';
    return `${protocol}//${hostname}${portSuffix}`;
  }

  function isAuthed() {
    try { return sessionStorage.getItem(SESSION_KEY) === '1'; } catch { return false; }
  }

  function setAuthed(ok) {
    try {
      if (ok) sessionStorage.setItem(SESSION_KEY, '1');
      else sessionStorage.removeItem(SESSION_KEY);
    } catch { /* ignore */ }
  }

  function requireAuth(onReady) {
    const gate = document.getElementById('authGate');
    const app = document.getElementById('appRoot');
    if (isAuthed()) {
      if (gate) gate.classList.add('hidden');
      if (app) app.classList.remove('hidden');
      onReady();
      return;
    }
    if (gate) gate.classList.remove('hidden');
    if (app) app.classList.add('hidden');

    const btn = document.getElementById('btnAuth');
    const input = document.getElementById('authPassword');
    const status = document.getElementById('authStatus');

    function tryLogin() {
      if (String(input?.value || '') !== ADMIN_PASSWORD) {
        if (status) {
          status.textContent = 'Incorrect password';
          status.className = 'status err';
        }
        return;
      }
      setAuthed(true);
      if (gate) gate.classList.add('hidden');
      if (app) app.classList.remove('hidden');
      onReady();
    }

    btn?.addEventListener('click', tryLogin);
    input?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') tryLogin();
    });
  }

  async function fetchBanks() {
    const res = await fetch(`${apiBaseUrl()}/api/banks`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Failed to load banks');
    return data.banks || [];
  }

  async function saveBanks(banks) {
    const res = await fetch(`${apiBaseUrl()}/api/banks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: ADMIN_PASSWORD, banks })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Failed to save banks');
    return data;
  }

  async function saveSingleBank(updatedBank) {
    const banks = await fetchBanks();
    const idx = banks.findIndex((b) => b.id === updatedBank.id);
    if (idx < 0) throw new Error('Bank not found on server');
    banks[idx] = { ...banks[idx], ...updatedBank };
    return saveBanks(banks);
  }

  function makeRateKey(carKey, year) {
    return `${carKey}_${year}`;
  }

  function parseRateKey(key) {
    const m = String(key).match(/^(.+)_(\d{4})$/);
    if (!m) return { carKey: key, year: '' };
    return { carKey: m[1], year: m[2] };
  }

  function sortRateKeys(keys) {
    return [...keys].sort((a, b) => {
      const pa = parseRateKey(a);
      const pb = parseRateKey(b);
      if (pa.year !== pb.year) return String(pa.year).localeCompare(String(pb.year));
      return a.localeCompare(b);
    });
  }

  function esc(s) {
    return String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/"/g, '&quot;');
  }

  function setStatus(el, msg, type) {
    if (!el) return;
    el.textContent = msg || '';
    el.className = 'status' + (type ? ` ${type}` : '');
  }

  global.BankAdmin = {
    ADMIN_PASSWORD,
    CAR_OPTIONS,
    YEARS,
    apiBaseUrl,
    requireAuth,
    fetchBanks,
    saveBanks,
    saveSingleBank,
    makeRateKey,
    parseRateKey,
    sortRateKeys,
    esc,
    setStatus,
    logout() {
      setAuthed(false);
      global.location.href = 'index.html';
    }
  };
})(window);
