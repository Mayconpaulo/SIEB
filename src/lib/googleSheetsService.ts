import type ExcelJS from 'exceljs';
import type {
  BlockedPeriod,
  ImportRowCandidate,
  PersonnelProfile,
  ScheduleEntry,
  ScheduleModel,
} from '../types/schedule';
import {
  buildNormalizedKey,
  extractMilitaryMentionsFromCell,
  findMatchingPersonnel,
  formatIsoDateBrShort,
  formatPersonnelDisplay,
  getPersonVacationPeriods,
  normalizeMilitaryText,
  normalizeRankLabel,
  parseDutyCell,
  parseMilitaryInput,
} from './matrixEngine';

export const OFFICIAL_ROSTER_SPREADSHEET_ID = '1g1JhBPt6LnRxRF7YP77Dp3iXgldKd7FPgy81UHrfiyg';
export const BACKUP_SCHEDULE_SPREADSHEET_ID = '1jBjur4nCx9KN-SzaXZiL3c6CRZ00po_7';
export const BACKUP_MIRROR_SHEET_TITLE = 'Escalas SIEB';

export const BACKUP_SPREADSHEET_URL = `https://docs.google.com/spreadsheets/d/${BACKUP_SCHEDULE_SPREADSHEET_ID}/edit`;

const SHEETS_API_BASE = 'https://sheets.googleapis.com/v4/spreadsheets';
const DRIVE_API_BASE = 'https://www.googleapis.com/drive/v3/files';
const DRIVE_UPLOAD_BASE = 'https://www.googleapis.com/upload/drive/v3/files';

const GOOGLE_SHEET_MIME = 'application/vnd.google-apps.spreadsheet';
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

export const IMPORT_WINDOW_START = '2026-11-01';
export const IMPORT_WINDOW_END = '2026-12-31';

async function loadExcelJS(): Promise<typeof ExcelJS> {
  const mod = await import('exceljs');
  return (mod.default ?? mod) as typeof ExcelJS;
}

interface SheetMeta {
  sheetId: number;
  title: string;
}

interface DriveFileMeta {
  id: string;
  name: string;
  mimeType: string;
  modifiedTime?: string;
  version?: string;
  headRevisionId?: string;
}

export interface LinkedSpreadsheetRevision {
  fileId: string;
  fileName: string;
  fileFormat: 'xlsx' | 'google_sheet';
  modifiedTime: string;
  version: string;
  revisionKey: string;
}

function buildRevisionKey(meta: DriveFileMeta): string {
  return `${meta.version ?? ''}|${meta.modifiedTime ?? ''}|${meta.headRevisionId ?? ''}`;
}

export class GoogleSheetsAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GoogleSheetsAuthError';
  }
}

async function sheetsFetch<T>(
  path: string,
  accessToken: string,
  options: RequestInit = {}
): Promise<T> {
  const res = await fetch(`${SHEETS_API_BASE}${path}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
      ...(options.headers ?? {}),
    },
  });

  if (res.status === 401 || res.status === 403) {
    throw new GoogleSheetsAuthError(
      res.status === 401
        ? 'Sessão do Google expirada. Reconecte sua conta Google.'
        : 'Sua conta Google não tem permissão para acessar ou editar a planilha vinculada.'
    );
  }

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Erro no Google Sheets (${res.status}): ${body.slice(0, 180)}`);
  }

  return (await res.json()) as T;
}

async function fetchDriveFileMeta(fileId: string, accessToken: string): Promise<DriveFileMeta> {
  const res = await fetch(
    `${DRIVE_API_BASE}/${fileId}?fields=id,name,mimeType,modifiedTime,version,headRevisionId&supportsAllDrives=true`,
    {
      headers: { Authorization: `Bearer ${accessToken}` },
      cache: 'no-store',
    }
  );
  if (res.status === 401 || res.status === 403) {
    throw new GoogleSheetsAuthError(
      res.status === 401
        ? 'Sessão do Google expirada. Reconecte sua conta Google.'
        : 'Sua conta Google não tem permissão no Google Drive para acessar a planilha vinculada. Reconecte autorizando Google Drive e Planilhas.'
    );
  }
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Erro ao consultar arquivo no Google Drive (${res.status}): ${body.slice(0, 180)}`);
  }
  return (await res.json()) as DriveFileMeta;
}

/**
 * Lightweight (~200 byte) metadata check against Google Drive to detect whether the
 * linked spreadsheet was modified externally since our last sync.
 */
export async function checkLinkedSpreadsheetRevision(
  accessToken: string
): Promise<LinkedSpreadsheetRevision> {
  const meta = await fetchDriveFileMeta(BACKUP_SCHEDULE_SPREADSHEET_ID, accessToken);
  return {
    fileId: meta.id,
    fileName: meta.name,
    fileFormat: meta.mimeType === GOOGLE_SHEET_MIME ? 'google_sheet' : 'xlsx',
    modifiedTime: meta.modifiedTime ?? '',
    version: meta.version ?? '',
    revisionKey: buildRevisionKey(meta),
  };
}

async function downloadDriveExcelBuffer(fileId: string, accessToken: string): Promise<ArrayBuffer> {
  const res = await fetch(`${DRIVE_API_BASE}/${fileId}?alt=media&supportsAllDrives=true`, {
    headers: { Authorization: `Bearer ${accessToken}` },
    cache: 'no-store',
  });
  if (res.status === 401 || res.status === 403) {
    throw new GoogleSheetsAuthError(
      res.status === 401
        ? 'Sessão do Google expirada. Reconecte sua conta Google.'
        : 'Sem permissão para baixar a planilha do Google Drive.'
    );
  }
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Erro ao baixar planilha do Google Drive (${res.status}): ${body.slice(0, 180)}`);
  }
  return await res.arrayBuffer();
}

async function uploadDriveExcelBuffer(
  fileId: string,
  accessToken: string,
  buffer: ArrayBuffer
): Promise<DriveFileMeta | null> {
  const res = await fetch(
    `${DRIVE_UPLOAD_BASE}/${fileId}?uploadType=media&supportsAllDrives=true&fields=id,name,mimeType,modifiedTime,version,headRevisionId`,
    {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': XLSX_MIME,
      },
      body: buffer,
    }
  );
  if (res.status === 401 || res.status === 403) {
    throw new GoogleSheetsAuthError(
      res.status === 401
        ? 'Sessão do Google expirada. Reconecte sua conta Google.'
        : 'Sua conta Google não tem permissão de edição no arquivo do Google Drive.'
    );
  }
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Erro ao gravar planilha no Google Drive (${res.status}): ${body.slice(0, 180)}`);
  }
  try {
    return (await res.json()) as DriveFileMeta;
  } catch {
    return null;
  }
}

function colIndexToA1(colIndex: number): string {
  let n = colIndex + 1;
  let letters = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    letters = String.fromCharCode(65 + rem) + letters;
    n = Math.floor((n - 1) / 26);
  }
  return letters;
}

function quoteSheetTitle(title: string): string {
  return `'${title.replace(/'/g, "''")}'`;
}

function addDaysIso(dateIso: string, deltaDays: number): string {
  const [y, m, d] = dateIso.split('-').map(Number);
  const dt = new Date(Date.UTC(y, (m || 1) - 1, (d || 1) + deltaDays));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

const MONTH_TOKEN_MAP: Record<string, number> = {
  JAN: 1,
  JANEIRO: 1,
  JANUARY: 1,
  FEV: 2,
  FEB: 2,
  FEVEREIRO: 2,
  FEBRUARY: 2,
  MAR: 3,
  MARCO: 3,
  MARCH: 3,
  ABR: 4,
  APR: 4,
  ABRIL: 4,
  APRIL: 4,
  MAI: 5,
  MAY: 5,
  MAIO: 5,
  JUN: 6,
  JUNHO: 6,
  JUNE: 6,
  JUL: 7,
  JULHO: 7,
  JULY: 7,
  AGO: 8,
  AUG: 8,
  AGOSTO: 8,
  AUGUST: 8,
  SET: 9,
  SEP: 9,
  SEPT: 9,
  SETEMBRO: 9,
  SEPTEMBER: 9,
  OUT: 10,
  OCT: 10,
  OUTUBRO: 10,
  OCTOBER: 10,
  NOV: 11,
  NOVEMBRO: 11,
  NOVEMBER: 11,
  DEZ: 12,
  DEC: 12,
  DEZEMBRO: 12,
  DECEMBER: 12,
};

function parseDateStringToIso(rawStr: string, fallbackYear?: number): string | null {
  const trimmed = rawStr.trim();
  if (!trimmed) return null;

  // YYYY-MM-DD or YYYY/MM/DD
  const isoMatch = trimmed.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[T\s].*)?$/);
  if (isoMatch) {
    const y = Number(isoMatch[1]);
    const m = Number(isoMatch[2]);
    const d = Number(isoMatch[3]);
    if (y >= 2020 && y <= 2040 && m >= 1 && m <= 12 && d >= 1 && d <= 31) {
      return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    }
  }

  // DD/MM/YYYY or DD/MM/YY (supports optional weekday prefix/suffix)
  const br = trimmed.match(/(?:^|[^0-9])(\d{1,2})[/\-.](\d{1,2})[/\-.](\d{2,4})(?:$|[^0-9])/);
  if (br) {
    const ddNum = Number(br[1]);
    const mmNum = Number(br[2]);
    const yrNum = br[3].length === 2 ? Number(`20${br[3]}`) : Number(br[3]);
    if (ddNum >= 1 && ddNum <= 31 && mmNum >= 1 && mmNum <= 12 && yrNum >= 2020 && yrNum <= 2040) {
      return `${yrNum}-${String(mmNum).padStart(2, '0')}-${String(ddNum).padStart(2, '0')}`;
    }
  }

  // DD/MMM/YYYY, DD-MMM-YY, DD MMM, DD de MMM (Portuguese & English month names)
  const norm = normalizeMilitaryText(trimmed);
  const dMon = norm.match(
    /^(\d{1,2})(?:\s*(?:DE\s+)?|[/\-.])([A-Z]{3,10})(?:(?:[/\-.\s]+(?:DE\s+)?)(\d{2,4}))?$/
  );
  if (dMon) {
    const ddNum = Number(dMon[1]);
    const mmNum = MONTH_TOKEN_MAP[dMon[2]];
    const yrRaw = dMon[3];
    const yrNum = yrRaw
      ? yrRaw.length === 2
        ? Number(`20${yrRaw}`)
        : Number(yrRaw)
      : fallbackYear;
    if (mmNum && yrNum && ddNum >= 1 && ddNum <= 31 && yrNum >= 2020 && yrNum <= 2040) {
      return `${yrNum}-${String(mmNum).padStart(2, '0')}-${String(ddNum).padStart(2, '0')}`;
    }
  }

  // DD/MM short date (when fallbackYear is provided)
  if (fallbackYear) {
    const brShort = trimmed.match(/^(\d{1,2})[/\-.](\d{1,2})$/);
    if (brShort) {
      const ddNum = Number(brShort[1]);
      const mmNum = Number(brShort[2]);
      if (ddNum >= 1 && ddNum <= 31 && mmNum >= 1 && mmNum <= 12) {
        return `${fallbackYear}-${String(mmNum).padStart(2, '0')}-${String(ddNum).padStart(2, '0')}`;
      }
    }
  }

  return null;
}

/** Converts an Excel/Sheets date value (Date, serial number, DD/MM/YYYY, DD/MMM, YYYY-MM-DD) to YYYY-MM-DD */
function serialToIsoDate(
  val: unknown,
  fallbackYear?: number,
  formattedText = ''
): string | null {
  if (val instanceof Date && !Number.isNaN(val.getTime())) {
    // Shift +4h before reading UTC date to prevent 23:59:59Z / -03:00 timezone off-by-one shifts
    const safe = new Date(val.getTime() + 4 * 3_600_000);
    const y = safe.getUTCFullYear();
    const m = String(safe.getUTCMonth() + 1).padStart(2, '0');
    const d = String(safe.getUTCDate()).padStart(2, '0');
    if (y >= 2020 && y <= 2040) return `${y}-${m}-${d}`;
    return null;
  }
  if (typeof val === 'number' && val > 40000 && val < 70000) {
    const ms = Date.UTC(1899, 11, 30) + Math.round(val) * 86_400_000;
    const iso = new Date(ms).toISOString().slice(0, 10);
    const y = Number(iso.slice(0, 4));
    if (y >= 2020 && y <= 2040) return iso;
    return null;
  }
  if (typeof val === 'string') {
    const parsed = parseDateStringToIso(val, fallbackYear);
    if (parsed) return parsed;
  }
  if (formattedText) {
    const parsedFmt = parseDateStringToIso(formattedText, fallbackYear);
    if (parsedFmt) return parsedFmt;
  }
  return null;
}

/** Resolves a month/year hint from merged header cells like "NOVEMBRO 2026", "NOV/26", "DEZ 2026", or Excel Date cells formatted as month names */
function parseMonthYearBanner(
  val: unknown,
  formattedText = '',
  carryYear = 2026
): { year: number; month: number; hasExplicitYear: boolean } | null {
  // Handle Excel Date / Serial cells used as month headers (e.g. 2026-11-01 formatted as "novembro")
  if (val instanceof Date || (typeof val === 'number' && val > 40000 && val < 70000)) {
    const iso = serialToIsoDate(val);
    if (iso) {
      return {
        year: Number(iso.slice(0, 4)),
        month: Number(iso.slice(5, 7)),
        hasExplicitYear: true,
      };
    }
  }

  const combined = [typeof val === 'string' ? val : '', formattedText].filter(Boolean).join(' ');
  const norm = normalizeMilitaryText(combined);
  if (!norm) return null;

  // Reject pure full-date strings like 01/11/2026 (those are day columns, not month banners)
  if (/^\d{1,2}[/\-.]\d{1,2}[/\-.]\d{2,4}$/.test(norm)) return null;

  const yearMatch = norm.match(/\b(202[0-9]|203\d)\b/) ?? norm.match(/[/\-.\s](2[0-9])\b/);
  const hasExplicitYear = Boolean(yearMatch);
  const year = yearMatch
    ? yearMatch[1].length === 2
      ? Number(`20${yearMatch[1]}`)
      : Number(yearMatch[1])
    : carryYear;

  const months: [RegExp, number][] = [
    [/\bJAN(EIRO|UARY)?\b/, 1],
    [/\b(FEV(EREIRO)?|FEB(RUARY)?)\b/, 2],
    [/\bMAR(CO|CH)?\b/, 3],
    [/\b(ABR(IL)?|APR(IL)?)\b/, 4],
    [/\b(MAI(O)?|MAY)\b/, 5],
    [/\bJUN(HO|E)?\b/, 6],
    [/\bJUL(HO|Y)?\b/, 7],
    [/\b(AGO(STO)?|AUG(UST)?)\b/, 8],
    [/\b(SET(EMBRO)?|SEPT?(EMBER)?)\b/, 9],
    [/\b(OUT(UBRO)?|OCT(OBER)?)\b/, 10],
    [/\bNOV(EMBRO|EMBER)?\b/, 11],
    [/\b(DEZ(EMBRO)?|DEC(EMBER)?)\b/, 12],
  ];
  for (const [rx, month] of months) {
    if (rx.test(norm)) return { year, month, hasExplicitYear };
  }

  // MM/YYYY (e.g. "11/2026" or "12/2026")
  const mmYyyy = norm.match(/^(\d{1,2})[/\-.](202\d|203\d)$/);
  if (mmYyyy) {
    const month = Number(mmYyyy[1]);
    if (month >= 1 && month <= 12) {
      return { year: Number(mmYyyy[2]), month, hasExplicitYear: true };
    }
  }

  return null;
}

