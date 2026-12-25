import { initializeApp } from 'firebase/app';
import { getAuth, signInAnonymously, User } from 'firebase/auth';
import {
  getFirestore,
  doc,
  setDoc,
  deleteDoc,
  getDoc,
  getDocs,
  collection,
  onSnapshot,
  getDocFromServer,
  Unsubscribe
} from 'firebase/firestore';
import firebaseConfig from '../firebase-applet-config.json';

export const DEFAULT_CENTRAL_BRANCH_ID = 'id_pusat';

export const app = initializeApp(firebaseConfig);
export const auth = getAuth(app);
const firestoreDatabaseId = (firebaseConfig as any).firestoreDatabaseId;
export const db = firestoreDatabaseId ? getFirestore(app, firestoreDatabaseId) : getFirestore(app);

let authPromise: Promise<User | null> | null = null;

export async function ensureFirebaseAuth(): Promise<User | null> {
  if (auth.currentUser) return auth.currentUser;
  if (!authPromise) {
    authPromise = signInAnonymously(auth)
      .then((cred) => cred.user)
      .catch((err) => {
        console.warn('Anonymous Firebase Auth fallback skipped:', err);
        return null;
      });
  }
  return authPromise;
}

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
  };
}

export function handleFirestoreError(error: unknown, operationType: OperationType, path: string | null) {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid ?? null,
      email: auth.currentUser?.email ?? null,
    },
    operationType,
    path
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

export const ROLE_LEVELS: Record<string, number> = {
  owner: 5,
  super_admin: 5,
  superadmin: 5,
  pemilik: 5,
  admin: 4,
  branch_admin: 4,
  manager: 3,
  supervisor: 2,
  kasir: 1,
  cashier: 1,
  staff: 1
};

export function getRoleLevel(role?: string | null, explicitLevel?: unknown): number {
  if (typeof explicitLevel === 'number' && Number.isFinite(explicitLevel)) {
    return explicitLevel;
  }
  const key = String(role || '').trim().toLowerCase();
  return ROLE_LEVELS[key] ?? 1;
}

export function isManagerOrAbove(role?: string | null, explicitLevel?: unknown): boolean {
  return getRoleLevel(role, explicitLevel) >= 3;
}

export function sanitizeDocId(rawId: unknown, prefix = 'item', idx = 0): string {
  if (rawId !== undefined && rawId !== null) {
    const cleaned = String(rawId).trim().replace(/[^a-zA-Z0-9_-]/g, '_');
    if (cleaned.length > 0) return cleaned.slice(0, 128);
  }
  return `${prefix}-${Date.now()}-${idx}`;
}

export function normalizeBranchId(rawId?: unknown): string {
  const raw = String(rawId || '').trim();
  if (!raw || raw.toLowerCase() === 'pusat') return DEFAULT_CENTRAL_BRANCH_ID;
  return sanitizeDocId(raw, 'branch', 0);
}

export function normalizeEmailKey(email: string): string {
  return sanitizeDocId(String(email || '').trim().toLowerCase(), 'acc', 0);
}

export function normalizeUsernameId(username: string): string {
  return sanitizeDocId(String(username || '').trim().toLowerCase(), 'user', 0);
}

function cleanPayload<T>(obj: T): T {
  return JSON.parse(JSON.stringify(obj));
}

async function sha256Hex(input: string): Promise<string> {
  try {
    if (typeof crypto !== 'undefined' && crypto.subtle) {
      const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
      return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
    }
  } catch {
    // ignore subtle crypto fallback
  }
  return '';
}

let currentActiveBranchId: string | null = null;
let branchScopedUnsubs: Unsubscribe[] = [];
let backofficeUnsubs: Unsubscribe[] = [];
let branchesListUnsub: Unsubscribe | null = null;

function updateFirestoreStatusUI(connected: boolean, message: string) {
  const detailBadge = document.getElementById('adminFirestoreInfo');
  if (detailBadge) {
    detailBadge.textContent = connected
      ? `Project: ${firebaseConfig.projectId} · Cabang: ${currentActiveBranchId || DEFAULT_CENTRAL_BRANCH_ID}`
      : message || 'Menghubungkan...';
  }
  const footerBadge = document.getElementById('adminFirestoreFooterInfo');
  if (footerBadge) {
    footerBadge.textContent = connected
      ? `Database: ${firebaseConfig.projectId} · Multi-Cabang Aktif (${currentActiveBranchId || DEFAULT_CENTRAL_BRANCH_ID})`
      : `Database: ${firebaseConfig.projectId} (${message})`;
  }
}

async function testConnection() {
  try {
    await ensureFirebaseAuth();
    await getDocFromServer(doc(db, 'test', 'connection'));
    updateFirestoreStatusUI(true, 'Terhubung ke Cloud Firestore');
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error('Please check your Firebase configuration.');
      updateFirestoreStatusUI(false, 'Offline');
    } else {
      updateFirestoreStatusUI(true, 'Terhubung ke Cloud Firestore');
    }
  }
}

export function getActiveBranchId(): string | null {
  return currentActiveBranchId;
}

export function setActiveBranchId(branchId: string | null) {
  currentActiveBranchId = branchId ? normalizeBranchId(branchId) : null;
}

// ============================================================================
// AKUN POS & USERNAME MULTI-CABANG (GATE LEVEL MANAGER KE ATAS)
// ============================================================================

