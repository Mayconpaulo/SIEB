import { getApp, getApps, initializeApp, type FirebaseApp } from 'firebase/app';
import {
  browserPopupRedirectResolver,
  getAuth,
  GoogleAuthProvider,
  initializeAuth,
  inMemoryPersistence,
  onAuthStateChanged,
  signInWithPopup,
  signOut,
  type Auth,
  type User,
} from 'firebase/auth';
import { doc, getDocFromServer, getFirestore } from 'firebase/firestore';
import firebaseConfig from '../../firebase-applet-config.json';

const app = initializeApp(firebaseConfig);

const firestoreDatabaseId =
  (firebaseConfig as { firestoreDatabaseId?: string }).firestoreDatabaseId ||
  'ai-studio-641c9a49-18af-4c21-a6f0-6d1ba60f7d84';

export const firebaseProjectId = firebaseConfig.projectId;
export const db = getFirestore(app, firestoreDatabaseId);
export const auth = getAuth(app);

export const GOOGLE_WORKSPACE_SCOPES = [
  'https://www.googleapis.com/auth/spreadsheets',
  'https://www.googleapis.com/auth/drive',
] as const;

const GOOGLE_SHEETS_APP_NAME = 'google-sheets-oauth';
const ADMIN_CREATOR_APP_NAME = 'admin-account-creator';

function getSecondaryApp(name: string): FirebaseApp {
  return getApps().some((item) => item.name === name)
    ? getApp(name)
    : initializeApp(firebaseConfig, name);
}

/**
 * Isolated secondary Firebase Auth instance used solely for obtaining Google Drive/Sheets OAuth
 * tokens. Pre-initialized at module load with strictly in-memory persistence so:
 * 1. Connecting Google NEVER overwrites or touches the active username+password admin session.
 * 2. There is zero IndexedDB initialization delay before window.open() on mobile Chrome.
 */
function initIsolatedInMemoryAuth(name: string): Auth {
  const secondaryApp = getSecondaryApp(name);
  try {
    return initializeAuth(secondaryApp, {
      persistence: inMemoryPersistence,
      popupRedirectResolver: browserPopupRedirectResolver,
    });
  } catch {
    return getAuth(secondaryApp);
  }
}

const googleSheetsAuth: Auth = initIsolatedInMemoryAuth(GOOGLE_SHEETS_APP_NAME);

/**
 * Isolated secondary Firebase Auth instance used solely when an active administrator creates
 * additional admin accounts so the primary admin stays signed in uninterrupted.
 */
export function getAdminCreatorAuth(): Auth {
  return initIsolatedInMemoryAuth(ADMIN_CREATOR_APP_NAME);
}

// Strictly in-memory OAuth access token cache (never stored in localStorage/sessionStorage)
let cachedGoogleAccessToken: string | null = null;
const tokenListeners = new Set<(token: string | null) => void>();

function notifyTokenListeners() {
  for (const listener of tokenListeners) {
    listener(cachedGoogleAccessToken);
  }
}

export function setGoogleAccessToken(token: string | null): void {
  cachedGoogleAccessToken = token;
  notifyTokenListeners();
}

export function getGoogleAccessToken(): string | null {
  return cachedGoogleAccessToken;
}

export function subscribeGoogleAccessToken(
  listener: (token: string | null) => void
): () => void {
  tokenListeners.add(listener);
  listener(cachedGoogleAccessToken);
  return () => {
    tokenListeners.delete(listener);
  };
}

export async function clearGoogleSheetsSession(): Promise<void> {
  if (cachedGoogleAccessToken !== null) {
    cachedGoogleAccessToken = null;
    notifyTokenListeners();
  }
  if (googleSheetsAuth.currentUser) {
    await signOut(googleSheetsAuth).catch(() => {});
  }
}

onAuthStateChanged(auth, (user: User | null) => {
  if (!user) {
    void clearGoogleSheetsSession();
  }
});

