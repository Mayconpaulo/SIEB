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
    `${DRIVE_API_BASE}/${fileId}?fields=id,name,mimeType&supportsAllDrives=true`,
    {
      headers: { Authorization: `Bearer ${accessToken}` },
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

async function downloadDriveExcelBuffer(fileId: string, accessToken: string): Promise<ArrayBuffer> {
  const res = await fetch(`${DRIVE_API_BASE}/${fileId}?alt=media&supportsAllDrives=true`, {
    headers: { Authorization: `Bearer ${accessToken}` },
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
): Promise<void> {
  const res = await fetch(
    `${DRIVE_UPLOAD_BASE}/${fileId}?uploadType=media&supportsAllDrives=true`,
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

/** Converts an Excel/Sheets date value (Date, serial number, DD/MM/YYYY, YYYY-MM-DD) to YYYY-MM-DD */
function serialToIsoDate(val: unknown, fallbackYear?: number): string | null {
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
    return new Date(ms).toISOString().slice(0, 10);
  }
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
    const br = trimmed.match(/^(\d{1,2})[/\-.](\d{1,2})[/\-.](\d{2,4})$/);
    if (br) {
      const ddNum = Number(br[1]);
      const mmNum = Number(br[2]);
      if (ddNum >= 1 && ddNum <= 31 && mmNum >= 1 && mmNum <= 12) {
        const dd = String(ddNum).padStart(2, '0');
        const mm = String(mmNum).padStart(2, '0');
        const yr = br[3].length === 2 ? `20${br[3]}` : br[3];
        return `${yr}-${mm}-${dd}`;
      }
    }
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
  }
  return null;
}

/** Resolves a month/year hint from merged header cells like "NOVEMBRO 2026", "NOV/26", "DEZ 2026" */
function parseMonthYearBanner(text: string): { year: number; month: number } | null {
  const norm = normalizeMilitaryText(text);
  if (!norm) return null;
  const yearMatch = norm.match(/\b(202[4-9]|203\d)\b/) ?? norm.match(/[/\-.\s](2[4-9])\b/);
  const year = yearMatch
    ? yearMatch[1].length === 2
      ? Number(`20${yearMatch[1]}`)
      : Number(yearMatch[1])
    : 2026;
  const months: [RegExp, number][] = [
    [/\bJAN(EIRO)?\b/, 1],
    [/\bFEV(EREIRO)?\b/, 2],
    [/\bMAR(CO)?\b/, 3],
    [/\bABR(IL)?\b/, 4],
    [/\bMAI(O)?\b/, 5],
    [/\bJUN(HO)?\b/, 6],
    [/\bJUL(HO)?\b/, 7],
    [/\bAGO(STO)?\b/, 8],
    [/\bSET(EMBRO)?\b/, 9],
    [/\bOUT(UBRO)?\b/, 10],
    [/\bNOV(EMBRO)?\b/, 11],
    [/\bDEZ(EMBRO)?\b/, 12],
  ];
  for (const [rx, month] of months) {
    if (rx.test(norm)) return { year, month };
  }
  return null;
}

/** Extracts plain display text/number from an ExcelJS cell value */
function extractExcelCellRawValue(val: ExcelJS.CellValue): unknown {
  if (val === null || val === undefined) return '';
  if (val instanceof Date) return val;
  if (typeof val === 'object') {
    if ('result' in val && val.result !== undefined) {
      return val.result;
    }
    if ('richText' in val && Array.isArray(val.richText)) {
      return val.richText.map((r) => r.text).join('');
    }
    if ('text' in val && typeof val.text === 'string') {
      return val.text;
    }
    if ('error' in val) return '';
  }
  return val;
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

/** Detects whether an ExcelJS cell has a solid/dark black background fill (= Férias) */
function isExcelCellBlackFill(cell: ExcelJS.Cell): boolean {
  const fill = cell.fill;
  if (!fill || fill.type !== 'pattern') return false;
  if (!fill.pattern || fill.pattern === 'none') return false;

  const color = fill.fgColor;
  if (!color) return false;

  const argb = typeof color.argb === 'string' ? color.argb.trim().toUpperCase() : '';
  if (argb.length >= 6) {
    const hex = argb.length === 8 ? argb.slice(2) : argb.slice(0, 6);
    const r = parseInt(hex.slice(0, 2), 16);
    const g = parseInt(hex.slice(2, 4), 16);
    const b = parseInt(hex.slice(4, 6), 16);
    if (!Number.isNaN(r) && !Number.isNaN(g) && !Number.isNaN(b)) {
      return r <= 48 && g <= 48 && b <= 48;
    }
  }

  // Excel Office Theme 1 is Dark 1 (Black)
  if (typeof color.theme === 'number') {
    const tint = typeof (color as { tint?: number }).tint === 'number'
      ? (color as { tint?: number }).tint!
      : 0;
    if (color.theme === 1 && tint <= 0.25) return true;
  }

  // Legacy indexed black palette entries
  const indexed = (color as { indexed?: number }).indexed;
  if (indexed === 0 || indexed === 8) return true;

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
  const style =
    cell.userEnteredFormat?.backgroundColorStyle ?? cell.effectiveFormat?.backgroundColorStyle;
  if (style?.themeColor) {
    if (style.themeColor === 'TEXT') return true;
    // BACKGROUND (white) or accent theme colors are never black vacation fills
    return false;
  }

  const rgb =
    style?.rgbColor ??
    cell.userEnteredFormat?.backgroundColor ??
    cell.effectiveFormat?.backgroundColor;
  if (!rgb) return false;

  // In Google Sheets protobuf JSON, omitted R/G/B fields default to 0.
  // Default white cells have { red: 1, green: 1, blue: 1 }; pure black is {} or { red: 0, green: 0, blue: 0 }.
  const r = rgb.red ?? 0;
  const g = rgb.green ?? 0;
  const b = rgb.blue ?? 0;
  return r <= 0.18 && g <= 0.18 && b <= 0.18;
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
}

interface DutyDetailForSheet {
  scheduleName: string;
  columnLabel: string;
  isSwap: boolean;
  scheduledLabel: string;
  substituteLabel: string | null;
}

function inferRankHintFromTabTitle(tabTitle: string): string {
  const norm = normalizeMilitaryText(tabTitle);
  if (norm === 'MAJ' || norm.includes('MAJOR')) return 'Maj';
  if (norm === 'CAP' || norm.includes('CAPIT')) return 'Cap';
  if (norm === 'TEN' || norm.includes('TENENTE') || norm.includes('OF DIA') || norm.includes('AUX')) {
    return '1º Ten';
  }
  if (norm === 'ADJ' || norm.includes('ADJUNTO')) return '2º Sgt';
  if (norm.includes('3') && norm.includes('SGT')) return '3º Sgt';
  if (norm.includes('2') && norm.includes('SGT')) return '2º Sgt';
  if (norm.includes('1') && norm.includes('SGT')) return '1º Sgt';
  if (norm === 'CB' || norm.includes('CABO')) return 'Cb';
  return '';
}

function matchSoldierLabelToPersonnel(
  rawLabel: string,
  personnel: PersonnelProfile[],
  tabTitle = ''
): { person: PersonnelProfile | null; rankWarKey: string; warKey: string } {
  const trimmed = rawLabel.trim();
  const parsed = parseMilitaryInput(trimmed);
  let matched = parsed ? findMatchingPersonnel(parsed, personnel) : undefined;

  if (!matched && tabTitle) {
    const rankHint = inferRankHintFromTabTitle(tabTitle);
    if (rankHint && parsed && !parsed.rank) {
      matched = findMatchingPersonnel({ ...parsed, rank: rankHint }, personnel);
    }
  }

  // Fallback: warName exact normalized match when tab rank matches or unique match
  if (!matched && parsed) {
    const needle = normalizeMilitaryText(parsed.warName);
    const sameWar = personnel.filter(
      (p) => normalizeMilitaryText(p.warName) === needle && p.active
    );
    if (sameWar.length === 1) {
      matched = sameWar[0];
    }
  }

  const rankNorm = normalizeRankLabel(matched?.rank || parsed?.rank || inferRankHintFromTabTitle(tabTitle));
  const warKey = buildNormalizedKey(matched?.warName || parsed?.warName || trimmed);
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
  if (norm.includes('RESUMO') || norm.includes('CONFIG') || norm.includes('LEGENDA')) return false;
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
  return /^(CEL|TEN CEL|TC|MAJ|CAP|1[º°O]?\s*TEN|2[º°O]?\s*TEN|ASP(?:\s*OF)?|ST|SUBTEN|SUB[\s-]*TEN|1[º°O]?\s*SGT|2[º°O]?\s*SGT|3[º°O]?\s*SGT|SGT|CB|SD(?:\s*EP|\s*EV)?)\.?$/.test(
    clean
  );
}

/**
 * Dynamically detects the date header row & date->colIndex map (0-based), optional rank column,
 * and soldier name column for any worksheet grid (works with both ExcelJS and Google Sheets API grids).
 */
function detectGridLayout(
  gridRows: unknown[][],
  maxHeaderScanRows = 15
): {
  dateRowIndex: number;
  dateToColIndex: Map<string, number>;
  rankColIndex: number | null;
  nameColIndex: number;
  dataStartRowIndex: number;
} {
  let bestDateRow = -1;
  let bestDateMap = new Map<string, number>();

  const scanLimit = Math.min(gridRows.length, maxHeaderScanRows);
  for (let r = 0; r < scanLimit; r += 1) {
    const row = gridRows[r] ?? [];
    const found = new Map<string, number>();
    for (let c = 0; c < row.length; c += 1) {
      const iso = serialToIsoDate(row[c]);
      if (iso) {
        found.set(iso, c);
      }
    }
    if (found.size > bestDateMap.size) {
      bestDateMap = found;
      bestDateRow = r;
    }
  }

  // Fallback 1: DD/MM short dates (assuming 2026)
  if (bestDateMap.size < 5) {
    for (let r = 0; r < scanLimit; r += 1) {
      const row = gridRows[r] ?? [];
      const found = new Map<string, number>();
      for (let c = 0; c < row.length; c += 1) {
        const iso = serialToIsoDate(row[c], 2026);
        if (iso) {
          found.set(iso, c);
        }
      }
      if (found.size > bestDateMap.size) {
        bestDateMap = found;
        bestDateRow = r;
      }
    }
  }

  // Fallback 2: day numbers 1..31 under a Month/Year banner row (e.g. NOVEMBRO / DEZEMBRO)
  if (bestDateMap.size < 5) {
    for (let bannerRow = 0; bannerRow < Math.min(gridRows.length - 1, 10); bannerRow += 1) {
      const bRow = gridRows[bannerRow] ?? [];
      let currentMonthYear: { year: number; month: number } | null = null;
      const colMonth = new Map<number, { year: number; month: number }>();
      for (let c = 0; c < bRow.length; c += 1) {
        const parsed = parseMonthYearBanner(String(bRow[c] ?? ''));
        if (parsed) currentMonthYear = parsed;
        if (currentMonthYear) colMonth.set(c, currentMonthYear);
      }
      if (colMonth.size === 0) continue;

      for (let dayRow = bannerRow + 1; dayRow < Math.min(gridRows.length, bannerRow + 4); dayRow += 1) {
        const dRow = gridRows[dayRow] ?? [];
        const found = new Map<string, number>();
        for (let c = 0; c < dRow.length; c += 1) {
          const ym = colMonth.get(c);
          if (!ym) continue;
          const raw = dRow[c];
          const num =
            typeof raw === 'number'
              ? raw
              : typeof raw === 'string' && /^\d{1,2}$/.test(raw.trim())
              ? Number(raw.trim())
              : NaN;
          if (Number.isInteger(num) && num >= 1 && num <= 31) {
            const iso = `${ym.year}-${String(ym.month).padStart(2, '0')}-${String(num).padStart(2, '0')}`;
            found.set(iso, c);
          }
        }
        if (found.size > bestDateMap.size) {
          bestDateMap = found;
          bestDateRow = dayRow;
        }
      }
    }
  }

  // Determine optional rank column + soldier name column before earliest date column
  const minDateCol =
    bestDateMap.size > 0 ? Math.min(...Array.from(bestDateMap.values())) : 1;
  let rankColIndex: number | null = null;
  let nameColIndex = 0;

  if (minDateCol > 1) {
    let bestNameScore = -1;
    let bestRankScore = 0;
    const sampleStart = Math.max(bestDateRow + 1, 1);
    const sampleEnd = Math.min(gridRows.length, sampleStart + 45);

    for (let c = 0; c < Math.min(minDateCol, 5); c += 1) {
      let nameRows = 0;
      let rankRows = 0;
      for (let r = sampleStart; r < sampleEnd; r += 1) {
        const v = String(gridRows[r]?.[c] ?? '').trim();
        if (!v || /^\d+$/.test(v)) continue;
        if (isPureRankCell(v)) {
          rankRows += 1;
        } else if (v.length >= 3 && /[A-Za-zÀ-ÿ]/.test(v)) {
          nameRows += 1;
        }
      }
      if (rankRows >= 3 && rankRows > nameRows && rankRows > bestRankScore) {
        bestRankScore = rankRows;
        rankColIndex = c;
      }
      if (nameRows > bestNameScore) {
        bestNameScore = nameRows;
        nameColIndex = c;
      }
    }
    if (rankColIndex === nameColIndex) {
      rankColIndex = null;
    }
  }

  return {
    dateRowIndex: bestDateRow,
    dateToColIndex: bestDateMap,
    rankColIndex,
    nameColIndex,
    dataStartRowIndex: Math.max(bestDateRow + 1, 1),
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

      const maxRow = Math.min(ws.rowCount || 0, 500);
      const maxCol = Math.min(ws.columnCount || 0, 1200);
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

      const layout = detectGridLayout(gridRows);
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
    await uploadDriveExcelBuffer(BACKUP_SCHEDULE_SPREADSHEET_ID, accessToken, arrayBuf);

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
      const layout = detectGridLayout(gridRows);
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

  return {
    updatedFolgaCells,
    restoredFolgaCells,
    vacationCellsPainted,
    backupRowsWritten: Math.max(0, mirrorRows.length - 1),
    unmatchedCount: Math.max(0, totalTargetDuties - matchedDutyKeys.size),
    fileFormat: 'google_sheet',
    fileName: fileMeta.name,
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

export interface SpreadsheetNovDecImportPreview {
  fileName: string;
  fileFormat: 'xlsx' | 'google_sheet';
  tabs: SpreadsheetTabImportSummary[];
  duties: ImportedDutyAssignment[];
  vacations: ImportedVacationEntry[];
  folgaBaselines: ImportedFolgaBaseline[];
  unmatchedNames: { tabTitle: string; rawName: string }[];
}

function isDutyMarkerText(rawText: string): boolean {
  const clean = normalizeMilitaryText(rawText);
  if (!clean) return false;
  if (/^\d+([.,]\d+)?$/.test(clean)) return false; // pure folga number
  if (clean === '-' || clean === '—' || clean === 'N/A' || clean === 'NA' || clean === 'S/R') {
    return false;
  }
  if (/^(FER|FERIAS|DISP|DISPENSA|BAIXA|LICENCA|LUTO|NUPCIAS|N\/C|NC|AFAST|LTS|LTSP)/.test(clean)) {
    return false;
  }
  // X, SV, S, P, V, *, or short duty markers
  return (
    clean === 'X' ||
    clean === 'SV' ||
    clean === 'S' ||
    clean === 'P' ||
    clean === 'V' ||
    clean === '*' ||
    /[A-Z]{2,}/.test(clean)
  );
}

function isVacationText(rawText: string): boolean {
  const clean = normalizeMilitaryText(rawText);
  return clean === 'FER' || clean.includes('FERIAS');
}

interface ParsedTabGrid {
  title: string;
  rows: {
    value: unknown;
    note: string;
    isBlack: boolean;
  }[][];
}

function analyzeParsedTabsForNovDec2026(
  fileName: string,
  fileFormat: 'xlsx' | 'google_sheet',
  parsedTabs: ParsedTabGrid[],
  personnel: PersonnelProfile[]
): SpreadsheetNovDecImportPreview {
  const tabsSummary: SpreadsheetTabImportSummary[] = [];
  const duties: ImportedDutyAssignment[] = [];
  const seenDutyPersonDates = new Set<string>();
  const vacationsByPerson = new Map<string, { person: PersonnelProfile; tabTitle: string; dates: string[] }>();
  const folgaBaselineByPerson = new Map<string, ImportedFolgaBaseline>();
  const unmatchedMap = new Map<string, { tabTitle: string; rawName: string }>();

  for (const tab of parsedTabs) {
    if (!isFolgaCandidateTab(tab.title)) continue;
    const rawValueGrid = tab.rows.map((r) => r.map((c) => c.value));
    const layout = detectGridLayout(rawValueGrid);

    // Filter strictly to November & December 2026
    const novDecCols: { date: string; colIndex: number }[] = [];
    for (const [iso, colIdx] of layout.dateToColIndex.entries()) {
      if (iso >= IMPORT_WINDOW_START && iso <= IMPORT_WINDOW_END) {
        novDecCols.push({ date: iso, colIndex: colIdx });
      }
    }
    novDecCols.sort((a, b) => a.date.localeCompare(b.date));
    if (novDecCols.length === 0) continue;

    let tabMatchedSoldiers = 0;
    let tabDutiesCount = 0;
    let tabVacSoldiers = 0;
    let tabFolgasCount = 0;

    for (let r = layout.dataStartRowIndex; r < tab.rows.length; r += 1) {
      const rowCells = tab.rows[r] ?? [];
      const namePart = String(rowCells[layout.nameColIndex]?.value ?? '').trim();
      const rankPart =
        layout.rankColIndex !== null
          ? String(rowCells[layout.rankColIndex]?.value ?? '').trim()
          : '';
      const rawName = [rankPart, namePart].filter(Boolean).join(' ').trim();
      if (!namePart || namePart.length < 2) continue;

      const normName = normalizeMilitaryText(namePart);
      if (
        normName === 'NOME' ||
        normName === 'NOME DE GUERRA' ||
        normName === 'MILITAR' ||
        normName === 'POSTO/GRAD' ||
        normName === 'P/G' ||
        normName === 'GRADUACAO' ||
        normName.startsWith('TOTAL') ||
        normName.startsWith('LEGENDA') ||
        /^\d+$/.test(normName)
      ) {
        continue;
      }

      const ident = matchSoldierLabelToPersonnel(rawName, personnel, tab.title);
      if (!ident.person) {
        unmatchedMap.set(`${tab.title}|${normName}`, { tabTitle: tab.title, rawName });
        continue;
      }

      const person = ident.person;
      tabMatchedSoldiers += 1;

      const personVacDates: string[] = [];
      let seenDutyInWindow = false;
      let capturedBaseline = false;

      for (const { date, colIndex } of novDecCols) {
        const cell = rowCells[colIndex] ?? { value: '', note: '', isBlack: false };
        const rawVal = cell.value;
        const textVal = String(rawVal ?? '').trim();

        // 1. Black cell OR explicit FÉRIAS text -> Vacation day
        if (cell.isBlack || isVacationText(textVal)) {
          personVacDates.push(date);
          continue;
        }

        // 2. Duty marker (X, SV, etc.) -> Generic SV date for folga matrix (without specifying which service)
        if (isDutyMarkerText(textVal)) {
          seenDutyInWindow = true;
          const uniqueKey = `${person.id}|${date}`;
          if (!seenDutyPersonDates.has(uniqueKey)) {
            seenDutyPersonDates.add(uniqueKey);
            duties.push({
              tabTitle: tab.title,
              date,
              person,
              rawMarker: textVal,
              note: cell.note,
            });
            tabDutiesCount += 1;
          }
          continue;
        }

        // 3. Numeric folga count BEFORE first Nov/Dec duty -> Baseline folga seed date
        if (!seenDutyInWindow && !capturedBaseline) {
          const num =
            typeof rawVal === 'number'
              ? rawVal
              : /^\d+$/.test(textVal)
              ? Number(textVal)
              : NaN;
          if (Number.isInteger(num) && num >= 1 && num <= 400) {
            const seedDate = addDaysIso(date, -num);
            if (!folgaBaselineByPerson.has(person.id)) {
              folgaBaselineByPerson.set(person.id, {
                person,
                tabTitle: tab.title,
                referenceDate: date,
                folgaDaysOnRefDate: num,
                computedFolgaSeedDate: seedDate,
              });
              tabFolgasCount += 1;
            }
            capturedBaseline = true;
          }
        }
      }

      if (personVacDates.length > 0) {
        const existing = vacationsByPerson.get(person.id);
        if (existing) {
          existing.dates.push(...personVacDates);
        } else {
          vacationsByPerson.set(person.id, {
            person,
            tabTitle: tab.title,
            dates: personVacDates,
          });
          tabVacSoldiers += 1;
        }
      }
    }

    tabsSummary.push({
      tabTitle: tab.title,
      datesFoundCount: novDecCols.length,
      matchedSoldiersCount: tabMatchedSoldiers,
      dutiesCount: tabDutiesCount,
      vacationSoldiersCount: tabVacSoldiers,
      folgasCount: tabFolgasCount,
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

  return {
    fileName,
    fileFormat,
    tabs: tabsSummary,
    duties,
    vacations,
    folgaBaselines: Array.from(folgaBaselineByPerson.values()),
    unmatchedNames: Array.from(unmatchedMap.values()),
  };
}

/** Parses a local or Drive-downloaded `.xlsx` ArrayBuffer for Nov & Dec 2026 generic SV, folgas, and black-cell vacations */
export async function parseNovDec2026FromExcelBuffer(
  buffer: ArrayBuffer,
  fileName: string,
  personnel: PersonnelProfile[]
): Promise<SpreadsheetNovDecImportPreview> {
  const ExcelJSLib = await loadExcelJS();
  const workbook = new ExcelJSLib.Workbook();
  await workbook.xlsx.load(buffer);

  const parsedTabs: ParsedTabGrid[] = [];
  for (const ws of workbook.worksheets) {
    if (!isFolgaCandidateTab(ws.name)) continue;
    const maxRow = Math.min(ws.rowCount || 0, 500);
    const maxCol = Math.min(ws.columnCount || 0, 1200);
    if (maxRow < 2 || maxCol < 2) continue;

    const rows: ParsedTabGrid['rows'] = [];
    for (let r = 1; r <= maxRow; r += 1) {
      const row = ws.getRow(r);
      const rowArr: { value: unknown; note: string; isBlack: boolean }[] = [];
      for (let c = 1; c <= maxCol; c += 1) {
        const cell = row.getCell(c);
        rowArr.push({
          value: extractExcelCellRawValue(cell.value),
          note: extractExcelCellNote(cell),
          isBlack: isExcelCellBlackFill(cell),
        });
      }
      rows.push(rowArr);
    }
    parsedTabs.push({ title: ws.name, rows });
  }

  return analyzeParsedTabsForNovDec2026(fileName, 'xlsx', parsedTabs, personnel);
}

/**
 * Fetches the linked workbook (`1jBjur4nCx9KN-SzaXZiL3c6CRZ00po_7`) directly from Google Drive / Sheets
 * and extracts strictly November & December 2026 generic SV dates, baseline folgas, and black-shaded Férias
 * for the folga matrix (leaving specific service tables untouched).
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

  // Native Google Sheets API v4 with includeGridData=true to read cell colors (black = Férias), values & notes
  const fields = encodeURIComponent(
    'sheets(properties(title),data(rowData(values(effectiveValue,formattedValue,note,effectiveFormat(backgroundColor,backgroundColorStyle),userEnteredFormat(backgroundColor,backgroundColorStyle)))))'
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
    if (!isFolgaCandidateTab(title)) continue;
    const rowData = sheet.data?.[0]?.rowData ?? [];
    const rows: ParsedTabGrid['rows'] = rowData.slice(0, 500).map((rd) =>
      (rd.values ?? []).slice(0, 1200).map((cell) => {
        const eff = cell.effectiveValue;
        const val =
          eff?.numberValue !== undefined
            ? eff.numberValue
            : eff?.stringValue !== undefined
            ? eff.stringValue
            : cell.formattedValue ?? '';
        return {
          value: val,
          note: String(cell.note ?? '').trim(),
          isBlack: isSheetsApiCellBlackFill(cell),
        };
      })
    );
    parsedTabs.push({ title, rows });
  }

  return analyzeParsedTabsForNovDec2026(
    fileMeta.name,
    'google_sheet',
    parsedTabs,
    personnel
  );
}