export async function checkAccountsEmpty(): Promise<boolean> {
  try {
    await ensureFirebaseAuth();
    const snap = await getDocs(collection(db, 'accounts'));
    return snap.empty;
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, 'accounts');
    return false;
  }
}

export async function bootstrapOwnerAccount(params: {
  email: string;
  businessName?: string;
  username: string;
  pin: string;
  initialBranchName?: string;
}) {
  await ensureFirebaseAuth();
  const email = String(params.email || '').trim().toLowerCase();
  const username = String(params.username || '').trim();
  const pin = String(params.pin || '').trim();
  if (!email || !username || !pin) {
    throw new Error('Email POS, Username, dan PIN wajib diisi.');
  }
  const existing = await getDocs(collection(db, 'accounts'));
  if (!existing.empty) {
    throw new Error('Akun POS sudah terdaftar. Silakan login menggunakan Email POS, Username, dan PIN yang terdaftar.');
  }

  const accountId = normalizeEmailKey(email);
  const usernameId = normalizeUsernameId(username);
  const pinHash = await sha256Hex(pin);
  const nowIso = new Date().toISOString();

  // Buat cabang pusat perdana dengan ID default id_pusat
  let centralBranchId = DEFAULT_CENTRAL_BRANCH_ID;
  const branchSnap = await getDocs(collection(db, 'branches'));
  if (!branchSnap.empty) {
    const idPusatDoc = branchSnap.docs.find((d) => d.id === DEFAULT_CENTRAL_BRANCH_ID);
    centralBranchId = idPusatDoc ? idPusatDoc.id : branchSnap.docs[0].id;
  } else {
    const branchName = (params.initialBranchName || params.businessName || 'Cabang Pusat').trim();
    const slug = branchName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || DEFAULT_CENTRAL_BRANCH_ID;
    await setDoc(doc(db, 'branches', centralBranchId), cleanPayload({
      id: centralBranchId,
      accountId,
      name: branchName,
      slug,
      isActive: true,
      isCentral: true,
      ownerEmail: email,
      whatsappNumber: '',
      address: '',
      mapsUrl: '',
      originLat: -6.200000,
      originLng: 106.816666,
      hours: '09.00 - 21.00 WIB',
      currencyLocale: 'id-ID',
      currencyCode: 'IDR',
      createdAt: nowIso,
      updatedAt: nowIso
    }));
  }

  await setDoc(doc(db, 'accounts', accountId), cleanPayload({
    accountId,
    email,
    businessName: (params.businessName || 'Bisnis Saya').trim(),
    isActive: true,
    centralBranchId,
    createdAt: nowIso,
    updatedAt: nowIso
  }));

  await setDoc(doc(db, 'accounts', accountId, 'users', usernameId), cleanPayload({
    username,
    displayName: username,
    pin,
    pinHash,
    role: 'owner',
    roleLevel: 5,
    branchIds: ['*'],
    isActive: true,
    source: 'web',
    createdAt: nowIso,
    updatedAt: nowIso
  }));

  return {
    accountId,
    email,
    businessName: (params.businessName || 'Bisnis Saya').trim(),
    username,
    displayName: username,
    role: 'owner',
    roleLevel: 5,
    isOwner: true,
    allowedBranchIds: ['*'],
    centralBranchId
  };
}