/** Extracts plain display text/number/Date from an ExcelJS cell value (never leaks raw JS objects) */
function extractExcelCellRawValue(val: ExcelJS.CellValue): unknown {
  if (val === null || val === undefined) return '';
  if (val instanceof Date) return val;
  if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') return val;
  if (typeof val === 'object') {
    if ('error' in val) return '';
    if ('result' in val) {
      const res = val.result;
      if (res === null || res === undefined) return '';
      if (typeof res === 'object' && !(res instanceof Date)) return '';
      return res;
    }
    if ('formula' in val || 'sharedFormula' in val) {
      // Uncached formula with no result — never leak as "[object Object]"
      return '';
    }
    if ('richText' in val && Array.isArray(val.richText)) {
      return val.richText.map((r) => r.text).join('');
    }
    if ('text' in val && typeof val.text === 'string') {
      return val.text;
    }
    return '';
  }
  return '';
}

function extractExcelCellFormula(val: ExcelJS.CellValue): string {
  if (!val || typeof val !== 'object' || val instanceof Date) return '';
  if ('formula' in val && typeof val.formula === 'string') return val.formula;
  if ('sharedFormula' in val && typeof val.sharedFormula === 'string') {
    return `SHARED:${val.sharedFormula}`;
  }
  return '';
}

function extractExcelCellFormattedText(cell: ExcelJS.Cell, rawVal: unknown): string {
  if (typeof rawVal === 'string') return rawVal.trim();
  if (typeof rawVal === 'number') {
    try {
      const txt = cell.text;
      if (typeof txt === 'string' && txt.trim() && !txt.includes('[object')) {
        return txt.trim();
      }
    } catch {
      // ignore ExcelJS text getter edge cases
    }
    return String(rawVal);
  }
  if (rawVal instanceof Date) {
    try {
      const txt = cell.text;
      if (typeof txt === 'string' && txt.trim() && !txt.includes('[object')) {
        return txt.trim();
      }
    } catch {
      // ignore
    }
    return '';
  }
  return '';
}

function extractExcelCellNote(cell: ExcelJS.Cell): string {
  const note = cell.note;
  if (!note) return '';
  if (typeof note === 'string') return note.trim();
  if (typeof note === 'object' && 'texts' in note && Array.isArray(note.texts)) {
    return note.texts
      .map((t) => (typeof t.text === 'string' ? t.text : ''))
      .join('')
      .trim();
  }
  return '';
}

function isDarkBlackRgb255(r: number, g: number, b: number): boolean {
  if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) return false;
  const maxC = Math.max(r, g, b);
  const minC = Math.min(r, g, b);
  return maxC <= 58 && maxC - minC <= 22;
}

/** Detects whether an ExcelJS cell has a solid/dark black background fill (= Férias) */
function isExcelCellBlackFill(cell: ExcelJS.Cell): boolean {
  const fill = cell.fill;
  if (!fill || fill.type !== 'pattern') return false;
  if (!fill.pattern || fill.pattern === 'none') return false;

  const checkColor = (color: Partial<ExcelJS.Color> | undefined): boolean => {
    if (!color) return false;
    const argb = typeof color.argb === 'string' ? color.argb.trim().toUpperCase() : '';
    if (argb.length >= 6) {
      // Ignore fully transparent ARGB 00000000 unless pattern is solid and explicitly set
      if (argb.length === 8 && argb.startsWith('00') && argb !== '00000000') return false;
      const hex = argb.length === 8 ? argb.slice(2) : argb.slice(0, 6);
      const r = parseInt(hex.slice(0, 2), 16);
      const g = parseInt(hex.slice(2, 4), 16);
      const b = parseInt(hex.slice(4, 6), 16);
      if (isDarkBlackRgb255(r, g, b)) return true;
    }

    // Excel Office Theme 1 is Dark 1 (Black)
    if (typeof color.theme === 'number') {
      const tint =
        typeof (color as { tint?: number }).tint === 'number'
          ? (color as { tint?: number }).tint!
          : 0;
      if (color.theme === 1 && tint <= 0.35) return true;
    }

    // Legacy indexed black palette entries
    const indexed = (color as { indexed?: number }).indexed;
    if (indexed === 0 || indexed === 8) return true;

    return false;
  };

  if (checkColor(fill.fgColor)) return true;
  if (!fill.fgColor && fill.pattern === 'solid' && checkColor(fill.bgColor)) return true;
  return false;
}

/** Detects whether a Google Sheets API v4 cell has a black background fill (= Férias) */
function isSheetsApiCellBlackFill(cell: {
  effectiveFormat?: {
    backgroundColor?: { red?: number; green?: number; blue?: number };
    backgroundColorStyle?: {
      rgbColor?: { red?: number; green?: number; blue?: number };
      themeColor?: string;
    };
  };
  userEnteredFormat?: {
    backgroundColor?: { red?: number; green?: number; blue?: number };
    backgroundColorStyle?: {
      rgbColor?: { red?: number; green?: number; blue?: number };
      themeColor?: string;
    };
  };
}): boolean {
  // Always inspect effectiveFormat FIRST so conditional formatting and inherited styles are captured
  const style =
    cell.effectiveFormat?.backgroundColorStyle ?? cell.userEnteredFormat?.backgroundColorStyle;
  if (style?.themeColor) {
    if (style.themeColor === 'TEXT') return true;
    return false;
  }

  const rgb =
    style?.rgbColor ??
    cell.effectiveFormat?.backgroundColor ??
    cell.userEnteredFormat?.backgroundColor;
  if (!rgb) return false;

  // In Google Sheets protobuf JSON, omitted R/G/B fields default to 0.
  // Default white cells have { red: 1, green: 1, blue: 1 }; pure black is {} or { red: 0, green: 0, blue: 0 }.
  const r = rgb.red ?? 0;
  const g = rgb.green ?? 0;
  const b = rgb.blue ?? 0;
  const maxC = Math.max(r, g, b);
  const minC = Math.min(r, g, b);
  return maxC <= 0.22 && maxC - minC <= 0.08;
}

async function fetchSpreadsheetSheets(
  spreadsheetId: string,
  accessToken: string
): Promise<SheetMeta[]> {
  const data = await sheetsFetch<{
    sheets?: { properties?: { sheetId?: number; title?: string } }[];
  }>(`/${spreadsheetId}?fields=sheets(properties(sheetId,title))`, accessToken);

  return (data.sheets ?? [])
    .map((s) => ({
      sheetId: Number(s.properties?.sheetId ?? 0),
      title: String(s.properties?.title ?? ''),
    }))
    .filter((s) => s.title.length > 0);
}

/**
 * Reads the official battalion roster spreadsheet (`Ctr Efetivo`) via Google Sheets API v4
 * and returns structured ImportRowCandidate items for merge/conciliation.
 */
export async function fetchOfficialRosterFromGoogleSheets(
  accessToken: string
): Promise<{ sheetTitle: string; candidates: ImportRowCandidate[] }> {
  const sheets = await fetchSpreadsheetSheets(OFFICIAL_ROSTER_SPREADSHEET_ID, accessToken);
  if (sheets.length === 0) {
    throw new Error('Nenhuma aba encontrada na planilha oficial do efetivo.');
  }

  const targetSheet =
    sheets.find((s) => normalizeMilitaryText(s.title).includes('EFETIVO')) ?? sheets[0];

  const range = encodeURIComponent(`${quoteSheetTitle(targetSheet.title)}!A1:H1000`);
  const data = await sheetsFetch<{ values?: string[][] }>(
    `/${OFFICIAL_ROSTER_SPREADSHEET_ID}/values/${range}`,
    accessToken
  );

  const rows = data.values ?? [];
  if (rows.length < 2) {
    return { sheetTitle: targetSheet.title, candidates: [] };
  }

  const headers = rows[0].map((h) => normalizeMilitaryText(String(h ?? '')));
  const rankIdx = headers.findIndex((h) => /PGRAD|GRAD|POSTO/.test(h));
  const fullIdx = headers.findIndex((h) => h === 'NOME' || /NOME COMPLETO/.test(h));
  const warIdx = headers.findIndex((h) => /GUERRA/.test(h));
  const ciaIdx = headers.findIndex((h) => /CIA|COMPANHIA|SU/.test(h));

  const rCol = rankIdx >= 0 ? rankIdx : 1;
  const fCol = fullIdx >= 0 ? fullIdx : 4;
  const wCol = warIdx >= 0 ? warIdx : 5;

  const candidates: ImportRowCandidate[] = [];
  for (let i = 1; i < rows.length; i++) {
    const row = rows[i] ?? [];
    const rawRank = String(row[rCol] ?? '').trim();
    const fullName = String(row[fCol] ?? '').trim();
    const warName = String(row[wCol] ?? '').trim();
    const company = ciaIdx >= 0 ? String(row[ciaIdx] ?? '').trim() : '';

    if (!fullName && !warName) continue;
    const rank = normalizeRankLabel(rawRank);
    candidates.push({
      rank,
      fullName: fullName || warName,
      warName: (warName || fullName).toUpperCase(),
      company,
    });
  }

  return { sheetTitle: targetSheet.title, candidates };
}

export interface GoogleSheetsSyncSummary {
  updatedFolgaCells: number;
  restoredFolgaCells: number;
  vacationCellsPainted: number;
  backupRowsWritten: number;
  unmatchedCount: number;
  fileFormat: 'xlsx' | 'google_sheet';
  fileName: string;
  revisionKey?: string;
}

interface DutyDetailForSheet {
  scheduleName: string;
  columnLabel: string;
  isSwap: boolean;
  scheduledLabel: string;
  substituteLabel: string | null;
}

/**
 * Infers the set of eligible canonical ranks from a worksheet tab title
 * (e.g. "Adjunto" -> Subten/1º/2º/3º Sgt; "Ten" / "Of Dia" -> Cap/1º/2º Ten/Asp Of; "3º Sgt" -> 3º Sgt).
 */
function inferEligibleRanksFromTabTitle(tabTitle: string): string[] {
  const norm = normalizeMilitaryText(tabTitle);
  if (!norm) return [];

  if (/\b(TEN\s*CEL|TC)\b/.test(norm)) return ['Ten Cel'];
  if (/\bMAJ(OR)?\b/.test(norm)) return ['Maj'];
  if (/\bCAP(ITAO|ITAES)?\b/.test(norm)) return ['Cap'];
  if (/\b1\s*[º°O]?\s*TEN/.test(norm)) return ['1º Ten'];
  if (/\b2\s*[º°O]?\s*TEN/.test(norm)) return ['2º Ten'];
  if (/\bASP(IRANTE)?\b/.test(norm)) return ['Asp Of'];
  if (/\b(TEN(ENTE)?S?|OF(ICIAL)?\s*(DE\s*)?DIA|OFICIAIS|AUX)\b/.test(norm)) {
    return ['Cap', '1º Ten', '2º Ten', 'Asp Of'];
  }
  if (/\b(SUB[\s-]*TEN(ENTE)?S?|S[\s.]*TEN|ST)\b/.test(norm)) return ['Subten'];
  if (/\bADJ(UNTO)?S?\b/.test(norm)) {
    return ['Subten', '1º Sgt', '2º Sgt', '3º Sgt'];
  }
  if (/\b1\s*[º°O]?\s*SGT/.test(norm)) return ['1º Sgt'];
  if (/\b2\s*[º°O]?\s*SGT/.test(norm)) return ['2º Sgt'];
  if (/\b3\s*[º°O]?\s*SGT/.test(norm)) return ['3º Sgt'];
  if (/\b(SGT|SARGENTOS?|CMT\s*(DA\s*)?G(UARD)?A?|SGT\s*(DE\s*)?DIA)\b/.test(norm)) {
    return ['Subten', '1º Sgt', '2º Sgt', '3º Sgt'];
  }
  if (/\b(CB|CABOS?)\b/.test(norm)) return ['Cb'];
  return [];
}

function inferRankHintFromTabTitle(tabTitle: string): string {
  const list = inferEligibleRanksFromTabTitle(tabTitle);
  return list.length === 1 ? list[0] : '';
}

const NAME_STOP_TOKENS = new Set(['DA', 'DE', 'DO', 'DOS', 'DAS', 'E', 'JR', 'JUNIOR', 'FILHO', 'NETO']);

