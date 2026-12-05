/* ==========================================================================
   Tempat Impian Kita — Dashboard Rencana Nikah (nikah.html)
   Read-only: detail wedding planner hidup di Google Sheet. Halaman ini cuma
   menampilkan ringkasan dari Apps Script web app (JSON) + tombol ke sheet.
   Tidak menulis apa pun ke sheet maupun ke Supabase.
   ========================================================================== */

const SUMMARY_URL = 'https://script.google.com/macros/s/AKfycbzmdVZ5KWQvF5sxkytUfhwHOgPpHXCe5iZHTI_DDxd4Fx_IzZ-8fH7hMVwzcGb8WQObIw/exec';

const NIKAH_CACHE_KEY = 'impian-kita:nikah-summary';
const NIKAH_TZ = 'Asia/Jakarta';
const NIKAH_FETCH_TIMEOUT_MS = 20000;
// Jeda minimal antar-fetch otomatis (visibilitychange), biar tidak membebani
// kuota Apps Script kalau app bolak-balik dibuka. Tombol refresh mengabaikan ini.
const NIKAH_MIN_AUTO_INTERVAL_MS = 30000;
const NIKAH_JATUH_TEMPO_MAX = 5;

const HARI_ID = ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'];
const BULAN_PENDEK_ID = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];

/* ---------- Helper tanggal (zona Asia/Jakarta) ---------- */

/** Hari ini di Asia/Jakarta sebagai 'YYYY-MM-DD', apa pun zona waktu HP-nya. */
function todayJakarta() {
  try {
    // en-CA memformat tanggal sebagai YYYY-MM-DD.
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: NIKAH_TZ, year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(new Date());
  } catch (err) {
    return toDateStr(new Date());
  }
}

/**
 * Normalisasi nilai tanggal dari sheet ke 'YYYY-MM-DD'.
 * Menerima 'YYYY-MM-DD' apa adanya; kalau Apps Script mengirim timestamp ISO
 * (mis. '2027-09-30T17:00:00.000Z' = 1 Okt WIB), dikonversi ke tanggal Jakarta.
 * Nilai tidak valid -> null.
 */
function normalizeDate(value) {
  if (typeof value !== 'string' || !value) return null;
  const v = value.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return v;
  const d = new Date(v);
  if (isNaN(d)) return null;
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: NIKAH_TZ, year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(d);
  } catch (err) {
    return toDateStr(d);
  }
}

/** Selisih hari kalender a -> b (keduanya 'YYYY-MM-DD'), tanpa terpengaruh DST/zona. */
function diffDays(fromStr, toStr) {
  const [y1, m1, d1] = fromStr.split('-').map(Number);
  const [y2, m2, d2] = toStr.split('-').map(Number);
  return Math.round((Date.UTC(y2, m2 - 1, d2) - Date.UTC(y1, m1 - 1, d1)) / 86400000);
}