export async function verifyPosLogin(emailRaw: string, usernameRaw: string, pinRaw: string) {
  await ensureFirebaseAuth();
  const email = String(emailRaw || '').trim().toLowerCase();
  const username = String(usernameRaw || '').trim();
  const pin = String(pinRaw || '').trim();

  if (!email || !username || !pin) {
    return { ok: false, code: 'EMPTY_FIELDS', message: 'Email POS, Username, dan PIN wajib diisi.' };
  }

  const candidateAccountId = normalizeEmailKey(email);
  let accountDocId: string | null = null;
  let accountData: any = null;

  try {
    const directSnap = await getDoc(doc(db, 'accounts', candidateAccountId));
    if (directSnap.exists()) {
      accountDocId = directSnap.id;
      accountData = directSnap.data();
    } else {
      const allAccounts = await getDocs(collection(db, 'accounts'));
      for (const d of allAccounts.docs) {
        const data = d.data();
        if (String(data?.email || '').trim().toLowerCase() === email) {
          accountDocId = d.id;
          accountData = data;
          break;
        }
      }
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, `accounts/${candidateAccountId}`);
  }

  if (!accountDocId || !accountData) {
    return {
      ok: false,
      code: 'EMAIL_NOT_FOUND',
      message: 'Email belum terdaftar di POS Kasir. Daftarkan email di aplikasi POS terlebih dahulu.'
    };
  }

  if (accountData.isActive === false) {
    return {
      ok: false,
      code: 'ACCOUNT_INACTIVE',
      message: 'Akun bisnis ini sedang dinonaktifkan.'
    };
  }

  const candidateUsernameId = normalizeUsernameId(username);
  let userData: any = null;

  try {
    const directUserSnap = await getDoc(doc(db, 'accounts', accountDocId, 'users', candidateUsernameId));
    if (directUserSnap.exists()) {
      userData = directUserSnap.data();
    } else {
      const usersSnap = await getDocs(collection(db, 'accounts', accountDocId, 'users'));
      for (const d of usersSnap.docs) {
        const data = d.data();
        if (String(data?.username || '').trim().toLowerCase() === username.toLowerCase()) {
          userData = data;
          break;
        }
      }
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, `accounts/${accountDocId}/users/${candidateUsernameId}`);
  }

  if (!userData) {
    return {
      ok: false,
      code: 'USER_NOT_FOUND',
      message: `Username "${username}" tidak ditemukan pada akun POS ${email}.`
    };
  }

  if (userData.isActive === false) {
    return {
      ok: false,
      code: 'USER_INACTIVE',
      message: `Username "${username}" sedang dinonaktifkan.`
    };
  }

  const inputPinHash = await sha256Hex(pin);
  const pinMatches =
    (typeof userData.pin === 'string' && userData.pin === pin) ||
    (typeof userData.pin === 'number' && String(userData.pin) === pin) ||
    (typeof userData.pinHash === 'string' && userData.pinHash.length > 0 && userData.pinHash === inputPinHash);

  if (!pinMatches) {
    return {
      ok: false,
      code: 'INVALID_PIN',
      message: 'PIN salah. Periksa kembali PIN username Anda.'
    };
  }

  const role = String(userData.role || 'kasir').trim().toLowerCase();
  const roleLevel = getRoleLevel(role, userData.roleLevel);

  // GATE WAJIB: Hanya level Manager ke atas (roleLevel >= 3) yang boleh login ke Website
  if (roleLevel < 3) {
    return {
      ok: false,
      code: 'ROLE_FORBIDDEN',
      message: `Akses ditolak: Level jabatan "${userData.role || 'Kasir'}" hanya untuk aplikasi POS Kasir. Login Website khusus level Manager ke atas.`
    };
  }

  const allowedBranchIds = Array.isArray(userData.branchIds) && userData.branchIds.length > 0
    ? userData.branchIds.map((b: unknown) => {
        const s = String(b);
        return s.toLowerCase() === 'pusat' ? DEFAULT_CENTRAL_BRANCH_ID : s;
      })
    : (roleLevel >= 5 ? ['*'] : []);

  const centralRaw = String(accountData.centralBranchId || '').trim();
  const centralBranchId = centralRaw.toLowerCase() === 'pusat'
    ? DEFAULT_CENTRAL_BRANCH_ID
    : (centralRaw || DEFAULT_CENTRAL_BRANCH_ID);

  return {
    ok: true,
    accountId: accountDocId,
    email: accountData.email || email,
    businessName: accountData.businessName || '',
    centralBranchId,
    username: userData.username || username,
    displayName: userData.displayName || userData.username || username,
    role,
    roleLevel,
    isOwner: roleLevel >= 5,
    allowedBranchIds
  };
}

export async function listAccountUsers(accountId: string) {
  await ensureFirebaseAuth();
  const accId = sanitizeDocId(accountId, 'acc', 0);
  const path = `accounts/${accId}/users`;
  try {
    const snap = await getDocs(collection(db, 'accounts', accId, 'users'));
    const list: any[] = [];
    snap.forEach((d) => {
      const data = d.data() || {};
      list.push({ ...data, id: d.id });
    });
    list.sort((a, b) => getRoleLevel(b.role, b.roleLevel) - getRoleLevel(a.role, a.roleLevel));
    return list;
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, path);
    return [];
  }
}