function cleanSpreadsheetSoldierCell(raw: string): string {
  return raw
    // Remove leading ordinal prefixes like "01 - ", "12. ", "3) "
    .replace(/^\s*\d{1,3}\s*[-.)]\s+/, '')
    // Remove parenthetical remarks like "(1ª Cia)", "(CCAp)", "(Férias)", "(Adj)"
    .replace(/\([^)]*\)/g, ' ')
    // Remove trailing dash annotations like "- 1ª Cia", "- ADJ", "- N/C", "- Férias"
    .replace(/\s+-\s+(?:\d+[ªaº°]?\s*CIA|CCAP|EM|ADJ\w*|MOT\w*|FERIAS|N\/?C|DISP\w*|MISSAO).*$/i, '')
    .replace(/[*#•]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Extracts explicit rank group and clean name from a spreadsheet label, supporting
 * bare "TEN", bare "SGT", "SUB", "ST", missing spaces like "3ºSgt", etc.
 */
function extractRankGroupAndCleanName(rawLabel: string): {
  explicitRanks: string[];
  cleanName: string;
} {
  const cleaned = cleanSpreadsheetSoldierCell(rawLabel);
  if (!cleaned) return { explicitRanks: [], cleanName: '' };

  const patterns: { rx: RegExp; ranks: string[] }[] = [
    { rx: /^(?:TENENTE[\s-]*CORONEL|TEN[\s.]*CEL\.?|TC)\b\.?\s*/i, ranks: ['Ten Cel'] },
    { rx: /^(?:CORONEL|CEL\.?)\b\.?\s*/i, ranks: ['Cel'] },
    { rx: /^(?:MAJOR|MAJ\.?)\b\.?\s*/i, ranks: ['Maj'] },
    { rx: /^(?:CAPIT[AÃ]O|CAP\.?)\b\.?\s*/i, ranks: ['Cap'] },
    { rx: /^1[º°oª]?\s*(?:TENENTE|TEN\.?)\b\.?\s*/i, ranks: ['1º Ten'] },
    { rx: /^2[º°oª]?\s*(?:TENENTE|TEN\.?)\b\.?\s*/i, ranks: ['2º Ten'] },
    { rx: /^(?:TENENTE|TEN\.?)\b\.?\s*/i, ranks: ['1º Ten', '2º Ten', 'Asp Of'] },
    { rx: /^(?:ASPIRANTE(?:\s+A\s+OFICIAL)?|ASP(?:\s+OF)?\.?)\b\.?\s*/i, ranks: ['Asp Of'] },
    { rx: /^(?:SUBTENENTE|SUB[\s-]*TEN\.?|S[\s.]*TEN\.?|SUB\.?|ST)\b\.?\s*/i, ranks: ['Subten'] },
    { rx: /^1[º°oª]?\s*(?:SARGENTO|SGT\.?)\b\.?\s*/i, ranks: ['1º Sgt'] },
    { rx: /^2[º°oª]?\s*(?:SARGENTO|SGT\.?)\b\.?\s*/i, ranks: ['2º Sgt'] },
    { rx: /^3[º°oª]?\s*(?:SARGENTO|SGT\.?)\b\.?\s*/i, ranks: ['3º Sgt'] },
    { rx: /^(?:SARGENTO|SGT\.?)\b\.?\s*/i, ranks: ['1º Sgt', '2º Sgt', '3º Sgt'] },
    { rx: /^(?:CABO|CB\.?)\b\.?\s*/i, ranks: ['Cb'] },
    { rx: /^(?:SOLDADO\s+EP|SD\s+EP)\b\.?\s*/i, ranks: ['Sd EP'] },
    { rx: /^(?:SOLDADO\s+EV|SD\s+EV)\b\.?\s*/i, ranks: ['Sd EV'] },
    { rx: /^(?:SOLDADO|SD\.?)\b\.?\s*/i, ranks: ['Sd'] },
  ];

  for (const { rx, ranks } of patterns) {
    const m = cleaned.match(rx);
    if (m) {
      return {
        explicitRanks: ranks,
        cleanName: cleaned.slice(m[0].length).replace(/^[-.:/]+\s*/, '').trim(),
      };
    }
  }

  return { explicitRanks: [], cleanName: cleaned };
}

function getSignificantTokens(text: string): string[] {
  return buildNormalizedKey(text)
    .split(' ')
    .filter((t) => t.length >= 2 && !NAME_STOP_TOKENS.has(t));
}

function findInPoolByName(
  cleanName: string,
  extraFullName: string,
  rankHint: string,
  pool: PersonnelProfile[]
): PersonnelProfile | undefined {
  if (pool.length === 0 || !cleanName) return undefined;

  // Pass 1: Standard exact matching on scoped pool
  const direct = findMatchingPersonnel(
    {
      rank: rankHint,
      warName: cleanName,
      fullName: extraFullName || cleanName,
    },
    pool
  );
  if (direct) return direct;

  const needleKey = buildNormalizedKey(cleanName);
  const fullNeedleKey = extraFullName ? buildNormalizedKey(extraFullName) : '';

  // Pass 2: Exact key match against warName or fullName
  const exactWar = pool.filter(
    (p) =>
      buildNormalizedKey(p.warName) === needleKey ||
      (fullNeedleKey && buildNormalizedKey(p.fullName) === fullNeedleKey)
  );
  if (exactWar.length === 1) return exactWar[0];

  // Pass 3: Unambiguous token-subset match on warName tokens (e.g. "GHIDETTI" -> "VINICIUS GHIDETTI")
  const tokens = getSignificantTokens(cleanName);
  if (tokens.length > 0) {
    const warTokenMatches = pool.filter((p) => {
      const pWarTokens = getSignificantTokens(p.warName);
      return tokens.every((t) => pWarTokens.includes(t));
    });
    if (warTokenMatches.length === 1) return warTokenMatches[0];

    // Reverse: soldier's warName tokens are all inside the spreadsheet full name
    if (tokens.length >= 2) {
      const containedWarMatches = pool.filter((p) => {
        const pWarTokens = getSignificantTokens(p.warName);
        return pWarTokens.length > 0 && pWarTokens.every((t) => tokens.includes(t));
      });
      if (containedWarMatches.length === 1) return containedWarMatches[0];
    }

    // Pass 4: Initial + surname or token-subset match on fullName (e.g. "J. BATISTA" or "MARVILA")
    const rawParts = buildNormalizedKey(cleanName).split(' ').filter(Boolean);
    const fullTokenMatches = pool.filter((p) => {
      const pFullTokens = buildNormalizedKey(p.fullName).split(' ').filter(Boolean);
      return rawParts.every((part) => {
        if (NAME_STOP_TOKENS.has(part)) return true;
        if (part.length === 1) {
          return pFullTokens.some((ft) => ft.startsWith(part));
        }
        return pFullTokens.includes(part);
      });
    });
    if (fullTokenMatches.length === 1) return fullTokenMatches[0];
  }

  return undefined;
}

function matchSoldierLabelToPersonnel(
  rawLabel: string,
  personnel: PersonnelProfile[],
  tabTitle = '',
  secondaryFullName = ''
): { person: PersonnelProfile | null; rankWarKey: string; warKey: string } {
  const { explicitRanks, cleanName } = extractRankGroupAndCleanName(rawLabel);
  const cleanSecondary = secondaryFullName
    ? extractRankGroupAndCleanName(secondaryFullName).cleanName
    : '';
  const tabRanks = inferEligibleRanksFromTabTitle(tabTitle);

  const activePool = personnel.filter((p) => p.active);
  const effectiveRanks = explicitRanks.length > 0 ? explicitRanks : tabRanks;
  const singleRankHint = effectiveRanks.length === 1 ? effectiveRanks[0] : '';

  const filterByRanks = (pool: PersonnelProfile[], ranks: string[]) =>
    ranks.length === 0
      ? pool
      : pool.filter((p) => ranks.includes(normalizeRankLabel(p.rank)));

  let matched: PersonnelProfile | undefined;

  // 1. Always search inside the rank-scoped pool FIRST so homonyms like "2º Ten WALLACE" vs
  // "2º Sgt WALLACE" are resolved to the correct rank for the current row/tab!
  if (effectiveRanks.length > 0) {
    const scopedPool = filterByRanks(activePool, effectiveRanks);
    matched = findInPoolByName(cleanName, cleanSecondary, singleRankHint, scopedPool);
    if (!matched && cleanSecondary && cleanSecondary !== cleanName) {
      matched = findInPoolByName(cleanSecondary, cleanName, singleRankHint, scopedPool);
    }
  }

  // 2. If explicit rank didn't match (e.g. recent promotion), try the tab's rank group
  if (!matched && explicitRanks.length > 0 && tabRanks.length > 0) {
    const tabPool = filterByRanks(activePool, tabRanks);
    matched = findInPoolByName(cleanName, cleanSecondary, '', tabPool);
  }

  // 3. Fallback across all active personnel (e.g. soldier on Adjunto tab or promoted rank)
  if (!matched) {
    matched = findInPoolByName(cleanName, cleanSecondary, singleRankHint, activePool);
    if (!matched && cleanSecondary && cleanSecondary !== cleanName) {
      matched = findInPoolByName(cleanSecondary, cleanName, singleRankHint, activePool);
    }
  }

  // 4. Last fallback: include inactive personnel if still unmatched on exact warName/fullName
  if (!matched) {
    const inactivePool = personnel.filter((p) => !p.active);
    if (inactivePool.length > 0) {
      const scopedInactive =
        effectiveRanks.length > 0 ? filterByRanks(inactivePool, effectiveRanks) : inactivePool;
      matched = findInPoolByName(cleanName, cleanSecondary, singleRankHint, scopedInactive);
    }
  }

  const parsed = parseMilitaryInput(rawLabel.trim());
  const rankNorm = normalizeRankLabel(
    matched?.rank || singleRankHint || parsed?.rank || inferRankHintFromTabTitle(tabTitle)
  );
  const warKey = buildNormalizedKey(matched?.warName || cleanName || rawLabel.trim());
  const rankWarKey = `${normalizeMilitaryText(rankNorm)}|${warKey}`;

  return {
    person: matched ?? null,
    rankWarKey,
    warKey,
  };
}

function isFolgaCandidateTab(title: string): boolean {
  const norm = normalizeMilitaryText(title);
  if (!norm) return false;
  if (norm === normalizeMilitaryText(BACKUP_MIRROR_SHEET_TITLE)) return false;
  if (
    norm === 'CONFIG' ||
    norm === 'CONFIGURACAO' ||
    norm === 'CONFIGURACOES' ||
    norm === 'LEGENDA' ||
    norm === 'LEGENDAS' ||
    norm === 'INSTRUCOES' ||
    norm === 'PARAMETROS' ||
    norm === 'MENU'
  ) {
    return false;
  }
  return true;
}

/** Adapts a neighbor row's folga formula (e.g. `=IF(HL5="X",1,HL5+1)`) to `targetRowNumber`. */
function adaptFolgaFormulaToRow(
  templateFormula: string,
  templateRowNumber: number,
  targetRowNumber: number
): string {
  const rowRegex = new RegExp(`([A-Z]+)${templateRowNumber}\\b`, 'g');
  return templateFormula.replace(rowRegex, `$1${targetRowNumber}`);
}

/** Groups sorted ISO dates into contiguous [startDate, endDate] intervals */
function groupContiguousDates(dates: string[]): { startDate: string; endDate: string }[] {
  const sorted = Array.from(new Set(dates)).sort();
  if (sorted.length === 0) return [];
  const intervals: { startDate: string; endDate: string }[] = [];
  let start = sorted[0];
  let prev = sorted[0];

  for (let i = 1; i < sorted.length; i += 1) {
    const cur = sorted[i];
    if (cur === addDaysIso(prev, 1)) {
      prev = cur;
    } else {
      intervals.push({ startDate: start, endDate: prev });
      start = cur;
      prev = cur;
    }
  }
  intervals.push({ startDate: start, endDate: prev });
  return intervals;
}

/** Builds a Set of all ISO dates covered by a person's vacation periods */
function getVacationDateSetForPerson(person: PersonnelProfile): Set<string> {
  const dates = new Set<string>();
  const vacations = getPersonVacationPeriods(person);
  for (const v of vacations) {
    let cur = v.startDate;
    let guard = 0;
    while (cur <= v.endDate && guard < 366) {
      dates.add(cur);
      cur = addDaysIso(cur, 1);
      guard += 1;
    }
  }
  return dates;
}

function buildMirrorRows(
  schedules: ScheduleModel[],
  entriesBySchedule: Record<string, ScheduleEntry[]>,
  personnel: PersonnelProfile[]
): string[][] {
  const mirrorRows: string[][] = [
    [
      'Data',
      'Dia',
      'Escala',
      'Tipo',
      'Função',
      'Escalado (Conta na Escala)',
      'Troca (Quem Ficou)',
      'Observação',
    ],
  ];

  const orderedSchedules = [...schedules].sort((a, b) => a.order - b.order);
  for (const schedule of orderedSchedules) {
    const entries = [...(entriesBySchedule[schedule.id] ?? [])].sort((a, b) =>
      a.date.localeCompare(b.date)
    );
    for (const entry of entries) {
      for (const col of schedule.columns) {
        const raw = String(entry.assignments[col.id] ?? '').trim();
        if (!raw) continue;
        const parsed = parseDutyCell(raw);
        if (parsed.isNoService) continue;
        mirrorRows.push([
          entry.date,
          entry.dayOfWeek,
          schedule.name,
          entry.isRedScale
            ? entry.holidayLabel
              ? `Vermelha (${entry.holidayLabel})`
              : 'Vermelha'
            : 'Preta',
          col.label,
          parsed.scheduledLabel,
          parsed.isSwap && parsed.substituteLabel ? parsed.substituteLabel : '',
          entry.notes || '',
        ]);
      }
    }
  }

  // Also include active vacation periods at the bottom of mirror sheet for full offline backup
  const withVacations = personnel.filter((p) => getPersonVacationPeriods(p).length > 0);
  if (withVacations.length > 0) {
    mirrorRows.push(['', '', '', '', '', '', '', '']);
    mirrorRows.push([
      'FÉRIAS',
      'Início',
      'Término',
      'Militar',
      'Graduação',
      'Concorrência',
      'Motivo',
      '',
    ]);
    for (const p of withVacations) {
      for (const v of getPersonVacationPeriods(p)) {
        mirrorRows.push([
          'FÉRIAS',
          v.startDate,
          v.endDate,
          formatPersonnelDisplay(p),
          p.rank || '',
          p.scaleMode ?? 'both',
          v.reason || 'Férias',
          '',
        ]);
      }
    }
  }

  return mirrorRows;
}

function isPureRankCell(value: string): boolean {
  const clean = normalizeMilitaryText(value);
  if (!clean) return false;
  return /^(CEL|TEN\s*CEL|TC|MAJ|CAP|1\s*[º°Oª]?\s*TEN|2\s*[º°Oª]?\s*TEN|TEN|ASP(?:\s*OF)?|ST|SUB|SUBTEN|SUB[\s-]*TEN|S[\s.]*TEN|1\s*[º°Oª]?\s*SGT|2\s*[º°Oª]?\s*SGT|3\s*[º°Oª]?\s*SGT|SGT|CB|SD(?:\s*EP|\s*EV)?)\.?$/.test(
    clean
  );
}

interface ParsedCell {
  value: unknown;
  formattedText: string;
  formula: string;
  note: string;
  isBlack: boolean;
}

interface DetectedSectionLayout {
  headerStartRowIndex: number;
  dateRowIndex: number;
  dateToColIndex: Map<string, number>;
  dateCols: { date: string; colIndex: number }[];
  rankColIndex: number | null;
  nameColIndex: number;
  secondaryNameColIndex: number | null;
  dataStartRowIndex: number;
  dataEndRowIndex: number;
}

function inferSheetFallbackYear(rows: ParsedCell[][], tabTitle: string): number {
  const tabYear = tabTitle.match(/\b(202[4-9]|203\d)\b/);
  if (tabYear) return Number(tabYear[1]);

  const yearCounts = new Map<number, number>();
  const scanRows = Math.min(rows.length, 12);
  for (let r = 0; r < scanRows; r += 1) {
    const row = rows[r] ?? [];
    for (let c = 0; c < Math.min(row.length, 400); c += 1) {
      const iso = serialToIsoDate(row[c]?.value, undefined, row[c]?.formattedText);
      if (iso) {
        const y = Number(iso.slice(0, 4));
        yearCounts.set(y, (yearCounts.get(y) ?? 0) + 1);
      } else {
        const text = normalizeMilitaryText(
          `${typeof row[c]?.value === 'string' ? row[c].value : ''} ${row[c]?.formattedText ?? ''}`
        );
        const ym = text.match(/\b(202[4-9]|203\d)\b/);
        if (ym) {
          const y = Number(ym[1]);
          yearCounts.set(y, (yearCounts.get(y) ?? 0) + 1);
        }
      }
    }
  }
  if (yearCounts.has(2026)) return 2026;
  let bestYear = 2026;
  let bestCount = 0;
  for (const [y, cnt] of yearCounts.entries()) {
    if (cnt > bestCount) {
      bestYear = y;
      bestCount = cnt;
    }
  }
  return bestYear;
}

function extractDateColsFromRow(
  row: ParsedCell[],
  fallbackYear?: number
): { date: string; colIndex: number }[] {
  const cols: { date: string; colIndex: number }[] = [];
  let prevIso: string | null = null;
  let prevCol = -2;

  for (let c = 0; c < row.length; c += 1) {
    const cell = row[c];
    if (!cell) continue;
    let iso = serialToIsoDate(cell.value, fallbackYear, cell.formattedText);

    // Propagate sequential formula dates like =C2+1 when ExcelJS has no cached result
    if (
      !iso &&
      prevIso &&
      c === prevCol + 1 &&
      cell.formula &&
      (cell.formula.startsWith('SHARED:') || /\+\s*1\b/.test(cell.formula))
    ) {
      iso = addDaysIso(prevIso, 1);
    }

    if (iso) {
      cols.push({ date: iso, colIndex: c });
      prevIso = iso;
      prevCol = c;
    }
  }
  return cols;
}

function extractDayNumberRowWithBanners(
  rows: ParsedCell[][],
  dayRowIdx: number,
  tabTitle: string,
  defaultYear: number
): { date: string; colIndex: number }[] {
  const dRow = rows[dayRowIdx] ?? [];
  const tabMonthBanner = parseMonthYearBanner(tabTitle, '', defaultYear);

  // Try each potential banner row above dayRowIdx (1 to 4 rows above)
  let bestCols: { date: string; colIndex: number }[] = [];

  const evaluateBanner = (colMonth: Map<number, { year: number; month: number }>) => {
    const found: { date: string; colIndex: number }[] = [];
    let lastYm: { year: number; month: number } | null = null;
    let lastDayNum = 0;
    let lastCol = -2;

    for (let c = 0; c < dRow.length; c += 1) {
      const raw = dRow[c]?.value;
      const fmt = dRow[c]?.formattedText ?? '';
      const num =
        typeof raw === 'number' && Number.isInteger(raw)
          ? raw
          : typeof raw === 'string' && /^\d{1,2}$/.test(raw.trim())
          ? Number(raw.trim())
          : /^\d{1,2}$/.test(fmt.trim())
          ? Number(fmt.trim())
          : NaN;

      if (!Number.isInteger(num) || num < 1 || num > 31) continue;

      let ym: { year: number; month: number } | null = colMonth.get(c) ?? lastYm;
      if (!ym) continue;

      // Auto-advance month if day counter rolls from 28..31 back to 1 without a repeated banner
      if (
        lastYm &&
        c === lastCol + 1 &&
        num === 1 &&
        lastDayNum >= 28 &&
        ym.year === lastYm.year &&
        ym.month === lastYm.month
      ) {
        const nextMonth: number = lastYm.month === 12 ? 1 : lastYm.month + 1;
        const nextYear: number = lastYm.month === 12 ? lastYm.year + 1 : lastYm.year;
        ym = { year: nextYear, month: nextMonth };
      }

      const iso = `${ym.year}-${String(ym.month).padStart(2, '0')}-${String(num).padStart(2, '0')}`;
      // Validate real calendar date (avoid Feb 30 / Nov 31)
      const checkDt = new Date(Date.UTC(ym.year, ym.month - 1, num));
      if (
        checkDt.getUTCFullYear() === ym.year &&
        checkDt.getUTCMonth() === ym.month - 1 &&
        checkDt.getUTCDate() === num
      ) {
        found.push({ date: iso, colIndex: c });
        lastYm = ym;
        lastDayNum = num;
        lastCol = c;
      }
    }

    // Require sequential-looking day headers (at least 7 days and mostly ascending/consecutive)
    if (found.length < 7) return;
    let consecutiveSteps = 0;
    for (let i = 1; i < found.length; i += 1) {
      if (found[i].date === addDaysIso(found[i - 1].date, 1)) {
        consecutiveSteps += 1;
      }
    }
    if (consecutiveSteps < Math.max(4, Math.floor(found.length * 0.45))) return;

    const scoreNew =
      found.filter((x) => x.date >= IMPORT_WINDOW_START && x.date <= IMPORT_WINDOW_END).length * 10 +
      found.length;
    const scoreBest =
      bestCols.filter((x) => x.date >= IMPORT_WINDOW_START && x.date <= IMPORT_WINDOW_END).length *
        10 +
      bestCols.length;
    if (scoreNew > scoreBest) {
      bestCols = found;
    }
  };

  for (let delta = 1; delta <= 4; delta += 1) {
    const bIdx = dayRowIdx - delta;
    if (bIdx < 0) break;
    const bRow = rows[bIdx] ?? [];
    let currentYm: { year: number; month: number } | null = null;
    let carryYear = defaultYear;
    const colMonth = new Map<number, { year: number; month: number }>();

    for (let c = 0; c < bRow.length; c += 1) {
      const parsed = parseMonthYearBanner(bRow[c]?.value, bRow[c]?.formattedText, carryYear);
      if (parsed) {
        let resolvedYear = parsed.year;
        if (!parsed.hasExplicitYear && currentYm && parsed.month < currentYm.month) {
          resolvedYear = currentYm.year + 1;
        }
        carryYear = resolvedYear;
        currentYm = { year: resolvedYear, month: parsed.month };
      }
      if (currentYm) {
        colMonth.set(c, currentYm);
      }
    }
    if (colMonth.size > 0) {
      evaluateBanner(colMonth);
    }
  }

  // Fallback: month/year directly in the tab name (e.g. tab "NOVEMBRO 2026" or "ADJ DEZ")
  if (bestCols.length === 0 && tabMonthBanner) {
    const colMonth = new Map<number, { year: number; month: number }>();
    for (let c = 0; c < dRow.length; c += 1) {
      colMonth.set(c, { year: tabMonthBanner.year, month: tabMonthBanner.month });
    }
    evaluateBanner(colMonth);
  }

  return bestCols;
}

const NON_NAME_HEADER_RX =
  /\b(CIA|SU|SUBUNIDADE|OM|OBS|OBSERVACAO|STATUS|SITUACAO|CONCORRE|ESCALA|FUNCAO|FOLGA|PRETA|VERMELHA|TOTAL|QTD|ORD|NR|ANTIGUIDADE|ANT|IDT|FONE|TEL|TELEFONE|CONTATO|FERIAS|SERVICO|SV)\b/;
const RANK_HEADER_RX = /\b(P\/?G|P\s*GRAD|POSTO|GRAD|GRADUACAO|POSTO\/GRAD)\b/;
const WAR_NAME_HEADER_RX = /\b(GUERRA|NOME\s*DE\s*GUERRA|N\s*GUERRA)\b/;
const NAME_HEADER_RX = /\b(NOME|MILITAR|EFETIVO|GRADUADO|OFICIAL|SARGENTO|CABO|ADJUNTO)\b/;

function detectSectionNameAndRankCols(
  rows: ParsedCell[][],
  dateRowIndex: number,
  dataEndRowIndex: number,
  minDateCol: number,
  tabTitle: string,
  personnel: PersonnelProfile[]
): {
  rankColIndex: number | null;
  nameColIndex: number;
  secondaryNameColIndex: number | null;
} {
  const maxColScan = Math.min(Math.max(minDateCol, 1), 15);
  if (maxColScan <= 1) {
    return { rankColIndex: null, nameColIndex: 0, secondaryNameColIndex: null };
  }

  const sampleStart = Math.min(dateRowIndex + 1, dataEndRowIndex);
  const sampleEnd = Math.min(dataEndRowIndex + 1, sampleStart + 80);

  let bestRankCol: number | null = null;
  let bestRankScore = 0;

  const colCandidates: {
    col: number;
    score: number;
    matchedCount: number;
    isWarHeader: boolean;
    isFullHeader: boolean;
  }[] = [];

  for (let c = 0; c < maxColScan; c += 1) {
    // Combine header text from dateRowIndex - 3 .. dateRowIndex + 1
    let headerCombined = '';
    for (let hr = Math.max(0, dateRowIndex - 3); hr <= Math.min(rows.length - 1, dateRowIndex + 1); hr += 1) {
      const txt = String(rows[hr]?.[c]?.value ?? rows[hr]?.[c]?.formattedText ?? '').trim();
      if (txt && !serialToIsoDate(rows[hr]?.[c]?.value, undefined, rows[hr]?.[c]?.formattedText)) {
        headerCombined += ` ${txt}`;
      }
    }
    const headerNorm = normalizeMilitaryText(headerCombined);

    let rankRows = 0;
    let textRows = 0;
    let matchedCount = 0;
    const distinctTexts = new Set<string>();

    for (let r = sampleStart; r < sampleEnd; r += 1) {
      const raw = String(rows[r]?.[c]?.value ?? rows[r]?.[c]?.formattedText ?? '').trim();
      if (!raw || /^\d+([.,]\d+)?$/.test(raw)) continue;
      if (isPureRankCell(raw)) {
        rankRows += 1;
        continue;
      }
      if (raw.length >= 2 && /[A-Za-zÀ-ÿ]/.test(raw)) {
        textRows += 1;
        distinctTexts.add(normalizeMilitaryText(raw));
        if (personnel.length > 0) {
          const ident = matchSoldierLabelToPersonnel(raw, personnel, tabTitle);
          if (ident.person) matchedCount += 1;
        }
      }
    }

    let rankScore = rankRows * 4;
    if (RANK_HEADER_RX.test(headerNorm)) rankScore += 25;
    if (rankRows >= 2 && rankRows >= textRows && rankScore > bestRankScore) {
      bestRankScore = rankScore;
      bestRankCol = c;
    }

    const isWarHeader = WAR_NAME_HEADER_RX.test(headerNorm);
    const isFullHeader =
      !isWarHeader && (headerNorm.includes('NOME COMPLETO') || NAME_HEADER_RX.test(headerNorm));
    const uniquenessRatio = textRows > 0 ? distinctTexts.size / textRows : 0;

    let nameScore = matchedCount * 15 + distinctTexts.size * 2;
    if (isWarHeader) nameScore += 35;
    else if (isFullHeader) nameScore += 22;
    if (NON_NAME_HEADER_RX.test(headerNorm) && !isWarHeader && !isFullHeader) {
      nameScore -= 45;
    }
    if (RANK_HEADER_RX.test(headerNorm) && rankRows >= textRows) {
      nameScore -= 40;
    }
    // Heavily penalize repetitive low-cardinality columns like "CIA" (1ª Cia / CCAp) or "SIM/NÃO"
    if (textRows >= 4 && uniquenessRatio < 0.35 && matchedCount === 0) {
      nameScore -= 40;
    }

    colCandidates.push({
      col: c,
      score: nameScore,
      matchedCount,
      isWarHeader,
      isFullHeader,
    });
  }

  colCandidates.sort((a, b) => b.score - a.score || b.matchedCount - a.matchedCount);

  const primary = colCandidates.find((cand) => cand.col !== bestRankCol) ?? colCandidates[0];
  const nameColIndex = primary ? primary.col : 0;
  if (bestRankCol === nameColIndex) {
    bestRankCol = null;
  }

  // Optional secondary name column (e.g. sheet has both NOME COMPLETO and NOME DE GUERRA)
  const secondary = colCandidates.find(
    (cand) =>
      cand.col !== nameColIndex &&
      cand.col !== bestRankCol &&
      (cand.matchedCount >= 2 || cand.isWarHeader || cand.isFullHeader) &&
      cand.score > 10
  );

  return {
    rankColIndex: bestRankCol,
    nameColIndex,
    secondaryNameColIndex: secondary ? secondary.col : null,
  };
}

/**
 * Detects ALL date-table sections inside a worksheet (supports single horizontal year-wide tables
 * as well as vertically stacked monthly/rank sections inside the same tab).
 */
function detectGridSections(
  rows: ParsedCell[][],
  tabTitle = '',
  personnel: PersonnelProfile[] = [],
  dateWindow?: { start: string; end?: string }
): DetectedSectionLayout[] {
  if (rows.length < 2) return [];
  const defaultYear = inferSheetFallbackYear(rows, tabTitle);
  const winStart = dateWindow?.start ?? IMPORT_WINDOW_START;
  const winEnd = dateWindow?.end;
  const inTargetWindow = (d: string) => d >= winStart && (!winEnd || d <= winEnd);

  const rowDateCandidates: {
    rowIndex: number;
    dateCols: { date: string; colIndex: number }[];
    novDecCount: number;
  }[] = [];

  for (let r = 0; r < rows.length; r += 1) {
    const row = rows[r] ?? [];
    if (row.length < 3) continue;

    // 1. Full dates (Date, Excel serial, DD/MM/YYYY, YYYY-MM-DD, DD/MMM/YYYY)
    let bestCols = extractDateColsFromRow(row, undefined);

    // 2. Short dates (DD/MM, DD/MMM) with inferred fallback year
    const shortCols = extractDateColsFromRow(row, defaultYear);
    const fullInWin = bestCols.filter((x) => inTargetWindow(x.date)).length;
    const shortInWin = shortCols.filter((x) => inTargetWindow(x.date)).length;
    if (shortInWin > fullInWin || (shortInWin === fullInWin && shortCols.length > bestCols.length)) {
      bestCols = shortCols;
    }

    // 3. Month-banner row above + day numbers 1..31 on row r
    const bannerCols = extractDayNumberRowWithBanners(rows, r, tabTitle, defaultYear);
    const curInWin = bestCols.filter((x) => inTargetWindow(x.date)).length;
    const banInWin = bannerCols.filter((x) => inTargetWindow(x.date)).length;
    if (banInWin > curInWin || (banInWin === curInWin && bannerCols.length > bestCols.length)) {
      bestCols = bannerCols;
    }

    if (bestCols.length >= 5) {
      const novDecCount = bestCols.filter((x) => inTargetWindow(x.date)).length;
      rowDateCandidates.push({
        rowIndex: r,
        dateCols: bestCols,
        novDecCount,
      });
    }
  }

  if (rowDateCandidates.length === 0) return [];

  // Deduplicate adjacent header rows (within 3 rows of each other), keeping the richest row
  const chosenHeaders: typeof rowDateCandidates = [];
  for (const cand of rowDateCandidates) {
    const prev = chosenHeaders[chosenHeaders.length - 1];
    if (prev && cand.rowIndex - prev.rowIndex <= 3) {
      if (
        cand.novDecCount > prev.novDecCount ||
        (cand.novDecCount === prev.novDecCount && cand.dateCols.length > prev.dateCols.length)
      ) {
        chosenHeaders[chosenHeaders.length - 1] = cand;
      }
    } else {
      chosenHeaders.push(cand);
    }
  }

  const sections: DetectedSectionLayout[] = [];
  for (let i = 0; i < chosenHeaders.length; i += 1) {
    const hdr = chosenHeaders[i];
    const nextHdr = chosenHeaders[i + 1];
    const dataStartRowIndex = Math.max(hdr.rowIndex + 1, 1);
    const dataEndRowIndex = nextHdr
      ? Math.max(dataStartRowIndex, nextHdr.rowIndex - 2)
      : rows.length - 1;

    const dateToColIndex = new Map<string, number>();
    for (const dc of hdr.dateCols) {
      if (!dateToColIndex.has(dc.date)) {
        dateToColIndex.set(dc.date, dc.colIndex);
      }
    }
    const minDateCol = Math.min(...hdr.dateCols.map((d) => d.colIndex));
    const { rankColIndex, nameColIndex, secondaryNameColIndex } = detectSectionNameAndRankCols(
      rows,
      hdr.rowIndex,
      dataEndRowIndex,
      minDateCol,
      tabTitle,
      personnel
    );

    sections.push({
      headerStartRowIndex: Math.max(0, hdr.rowIndex - 2),
      dateRowIndex: hdr.rowIndex,
      dateToColIndex,
      dateCols: hdr.dateCols,
      rankColIndex,
      nameColIndex,
      secondaryNameColIndex,
      dataStartRowIndex,
      dataEndRowIndex,
    });
  }

  return sections;
}

/**
 * Legacy single-layout wrapper used by outbound write sync (picks the primary section with most dates).
 */
function detectGridLayout(
  gridRows: unknown[][],
  tabTitle = '',
  personnel: PersonnelProfile[] = []
): {
  dateRowIndex: number;
  dateToColIndex: Map<string, number>;
  rankColIndex: number | null;
  nameColIndex: number;
  dataStartRowIndex: number;
} {
  const parsedRows: ParsedCell[][] = gridRows.map((row) =>
    (row ?? []).map((v) => ({
      value: v,
      formattedText: typeof v === 'string' ? v : '',
      formula: '',
      note: '',
      isBlack: false,
    }))
  );
  const sections = detectGridSections(parsedRows, tabTitle, personnel);
  if (sections.length === 0) {
    return {
      dateRowIndex: -1,
      dateToColIndex: new Map(),
      rankColIndex: null,
      nameColIndex: 0,
      dataStartRowIndex: 1,
    };
  }
  const best = sections.reduce((acc, s) =>
    s.dateToColIndex.size > acc.dateToColIndex.size ? s : acc
  );
  return {
    dateRowIndex: best.dateRowIndex,
    dateToColIndex: best.dateToColIndex,
    rankColIndex: best.rankColIndex,
    nameColIndex: best.nameColIndex,
    dataStartRowIndex: best.dataStartRowIndex,
  };
}

/**
 * Synchronizes schedule changes & vacation periods (black cells) from SIEB directly into the
 * linked workbook (`1jBjur4nCx9KN-SzaXZiL3c6CRZ00po_7`).
 * Automatically detects whether the file is an `.xlsx` in Google Drive or a native Google Sheet!
 */
export async function syncScheduleChangesToGoogleSheets(
  accessToken: string,
  params: {
    schedules: ScheduleModel[];
    entriesBySchedule: Record<string, ScheduleEntry[]>;
    personnel: PersonnelProfile[];
    targetDates?: string[];
    removedCellValuesByDate?: Map<string, string[]>;
    syncVacations?: boolean;
  }
): Promise<GoogleSheetsSyncSummary> {
  const {
    schedules,
    entriesBySchedule,
    personnel,
    targetDates,
    removedCellValuesByDate,
    syncVacations = true,
  } = params;

  const fileMeta = await fetchDriveFileMeta(BACKUP_SCHEDULE_SPREADSHEET_ID, accessToken);

  // Build map of active duties per date attributed strictly to the SCHEDULED soldier
  const dutiesByDate = new Map<string, Map<string, DutyDetailForSheet[]>>();
  const allDatesInSchedules = new Set<string>();

  for (const schedule of schedules) {
    const colLabelById = new Map(schedule.columns.map((c) => [c.id, c.label]));
    const entries = entriesBySchedule[schedule.id] ?? [];

    for (const entry of entries) {
      allDatesInSchedules.add(entry.date);
      for (const [colId, rawVal] of Object.entries(entry.assignments)) {
        const strVal = String(rawVal ?? '').trim();
        if (!strVal) continue;
        const mention = extractMilitaryMentionsFromCell(strVal);
        if (!mention.effective) continue;

        const matched = findMatchingPersonnel(mention.effective, personnel);
        const rankKey = `${normalizeMilitaryText(
          normalizeRankLabel(matched?.rank || mention.effective.rank)
        )}|${buildNormalizedKey(matched?.warName || mention.effective.warName)}`;

        const detail: DutyDetailForSheet = {
          scheduleName: schedule.name,
          columnLabel: colLabelById.get(colId) ?? colId,
          isSwap: mention.isSwap,
          scheduledLabel: mention.scheduledLabel,
          substituteLabel: mention.substituteLabel,
        };

        let dateMap = dutiesByDate.get(entry.date);
        if (!dateMap) {
          dateMap = new Map();
          dutiesByDate.set(entry.date, dateMap);
        }

        const keysToIndex = matched ? [matched.id, rankKey] : [rankKey];
        for (const k of keysToIndex) {
          const list = dateMap.get(k) ?? [];
          if (
            !list.some(
              (d) => d.scheduleName === detail.scheduleName && d.columnLabel === detail.columnLabel
            )
          ) {
            list.push(detail);
            dateMap.set(k, list);
          }
        }
      }
    }
  }

  // Build map of removed person keys per date so we know which cells need formula restoration
  const removedKeysByDate = new Map<string, Set<string>>();
  if (removedCellValuesByDate) {
    for (const [date, rawValues] of removedCellValuesByDate.entries()) {
      const keySet = new Set<string>();
      for (const rawVal of rawValues) {
        const mention = extractMilitaryMentionsFromCell(rawVal);
        if (!mention.effective) continue;
        const matched = findMatchingPersonnel(mention.effective, personnel);
        if (matched) keySet.add(matched.id);
        keySet.add(
          `${normalizeMilitaryText(
            normalizeRankLabel(matched?.rank || mention.effective.rank)
          )}|${buildNormalizedKey(matched?.warName || mention.effective.warName)}`
        );
      }
      if (keySet.size > 0) removedKeysByDate.set(date, keySet);
    }
  }

  // Build map of vacation date sets & imported generic SV date sets per personId
  const vacationDatesByPersonId = new Map<string, Set<string>>();
  const importedDutyDatesByPersonId = new Map<string, Set<string>>();
  for (const p of personnel) {
    if (syncVacations) {
      const set = getVacationDateSetForPerson(p);
      if (set.size > 0) vacationDatesByPersonId.set(p.id, set);
    }
    if (p.importedDutyDates && p.importedDutyDates.length > 0) {
      importedDutyDatesByPersonId.set(p.id, new Set(p.importedDutyDates));
    }
  }

  const datesToSync =
    targetDates && targetDates.length > 0
      ? Array.from(new Set(targetDates))
      : Array.from(allDatesInSchedules);

  const mirrorRows = buildMirrorRows(schedules, entriesBySchedule, personnel);

  // Branch 1: Excel (.xlsx) file stored in Google Drive (preserve styles/formulas via ExcelJS)
  if (fileMeta.mimeType !== GOOGLE_SHEET_MIME) {
    const [rawBuf, ExcelJSLib] = await Promise.all([
      downloadDriveExcelBuffer(BACKUP_SCHEDULE_SPREADSHEET_ID, accessToken),
      loadExcelJS(),
    ]);
    const workbook = new ExcelJSLib.Workbook();
    await workbook.xlsx.load(rawBuf);

    let updatedFolgaCells = 0;
    let restoredFolgaCells = 0;
    let vacationCellsPainted = 0;
    const matchedDutyKeys = new Set<string>();

    for (const ws of workbook.worksheets) {
      if (!isFolgaCandidateTab(ws.name)) continue;

      const maxRow = Math.min(Math.max(ws.actualRowCount || 0, ws.rowCount || 0), 1000);
      const maxCol = Math.min(Math.max(ws.actualColumnCount || 0, ws.columnCount || 0), 4000);
      if (maxRow < 3 || maxCol < 3) continue;

      const gridRows: unknown[][] = [];
      for (let r = 1; r <= maxRow; r += 1) {
        const row = ws.getRow(r);
        const arr: unknown[] = [];
        for (let c = 1; c <= maxCol; c += 1) {
          arr.push(extractExcelCellRawValue(row.getCell(c).value));
        }
        gridRows.push(arr);
      }

      const layout = detectGridLayout(gridRows, ws.name, personnel);
      if (layout.dateToColIndex.size === 0) continue;

      // Map soldier rows
      const rowEntries: { rowNumber: number; person: PersonnelProfile | null; rankWarKey: string }[] = [];
      for (let r = layout.dataStartRowIndex; r < gridRows.length; r += 1) {
        const namePart = String(gridRows[r]?.[layout.nameColIndex] ?? '').trim();
        const rankPart =
          layout.rankColIndex !== null
            ? String(gridRows[r]?.[layout.rankColIndex] ?? '').trim()
            : '';
        const rawLabel = [rankPart, namePart].filter(Boolean).join(' ').trim();
        if (!namePart || namePart.length < 2) continue;
        const ident = matchSoldierLabelToPersonnel(rawLabel, personnel, ws.name);
        rowEntries.push({
          rowNumber: r + 1,
          person: ident.person,
          rankWarKey: ident.rankWarKey,
        });
      }

      // Sync duties on datesToSync
      for (const date of datesToSync) {
        const colIdx0 = layout.dateToColIndex.get(date);
        if (colIdx0 === undefined) continue;
        const colNum1 = colIdx0 + 1;
        const dateDuties = dutiesByDate.get(date);
        const removedSet = removedKeysByDate.get(date);

        // Find a template formula in this column in case we need to restore a cleared cell
        let colTemplate: { formula: string; rowNum: number } | null = null;
        const findTemplate = () => {
          if (colTemplate) return colTemplate;
          for (const re of rowEntries.slice(0, 40)) {
            const val = ws.getRow(re.rowNumber).getCell(colNum1).value;
            if (val && typeof val === 'object' && 'formula' in val && typeof val.formula === 'string') {
              colTemplate = { formula: val.formula, rowNum: re.rowNumber };
              break;
            }
          }
          return colTemplate;
        };

        for (const rowEntry of rowEntries) {
          const pid = rowEntry.person?.id ?? null;
          const duties =
            (pid ? dateDuties?.get(pid) : undefined) ?? dateDuties?.get(rowEntry.rankWarKey);
          const hasGenericImported = Boolean(pid && importedDutyDatesByPersonId.get(pid)?.has(date));

          const cell = ws.getRow(rowEntry.rowNumber).getCell(colNum1);

          if (duties && duties.length > 0) {
            matchedDutyKeys.add(`${date}|${pid ?? rowEntry.rankWarKey}`);
            cell.value = 'X';
            const noteLines = duties.map((d) =>
              d.isSwap && d.substituteLabel
                ? `${d.columnLabel} (${d.scheduleName})\nTroca: ficou ${d.substituteLabel} no lugar`
                : `${d.columnLabel} (${d.scheduleName})`
            );
            cell.note = noteLines.join('\n---\n');
            updatedFolgaCells += 1;
          } else if (
            !hasGenericImported &&
            removedSet &&
            ((pid && removedSet.has(pid)) || removedSet.has(rowEntry.rankWarKey))
          ) {
            const tpl = findTemplate();
            if (tpl) {
              const adapted = adaptFolgaFormulaToRow(tpl.formula, tpl.rowNum, rowEntry.rowNumber);
              cell.value = { formula: adapted };
            } else {
              cell.value = null;
            }
            cell.note = '';
            restoredFolgaCells += 1;
          }
        }
      }

      // Paint solid black fill on all vacation dates for matched soldiers
      if (syncVacations) {
        for (const rowEntry of rowEntries) {
          if (!rowEntry.person) continue;
          const vacDates = vacationDatesByPersonId.get(rowEntry.person.id);
          if (!vacDates || vacDates.size === 0) continue;
          const vacList = getPersonVacationPeriods(rowEntry.person);

          for (const vacDate of vacDates) {
            const colIdx0 = layout.dateToColIndex.get(vacDate);
            if (colIdx0 === undefined) continue;
            const cell = ws.getRow(rowEntry.rowNumber).getCell(colIdx0 + 1);
            // Never overwrite an active duty cell
            if (
              dutiesByDate.get(vacDate)?.has(rowEntry.person.id) ||
              importedDutyDatesByPersonId.get(rowEntry.person.id)?.has(vacDate)
            ) {
              continue;
            }
            cell.fill = {
              type: 'pattern',
              pattern: 'solid',
              fgColor: { argb: 'FF000000' },
            };
            const matchingPeriod = vacList.find(
              (v) => vacDate >= v.startDate && vacDate <= v.endDate
            );
            if (matchingPeriod) {
              cell.note = `Férias (${formatIsoDateBrShort(matchingPeriod.startDate)} a ${formatIsoDateBrShort(matchingPeriod.endDate)})`;
            }
            vacationCellsPainted += 1;
          }
        }
      }
    }

    // Update or create the `Escalas SIEB` mirror tab inside the .xlsx workbook
    let mirrorWs = workbook.getWorksheet(BACKUP_MIRROR_SHEET_TITLE);
    if (mirrorWs) {
      workbook.removeWorksheet(mirrorWs.id);
    }
    mirrorWs = workbook.addWorksheet(BACKUP_MIRROR_SHEET_TITLE, {
      views: [{ state: 'frozen', ySplit: 1 }],
    });
    for (const r of mirrorRows) {
      mirrorWs.addRow(r);
    }
    const headerRow = mirrorWs.getRow(1);
    headerRow.font = { bold: true };
    mirrorWs.columns = [
      { width: 13 },
      { width: 8 },
      { width: 28 },
      { width: 18 },
      { width: 24 },
      { width: 28 },
      { width: 26 },
      { width: 32 },
    ];

    const outBuffer = await workbook.xlsx.writeBuffer();
    const bytes =
      outBuffer instanceof ArrayBuffer
        ? new Uint8Array(outBuffer)
        : new Uint8Array(outBuffer as ArrayBufferView['buffer'] extends never ? never : Uint8Array);
    const arrayBuf = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(arrayBuf).set(bytes);
    const uploadedMeta = await uploadDriveExcelBuffer(
      BACKUP_SCHEDULE_SPREADSHEET_ID,
      accessToken,
      arrayBuf
    );

    let totalTargetDuties = 0;
    for (const date of datesToSync) {
      const map = dutiesByDate.get(date);
      if (!map) continue;
      const seen = new Set<string>();
      for (const list of map.values()) {
        for (const d of list) seen.add(`${d.scheduleName}|${d.columnLabel}|${d.scheduledLabel}`);
      }
      totalTargetDuties += seen.size;
    }

    return {
      updatedFolgaCells,
      restoredFolgaCells,
      vacationCellsPainted,
      backupRowsWritten: Math.max(0, mirrorRows.length - 1),
      unmatchedCount: Math.max(0, totalTargetDuties - matchedDutyKeys.size),
      fileFormat: 'xlsx',
      fileName: fileMeta.name,
      revisionKey: uploadedMeta ? buildRevisionKey(uploadedMeta) : buildRevisionKey(fileMeta),
    };
  }

  // Branch 2: Native Google Sheets workbook (Google Sheets API v4)
  const sheets = await fetchSpreadsheetSheets(BACKUP_SCHEDULE_SPREADSHEET_ID, accessToken);
  const folgaTabs = sheets.filter((s) => isFolgaCandidateTab(s.title));

  const valueUpdates: { range: string; values: string[][] }[] = [];
  const structuralRequests: Record<string, unknown>[] = [];
  let updatedFolgaCells = 0;
  let restoredFolgaCells = 0;
  let vacationCellsPainted = 0;
  const matchedDutyKeys = new Set<string>();

  if (folgaTabs.length > 0 && (datesToSync.length > 0 || syncVacations)) {
    const rangesQuery = folgaTabs
      .map((tab) => `ranges=${encodeURIComponent(quoteSheetTitle(tab.title))}`)
      .join('&');

    const batchRead = await sheetsFetch<{
      valueRanges?: { range?: string; values?: unknown[][] }[];
    }>(
      `/${BACKUP_SCHEDULE_SPREADSHEET_ID}/values:batchGet?${rangesQuery}&valueRenderOption=UNFORMATTED_VALUE`,
      accessToken
    );

    const valueRanges = batchRead.valueRanges ?? [];
    const formulaLookupQueue: {
      tab: SheetMeta;
      colIndex: number;
      colLetter: string;
      rowNumber: number;
    }[] = [];

    for (let t = 0; t < folgaTabs.length; t++) {
      const tab = folgaTabs[t];
      const gridRows = valueRanges[t]?.values ?? [];
      const layout = detectGridLayout(gridRows, tab.title, personnel);
      if (layout.dateToColIndex.size === 0) continue;

      const rowEntries: {
        rowNumber: number;
        person: PersonnelProfile | null;
        rankWarKey: string;
      }[] = [];

      for (let r = layout.dataStartRowIndex; r < gridRows.length; r++) {
        const namePart = String(gridRows[r]?.[layout.nameColIndex] ?? '').trim();
        const rankPart =
          layout.rankColIndex !== null
            ? String(gridRows[r]?.[layout.rankColIndex] ?? '').trim()
            : '';
        const rawLabel = [rankPart, namePart].filter(Boolean).join(' ').trim();
        if (!namePart || namePart.length < 2) continue;
        const ident = matchSoldierLabelToPersonnel(rawLabel, personnel, tab.title);
        rowEntries.push({
          rowNumber: r + 1,
          person: ident.person,
          rankWarKey: ident.rankWarKey,
        });
      }

      for (const date of datesToSync) {
        const colIndex = layout.dateToColIndex.get(date);
        if (colIndex === undefined) continue;
        const colLetter = colIndexToA1(colIndex);
        const dateDuties = dutiesByDate.get(date);
        const removedSet = removedKeysByDate.get(date);

        for (const rowEntry of rowEntries) {
          const pid = rowEntry.person?.id ?? null;
          const duties =
            (pid ? dateDuties?.get(pid) : undefined) ?? dateDuties?.get(rowEntry.rankWarKey);
          const hasGenericImported = Boolean(pid && importedDutyDatesByPersonId.get(pid)?.has(date));

          if (duties && duties.length > 0) {
            matchedDutyKeys.add(`${date}|${pid ?? rowEntry.rankWarKey}`);
            valueUpdates.push({
              range: `${quoteSheetTitle(tab.title)}!${colLetter}${rowEntry.rowNumber}`,
              values: [['X']],
            });
            const noteLines = duties.map((d) =>
              d.isSwap && d.substituteLabel
                ? `${d.columnLabel} (${d.scheduleName})\nTroca: ficou ${d.substituteLabel} no lugar`
                : `${d.columnLabel} (${d.scheduleName})`
            );
            structuralRequests.push({
              updateCells: {
                range: {
                  sheetId: tab.sheetId,
                  startRowIndex: rowEntry.rowNumber - 1,
                  endRowIndex: rowEntry.rowNumber,
                  startColumnIndex: colIndex,
                  endColumnIndex: colIndex + 1,
                },
                rows: [{ values: [{ note: noteLines.join('\n---\n') }] }],
                fields: 'note',
              },
            });
            updatedFolgaCells += 1;
          } else if (
            !hasGenericImported &&
            removedSet &&
            ((pid && removedSet.has(pid)) || removedSet.has(rowEntry.rankWarKey))
          ) {
            formulaLookupQueue.push({
              tab,
              colIndex,
              colLetter,
              rowNumber: rowEntry.rowNumber,
            });
          }
        }
      }

      // Paint black fill for vacations
      if (syncVacations) {
        for (const rowEntry of rowEntries) {
          if (!rowEntry.person) continue;
          const vacDates = vacationDatesByPersonId.get(rowEntry.person.id);
          if (!vacDates || vacDates.size === 0) continue;
          const vacList = getPersonVacationPeriods(rowEntry.person);

          for (const vacDate of vacDates) {
            const colIndex = layout.dateToColIndex.get(vacDate);
            if (colIndex === undefined) continue;
            if (
              dutiesByDate.get(vacDate)?.has(rowEntry.person.id) ||
              importedDutyDatesByPersonId.get(rowEntry.person.id)?.has(vacDate)
            ) {
              continue;
            }
            const matchingPeriod = vacList.find(
              (v) => vacDate >= v.startDate && vacDate <= v.endDate
            );
            structuralRequests.push({
              updateCells: {
                range: {
                  sheetId: tab.sheetId,
                  startRowIndex: rowEntry.rowNumber - 1,
                  endRowIndex: rowEntry.rowNumber,
                  startColumnIndex: colIndex,
                  endColumnIndex: colIndex + 1,
                },
                rows: [
                  {
                    values: [
                      {
                        userEnteredFormat: {
                          backgroundColor: { red: 0, green: 0, blue: 0 },
                        },
                        ...(matchingPeriod
                          ? {
                              note: `Férias (${formatIsoDateBrShort(matchingPeriod.startDate)} a ${formatIsoDateBrShort(matchingPeriod.endDate)})`,
                            }
                          : {}),
                      },
                    ],
                  },
                ],
                fields: 'userEnteredFormat.backgroundColor,note',
              },
            });
            vacationCellsPainted += 1;
          }
        }
      }
    }

    if (formulaLookupQueue.length > 0) {
      const uniqueCols = Array.from(
        new Map(
          formulaLookupQueue.map((item) => [
            `${item.tab.title}!${item.colLetter}`,
            { tab: item.tab, colLetter: item.colLetter },
          ])
        ).values()
      );

      const formulaRanges = uniqueCols
        .map(
          (u) =>
            `ranges=${encodeURIComponent(`${quoteSheetTitle(u.tab.title)}!${u.colLetter}4:${u.colLetter}35`)}`
        )
        .join('&');

      const formulaRead = await sheetsFetch<{
        valueRanges?: { values?: unknown[][] }[];
      }>(
        `/${BACKUP_SCHEDULE_SPREADSHEET_ID}/values:batchGet?${formulaRanges}&valueRenderOption=FORMULA`,
        accessToken
      );

      const templateByTabCol = new Map<string, { formula: string; rowNum: number }>();
      uniqueCols.forEach((u, idx) => {
        const colValues = formulaRead.valueRanges?.[idx]?.values ?? [];
        for (let r = 0; r < colValues.length; r++) {
          const val = String(colValues[r]?.[0] ?? '').trim();
          if (val.startsWith('=IF(') || val.startsWith('=')) {
            templateByTabCol.set(`${u.tab.title}!${u.colLetter}`, {
              formula: val,
              rowNum: r + 4,
            });
            break;
          }
        }
      });

      for (const item of formulaLookupQueue) {
        const tpl = templateByTabCol.get(`${item.tab.title}!${item.colLetter}`);
        const restoredVal = tpl
          ? adaptFolgaFormulaToRow(tpl.formula, tpl.rowNum, item.rowNumber)
          : '';
        valueUpdates.push({
          range: `${quoteSheetTitle(item.tab.title)}!${item.colLetter}${item.rowNumber}`,
          values: [[restoredVal]],
        });
        structuralRequests.push({
          updateCells: {
            range: {
              sheetId: item.tab.sheetId,
              startRowIndex: item.rowNumber - 1,
              endRowIndex: item.rowNumber,
              startColumnIndex: item.colIndex,
              endColumnIndex: item.colIndex + 1,
            },
            rows: [{ values: [{ note: '' }] }],
            fields: 'note',
          },
        });
        restoredFolgaCells += 1;
      }
    }
  }

  // Ensure `Escalas SIEB` mirror tab exists
  let mirrorSheet = sheets.find((s) => s.title === BACKUP_MIRROR_SHEET_TITLE);
  if (!mirrorSheet) {
    const addRes = await sheetsFetch<{
      replies?: { addSheet?: { properties?: { sheetId?: number; title?: string } } }[];
    }>(`/${BACKUP_SCHEDULE_SPREADSHEET_ID}:batchUpdate`, accessToken, {
      method: 'POST',
      body: JSON.stringify({
        requests: [
          {
            addSheet: {
              properties: {
                title: BACKUP_MIRROR_SHEET_TITLE,
                gridProperties: { frozenRowCount: 1 },
              },
            },
          },
        ],
      }),
    });
    const createdProps = addRes.replies?.[0]?.addSheet?.properties;
    mirrorSheet = {
      sheetId: Number(createdProps?.sheetId ?? 0),
      title: String(createdProps?.title ?? BACKUP_MIRROR_SHEET_TITLE),
    };
  }

  await sheetsFetch(
    `/${BACKUP_SCHEDULE_SPREADSHEET_ID}/values/${encodeURIComponent(
      `${quoteSheetTitle(BACKUP_MIRROR_SHEET_TITLE)}!A1:H5000`
    )}:clear`,
    accessToken,
    { method: 'POST', body: JSON.stringify({}) }
  );

  valueUpdates.push({
    range: `${quoteSheetTitle(BACKUP_MIRROR_SHEET_TITLE)}!A1:H${mirrorRows.length}`,
    values: mirrorRows,
  });

  if (valueUpdates.length > 0) {
    await sheetsFetch(`/${BACKUP_SCHEDULE_SPREADSHEET_ID}/values:batchUpdate`, accessToken, {
      method: 'POST',
      body: JSON.stringify({
        valueInputOption: 'USER_ENTERED',
        data: valueUpdates,
      }),
    });
  }

  if (structuralRequests.length > 0) {
    await sheetsFetch(`/${BACKUP_SCHEDULE_SPREADSHEET_ID}:batchUpdate`, accessToken, {
      method: 'POST',
      body: JSON.stringify({ requests: structuralRequests }),
    });
  }

  let totalTargetDuties = 0;
  for (const date of datesToSync) {
    const map = dutiesByDate.get(date);
    if (!map) continue;
    const seen = new Set<string>();
    for (const list of map.values()) {
      for (const d of list) seen.add(`${d.scheduleName}|${d.columnLabel}|${d.scheduledLabel}`);
    }
    totalTargetDuties += seen.size;
  }

  let postWriteRevisionKey = buildRevisionKey(fileMeta);
  try {
    const refreshedMeta = await fetchDriveFileMeta(BACKUP_SCHEDULE_SPREADSHEET_ID, accessToken);
    postWriteRevisionKey = buildRevisionKey(refreshedMeta);
  } catch {
    // Ignore metadata refresh failure; write already succeeded
  }

  return {
    updatedFolgaCells,
    restoredFolgaCells,
    vacationCellsPainted,
    backupRowsWritten: Math.max(0, mirrorRows.length - 1),
    unmatchedCount: Math.max(0, totalTargetDuties - matchedDutyKeys.size),
    fileFormat: 'google_sheet',
    fileName: fileMeta.name,
    revisionKey: postWriteRevisionKey,
  };
}

// --- IMPORT NOV & DEC 2026 GENERIC SV + FOLGAS + BLACK-SHADED FÉRIAS FROM LINKED SPREADSHEET ---

export interface ImportedDutyAssignment {
  tabTitle: string;
  date: string; // YYYY-MM-DD (strictly 2026-11-01..2026-12-31)
  person: PersonnelProfile;
  rawMarker: string;
  note: string;
}

export interface ImportedVacationEntry {
  person: PersonnelProfile;
  tabTitle: string;
  periods: BlockedPeriod[];
}

export interface ImportedFolgaBaseline {
  person: PersonnelProfile;
  tabTitle: string;
  referenceDate: string; // First non-SV numeric date in Nov/Dec 2026
  folgaDaysOnRefDate: number;
  computedFolgaSeedDate: string; // YYYY-MM-DD implied last duty date
}

export interface SpreadsheetTabImportSummary {
  tabTitle: string;
  datesFoundCount: number;
  matchedSoldiersCount: number;
  dutiesCount: number;
  vacationSoldiersCount: number;
  folgasCount: number;
}

export interface SpreadsheetSkippedTabInfo {
  tabTitle: string;
  reason: string;
}

export interface SpreadsheetNovDecImportPreview {
  fileName: string;
  fileFormat: 'xlsx' | 'google_sheet';
  totalTabsScanned: number;
  tabs: SpreadsheetTabImportSummary[];
  skippedTabs: SpreadsheetSkippedTabInfo[];
  duties: ImportedDutyAssignment[];
  vacations: ImportedVacationEntry[];
  folgaBaselines: ImportedFolgaBaseline[];
  unmatchedNames: { tabTitle: string; rawName: string }[];
  scannedDatesByPersonId?: Record<string, string[]>;
}

export interface MirrorScheduleCellUpdate {
  scheduleId: string;
  scheduleName: string;
  date: string;
  colId: string;
  colLabel: string;
  newValue: string;
  isRedScale?: boolean;
  holidayLabel?: string;
  notes?: string;
}

export interface LinkedSpreadsheetPullResult {
  revisionKey: string;
  modifiedTime: string;
  fileName: string;
  fileFormat: 'xlsx' | 'google_sheet';
  analysis: SpreadsheetNovDecImportPreview;
  mirrorUpdates: MirrorScheduleCellUpdate[];
}

function isDutyMarkerText(rawText: string): boolean {
  const clean = normalizeMilitaryText(rawText);
  if (!clean) return false;
  if (clean.includes('OBJECT OBJECT')) return false;
  if (/^\d+([.,]\d+)?$/.test(clean)) return false; // pure folga number
  if (
    clean === '-' ||
    clean === '—' ||
    clean === '/' ||
    clean === '.' ||
    clean === 'N/A' ||
    clean === 'NA' ||
    clean === 'N/D' ||
    clean === 'ND' ||
    clean === 'S/R' ||
    clean === 'SR' ||
    clean === 'SIM' ||
    clean === 'NAO' ||
    clean === 'FOLGA'
  ) {
    return false;
  }
  // Exclude common non-duty absence / status markers (Férias, Dispensa, Missão, Curso, Baixa, etc.)
  if (
    /^(F|M|D|B|A|L|FER|FERIAS|DISP|DISPENSA|BAIXA|LIC|LICENCA|LUTO|NUP|NUPCIAS|N\/?C|NAO\s+CONCORRE|AFAST|LTS|LTSP|LM|LP|LE|MIS|MISSAO|CURSO|ESTAGIO|ATEST|ATESTADO|TRANS|TRANSITO|INST|INSTALACAO)\b/.test(
      clean
    )
  ) {
    return false;
  }
  // X, SV, S/V, S.V., S, P, V, *, or 2+ letter duty markers (ADJ, OD, CG, MOT, etc.)
  return (
    clean === 'X' ||
    clean === 'SV' ||
    clean === 'S/V' ||
    clean === 'S.V' ||
    clean === 'S.V.' ||
    clean === 'S' ||
    clean === 'P' ||
    clean === 'V' ||
    clean === '*' ||
    /[A-Z]{2,}/.test(clean)
  );
}

function isVacationText(rawText: string): boolean {
  const clean = normalizeMilitaryText(rawText);
  return clean === 'FER' || clean === 'F' || clean.includes('FERIAS');
}

function parseCellFolgaNumber(cell: ParsedCell): number {
  if (typeof cell.value === 'number' && Number.isFinite(cell.value)) {
    return Math.round(cell.value);
  }
  const s = String(cell.value ?? '').trim() || cell.formattedText.trim();
  if (/^\d{1,3}$/.test(s)) return Number(s);
  return NaN;
}

function isHeaderOrFooterRowText(normText: string): boolean {
  if (!normText || normText.length < 2) return true;
  if (/^\d+([.,]\d+)?$/.test(normText)) return true;
  return (
    normText === 'NOME' ||
    normText === 'NOME COMPLETO' ||
    normText === 'NOME DE GUERRA' ||
    normText === 'GUERRA' ||
    normText === 'MILITAR' ||
    normText === 'MILITARES' ||
    normText === 'POSTO/GRAD' ||
    normText === 'POSTO GRAD' ||
    normText === 'P/G' ||
    normText === 'PG' ||
    normText === 'GRADUACAO' ||
    normText === 'EFETIVO' ||
    normText.startsWith('TOTAL') ||
    normText.startsWith('SUBTOTAL') ||
    normText.startsWith('LEGENDA') ||
    normText.startsWith('OBSERVA') ||
    normText.startsWith('ESCALA DE') ||
    normText.startsWith('PLANILHA DE') ||
    normText.startsWith('PREVISAO')
  );
}

interface ParsedTabGrid {
  title: string;
  rows: ParsedCell[][];
}

function analyzeParsedTabs(
  fileName: string,
  fileFormat: 'xlsx' | 'google_sheet',
  parsedTabs: ParsedTabGrid[],
  personnel: PersonnelProfile[],
  options?: { windowStart?: string; windowEnd?: string }
): SpreadsheetNovDecImportPreview {
  const windowStart = options?.windowStart ?? IMPORT_WINDOW_START;
  const windowEnd = options?.windowEnd;

  const tabsSummary: SpreadsheetTabImportSummary[] = [];
  const skippedTabs: SpreadsheetSkippedTabInfo[] = [];
  const duties: ImportedDutyAssignment[] = [];
  const seenDutyPersonDates = new Set<string>();
  const dutyCountByPersonTab = new Map<string, number>();
  const scannedDatesByPerson = new Map<string, Set<string>>();
  const vacationsByPerson = new Map<
    string,
    { person: PersonnelProfile; tabTitle: string; dates: string[] }
  >();
  const folgaBaselineByPerson = new Map<
    string,
    ImportedFolgaBaseline & { hasWindowDuties: boolean }
  >();
  const unmatchedMap = new Map<string, { tabTitle: string; rawName: string }>();

  for (const tab of parsedTabs) {
    if (!isFolgaCandidateTab(tab.title)) {
      skippedTabs.push({ tabTitle: tab.title, reason: 'Aba auxiliar/sistema ignorada.' });
      continue;
    }

    const sections = detectGridSections(tab.rows, tab.title, personnel, {
      start: windowStart,
      end: windowEnd,
    });
    if (sections.length === 0) {
      skippedTabs.push({
        tabTitle: tab.title,
        reason: 'Nenhuma linha de datas reconhecida nesta aba.',
      });
      continue;
    }

    const allDatesOnTab = sections.flatMap((s) => s.dateCols.map((d) => d.date)).sort();
    const sectionsInWindow = sections
      .map((sec) => {
        const windowCols = sec.dateCols
          .filter((d) => d.date >= windowStart && (!windowEnd || d.date <= windowEnd))
          .sort((a, b) => a.date.localeCompare(b.date) || a.colIndex - b.colIndex);
        const preWindowCols = sec.dateCols
          .filter((d) => d.date < windowStart)
          .sort((a, b) => b.date.localeCompare(a.date));
        return { sec, windowCols, preWindowCols };
      })
      .filter((x) => x.windowCols.length > 0);

    if (sectionsInWindow.length === 0) {
      const minD = allDatesOnTab[0];
      const maxD = allDatesOnTab[allDatesOnTab.length - 1];
      skippedTabs.push({
        tabTitle: tab.title,
        reason: minD
          ? `Datas encontradas (${formatIsoDateBrShort(minD)} a ${formatIsoDateBrShort(maxD)}) estão fora do período selecionado.`
          : 'Nenhuma data do período encontrada.',
      });
      continue;
    }

    const tabUniqueDates = new Set<string>();
    const tabMatchedPersonIds = new Set<string>();
    const tabVacPersonIds = new Set<string>();
    const tabFolgaPersonIds = new Set<string>();
    let tabDutiesCount = 0;

    for (const { sec, windowCols, preWindowCols } of sectionsInWindow) {
      for (const wc of windowCols) tabUniqueDates.add(wc.date);

      let lastSeenRank = '';

      for (let r = sec.dataStartRowIndex; r <= sec.dataEndRowIndex; r += 1) {
        const rowCells = tab.rows[r] ?? [];
        const namePart = String(
          rowCells[sec.nameColIndex]?.value ?? rowCells[sec.nameColIndex]?.formattedText ?? ''
        ).trim();
        const secondaryPart =
          sec.secondaryNameColIndex !== null
            ? String(
                rowCells[sec.secondaryNameColIndex]?.value ??
                  rowCells[sec.secondaryNameColIndex]?.formattedText ??
                  ''
              ).trim()
            : '';
        const rawRankPart =
          sec.rankColIndex !== null
            ? String(
                rowCells[sec.rankColIndex]?.value ?? rowCells[sec.rankColIndex]?.formattedText ?? ''
              ).trim()
            : '';

        if (rawRankPart && isPureRankCell(rawRankPart)) {
          lastSeenRank = rawRankPart;
        }

        const primaryName = namePart || secondaryPart;
        if (!primaryName || primaryName.length < 2) continue;

        if (isPureRankCell(primaryName)) {
          lastSeenRank = primaryName;
          continue;
        }

        const normPrimary = normalizeMilitaryText(primaryName);
        if (isHeaderOrFooterRowText(normPrimary)) {
          continue;
        }

        const effectiveRankPart = rawRankPart || lastSeenRank;
        const rawName = [effectiveRankPart, primaryName].filter(Boolean).join(' ').trim();
        const ident = matchSoldierLabelToPersonnel(
          rawName,
          personnel,
          tab.title,
          secondaryPart !== primaryName ? secondaryPart : ''
        );

        if (!ident.person) {
          unmatchedMap.set(`${tab.title}|${normPrimary}`, { tabTitle: tab.title, rawName });
          continue;
        }

        const person = ident.person;
        tabMatchedPersonIds.add(person.id);

        let personScannedSet = scannedDatesByPerson.get(person.id);
        if (!personScannedSet) {
          personScannedSet = new Set<string>();
          scannedDatesByPerson.set(person.id, personScannedSet);
        }

        const personVacDates: string[] = [];
        let seenDutyInWindow = false;
        let personDutiesThisRow = 0;
        let baselineCandidate: ImportedFolgaBaseline | null = null;
        let prevWasDuty = false;

        for (let idx = 0; idx < windowCols.length; idx += 1) {
          const { date, colIndex } = windowCols[idx];
          personScannedSet.add(date);
          const cell = rowCells[colIndex] ?? {
            value: '',
            formattedText: '',
            formula: '',
            note: '',
            isBlack: false,
          };
          const textVal = String(cell.value ?? '').trim() || cell.formattedText.trim();

          // 1. Black cell OR explicit FÉRIAS text -> Vacation day
          if (cell.isBlack || isVacationText(textVal)) {
            personVacDates.push(date);
            prevWasDuty = false;
            continue;
          }

          // 2. Duty marker (X, SV, S/V, P, V, *, etc.) OR zero-indexed SV ("0" followed by "1" on next calendar day)
          const folgaNum = parseCellFolgaNumber(cell);
          let isZeroIndexedDuty = false;
          if (folgaNum === 0 && !prevWasDuty) {
            const nextDateIso = addDaysIso(date, 1);
            const nextCol = windowCols.find(
              (nc, ncIdx) => ncIdx > idx && nc.date === nextDateIso
            );
            if (nextCol) {
              const nextCell = rowCells[nextCol.colIndex];
              if (nextCell && parseCellFolgaNumber(nextCell) === 1) {
                isZeroIndexedDuty = true;
              }
            }
          }

          if (isDutyMarkerText(textVal) || isZeroIndexedDuty) {
            seenDutyInWindow = true;
            prevWasDuty = true;
            personDutiesThisRow += 1;
            const uniqueKey = `${person.id}|${date}`;
            if (!seenDutyPersonDates.has(uniqueKey)) {
              seenDutyPersonDates.add(uniqueKey);
              duties.push({
                tabTitle: tab.title,
                date,
                person,
                rawMarker: isZeroIndexedDuty ? '0' : textVal,
                note: cell.note,
              });
              tabDutiesCount += 1;
            }
            continue;
          }

          prevWasDuty = false;

          // 3. First positive numeric folga BEFORE first duty in window -> Baseline folga seed date
          if (!seenDutyInWindow && !baselineCandidate) {
            if (Number.isInteger(folgaNum) && folgaNum >= 1 && folgaNum <= 500) {
              baselineCandidate = {
                person,
                tabTitle: tab.title,
                referenceDate: date,
                folgaDaysOnRefDate: folgaNum,
                computedFolgaSeedDate: addDaysIso(date, -folgaNum),
              };
            }
          }
        }

        // Fallback baseline from last pre-window column (e.g. 2026-10-31) if window had no number before first SV
        if (!baselineCandidate && preWindowCols.length > 0) {
          for (const preCol of preWindowCols.slice(0, 7)) {
            const preCell = rowCells[preCol.colIndex];
            if (!preCell || preCell.isBlack) continue;
            const preNum = parseCellFolgaNumber(preCell);
            if (Number.isInteger(preNum) && preNum >= 0 && preNum <= 500) {
              baselineCandidate = {
                person,
                tabTitle: tab.title,
                referenceDate: preCol.date,
                folgaDaysOnRefDate: preNum,
                computedFolgaSeedDate: addDaysIso(preCol.date, -preNum),
              };
              break;
            }
          }
        }

        if (personDutiesThisRow > 0) {
          const prevCnt = dutyCountByPersonTab.get(`${person.id}|${tab.title}`) ?? 0;
          dutyCountByPersonTab.set(`${person.id}|${tab.title}`, prevCnt + personDutiesThisRow);
        }

        if (baselineCandidate) {
          const existingBase = folgaBaselineByPerson.get(person.id);
          const curHasDuties = personDutiesThisRow > 0;
          const shouldReplace =
            !existingBase ||
            (curHasDuties && !existingBase.hasWindowDuties) ||
            (curHasDuties === existingBase.hasWindowDuties &&
              baselineCandidate.computedFolgaSeedDate > existingBase.computedFolgaSeedDate);
          if (shouldReplace) {
            folgaBaselineByPerson.set(person.id, {
              ...baselineCandidate,
              hasWindowDuties: curHasDuties,
            });
            tabFolgaPersonIds.add(person.id);
          }
        }

        if (personVacDates.length > 0) {
          tabVacPersonIds.add(person.id);
          const existing = vacationsByPerson.get(person.id);
          if (existing) {
            existing.dates.push(...personVacDates);
          } else {
            vacationsByPerson.set(person.id, {
              person,
              tabTitle: tab.title,
              dates: personVacDates,
            });
          }
        }
      }
    }

    tabsSummary.push({
      tabTitle: tab.title,
      datesFoundCount: tabUniqueDates.size,
      matchedSoldiersCount: tabMatchedPersonIds.size,
      dutiesCount: tabDutiesCount,
      vacationSoldiersCount: tabVacPersonIds.size,
      folgasCount: tabFolgaPersonIds.size,
    });
  }

  const vacations: ImportedVacationEntry[] = [];
  for (const item of vacationsByPerson.values()) {
    const intervals = groupContiguousDates(item.dates);
    if (intervals.length === 0) continue;
    vacations.push({
      person: item.person,
      tabTitle: item.tabTitle,
      periods: intervals.map((iv, idx) => ({
        id: `fer_${iv.startDate}_${iv.endDate}_${idx}`,
        startDate: iv.startDate,
        endDate: iv.endDate,
        scope: 'all',
        reason: 'Férias',
        type: 'vacation',
      })),
    });
  }

  const scannedDatesByPersonId: Record<string, string[]> = {};
  for (const [pid, set] of scannedDatesByPerson.entries()) {
    scannedDatesByPersonId[pid] = Array.from(set).sort();
  }

  return {
    fileName,
    fileFormat,
    totalTabsScanned: parsedTabs.length,
    tabs: tabsSummary,
    skippedTabs,
    duties,
    vacations,
    folgaBaselines: Array.from(folgaBaselineByPerson.values()).map(
      ({ hasWindowDuties: _ignored, ...rest }) => rest
    ),
    unmatchedNames: Array.from(unmatchedMap.values()),
    scannedDatesByPersonId,
  };
}

async function parseExcelBufferToTabs(buffer: ArrayBuffer): Promise<ParsedTabGrid[]> {
  const ExcelJSLib = await loadExcelJS();
  const workbook = new ExcelJSLib.Workbook();
  await workbook.xlsx.load(buffer);

  const parsedTabs: ParsedTabGrid[] = [];
  for (const ws of workbook.worksheets) {
    const maxRow = Math.min(Math.max(ws.actualRowCount || 0, ws.rowCount || 0), 1000);
    const maxCol = Math.min(Math.max(ws.actualColumnCount || 0, ws.columnCount || 0), 4000);

    const rows: ParsedCell[][] = [];
    for (let r = 1; r <= maxRow; r += 1) {
      const row = ws.getRow(r);
      const rowArr: ParsedCell[] = [];
      for (let c = 1; c <= maxCol; c += 1) {
        const cell = row.getCell(c);
        const rawVal = extractExcelCellRawValue(cell.value);
        rowArr.push({
          value: rawVal,
          formattedText: extractExcelCellFormattedText(cell, rawVal),
          formula: extractExcelCellFormula(cell.value),
          note: extractExcelCellNote(cell),
          isBlack: isExcelCellBlackFill(cell),
        });
      }
      rows.push(rowArr);
    }
    parsedTabs.push({ title: ws.name, rows });
  }
  return parsedTabs;
}

async function fetchGoogleSheetAsParsedTabs(accessToken: string): Promise<ParsedTabGrid[]> {
  const fields = encodeURIComponent(
    'sheets(properties(title),data(rowData(values(effectiveValue,userEnteredValue,formattedValue,note,effectiveFormat(backgroundColor,backgroundColorStyle),userEnteredFormat(backgroundColor,backgroundColorStyle)))))'
  );
  const fullSheet = await sheetsFetch<{
    sheets?: {
      properties?: { title?: string };
      data?: {
        rowData?: {
          values?: {
            effectiveValue?: {
              numberValue?: number;
              stringValue?: string;
              boolValue?: boolean;
            };
            userEnteredValue?: {
              formulaValue?: string;
            };
            formattedValue?: string;
            note?: string;
            effectiveFormat?: {
              backgroundColor?: { red?: number; green?: number; blue?: number };
              backgroundColorStyle?: {
                rgbColor?: { red?: number; green?: number; blue?: number };
                themeColor?: string;
              };
            };
            userEnteredFormat?: {
              backgroundColor?: { red?: number; green?: number; blue?: number };
              backgroundColorStyle?: {
                rgbColor?: { red?: number; green?: number; blue?: number };
                themeColor?: string;
              };
            };
          }[];
        }[];
      }[];
    }[];
  }>(`/${BACKUP_SCHEDULE_SPREADSHEET_ID}?includeGridData=true&fields=${fields}`, accessToken);

  const parsedTabs: ParsedTabGrid[] = [];
  for (const sheet of fullSheet.sheets ?? []) {
    const title = String(sheet.properties?.title ?? '');
    const rowData = sheet.data?.[0]?.rowData ?? [];
    const rows: ParsedCell[][] = rowData.slice(0, 1000).map((rd) =>
      (rd.values ?? []).slice(0, 4000).map((cell) => {
        const eff = cell.effectiveValue;
        const val =
          eff?.numberValue !== undefined
            ? eff.numberValue
            : eff?.stringValue !== undefined
            ? eff.stringValue
            : cell.formattedValue ?? '';
        return {
          value: val,
          formattedText: String(cell.formattedValue ?? '').trim(),
          formula: String(cell.userEnteredValue?.formulaValue ?? ''),
          note: String(cell.note ?? '').trim(),
          isBlack: isSheetsApiCellBlackFill(cell),
        };
      })
    );
    parsedTabs.push({ title, rows });
  }
  return parsedTabs;
}

/**
 * Parses optional schedule cell edits from the `Escalas SIEB` mirror tab (if present and edited directly).
 * Only proposes non-empty additions or value updates for matching schedules & columns (never deletes missing rows).
 */
function parseMirrorSheetScheduleUpdates(
  parsedTabs: ParsedTabGrid[],
  schedules: ScheduleModel[],
  entriesBySchedule: Record<string, ScheduleEntry[]>
): MirrorScheduleCellUpdate[] {
  const mirrorTab = parsedTabs.find(
    (t) => normalizeMilitaryText(t.title) === normalizeMilitaryText(BACKUP_MIRROR_SHEET_TITLE)
  );
  if (!mirrorTab || mirrorTab.rows.length < 2) return [];

  const scheduleByName = new Map<string, ScheduleModel>();
  for (const s of schedules) {
    scheduleByName.set(normalizeMilitaryText(s.name), s);
    if (s.shortCode) {
      scheduleByName.set(normalizeMilitaryText(s.shortCode), s);
    }
  }

  const updates: MirrorScheduleCellUpdate[] = [];
  const seenKeys = new Set<string>();

  for (let r = 1; r < mirrorTab.rows.length; r += 1) {
    const row = mirrorTab.rows[r] ?? [];
    const col0 = String(row[0]?.value ?? row[0]?.formattedText ?? '').trim();
    if (!col0) continue;
    // Stop at FÉRIAS section at bottom of mirror tab
    if (normalizeMilitaryText(col0) === 'FERIAS') break;

    const isoDate =
      serialToIsoDate(row[0]?.value, undefined, row[0]?.formattedText ?? col0) ??
      parseDateStringToIso(col0);
    if (!isoDate) continue;

    const schedNameRaw = String(row[2]?.value ?? row[2]?.formattedText ?? '').trim();
    const tipoRaw = String(row[3]?.value ?? row[3]?.formattedText ?? '').trim();
    const funcRaw = String(row[4]?.value ?? row[4]?.formattedText ?? '').trim();
    const scheduledRaw = String(row[5]?.value ?? row[5]?.formattedText ?? '').trim();
    const swapRaw = String(row[6]?.value ?? row[6]?.formattedText ?? '').trim();
    const notesRaw = String(row[7]?.value ?? row[7]?.formattedText ?? '').trim();

    if (!schedNameRaw || !funcRaw || !scheduledRaw) continue;

    const schedule = scheduleByName.get(normalizeMilitaryText(schedNameRaw));
    if (!schedule) continue;

    const normFunc = normalizeMilitaryText(funcRaw);
    const col = schedule.columns.find((c) => normalizeMilitaryText(c.label) === normFunc);
    if (!col) continue;

    const desiredValue = swapRaw ? `${scheduledRaw} (TROCA: ${swapRaw})` : scheduledRaw;
    const existingEntries = entriesBySchedule[schedule.id] ?? [];
    const existingEntry = existingEntries.find((e) => e.date === isoDate);
    const currentValue = (existingEntry?.assignments[col.id] ?? '').trim();

    if (normalizeMilitaryText(currentValue) === normalizeMilitaryText(desiredValue)) {
      continue;
    }

    const dedupKey = `${schedule.id}|${isoDate}|${col.id}`;
    if (seenKeys.has(dedupKey)) continue;
    seenKeys.add(dedupKey);

    const normTipo = normalizeMilitaryText(tipoRaw);
    const isRedScale = normTipo.startsWith('VERMELHA')
      ? true
      : normTipo.startsWith('PRETA')
      ? false
      : undefined;
    const holidayMatch = tipoRaw.match(/\(([^)]+)\)/);
    const holidayLabel = holidayMatch ? holidayMatch[1].trim() : undefined;

    updates.push({
      scheduleId: schedule.id,
      scheduleName: schedule.name,
      date: isoDate,
      colId: col.id,
      colLabel: col.label,
      newValue: desiredValue,
      isRedScale,
      holidayLabel,
      notes: notesRaw || undefined,
    });
  }

  return updates;
}

/** Parses a local or Drive-downloaded `.xlsx` ArrayBuffer for Nov & Dec 2026 generic SV, folgas, and black-cell vacations */
export async function parseNovDec2026FromExcelBuffer(
  buffer: ArrayBuffer,
  fileName: string,
  personnel: PersonnelProfile[]
): Promise<SpreadsheetNovDecImportPreview> {
  const parsedTabs = await parseExcelBufferToTabs(buffer);
  return analyzeParsedTabs(fileName, 'xlsx', parsedTabs, personnel, {
    windowStart: IMPORT_WINDOW_START,
    windowEnd: IMPORT_WINDOW_END,
  });
}

/**
 * Fetches the linked workbook (`1jBjur4nCx9KN-SzaXZiL3c6CRZ00po_7`) directly from Google Drive / Sheets
 * and extracts strictly November & December 2026 generic SV dates, baseline folgas, and black-shaded Férias
 * for ALL rank & Adjunto tabs in the workbook (leaving specific service tables untouched).
 */
export async function importNovDec2026FromLinkedSpreadsheet(
  accessToken: string,
  personnel: PersonnelProfile[]
): Promise<SpreadsheetNovDecImportPreview> {
  const fileMeta = await fetchDriveFileMeta(BACKUP_SCHEDULE_SPREADSHEET_ID, accessToken);

  if (fileMeta.mimeType !== GOOGLE_SHEET_MIME) {
    const buffer = await downloadDriveExcelBuffer(BACKUP_SCHEDULE_SPREADSHEET_ID, accessToken);
    return await parseNovDec2026FromExcelBuffer(buffer, fileMeta.name, personnel);
  }

  const parsedTabs = await fetchGoogleSheetAsParsedTabs(accessToken);
  return analyzeParsedTabs(fileMeta.name, 'google_sheet', parsedTabs, personnel, {
    windowStart: IMPORT_WINDOW_START,
    windowEnd: IMPORT_WINDOW_END,
  });
}

/**
 * Pulls live updates from the linked Google Drive / Sheets workbook (`1jBjur4nCx9KN-SzaXZiL3c6CRZ00po_7`)
 * across ALL dates from Nov 2026 onward (including 2027+), extracting generic SV duties, baseline folgas,
 * black-shaded Férias across all rank & Adjunto tabs, and optional edits from `Escalas SIEB`.
 */
export async function pullUpdatesFromLinkedSpreadsheet(
  accessToken: string,
  personnel: PersonnelProfile[],
  schedules: ScheduleModel[],
  entriesBySchedule: Record<string, ScheduleEntry[]>,
  options?: { windowStart?: string; includeMirrorSchedules?: boolean }
): Promise<LinkedSpreadsheetPullResult> {
  const fileMeta = await fetchDriveFileMeta(BACKUP_SCHEDULE_SPREADSHEET_ID, accessToken);
  const fileFormat: 'xlsx' | 'google_sheet' =
    fileMeta.mimeType === GOOGLE_SHEET_MIME ? 'google_sheet' : 'xlsx';

  const parsedTabs =
    fileFormat === 'xlsx'
      ? await parseExcelBufferToTabs(
          await downloadDriveExcelBuffer(BACKUP_SCHEDULE_SPREADSHEET_ID, accessToken)
        )
      : await fetchGoogleSheetAsParsedTabs(accessToken);

  const analysis = analyzeParsedTabs(fileMeta.name, fileFormat, parsedTabs, personnel, {
    windowStart: options?.windowStart ?? IMPORT_WINDOW_START,
    windowEnd: undefined,
  });

  const mirrorUpdates = options?.includeMirrorSchedules
    ? parseMirrorSheetScheduleUpdates(parsedTabs, schedules, entriesBySchedule)
    : [];

  return {
    revisionKey: buildRevisionKey(fileMeta),
    modifiedTime: fileMeta.modifiedTime ?? '',
    fileName: fileMeta.name,
    fileFormat,
    analysis,
    mirrorUpdates,
  };
}