/** 'YYYY-MM-DD' -> "Jumat, 1 Oktober 2027". */
function formatDateLongID(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const hari = HARI_ID[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
  return `${hari}, ${d} ${BULAN_ID[m - 1]} ${y}`;
}

/* ---------- Helper angka (null-safe) ---------- */

/** Angka valid atau null. Menerima number atau string angka; selain itu null. */
function toNum(v) {
  if (v === null || v === undefined || v === '' || typeof v === 'boolean') return null;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

const _fmtInt = new Intl.NumberFormat('id-ID', { maximumFractionDigits: 0 });
const _fmtRp = new Intl.NumberFormat('id-ID', {
  style: 'currency', currency: 'IDR', minimumFractionDigits: 0, maximumFractionDigits: 0,
});

function fmtInt(v) {
  const n = toNum(v);
  return n === null ? '–' : _fmtInt.format(n);
}

function fmtRupiah(v) {
  const n = toNum(v);
  return n === null ? '–' : _fmtRp.format(n);
}

/** Progress 0–1 -> persen 0–100 (dibatasi), atau null. */
function toPercent(v) {
  const n = toNum(v);
  if (n === null) return null;
  return Math.max(0, Math.min(100, Math.round(n * 100)));
}

/** Hanya izinkan link https:// (hindari javascript: dsb dari data luar). */
function safeHttpsUrl(url) {
  if (typeof url !== 'string') return '';
  try {
    const u = new URL(url);
    return u.protocol === 'https:' ? u.href : '';
  } catch (err) {
    return '';
  }
}

/* ---------- Cache localStorage ---------- */

function loadNikahCache() {
  try {
    const raw = localStorage.getItem(NIKAH_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && parsed.data && typeof parsed.data === 'object') {
      return parsed;
    }
  } catch (err) {
    console.warn('Cache ringkasan nikah tidak terbaca:', err);
  }
  return null;
}

function saveNikahCache(data, fetchedAt) {
  try {
    localStorage.setItem(NIKAH_CACHE_KEY, JSON.stringify({ data, fetchedAt }));
  } catch (err) {
    console.warn('Tidak bisa menyimpan cache ringkasan nikah:', err);
  }
}

/* ---------- Komponen Alpine ---------- */

document.addEventListener('alpine:init', () => {
  Alpine.data('nikahDashboard', () => ({
    data: null,
    fetchedAt: null,          // ISO waktu terakhir berhasil fetch (dari HP ini)
    syncStatus: 'syncing',    // 'syncing' | 'synced' | 'offline'
    isFetching: false,
    lastAttemptAt: 0,
    errorMessage: '',
    today: todayJakarta(),
    tick: Date.now(),         // dipakai supaya label "X lalu" ikut segar

    init() {
      const cached = loadNikahCache();
      if (cached) {
        this.data = cached.data;
        this.fetchedAt = cached.fetchedAt || null;
      }

      this.load({ force: true });

      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState !== 'visible') return;
        this.refreshClock();
        this.load();
      });
      window.addEventListener('online', () => this.load({ force: true }));
      window.addEventListener('offline', () => { this.syncStatus = 'offline'; });

      // Segarkan "X lalu" & tanggal hari ini (kalau app dibiarkan terbuka lewat tengah malam).
      setInterval(() => this.refreshClock(), 60000);
    },

    refreshClock() {
      this.tick = Date.now();
      this.today = todayJakarta();
    },

    async load({ force = false } = {}) {
      if (this.isFetching) return;
      if (!force && Date.now() - this.lastAttemptAt < NIKAH_MIN_AUTO_INTERVAL_MS) return;

      if (!navigator.onLine) {
        this.syncStatus = 'offline';
        return;
      }

      this.isFetching = true;
      this.lastAttemptAt = Date.now();
      this.syncStatus = 'syncing';
      this.errorMessage = '';

      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      const timer = controller ? setTimeout(() => controller.abort(), NIKAH_FETCH_TIMEOUT_MS) : null;

      try {
        // GET polos tanpa header custom -> tidak memicu CORS preflight ke Apps Script.
        const res = await fetch(SUMMARY_URL, {
          method: 'GET',
          cache: 'no-store',
          redirect: 'follow',
          signal: controller ? controller.signal : undefined,
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);

        const text = await res.text();
        let json;
        try {
          json = JSON.parse(text);
        } catch (err) {
          // Biasanya halaman login Google -> web app belum di-deploy untuk "Anyone".
          throw new Error('Respons bukan JSON');
        }
        if (!json || typeof json !== 'object' || Array.isArray(json)) {
          throw new Error('Format ringkasan tidak dikenali');
        }
        if (json.error) throw new Error(String(json.error));

        this.data = json;
        this.fetchedAt = new Date().toISOString();
        saveNikahCache(this.data, this.fetchedAt);
        this.syncStatus = 'synced';
      } catch (err) {
        console.error('Gagal memuat ringkasan nikah:', err);
        this.syncStatus = 'offline';
        this.errorMessage = err && err.name === 'AbortError'
          ? 'Server terlalu lama merespons.'
          : 'Gagal memuat ringkasan.';
      } finally {
        if (timer) clearTimeout(timer);
        this.isFetching = false;
        this.refreshClock();
      }
    },

    refresh() {
      this.load({ force: true });
    },

    /* ---------- Status ---------- */

    get isFirstLoad() {
      return !this.data && this.syncStatus === 'syncing';
    },

    get hasNoData() {
      return !this.data && this.syncStatus !== 'syncing';
    },

    get statusLabel() {
      if (this.syncStatus === 'syncing') return this.data ? 'Memperbarui...' : 'Memuat...';
      if (this.syncStatus === 'synced') return 'Tersinkron';
      return navigator.onLine ? 'Gagal memperbarui' : 'Offline';
    },

    /** "diperbarui 2 jam lalu" — tampil saat data yang terlihat adalah data lama. */
    get staleLabel() {
      void this.tick;
      if (!this.data || this.syncStatus !== 'offline' || !this.fetchedAt) return '';
      return `diperbarui ${timeAgo(this.fetchedAt)}`;
    },

    /* ---------- Countdown ---------- */

    get hariH() {
      return this.data ? normalizeDate(this.data.hariH) : null;
    },

    get countdown() {
      if (!this.hariH) return null;
      return diffDays(this.today, this.hariH);
    },

    get countdownText() {
      const d = this.countdown;
      if (d === null) return 'Target Oktober 2027';
      if (d > 0) return `H-${_fmtInt.format(d)} hari`;
      if (d === 0) return 'Hari ini, Hari H 💍';
      return `H+${_fmtInt.format(Math.abs(d))} hari`;
    },

    get hariHLabel() {
      return this.hariH ? formatDateLongID(this.hariH) : 'Tanggal pasti belum ditentukan';
    },

    get lokasiAkad() {
      const v = this.data && this.data.lokasiAkad;
      return typeof v === 'string' && v.trim() ? v.trim() : '';
    },

    /* ---------- Kartu ringkas ---------- */

    section(name) {
      const s = this.data && this.data[name];
      return s && typeof s === 'object' ? s : {};
    },

    get checklist() {
      const c = this.section('checklist');
      const lewat = toNum(c.lewatDeadline);
      const next30 = toNum(c.next30);
      return {
        percent: toPercent(c.progress),
        percentText: toPercent(c.progress) === null ? '–' : `${toPercent(c.progress)}%`,
        caption: `${fmtInt(c.selesai)} dari ${fmtInt(c.total)} tugas`,
        lewat: lewat !== null && lewat > 0 ? lewat : 0,
        next30: next30 !== null && next30 > 0 ? next30 : 0,
      };
    },

    get budget() {
      const b = this.section('budget');
      const dibayar = toNum(b.dibayar);
      const estimasi = toNum(b.estimasi);
      const plafon = toNum(b.plafon);
      const sisa = toNum(b.sisa);
      const percent = dibayar !== null && estimasi
        ? Math.max(0, Math.min(100, Math.round((dibayar / estimasi) * 100)))
        : null;
      return {
        dibayar: fmtRupiah(dibayar),
        estimasi: fmtRupiah(estimasi),
        percent,
        plafonText: plafon === null ? 'Plafon belum diisi' : `Plafon ${fmtRupiah(plafon)}`,
        plafonKosong: plafon === null,
        sisaText: sisa === null ? '' : `Sisa ${fmtRupiah(sisa)}`,
      };
    },

    get tamu() {
      const t = this.section('tamu');
      const hadir = toNum(t.hadir);
      const porsi = toNum(t.porsi);
      const extras = [];
      if (hadir !== null) extras.push(`${fmtInt(hadir)} hadir`);
      if (porsi !== null) extras.push(`${fmtInt(porsi)} porsi`);
      return {
        total: fmtInt(t.total),
        dido: fmtInt(t.dido),
        novi: fmtInt(t.novi),
        bersama: fmtInt(t.bersama),
        extra: extras.join(' · '),
      };
    },

    get dokumen() {
      const d = this.section('dokumen');
      const percent = toPercent(d.progress);
      return {
        percent,
        percentText: percent === null ? '–' : `${percent}%`,
        caption: `${fmtInt(d.selesai)} dari ${fmtInt(d.berlaku)} berkas`,
      };
    },

    /* ---------- Jatuh tempo ---------- */

    get jatuhTempo() {
      const list = this.data && Array.isArray(this.data.jatuhTempo) ? this.data.jatuhTempo : [];
      return list
        .filter((item) => item && typeof item === 'object')
        .map((item, i) => {
          const tanggal = normalizeDate(item.tanggal);
          const kategori = typeof item.kategori === 'string' ? item.kategori.trim() : '';
          const judul = typeof item.judul === 'string' ? item.judul.trim() : '';
          const selisih = tanggal ? diffDays(this.today, tanggal) : null;
          return {
            key: `${tanggal || 'x'}-${i}`,
            tanggal,
            dateDay: tanggal ? String(Number(tanggal.slice(8, 10))) : '–',
            dateMonth: tanggal ? BULAN_PENDEK_ID[Number(tanggal.slice(5, 7)) - 1] : '',
            title: judul || kategori || 'Tanpa judul',
            kategori: judul ? kategori : '',
            info: this.formatInfo(item.info),
            lewat: selisih !== null && selisih < 0,
            whenText: this.formatWhen(selisih),
          };
        })
        .sort((a, b) => {
          if (a.tanggal === b.tanggal) return 0;
          if (!a.tanggal) return 1;
          if (!b.tanggal) return -1;
          return a.tanggal < b.tanggal ? -1 : 1;
        })
        .slice(0, NIKAH_JATUH_TEMPO_MAX);
    },

    formatInfo(info) {
      if (typeof info === 'number' && Number.isFinite(info)) return `Sisa bayar ${fmtRupiah(info)}`;
      if (typeof info === 'string' && info.trim()) {
        const s = info.trim();
        // Angka yang dikirim sebagai teks tetap dianggap nominal sisa bayar.
        if (/^\d+([.,]\d+)?$/.test(s)) return `Sisa bayar ${fmtRupiah(Number(s.replace(',', '.')))}`;
        return /^pic\b/i.test(s) ? s : `PIC: ${s}`;
      }
      return '';
    },

    formatWhen(selisih) {
      if (selisih === null) return '';
      if (selisih === 0) return 'Hari ini';
      if (selisih === 1) return 'Besok';
      if (selisih < 0) return `Lewat ${Math.abs(selisih)} hari`;
      return `${selisih} hari lagi`;
    },

    /* ---------- Link ke Google Sheet ---------- */

    get sheetUrl() {
      return this.data ? safeHttpsUrl(this.data.sheetUrl) : '';
    },

    get tabs() {
      const base = this.sheetUrl.split('#')[0];
      if (!base || !this.data || !Array.isArray(this.data.tabs)) return [];
      return this.data.tabs
        .filter((t) => t && typeof t.name === 'string' && t.name.trim())
        .map((t, i) => {
          const gid = t.gid === null || t.gid === undefined || t.gid === '' ? null : String(t.gid);
          return {
            key: `${gid ?? 'x'}-${i}`,
            name: t.name.trim(),
            href: gid === null ? base : `${base}#gid=${encodeURIComponent(gid)}`,
          };
        });
    },
  }));
});