export async function saveAccountUser(accountId: string, userObj: Record<string, any>) {
  await ensureFirebaseAuth();
  const accId = sanitizeDocId(accountId, 'acc', 0);
  const username = String(userObj.username || '').trim();
  const usernameId = normalizeUsernameId(username);
  const path = `accounts/${accId}/users/${usernameId}`;
  try {
    const role = String(userObj.role || 'manager').trim().toLowerCase();
    const roleLevel = getRoleLevel(role, userObj.roleLevel);
    const pin = String(userObj.pin || '').trim();
    const pinHash = pin ? await sha256Hex(pin) : (userObj.pinHash || '');
    const payload: Record<string, any> = {
      username,
      displayName: String(userObj.displayName || username).trim(),
      role,
      roleLevel,
      branchIds: Array.isArray(userObj.branchIds) ? userObj.branchIds : [],
      isActive: userObj.isActive !== false,
      source: userObj.source || 'web',
      updatedAt: new Date().toISOString()
    };
    if (pin) {
      payload.pin = pin;
      payload.pinHash = pinHash;
    }
    await setDoc(doc(db, 'accounts', accId, 'users', usernameId), cleanPayload(payload), { merge: true });
    return usernameId;
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

export async function deleteAccountUser(accountId: string, usernameOrId: string) {
  await ensureFirebaseAuth();
  const accId = sanitizeDocId(accountId, 'acc', 0);
  const userId = normalizeUsernameId(usernameOrId);
  const path = `accounts/${accId}/users/${userId}`;
  try {
    await deleteDoc(doc(db, 'accounts', accId, 'users', userId));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, path);
  }
}

// ============================================================================
// MANAJEMEN CABANG & SALIN DARI PUSAT
// ============================================================================

export function listenBranches(callback: (branches: any[]) => void) {
  if (branchesListUnsub) {
    branchesListUnsub();
    branchesListUnsub = null;
  }
  try {
    ensureFirebaseAuth();
    branchesListUnsub = onSnapshot(
      collection(db, 'branches'),
      (snap) => {
        const list: any[] = [];
        snap.forEach((d) => {
          const data = d.data() || {};
          // Hindari dokumen legacy "pusat" muncul ganda jika "id_pusat" sudah ada
          list.push({ ...data, id: sanitizeDocId(data.id ?? d.id, 'branch', list.length) });
        });
        const hasIdPusat = list.some((b) => b.id === DEFAULT_CENTRAL_BRANCH_ID);
        const filtered = hasIdPusat
          ? list.filter((b) => b.id.toLowerCase() !== 'pusat')
          : list;
        filtered.sort((a, b) => {
          if (Boolean(a.isCentral) !== Boolean(b.isCentral)) return a.isCentral ? -1 : 1;
          return String(a.name || '').localeCompare(String(b.name || ''));
        });
        callback(filtered);
      },
      (error) => {
        handleFirestoreError(error, OperationType.LIST, 'branches');
      }
    );
    return branchesListUnsub;
  } catch (err) {
    console.error('listenBranches error:', err);
    return null;
  }
}

export async function saveBranch(branchObj: Record<string, any>) {
  await ensureFirebaseAuth();
  const branchId = normalizeBranchId(branchObj.id || branchObj.slug || branchObj.name);
  const path = `branches/${branchId}`;
  try {
    const slug = String(branchObj.slug || branchId)
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-|-$/g, '') || branchId;

    const payload = {
      ...branchObj,
      id: branchId,
      slug,
      name: String(branchObj.name || 'Cabang Baru').trim(),
      isActive: branchObj.isActive !== false,
      isCentral: Boolean(branchObj.isCentral),
      updatedAt: new Date().toISOString()
    };
    await setDoc(doc(db, 'branches', branchId), cleanPayload(payload), { merge: true });
    return branchId;
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

export async function deleteBranch(branchIdRaw: string) {
  await ensureFirebaseAuth();
  const branchId = sanitizeDocId(branchIdRaw, 'branch', 0);
  const path = `branches/${branchId}`;
  try {
    const subcols = [
      'settings',
      'categories',
      'products',
      'modifier_groups',
      'extras',
      'packages',
      'orders',
      'sales',
      'ingredients',
      'stock_orders',
      'stock_wastes',
      'attendance'
    ];
    for (const sub of subcols) {
      const snap = await getDocs(collection(db, 'branches', branchId, sub));
      for (const d of snap.docs) {
        await deleteDoc(doc(db, 'branches', branchId, sub, d.id));
      }
    }
    await deleteDoc(doc(db, 'branches', branchId));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, path);
  }
}

export async function copyFromCentralBranch(
  centralBranchIdRaw: string,
  targetBranchIdRaw: string,
  options: { copyAppearance?: boolean; copyCatalog?: boolean } = { copyAppearance: true, copyCatalog: true }
) {
  await ensureFirebaseAuth();
  const srcId = normalizeBranchId(centralBranchIdRaw);
  const dstId = normalizeBranchId(targetBranchIdRaw);
  if (!srcId || !dstId || srcId === dstId) {
    throw new Error('Cabang sumber dan cabang tujuan harus berbeda.');
  }

  try {
    if (options.copyAppearance !== false) {
      const appSnap = await getDoc(doc(db, 'branches', srcId, 'settings', 'appearance'));
      if (appSnap.exists()) {
        await setDoc(
          doc(db, 'branches', dstId, 'settings', 'appearance'),
          cleanPayload({ ...appSnap.data(), updatedAt: new Date().toISOString() }),
          { merge: true }
        );
      }
    }

    if (options.copyCatalog !== false) {
      const catalogCols = ['categories', 'products', 'modifier_groups', 'extras', 'packages'];
      for (const colName of catalogCols) {
        const dstSnap = await getDocs(collection(db, 'branches', dstId, colName));
        for (const d of dstSnap.docs) {
          await deleteDoc(doc(db, 'branches', dstId, colName, d.id));
        }
        const srcSnap = await getDocs(collection(db, 'branches', srcId, colName));
        for (const d of srcSnap.docs) {
          await setDoc(doc(db, 'branches', dstId, colName, d.id), cleanPayload(d.data()));
        }
      }
      const srcCatListSnap = await getDoc(doc(db, 'branches', srcId, 'settings', 'categories'));
      if (srcCatListSnap.exists()) {
        await setDoc(doc(db, 'branches', dstId, 'settings', 'categories'), cleanPayload(srcCatListSnap.data()));
      }
      const srcVarGroupsSnap = await getDoc(doc(db, 'branches', srcId, 'settings', 'variationGroups'));
      if (srcVarGroupsSnap.exists()) {
        await setDoc(doc(db, 'branches', dstId, 'settings', 'variationGroups'), cleanPayload(srcVarGroupsSnap.data()));
      }
    }
    return true;
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `branches/${dstId}`);
    return false;
  }
}

// ============================================================================
// SINKRONISASI DATA PER-CABANG (POS UTORIPOS + STOREFRONT + BACKOFFICE)
// ============================================================================

function resolveBranchId(branchId?: string | null): string {
  const bId = branchId || currentActiveBranchId || DEFAULT_CENTRAL_BRANCH_ID;
  return normalizeBranchId(bId);
}