/**
 * Formats any Firebase / Google OAuth popup error into a clear, accurate Portuguese message
 * without masking the underlying cause.
 */
export function formatGoogleOAuthError(err: unknown): string {
  const code = (err as { code?: string })?.code ?? '';
  const rawMessage = err instanceof Error ? err.message : String(err ?? '');
  const currentHost = typeof window !== 'undefined' ? window.location.hostname : '';

  if (code === 'auth/popup-blocked') {
    return 'O navegador bloqueou a janela de login do Google (auth/popup-blocked). Permita pop-ups para este site nas configurações do Chrome e tente novamente, ou baixe a planilha no link acima e use "Ou enviar .xlsx".';
  }
  if (code === 'auth/popup-closed-by-user') {
    return 'A janela de autorização do Google foi fechada antes de concluir (auth/popup-closed-by-user). Se aparecer "O Google não verificou este app", toque em "Avançado" → continuar para autorizar, ou use "Ou enviar .xlsx".';
  }
  if (code === 'auth/cancelled-popup-request') {
    return 'Já existe outra janela de login do Google em andamento (auth/cancelled-popup-request). Feche janelas extras e tente novamente.';
  }
  if (code === 'auth/unauthorized-domain') {
    return `O domínio atual (${currentHost || 'desconhecido'}) ainda não está autorizado no Firebase Authentication para login Google (auth/unauthorized-domain). Você pode adicionar este domínio em Firebase Console → Authentication → Settings → Authorized domains, ou usar "Ou enviar .xlsx".`;
  }
  if (code === 'auth/operation-not-allowed' || code === 'auth/configuration-not-found') {
    return `O provedor de login Google não está ativado no Firebase Authentication (${code}). Ative o provedor Google no Firebase Console ou use "Ou enviar .xlsx".`;
  }
  if (code === 'auth/network-request-failed') {
    return 'Sem conexão ao tentar autenticar com o Google (auth/network-request-failed). Verifique sua internet e tente novamente.';
  }
  if (code === 'auth/internal-error') {
    return 'O navegador interrompeu a comunicação com a janela do Google (auth/internal-error). Se estiver usando como atalho instalado ou aba anônima com cookies bloqueados, abra no Chrome normal ou use "Ou enviar .xlsx".';
  }
  if (code) {
    return `Não foi possível concluir a autorização do Google (${code}). Tente novamente ou use "Ou enviar .xlsx".`;
  }
  return rawMessage || 'Não foi possível obter autorização do Google Drive / Planilhas.';
}

/**
 * Triggers a Google OAuth popup on the pre-initialized in-memory secondary auth instance to obtain
 * a fresh Google Drive/Sheets access token strictly in memory, without affecting the admin session.
 */
export async function connectGoogleSheetsPopup(options?: {
  forceConsent?: boolean;
}): Promise<{ user: User; accessToken: string }> {
  const provider = new GoogleAuthProvider();
  for (const scope of GOOGLE_WORKSPACE_SCOPES) {
    provider.addScope(scope);
  }
  provider.setCustomParameters({
    prompt: options?.forceConsent ? 'consent select_account' : 'select_account',
    include_granted_scopes: 'true',
  });

  const result = await signInWithPopup(googleSheetsAuth, provider);
  const credential = GoogleAuthProvider.credentialFromResult(result);
  if (!credential?.accessToken) {
    throw new Error(
      'O Google concluiu o login, mas não retornou permissão de acesso ao Drive e Planilhas. Tente novamente.'
    );
  }
  setGoogleAccessToken(credential.accessToken);
  return { user: result.user, accessToken: credential.accessToken };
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
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid ?? null,
      email: auth.currentUser?.email ?? null,
      emailVerified: auth.currentUser?.emailVerified ?? null,
      isAnonymous: auth.currentUser?.isAnonymous ?? null,
      tenantId: auth.currentUser?.tenantId ?? null,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

async function testConnection() {
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error('Please check your Firebase configuration.');
    }
  }
}

void testConnection();