export async function syncAppearanceToFirestore(appearanceData: any, branchId?: string | null) {
  await ensureFirebaseAuth();
  const bId = resolveBranchId(branchId);
  const path = `branches/${bId}/settings/appearance`;
  try {
    if (!appearanceData || typeof appearanceData !== 'object') return;
    await setDoc(
      doc(db, 'branches', bId, 'settings', 'appearance'),
      cleanPayload({ ...appearanceData, updatedAt: new Date().toISOString() }),
      { merge: true }
    );
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

export async function syncConfigToFirestore(configData: any, branchId?: string | null) {
  await ensureFirebaseAuth();
  const bId = resolveBranchId(branchId);
  const path = `branches/${bId}`;
  try {
    if (!configData || typeof configData !== 'object') return;
    await setDoc(
      doc(db, 'branches', bId),
      cleanPayload({
        ...configData,
        id: bId,
        updatedAt: new Date().toISOString()
      }),
      { merge: true }
    );
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

export async function syncCategoriesToFirestore(categories: any[], branchId?: string | null) {
  await ensureFirebaseAuth();
  const bId = resolveBranchId(branchId);
  const path = `branches/${bId}/categories`;
  try {
    if (!Array.isArray(categories)) return;
    const activeIds = new Set<string>();
    for (let i = 0; i < categories.length; i++) {
      const cat = categories[i];
      if (!cat || typeof cat !== 'object') continue;
      const docId = sanitizeDocId(cat.id, 'cat', i);
      activeIds.add(docId);
      await setDoc(
        doc(db, 'branches', bId, 'categories', docId),
        cleanPayload({ ...cat, id: docId, sortIndex: i }),
        { merge: true }
      );
    }
    const existingSnaps = await getDocs(collection(db, 'branches', bId, 'categories'));
    for (const d of existingSnaps.docs) {
      if (!activeIds.has(d.id)) {
        await deleteDoc(doc(db, 'branches', bId, 'categories', d.id));
      }
    }
    const catNames = categories.map((c: any) => (c && c.name ? String(c.name).trim() : '')).filter(Boolean);
    await setDoc(
      doc(db, 'branches', bId, 'settings', 'categories'),
      cleanPayload({ list: catNames, updatedAt: Date.now() })
    );
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

export async function deleteCategoryFromFirestore(catId: string, branchId?: string | null) {
  await ensureFirebaseAuth();
  const bId = resolveBranchId(branchId);
  const docId = sanitizeDocId(catId, 'cat', 0);
  const path = `branches/${bId}/categories/${docId}`;
  try {
    await deleteDoc(doc(db, 'branches', bId, 'categories', docId));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, path);
  }
}

export async function syncProductsToFirestore(products: any[], branchId?: string | null) {
  await ensureFirebaseAuth();
  const bId = resolveBranchId(branchId);
  const path = `branches/${bId}/products`;
  try {
    if (!Array.isArray(products)) return;
    const now = Date.now();
    const activeIds = new Set<string>();
    for (let i = 0; i < products.length; i++) {
      const prod = products[i];
      if (!prod || typeof prod !== 'object') continue;
      const docId = sanitizeDocId(prod.id, 'prod', i);
      activeIds.add(docId);
      await setDoc(
        doc(db, 'branches', bId, 'products', docId),
        cleanPayload({ ...prod, id: docId, sortIndex: i, updatedAt: Number(prod.updatedAt) || now }),
        { merge: true }
      );
    }
    const existingSnaps = await getDocs(collection(db, 'branches', bId, 'products'));
    for (const d of existingSnaps.docs) {
      if (!activeIds.has(d.id)) {
        await deleteDoc(doc(db, 'branches', bId, 'products', d.id));
      }
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

export async function syncSingleProductToFirestore(product: any, branchId?: string | null) {
  await ensureFirebaseAuth();
  const bId = resolveBranchId(branchId);
  const docId = sanitizeDocId(product?.id, 'prod', 0);
  const path = `branches/${bId}/products/${docId}`;
  try {
    if (!product || typeof product !== 'object') return;
    await setDoc(
      doc(db, 'branches', bId, 'products', docId),
      cleanPayload({ ...product, id: docId, updatedAt: Date.now() }),
      { merge: true }
    );
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

export async function deleteProductFromFirestore(productId: string, branchId?: string | null) {
  await ensureFirebaseAuth();
  const bId = resolveBranchId(branchId);
  const docId = sanitizeDocId(productId, 'prod', 0);
  const path = `branches/${bId}/products/${docId}`;
  try {
    await deleteDoc(doc(db, 'branches', bId, 'products', docId));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, path);
  }
}

export async function syncModifierGroupToFirestore(group: Record<string, any>, branchId?: string | null) {
  await ensureFirebaseAuth();
  const bId = resolveBranchId(branchId);
  const name = String(group?.name || '').trim();
  if (!name) return;
  const docId = name.toLowerCase().replace(/[^a-z0-9_-]/g, '_') || 'group';
  const path = `branches/${bId}/modifier_groups/${docId}`;
  try {
    await setDoc(
      doc(db, 'branches', bId, 'modifier_groups', docId),
      cleanPayload({
        name,
        selectionType: String(group.selectionType || 'SINGLE').toUpperCase() === 'MULTIPLE' ? 'MULTIPLE' : 'SINGLE',
        required: Boolean(group.required),
        isDeleted: Boolean(group.isDeleted),
        updatedAt: Date.now(),
        options: Array.isArray(group.options)
          ? group.options.map((o: any) => ({ name: String(o?.name || '').trim(), price: Number(o?.price) || 0 })).filter((o: any) => o.name)
          : []
      }),
      { merge: true }
    );
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

export async function syncExtrasToFirestore(extras: any[], branchId?: string | null) {
  await ensureFirebaseAuth();
  const bId = resolveBranchId(branchId);
  const path = `branches/${bId}/extras`;
  try {
    if (!Array.isArray(extras)) return;
    const activeIds = new Set<string>();
    for (let i = 0; i < extras.length; i++) {
      const ext = extras[i];
      if (!ext || typeof ext !== 'object') continue;
      const docId = sanitizeDocId(ext.id, 'ext', i);
      activeIds.add(docId);
      await setDoc(
        doc(db, 'branches', bId, 'extras', docId),
        cleanPayload({ ...ext, id: docId, sortIndex: i })
      );
    }
    const existingSnaps = await getDocs(collection(db, 'branches', bId, 'extras'));
    for (const d of existingSnaps.docs) {
      if (!activeIds.has(d.id)) {
        await deleteDoc(doc(db, 'branches', bId, 'extras', d.id));
      }
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

export async function deleteExtraFromFirestore(extraId: string, branchId?: string | null) {
  await ensureFirebaseAuth();
  const bId = resolveBranchId(branchId);
  const docId = sanitizeDocId(extraId, 'ext', 0);
  const path = `branches/${bId}/extras/${docId}`;
  try {
    await deleteDoc(doc(db, 'branches', bId, 'extras', docId));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, path);
  }
}

export async function syncPackagesToFirestore(packages: any[], branchId?: string | null) {
  await ensureFirebaseAuth();
  const bId = resolveBranchId(branchId);
  const path = `branches/${bId}/packages`;
  try {
    if (!Array.isArray(packages)) return;
    const activeIds = new Set<string>();
    for (let i = 0; i < packages.length; i++) {
      const pkg = packages[i];
      if (!pkg || typeof pkg !== 'object') continue;
      const docId = sanitizeDocId(pkg.id, 'pkg', i);
      activeIds.add(docId);
      await setDoc(
        doc(db, 'branches', bId, 'packages', docId),
        cleanPayload({ ...pkg, id: docId, sortIndex: i })
      );
    }
    const existingSnaps = await getDocs(collection(db, 'branches', bId, 'packages'));
    for (const d of existingSnaps.docs) {
      if (!activeIds.has(d.id)) {
        await deleteDoc(doc(db, 'branches', bId, 'packages', d.id));
      }
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

export async function deletePackageFromFirestore(pkgId: string, branchId?: string | null) {
  await ensureFirebaseAuth();
  const bId = resolveBranchId(branchId);
  const docId = sanitizeDocId(pkgId, 'pkg', 0);
  const path = `branches/${bId}/packages/${docId}`;
  try {
    await deleteDoc(doc(db, 'branches', bId, 'packages', docId));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, path);
  }
}

export async function submitOrderToFirestore(orderData: Record<string, any>, branchId?: string | null) {
  await ensureFirebaseAuth();
  const bId = resolveBranchId(branchId);
  const docId = sanitizeDocId(orderData?.orderId || `ord-${Date.now()}`, 'ord', 0);
  const path = `branches/${bId}/orders/${docId}`;
  try {
    if (!orderData || typeof orderData !== 'object') {
      throw new Error('Data pesanan tidak valid');
    }
    const payload = cleanPayload({
      ...orderData,
      branchId: bId,
      orderId: docId,
      status: orderData.status || 'PENDING',
      timestamp: Number(orderData.timestamp) || Date.now()
    });
    await setDoc(doc(db, 'branches', bId, 'orders', docId), payload);
    return docId;
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, path);
  }
}

export async function updateOrderStatusInFirestore(orderId: string, status: string, branchId?: string | null) {
  await ensureFirebaseAuth();
  const bId = resolveBranchId(branchId);
  const docId = sanitizeDocId(orderId, 'ord', 0);
  const path = `branches/${bId}/orders/${docId}`;
  try {
    await setDoc(
      doc(db, 'branches', bId, 'orders', docId),
      cleanPayload({ status, updatedAt: Date.now() }),
      { merge: true }
    );
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

export function listenToOrderStatus(
  orderId: string,
  onStatusChange: (data: any, docId: string) => void,
  branchId?: string | null
) {
  try {
    ensureFirebaseAuth();
    const bId = resolveBranchId(branchId);
    const docId = sanitizeDocId(orderId, 'ord', 0);
    const path = `branches/${bId}/orders/${docId}`;
    return onSnapshot(
      doc(db, 'branches', bId, 'orders', docId),
      (snap) => {
        if (snap.exists() && typeof onStatusChange === 'function') {
          onStatusChange(snap.data(), docId);
        }
      },
      (error) => {
        handleFirestoreError(error, OperationType.GET, path);
      }
    );
  } catch (err) {
    console.error('listenToOrderStatus error:', err);
    return null;
  }
}

export function stopBranchListeners() {
  branchScopedUnsubs.forEach((unsub) => {
    try { unsub(); } catch {}
  });
  branchScopedUnsubs = [];
}

export function stopBackofficeListeners() {
  backofficeUnsubs.forEach((unsub) => {
    try { unsub(); } catch {}
  });
  backofficeUnsubs = [];
}

export function listenBackofficeBranchData(
  branchId: string,
  callbacks: {
    onSales?: (list: any[], branchId: string) => void;
    onOrders?: (list: any[], branchId: string) => void;
    onIngredients?: (list: any[], branchId: string) => void;
    onStockOrders?: (list: any[], branchId: string) => void;
    onStockWastes?: (list: any[], branchId: string) => void;
    onAttendance?: (list: any[], branchId: string) => void;
  }
) {
  stopBackofficeListeners();
  const bId = normalizeBranchId(branchId);
  ensureFirebaseAuth().then(() => {
    const bindCol = (sub: string, cb?: (list: any[], bId: string) => void, sortField = 'timestamp') => {
      if (!cb) return;
      backofficeUnsubs.push(
        onSnapshot(
          collection(db, 'branches', bId, sub),
          (snap) => {
            const list: any[] = [];
            snap.forEach((d) => list.push({ ...(d.data() || {}), docId: d.id }));
            list.sort((a, b) => Number(b[sortField] ?? b.createdAt ?? 0) - Number(a[sortField] ?? a.createdAt ?? 0));
            cb(list, bId);
          },
          (err) => console.error(`Backoffice ${sub} listener error:`, err)
        )
      );
    };
    bindCol('sales', callbacks.onSales, 'timestamp');
    bindCol('orders', callbacks.onOrders, 'timestamp');
    bindCol('ingredients', callbacks.onIngredients, 'updatedAt');
    bindCol('stock_orders', callbacks.onStockOrders, 'createdAt');
    bindCol('stock_wastes', callbacks.onStockWastes, 'createdAt');
    bindCol('attendance', callbacks.onAttendance, 'timestamp');
  });
}

export async function fetchMultiBranchBackofficeSummary(branchIds: string[]) {
  await ensureFirebaseAuth();
  const results = await Promise.all(
    branchIds.map(async (rawId) => {
      const bId = normalizeBranchId(rawId);
      const [salesSnap, ordersSnap, ingredientsSnap, wastesSnap, attendanceSnap] = await Promise.all([
        getDocs(collection(db, 'branches', bId, 'sales')),
        getDocs(collection(db, 'branches', bId, 'orders')),
        getDocs(collection(db, 'branches', bId, 'ingredients')),
        getDocs(collection(db, 'branches', bId, 'stock_wastes')),
        getDocs(collection(db, 'branches', bId, 'attendance'))
      ]);
      const sales = salesSnap.docs.map((d) => ({ ...(d.data() || {}), docId: d.id, branchId: bId }));
      const orders = ordersSnap.docs.map((d) => ({ ...(d.data() || {}), docId: d.id, branchId: bId }));
      const ingredients = ingredientsSnap.docs.map((d) => ({ ...(d.data() || {}), docId: d.id, branchId: bId }));
      const wastes = wastesSnap.docs.map((d) => ({ ...(d.data() || {}), docId: d.id, branchId: bId }));
      const attendance = attendanceSnap.docs.map((d) => ({ ...(d.data() || {}), docId: d.id, branchId: bId }));
      return { branchId: bId, sales, orders, ingredients, wastes, attendance };
    })
  );
  return results;
}

export function switchBranchListeners(branchId: string) {
  stopBranchListeners();
  const bId = normalizeBranchId(branchId);
  currentActiveBranchId = bId;
  updateFirestoreStatusUI(true, 'Aktif & Sinkron');
  ensureFirebaseAuth();

  // 1. Branch Profile
  branchScopedUnsubs.push(
    onSnapshot(
      doc(db, 'branches', bId),
      (snap) => {
        if (snap.exists() && (window as any).onFirestoreBranchProfileUpdate) {
          (window as any).onFirestoreBranchProfileUpdate({ ...snap.data(), id: snap.id });
        }
      },
      (err) => handleFirestoreError(err, OperationType.GET, `branches/${bId}`)
    )
  );

  // 2. Branch Appearance (Theme + Copy + Brand)
  branchScopedUnsubs.push(
    onSnapshot(
      doc(db, 'branches', bId, 'settings', 'appearance'),
      (snap) => {
        if ((window as any).onFirestoreAppearanceUpdate) {
          (window as any).onFirestoreAppearanceUpdate(snap.exists() ? snap.data() : null, bId);
        }
      },
      (err) => handleFirestoreError(err, OperationType.GET, `branches/${bId}/settings/appearance`)
    )
  );

  // 3. Company Config (UTORIPOS profile, tax, payment methods, static QRIS)
  branchScopedUnsubs.push(
    onSnapshot(
      doc(db, 'branches', bId, 'settings', 'company_config'),
      (snap) => {
        if (snap.exists() && (window as any).onFirestoreCompanyConfigUpdate) {
          (window as any).onFirestoreCompanyConfigUpdate(snap.data(), bId);
        }
      },
      (err) => console.error('company_config listener error:', err)
    )
  );

  // 4. Sales Channels (UTORIPOS)
  branchScopedUnsubs.push(
    onSnapshot(
      doc(db, 'branches', bId, 'settings', 'sales_channels'),
      (snap) => {
        if (snap.exists() && (window as any).onFirestoreSalesChannelsUpdate) {
          const data = snap.data() || {};
          (window as any).onFirestoreSalesChannelsUpdate(Array.isArray(data.list) ? data.list : [], bId);
        }
      },
      (err) => console.error('sales_channels listener error:', err)
    )
  );

  // 5. Categories (subcollection & Android settings/categories list)
  branchScopedUnsubs.push(
    onSnapshot(
      collection(db, 'branches', bId, 'categories'),
      (snap) => {
        const list: any[] = [];
        snap.forEach((d) => {
          const data = d.data() || {};
          list.push({ ...data, id: sanitizeDocId(data.id ?? d.id, 'cat', list.length) });
        });
        list.sort((a, b) => (a.sortIndex ?? 0) - (b.sortIndex ?? 0));
        if ((window as any).onFirestoreCategoriesUpdate) {
          (window as any).onFirestoreCategoriesUpdate(list, bId);
        }
      },
      (err) => handleFirestoreError(err, OperationType.LIST, `branches/${bId}/categories`)
    )
  );

  branchScopedUnsubs.push(
    onSnapshot(
      doc(db, 'branches', bId, 'settings', 'categories'),
      (snap) => {
        if (snap.exists()) {
          const data = snap.data();
          if (data && Array.isArray(data.list) && (window as any).onFirestoreAndroidCategoriesList) {
            (window as any).onFirestoreAndroidCategoriesList(data.list, bId);
          }
        }
      },
      (err) => handleFirestoreError(err, OperationType.GET, `branches/${bId}/settings/categories`)
    )
  );

  // 6. Products
  branchScopedUnsubs.push(
    onSnapshot(
      collection(db, 'branches', bId, 'products'),
      (snap) => {
        const list: any[] = [];
        snap.forEach((d) => {
          const data = d.data() || {};
          list.push({ ...data, id: sanitizeDocId(data.id ?? d.id, 'prod', list.length) });
        });
        list.sort((a, b) => (a.sortIndex ?? 0) - (b.sortIndex ?? 0));
        if ((window as any).onFirestoreProductsUpdate) {
          (window as any).onFirestoreProductsUpdate(list, bId);
        }
      },
      (err) => handleFirestoreError(err, OperationType.LIST, `branches/${bId}/products`)
    )
  );

  // 7. Modifier Groups (UTORIPOS)
  branchScopedUnsubs.push(
    onSnapshot(
      collection(db, 'branches', bId, 'modifier_groups'),
      (snap) => {
        const list: any[] = [];
        snap.forEach((d) => {
          const data = d.data() || {};
          if (data.isDeleted === true) return;
          list.push({ ...data, id: d.id });
        });
        if ((window as any).onFirestoreModifierGroupsUpdate) {
          (window as any).onFirestoreModifierGroupsUpdate(list, bId);
        }
      },
      (err) => console.error('modifier_groups listener error:', err)
    )
  );

  // 8. Extras
  branchScopedUnsubs.push(
    onSnapshot(
      collection(db, 'branches', bId, 'extras'),
      (snap) => {
        const list: any[] = [];
        snap.forEach((d) => {
          const data = d.data() || {};
          list.push({ ...data, id: sanitizeDocId(data.id ?? d.id, 'ext', list.length) });
        });
        list.sort((a, b) => (a.sortIndex ?? 0) - (b.sortIndex ?? 0));
        if ((window as any).onFirestoreExtrasUpdate) {
          (window as any).onFirestoreExtrasUpdate(list, bId);
        }
      },
      (err) => handleFirestoreError(err, OperationType.LIST, `branches/${bId}/extras`)
    )
  );

  // 9. Packages
  branchScopedUnsubs.push(
    onSnapshot(
      collection(db, 'branches', bId, 'packages'),
      (snap) => {
        const list: any[] = [];
        snap.forEach((d) => {
          const data = d.data() || {};
          list.push({ ...data, id: sanitizeDocId(data.id ?? d.id, 'pkg', list.length) });
        });
        list.sort((a, b) => (a.sortIndex ?? 0) - (b.sortIndex ?? 0));
        if ((window as any).onFirestorePackagesUpdate) {
          (window as any).onFirestorePackagesUpdate(list, bId);
        }
      },
      (err) => handleFirestoreError(err, OperationType.LIST, `branches/${bId}/packages`)
    )
  );
}

export function initFirestoreDataSync() {
  testConnection();
}

(window as any).FirestoreSync = {
  db,
  app,
  auth,
  ensureFirebaseAuth,
  DEFAULT_CENTRAL_BRANCH_ID,
  normalizeBranchId,
  projectId: firebaseConfig.projectId,
  databaseId: (firebaseConfig as any).firestoreDatabaseId || '(default)',
  ROLE_LEVELS,
  getRoleLevel,
  isManagerOrAbove,
  normalizeEmailKey,
  normalizeUsernameId,
  checkAccountsEmpty,
  bootstrapOwnerAccount,
  verifyPosLogin,
  listAccountUsers,
  saveAccountUser,
  deleteAccountUser,
  listenBranches,
  saveBranch,
  deleteBranch,
  copyFromCentralBranch,
  getActiveBranchId,
  setActiveBranchId,
  switchBranchListeners,
  stopBranchListeners,
  listenBackofficeBranchData,
  stopBackofficeListeners,
  fetchMultiBranchBackofficeSummary,
  syncAppearanceToFirestore,
  syncConfigToFirestore,
  syncCategoriesToFirestore,
  deleteCategoryFromFirestore,
  syncProductsToFirestore,
  syncSingleProductToFirestore,
  deleteProductFromFirestore,
  syncModifierGroupToFirestore,
  syncExtrasToFirestore,
  deleteExtraFromFirestore,
  syncPackagesToFirestore,
  deletePackageFromFirestore,
  submitOrderToFirestore,
  updateOrderStatusInFirestore,
  listenToOrderStatus,
  initFirestoreDataSync
};

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => initFirestoreDataSync());
} else {
  initFirestoreDataSync();
}
