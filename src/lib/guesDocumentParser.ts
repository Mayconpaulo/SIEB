import mammoth from 'mammoth';
import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { getDayOfWeekPt, slugifyId } from '../data/initialSchedules';
import type { PersonnelProfile, ScheduleEntry, ScheduleModel } from '../types/schedule';
import {
  findMatchingPersonnel,
  formatPersonnelDisplay,
  isNoServiceMarker,
  NO_SERVICE_MARKER,
  normalizeMilitaryText,
  parseMilitaryInput,
} from './matrixEngine';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

export interface GuesUnitDay {
  day: number;
  dateIso: string;
  rawSoldier?: string;
  matchedDisplay?: string;
}

export interface GuesParsedService {
  key: string;
  title: string;
  canonicalKey: string;
  efetivo: string;
  daysForUnit: GuesUnitDay[];
  totalDaysInDoc: number;
  hasNamedSoldiers: boolean;
}

export interface GuesParsedDocument {
  fileName: string;
  year: number;
  month0: number; // 0 = Janeiro .. 11 = Dezembro
  monthDetectedFromDoc: boolean;
  updatedHeader: string;
  services: GuesParsedService[];
}

export interface GuesMappedTarget {
  scheduleId: string;
  scheduleName: string;
  columnId: string;
  columnLabel: string;
}

export interface GuesMatchedServiceItem {
  service: GuesParsedService;
  targets: GuesMappedTarget[];
}

export interface GuesMissingRoleSuggestion {
  id: string;
  parentServiceKey: string;
  parentServiceTitle: string;
  roleLabel: string;
  suggestedColumnLabel: string;
  suggestedScheduleId?: string;
  daysForUnit: GuesUnitDay[];
}

export interface GuesImportPlan {
  matchedServices: GuesMatchedServiceItem[];
  /** Services with 1º BI Mec (Es) days that do not match any schedule/column on the site */
  unmatchedServices: GuesParsedService[];
  /** Extra roles mentioned in EFETIVO (e.g. Motorista / Segurança) without a dedicated column yet */
  unmatchedExtraRoles: GuesMissingRoleSuggestion[];
  /** Services in the document that had 0 days for 1º BI Mec (Es) and no site column */
  otherUnitOnlyServices: GuesParsedService[];
}

export interface GuesScheduleBatchUpdate {
  schedule: ScheduleModel;
  entriesToSave: ScheduleEntry[];
  unlockedCells: number;
  lockedCells: number;
  prefilledCells: number;
  newDatesCreated: number;
}

const MONTH_MAP: Record<string, number> = {
  JANEIRO: 0,
  JAN: 0,
  FEVEREIRO: 1,
  FEV: 1,
  MARCO: 2,
  MAR: 2,
  ABRIL: 3,
  ABR: 3,
  MAIO: 4,
  MAI: 4,
  JUNHO: 5,
  JUN: 5,
  JULHO: 6,
  JUL: 6,
  AGOSTO: 7,
  AGO: 7,
  SETEMBRO: 8,
  SET: 8,
  OUTUBRO: 9,
  OUT: 9,
  NOVEMBRO: 10,
  NOV: 10,
  DEZEMBRO: 11,
  DEZ: 11,
};

export const MONTH_NAMES_PT_FULL = [
  'Janeiro',
  'Fevereiro',
  'Março',
  'Abril',
  'Maio',
  'Junho',
  'Julho',
  'Agosto',
  'Setembro',
  'Outubro',
  'Novembro',
  'Dezembro',
];

function fixZeroInMonthText(text: string): string {
  return normalizeMilitaryText(text)
    .replace(/DEZEMBR0/g, 'DEZEMBRO')
    .replace(/NOVEMBR0/g, 'NOVEMBRO')
    .replace(/OUTUBR0/g, 'OUTUBRO')
    .replace(/0UTUBRO/g, 'OUTUBRO')
    .replace(/SETEMBR0/g, 'SETEMBRO')
    .replace(/AG0ST0/g, 'AGOSTO')
    .replace(/AGOST0/g, 'AGOSTO')
    .replace(/JULH0/g, 'JULHO')
    .replace(/JUNH0/g, 'JUNHO')
    .replace(/MAI0/g, 'MAIO')
    .replace(/MARC0/g, 'MARCO')
    .replace(/FEVEREIR0/g, 'FEVEREIRO')
    .replace(/JANEIR0/g, 'JANEIRO');
}

export function isFirstBiMecUnit(text: string): boolean {
  const norm = normalizeMilitaryText(text);
  return /1\s*[º°O]?\s*B\.?\s*I\.?\s*MEC\b/.test(norm) || /1\s*[º°O]?\s*BIMEC\b/.test(norm);
}

function isKnownOtherOm(text: string): boolean {
  const norm = normalizeMilitaryText(text);
  return (
    /(?:2|57)\s*[º°O]?\s*B\.?\s*I\.?\s*MTZ/.test(norm) ||
    /15\s*[º°O]?\s*R\.?\s*C\.?\s*MEC/.test(norm) ||
    /31\s*[º°O]?\s*G\.?\s*A\.?\s*C/.test(norm) ||
    /25\s*[º°O]?\s*B\.?\s*LOG/.test(norm) ||
    /\bB\s*ES\s*COM\b/.test(norm) ||
    /\bCMDO\s*GUES\b/.test(norm) ||
    /\bCMDO\s*\/\s*CIA\s*C\b/.test(norm) ||
    /^CIA\s*C$/.test(norm) ||
    /9\s*[º°O]?\s*PEL\s*PE/.test(norm) ||
    /^A\s+CARGO\s+D[OA]/.test(norm)
  );
}

function isAnyOmText(text: string): boolean {
  return isFirstBiMecUnit(text) || isKnownOtherOm(text);
}

function formatDateIso(year: number, month0: number, day: number): string {
  const m = String(month0 + 1).padStart(2, '0');
  const d = String(day).padStart(2, '0');
  return `${year}-${m}-${d}`;
}

export function getDaysInMonth(year: number, month0: number): number {
  return new Date(year, month0 + 1, 0).getDate();
}

function detectMonthYear(
  lines: string[],
  fileName: string
): { year: number; month0: number; detected: boolean } {
  const fullText = lines.slice(0, 35).join(' ');
  const fixedHeader = fixZeroInMonthText(fullText);

  const previsionMatch = fixedHeader.match(
    /(?:PREVISAO|ESCALA|REFORCO)[^0-9]{0,60}(JANEIRO|FEVEREIRO|MARCO|ABRIL|MAIO|JUNHO|JULHO|AGOSTO|SETEMBRO|OUTUBRO|NOVEMBRO|DEZEMBRO)\s*(?:DE\s*)?(20\d{2})/
  );
  if (previsionMatch) {
    const m = MONTH_MAP[previsionMatch[1]];
    const y = Number(previsionMatch[2]);
    if (m !== undefined && y >= 2020 && y <= 2099) {
      return { year: y, month0: m, detected: true };
    }
  }

  // Fallback: check filename
  const fixedFile = fixZeroInMonthText(fileName.replace(/[_-]+/g, ' '));
  const fileMatch = fixedFile.match(
    /\b(JANEIRO|FEVEREIRO|MARCO|ABRIL|MAIO|JUNHO|JULHO|AGOSTO|SETEMBRO|OUTUBRO|NOVEMBRO|DEZEMBRO|JAN|FEV|MAR|ABR|MAI|JUN|JUL|AGO|SET|OUT|NOV|DEZ)\b[\s/]*(?:DE\s*)?(20\d{2}|\d{2})\b/
  );
  if (fileMatch) {
    const m = MONTH_MAP[fileMatch[1]];
    let y = Number(fileMatch[2]);
    if (y < 100) y += 2000;
    if (m !== undefined && y >= 2020 && y <= 2099) {
      return { year: y, month0: m, detected: true };
    }
  }

  // Fallback: any Month + Year mention in first 35 lines (excluding "ATUALIZADA EM")
  for (const line of lines.slice(0, 35)) {
    const fixed = fixZeroInMonthText(line);
    if (fixed.startsWith('ATUALIZADA EM')) continue;
    const mMatch = fixed.match(
      /\b(JANEIRO|FEVEREIRO|MARCO|ABRIL|MAIO|JUNHO|JULHO|AGOSTO|SETEMBRO|OUTUBRO|NOVEMBRO|DEZEMBRO)\s*(?:DE\s*)?(20\d{2})\b/
    );
    if (mMatch) {
      const m = MONTH_MAP[mMatch[1]];
      const y = Number(mMatch[2]);
      if (m !== undefined && y >= 2020 && y <= 2099) {
        return { year: y, month0: m, detected: true };
      }
    }
  }

  const now = new Date();
  return { year: now.getFullYear(), month0: now.getMonth(), detected: false };
}

function parseDaysListToken(token: string, maxDays: number): number[] {
  const norm = normalizeMilitaryText(token);
  const days = new Set<number>();

  // Range "1 A 31"
  const rangeMatch = norm.match(/^(\d{1,2})\s+A\s+(\d{1,2})$/);
  if (rangeMatch) {
    const a = Number(rangeMatch[1]);
    const b = Number(rangeMatch[2]);
    if (a >= 1 && b >= a && b <= 31) {
      for (let d = a; d <= Math.min(b, maxDays); d++) days.add(d);
      return [...days];
    }
  }

  // List like "8, 15, 25 E 29" or "6, 12, 18, 24 E 30" or single "14"
  if (/^\d{1,2}(?:\s*(?:,|E|\/)\s*\d{1,2})*$/.test(norm)) {
    const matches = norm.match(/\d{1,2}/g) ?? [];
    for (const m of matches) {
      const n = Number(m);
      if (n >= 1 && n <= maxDays) days.add(n);
    }
    return [...days].sort((a, b) => a - b);
  }

  return [];
}

/** Parses date range like "7 a 14 Dez 26" or "30 Nov a 7 Dez 26" or "28 Dez 26 a 4 Jan 27" into days within target (year, month0) */
function parseDateRangeIntoTargetMonthDays(
  text: string,
  targetYear: number,
  targetMonth0: number
): number[] {
  const norm = fixZeroInMonthText(text);
  const maxDays = getDaysInMonth(targetYear, targetMonth0);
  const monthsRx =
    '(JANEIRO|FEVEREIRO|MARCO|ABRIL|MAIO|JUNHO|JULHO|AGOSTO|SETEMBRO|OUTUBRO|NOVEMBRO|DEZEMBRO|JAN|FEV|MAR|ABR|MAI|JUN|JUL|AGO|SET|OUT|NOV|DEZ)';

  const parseEndpoint = (part: string, fallbackMonth0: number, fallbackYear: number): Date | null => {
    const m = part
      .trim()
      .match(new RegExp(`^(\\d{1,2})(?:\\s+${monthsRx})?(?:\\s+(20\\d{2}|\\d{2}))?$`));
    if (!m) return null;
    const day = Number(m[1]);
    const mon = m[2] ? MONTH_MAP[m[2]] : fallbackMonth0;
    let yr = m[3] ? Number(m[3]) : fallbackYear;
    if (yr < 100) yr += 2000;
    if (day < 1 || day > 31 || mon === undefined) return null;
    return new Date(yr, mon, day);
  };

  const split = norm.split(/\s+A\s+/);
  if (split.length !== 2) {
    return parseDaysListToken(norm, maxDays);
  }

  const endDate = parseEndpoint(split[1], targetMonth0, targetYear);
  if (!endDate) return [];
  const startDate = parseEndpoint(split[0], endDate.getMonth(), endDate.getFullYear());
  if (!startDate) return [];

  // Handle year wrap e.g. 30 Nov a 7 Dez 26 or 28 Dez 26 a 4 Jan 27
  if (startDate > endDate) {
    startDate.setFullYear(startDate.getFullYear() - 1);
  }

  const result: number[] = [];
  const cursor = new Date(startDate);
  let guard = 0;
  while (cursor <= endDate && guard < 62) {
    if (cursor.getFullYear() === targetYear && cursor.getMonth() === targetMonth0) {
      result.push(cursor.getDate());
    }
    cursor.setDate(cursor.getDate() + 1);
    guard += 1;
  }
  return result;
}

function classifyCanonicalServiceKey(rawTitle: string): string {
  const norm = normalizeMilitaryText(rawTitle);

  if (norm.includes('AUXILIAR') && norm.includes('CML')) return 'aux_sup_dia_cml';
  if (norm.includes('AUXILIAR') && norm.includes('1') && norm.includes('DE') && norm.includes('REFORC')) {
    return 'ref_aux_sp_dia_1de';
  }
  if (norm.includes('AUXILIAR') && norm.includes('1') && norm.includes('DE')) {
    return 'aux_sup_dia_1de';
  }
  if (norm.includes('SUPERIOR') && norm.includes('1') && norm.includes('DE')) {
    return 'sup_dia_1de';
  }
  if (norm.includes('ADJ') && norm.includes('1') && norm.includes('DE')) {
    return 'adj_of_dia_1de';
  }
  if (norm.includes('REFORC') && norm.includes('CMT') && norm.includes('2') && norm.includes('PEL')) {
    return 'ref_cmt_2_pel_seg';
  }
  if (norm.includes('CMT') && norm.includes('2') && norm.includes('PEL')) {
    return 'cmt_2_pel_seg';
  }
  if (norm.includes('REFORC') && norm.includes('CMT') && norm.includes('3') && norm.includes('PEL')) {
    return 'ref_cmt_3_pel_seg';
  }
  if (norm.includes('CMT') && norm.includes('3') && norm.includes('PEL')) {
    return 'cmt_3_pel_seg';
  }

  // G Seg groups — check longest Roman numerals first so VIII/VII/VI/XII/XI don't collide with V/VI/XI!
  const gSegMatch = norm.match(/G\s*\.?\s*SEG\s*(XII|XI|VIII|VII|VI|V|X|IX|IV|III|II|I)\b/);
  if (gSegMatch) {
    return `g_seg_${gSegMatch[1].toLowerCase()}`;
  }

  if (norm.includes('POLICIAL') && norm.includes('1') && norm.includes('DE')) {
    return 'policial_dia_1de';
  }
  if (norm.includes('CARCERARIA') && norm.includes('RESERVA')) {
    return 'carceraria_reserva';
  }
  if (norm.includes('CARCERARIA')) {
    return 'carceraria_sobreaviso';
  }
  if (norm.includes('PADIOLEIRO') || norm.includes('HGERJ')) {
    return 'padioleiro_hgerj';
  }
  if (norm.includes('MONITORAMENTO')) {
    return 'monitoramento_1de';
  }
  if (norm.includes('CORNETEIRO')) {
    return 'corneteiro_dia_gues';
  }
  if (norm.includes('SERVICO AO QG GUES') || (norm.includes('QG GUES') && !norm.includes('CORNETEIRO'))) {
    return 'servico_qg_gues_multi';
  }

  return slugifyId(rawTitle, 'servico').replace(/-/g, '_');
}

function isTableHeaderRow(cells: string[]): boolean {
  const joined = normalizeMilitaryText(cells.join(' '));
  return (
    (/\bDIAS?\b/.test(joined) && (/\bOM\b/.test(joined) || /\bOF-DE-DIA\b/.test(joined) || /\bADJUNTO\b/.test(joined))) ||
    (/\bOM\b/.test(joined) && /\bNOME\b/.test(joined) && /\bDIAS?\b/.test(joined))
  );
}

function isNoiseOrDocumentHeaderLine(line: string): boolean {
  const norm = normalizeMilitaryText(line);
  if (!norm) return true;
  if (norm.startsWith('ATUALIZADA EM')) return true;
  if (norm === 'MINISTERIO DA DEFESA') return true;
  if (norm === 'EXERCITO BRASILEIRO') return true;
  if (norm.startsWith('GRUPAMENTO DE UNIDADES')) return true;
  if (norm === 'MOTORIZADA') return true;
  if (norm.startsWith('PREVISAO DA ESCALA')) return true;
  return false;
}

function isSectionTitleLine(text: string): boolean {
  const norm = normalizeMilitaryText(text);
  if (!norm || isNoiseOrDocumentHeaderLine(norm)) return false;
  if (norm.startsWith('OBS')) return false;
  // Don't mistake a numbered data row or OM row or EFETIVO text for a section title
  if (/^\d{1,2}\b/.test(norm)) return false;
  if (isAnyOmText(norm)) return false;
  if (/^1\s*\(UM\)/.test(norm)) return false;
  if (isTableHeaderRow([norm])) return false;

  return (
    norm.includes('SUPERIOR DE DIA') ||
    norm.includes('ADJ AO OF DIA') ||
    norm.includes('PEL SEG') ||
    norm.includes('POLICIAL DE DIA') ||
    norm.includes('CARCERARIA') ||
    norm.includes('PADIOLEIRO') ||
    norm.includes('MONITORAMENTO') ||
    norm.includes('SERVICO AO QG') ||
    norm.includes('CORNETEIRO') ||
    // Generic fallback for any new uppercase service heading
    (text.length >= 6 &&
      text.length <= 95 &&
      !norm.includes('A CARGO DO') &&
      /(?:SERVICO|ESCALA|REFORCO|OFICIAL|ADJUNTO|GUARDA|COMANDANTE|CMT|SARGENTO|CABO|MOTORISTA|PLANTAO|SOBRE\s*AVISO|DE\s+DIA)/.test(
        norm
      ))
  );
}

function looksLikeEfetivoText(text: string): boolean {
  const norm = normalizeMilitaryText(text);
  return (
    /\d+\s*\((?:UM|UMA|DOIS|DUAS|TRES|QUATRO|CINCO)\)/.test(norm) ||
    /\b(?:MOTORISTA|SEGURANCA)\b/.test(norm) ||
    (/\bSGT\b/.test(norm) && /\bCB\b/.test(norm))
  );
}

function looksLikeSoldierName(text: string): boolean {
  if (!text.trim() || looksLikeEfetivoText(text) || isAnyOmText(text)) return false;
  const parsed = parseMilitaryInput(text);
  return Boolean(parsed && parsed.rank);
}

interface PositionedChunk {
  text: string;
  xStart: number;
  xEnd: number;
}

interface PositionedRow {
  y: number;
  chunks: PositionedChunk[];
}

async function extractPdfPositionedRows(file: File): Promise<PositionedRow[]> {
  const arrayBuffer = await file.arrayBuffer();
  const loadingTask = pdfjsLib.getDocument({ data: new Uint8Array(arrayBuffer) });
  const pdf = await loadingTask.promise;
  const allRows: PositionedRow[] = [];

  for (let pageNum = 1; pageNum <= pdf.numPages; pageNum++) {
    const page = await pdf.getPage(pageNum);
    const content = await page.getTextContent();

    interface RawRun {
      str: string;
      x: number;
      y: number;
      width: number;
    }

    const runs: RawRun[] = [];
    for (const item of content.items) {
      if (!('str' in item)) continue;
      const str = String(item.str ?? '').replace(/\s+/g, ' ');
      if (!str.trim()) continue;
      const transform = item.transform as number[];
      const x = Number(transform[4] ?? 0);
      const y = Number(transform[5] ?? 0);
      const width = Number(item.width ?? str.length * 5);
      runs.push({ str, x, y, width });
    }

    // Group runs by visual row (y within 4.5pt)
    runs.sort((a, b) => b.y - a.y || a.x - b.x);
    const pageRows: { y: number; runs: RawRun[] }[] = [];

    for (const run of runs) {
      const existing = pageRows.find((r) => Math.abs(r.y - run.y) <= 4.5);
      if (existing) {
        existing.runs.push(run);
      } else {
        pageRows.push({ y: run.y, runs: [run] });
      }
    }

    // Sort runs left-to-right and merge horizontally contiguous pieces into table cell chunks
    for (const row of pageRows) {
      row.runs.sort((a, b) => a.x - b.x);
      const chunks: PositionedChunk[] = [];

      for (const run of row.runs) {
        const last = chunks[chunks.length - 1];
        const gap = last ? run.x - last.xEnd : Infinity;
        if (last && gap <= 12) {
          const needsSpace = gap > 1.5 && !last.text.endsWith(' ') && !run.str.startsWith(' ');
          last.text = `${last.text}${needsSpace ? ' ' : ''}${run.str}`.replace(/\s+/g, ' ').trim();
          last.xEnd = Math.max(last.xEnd, run.x + run.width);
        } else {
          chunks.push({
            text: run.str.trim(),
            xStart: run.x,
            xEnd: run.x + run.width,
          });
        }
      }

      if (chunks.length > 0) {
        allRows.push({ y: row.y, chunks });
      }
    }
  }

  return allRows;
}

async function extractDocxRows(file: File): Promise<PositionedRow[]> {
  const arrayBuffer = await file.arrayBuffer();
  const { value: html } = await mammoth.convertToHtml({ arrayBuffer });
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const rows: PositionedRow[] = [];

  const bodyChildren = Array.from(doc.body.children);
  let virtualY = 10000;

  for (const el of bodyChildren) {
    const tag = el.tagName.toUpperCase();
    if (tag === 'TABLE') {
      const trs = Array.from(el.querySelectorAll('tr'));
      for (const tr of trs) {
        const tds = Array.from(tr.querySelectorAll('th, td'));
        const chunks: PositionedChunk[] = [];
        tds.forEach((cell, idx) => {
          const txt = (cell.textContent ?? '').replace(/\s+/g, ' ').trim();
          if (txt) {
            chunks.push({ text: txt, xStart: idx * 140, xEnd: idx * 140 + 120 });
          }
        });
        if (chunks.length > 0) {
          rows.push({ y: virtualY--, chunks });
        }
      }
    } else {
      const txt = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
      if (txt) {
        rows.push({ y: virtualY--, chunks: [{ text: txt, xStart: 40, xEnd: 400 }] });
      }
    }
  }

  return rows;
}

async function extractPlainTextRows(file: File): Promise<PositionedRow[]> {
  const text = await file.text();
  const lines = text.split(/\r?\n/);
  const rows: PositionedRow[] = [];
  let virtualY = 10000;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const parts = trimmed
      .split(/\t|\s{2,}|;|\|/)
      .map((p) => p.trim())
      .filter(Boolean);
    const chunks = parts.map((p, idx) => ({ text: p, xStart: idx * 140, xEnd: idx * 140 + 120 }));
    if (chunks.length > 0) {
      rows.push({ y: virtualY--, chunks });
    }
  }
  return rows;
}

interface InternalSectionBucket {
  key: string;
  title: string;
  canonicalKey: string;
  efetivo: string;
  hasNamedSoldiers: boolean;
  unitDaysMap: Map<number, { rawSoldier?: string }>;
  allDaysSeen: Set<number>;
  /** For multi-column table like SERVIÇO AO QG GUEs */
  multiColCenters?: { ofDiaX: number; adjuntoX: number; guardaX: number };
}

function getOrCreateBucket(
  buckets: Map<string, InternalSectionBucket>,
  title: string,
  canonicalOverride?: string
): InternalSectionBucket {
  const canonicalKey = canonicalOverride ?? classifyCanonicalServiceKey(title);
  const existing = buckets.get(canonicalKey);
  if (existing) return existing;
  const bucket: InternalSectionBucket = {
    key: canonicalKey,
    title: title.trim(),
    canonicalKey,
    efetivo: '',
    hasNamedSoldiers: false,
    unitDaysMap: new Map(),
    allDaysSeen: new Set(),
  };
  buckets.set(canonicalKey, bucket);
  return bucket;
}

/**
 * Parses a GUEs monthly service schedule file (PDF, DOCX, or TXT) and extracts
 * every service section + every day assigned to 1º BI Mec (Es) + any pre-assigned soldiers.
 */
export async function parseGuesScheduleFile(
  file: File,
  personnel: PersonnelProfile[]
): Promise<GuesParsedDocument> {
  const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
  let rows: PositionedRow[];

  if (ext === 'pdf') {
    rows = await extractPdfPositionedRows(file);
  } else if (ext === 'docx') {
    rows = await extractDocxRows(file);
  } else {
    rows = await extractPlainTextRows(file);
  }

  const flatLines = rows.map((r) => r.chunks.map((c) => c.text).join(' ').trim());
  const { year, month0, detected } = detectMonthYear(flatLines, file.name);
  const maxDays = getDaysInMonth(year, month0);

  let updatedHeader = '';
  for (const line of flatLines.slice(0, 6)) {
    if (/^ATUALIZADA EM/i.test(line)) {
      updatedHeader = line;
      break;
    }
  }

  const buckets = new Map<string, InternalSectionBucket>();
  let currentSectionTitle = '';
  let currentCanonical = '';
  let currentMode: 'standard' | 'om_first' | 'carceraria' | 'qg_gues_multi' = 'standard';
  let multiColCenters: { ofDiaX: number; adjuntoX: number; guardaX: number } | null = null;
  let reachedObs = false;

  for (const row of rows) {
    const texts = row.chunks.map((c) => c.text.trim()).filter(Boolean);
    if (texts.length === 0) continue;
    const fullLine = texts.join(' ').trim();
    const normLine = normalizeMilitaryText(fullLine);

    if (/^OBS\s*:/.test(normLine)) {
      reachedObs = true;
      break;
    }
    if (reachedObs) break;
    if (isNoiseOrDocumentHeaderLine(fullLine)) continue;

    // 1. Check if this line is a Table Header row
    if (isTableHeaderRow(texts)) {
      if (
        normLine.includes('OF-DE-DIA') ||
        normLine.includes('OF DE DIA') ||
        (normLine.includes('ADJUNTO') && normLine.includes('GUARDA'))
      ) {
        currentMode = 'qg_gues_multi';
        // Capture exact x centers of the 3 OM columns for accurate page-break alignment
        const findCenter = (rx: RegExp, fallback: number): number => {
          const chunk = row.chunks.find((c) => rx.test(normalizeMilitaryText(c.text)));
          return chunk ? (chunk.xStart + chunk.xEnd) / 2 : fallback;
        };
        multiColCenters = {
          ofDiaX: findCenter(/OF[\s-]*DE[\s-]*DIA/, 150),
          adjuntoX: findCenter(/ADJUNTO/, 300),
          guardaX: findCenter(/GUARDA/, 450),
        };
        getOrCreateBucket(buckets, 'Oficial de Dia ao QG GUEs', 'of_dia_gues');
        getOrCreateBucket(buckets, 'Adjunto ao QG GUEs', 'adj_of_dia_gues');
        getOrCreateBucket(buckets, 'Guarda ao QG GUEs', 'guarda_qg_gues');
      } else if (normLine.includes('NOME') && normLine.indexOf('OM') < normLine.indexOf('DIAS')) {
        currentMode = 'carceraria';
      } else if (normLine.indexOf('OM') < normLine.indexOf('DIAS')) {
        currentMode = 'om_first';
      } else {
        currentMode = 'standard';
      }

      if (currentSectionTitle && currentMode !== 'qg_gues_multi') {
        const b = getOrCreateBucket(buckets, currentSectionTitle, currentCanonical || undefined);
        if (normLine.includes('POSTO') || normLine.includes('GRADUACAO') || normLine.includes('NOME')) {
          b.hasNamedSoldiers = true;
        }
      }
      continue;
    }

    // 2. Check if this line is a Section Title
    if (texts.length <= 2 && isSectionTitleLine(fullLine)) {
      currentSectionTitle = fullLine;
      currentCanonical = classifyCanonicalServiceKey(fullLine);
      if (currentCanonical === 'servico_qg_gues_multi') {
        currentMode = 'qg_gues_multi';
      } else if (
        currentCanonical === 'carceraria_sobreaviso' ||
        currentCanonical === 'carceraria_reserva'
      ) {
        currentMode = 'carceraria';
        const b = getOrCreateBucket(buckets, currentSectionTitle, currentCanonical);
        b.hasNamedSoldiers = true;
      } else {
        currentMode = 'standard';
        getOrCreateBucket(buckets, currentSectionTitle, currentCanonical);
      }
      continue;
    }

    // 3. Parse table data rows according to currentMode
    if (!currentSectionTitle) continue;

    // 3A. Multi-column SERVIÇO AO QG GUEs-9ªBda Inf Mtz
    if (currentMode === 'qg_gues_multi') {
      const firstChunk = row.chunks[0];
      const dayMatch = firstChunk.text.match(/^(\d{1,2})\b/);
      if (!dayMatch) continue;
      const day = Number(dayMatch[1]);
      if (day < 1 || day > maxDays) continue;

      const ofDiaBucket = getOrCreateBucket(buckets, 'Oficial de Dia ao QG GUEs', 'of_dia_gues');
      const adjBucket = getOrCreateBucket(buckets, 'Adjunto ao QG GUEs', 'adj_of_dia_gues');
      const gdaBucket = getOrCreateBucket(buckets, 'Guarda ao QG GUEs', 'guarda_qg_gues');
      ofDiaBucket.allDaysSeen.add(day);
      adjBucket.allDaysSeen.add(day);
      gdaBucket.allDaysSeen.add(day);

      // Extract remaining chunks (if day was glued with first OM, split it)
      const colChunks: PositionedChunk[] = [];
      const restOfFirst = firstChunk.text.slice(dayMatch[0].length).trim();
      if (restOfFirst) {
        colChunks.push({ text: restOfFirst, xStart: firstChunk.xStart + 30, xEnd: firstChunk.xEnd });
      }
      for (let i = 1; i < row.chunks.length; i++) {
        colChunks.push(row.chunks[i]);
      }

      if (multiColCenters && colChunks.length > 0) {
        for (const chunk of colChunks) {
          const center = (chunk.xStart + chunk.xEnd) / 2;
          const distOf = Math.abs(center - multiColCenters.ofDiaX);
          const distAdj = Math.abs(center - multiColCenters.adjuntoX);
          const distGda = Math.abs(center - multiColCenters.guardaX);
          if (distOf <= distAdj && distOf <= distGda) {
            if (isFirstBiMecUnit(chunk.text)) ofDiaBucket.unitDaysMap.set(day, {});
          } else if (distAdj <= distOf && distAdj <= distGda) {
            if (isFirstBiMecUnit(chunk.text)) adjBucket.unitDaysMap.set(day, {});
          } else {
            if (isFirstBiMecUnit(chunk.text)) gdaBucket.unitDaysMap.set(day, {});
          }
        }
      } else if (colChunks.length >= 3) {
        if (isFirstBiMecUnit(colChunks[0].text)) ofDiaBucket.unitDaysMap.set(day, {});
        if (isFirstBiMecUnit(colChunks[1].text)) adjBucket.unitDaysMap.set(day, {});
        if (isFirstBiMecUnit(colChunks[2].text)) gdaBucket.unitDaysMap.set(day, {});
      }
      continue;
    }

    const bucket = getOrCreateBucket(buckets, currentSectionTitle, currentCanonical || undefined);

    // Capture standalone merged EFETIVO text line if it landed on its own row
    if (texts.length === 1 && looksLikeEfetivoText(texts[0])) {
      if (!bucket.efetivo) bucket.efetivo = texts[0];
      continue;
    }

    // 3B. Carcerária table: OM | NOME | DIAS (e.g. "57º BI Mtz (Es) | 3º Sgt MYLENA SANTOS | 7 a 14 Dez 26")
    if (currentMode === 'carceraria') {
      const omText = texts[0] ?? '';
      const dateChunk = texts[texts.length - 1] ?? '';
      const soldierChunk = texts.length >= 3 ? texts.slice(1, -1).join(' ') : '';
      const days = parseDateRangeIntoTargetMonthDays(dateChunk, year, month0);
      for (const d of days) {
        bucket.allDaysSeen.add(d);
        if (isFirstBiMecUnit(omText)) {
          bucket.unitDaysMap.set(d, { rawSoldier: soldierChunk || undefined });
        }
      }
      continue;
    }

    // 3C. OM-first table (e.g. Cmt 3º PEL SEG: "B Es Com | 8, 15, 25 e 29 | 1 (um) Ten...")
    if (currentMode === 'om_first') {
      const omText = texts[0] ?? '';
      const rest = texts.slice(1);
      let days: number[] = [];
      for (const piece of rest) {
        if (looksLikeEfetivoText(piece)) {
          if (!bucket.efetivo) bucket.efetivo = piece;
          continue;
        }
        const parsedDays = parseDaysListToken(piece, maxDays);
        if (parsedDays.length > 0) {
          days = parsedDays;
        }
      }
      for (const d of days) {
        bucket.allDaysSeen.add(d);
        if (isFirstBiMecUnit(omText)) {
          bucket.unitDaysMap.set(d, {});
        }
      }
      continue;
    }

    // 3D. Standard Day-first table: DIAS | OM | [POSTO/NOME or EFETIVO]
    let dayToken = '';
    let remaining: string[] = [];

    // Check if first chunk is pure day(s) or starts with day + OM glued
    const directDays = parseDaysListToken(texts[0], maxDays);
    if (directDays.length > 0) {
      dayToken = texts[0];
      remaining = texts.slice(1);
    } else {
      const leadingDay = texts[0].match(/^(\d{1,2}(?:\s+a\s+\d{1,2})?)\s+(.+)$/i);
      if (leadingDay) {
        dayToken = leadingDay[1];
        remaining = [leadingDay[2], ...texts.slice(1)];
      } else {
        // Could be a wrapped EFETIVO text line
        if (looksLikeEfetivoText(fullLine) && !bucket.efetivo) {
          bucket.efetivo = fullLine;
        }
        continue;
      }
    }

    const days = parseDaysListToken(dayToken, maxDays);
    if (days.length === 0) continue;

    let omText = '';
    let rawSoldier = '';
    for (const part of remaining) {
      if (looksLikeEfetivoText(part)) {
        if (!bucket.efetivo) bucket.efetivo = part;
        continue;
      }
      if (!omText && isAnyOmText(part)) {
        omText = part;
        continue;
      }
      if (!omText) {
        // Might be OM + Soldier glued together on same chunk
        const glued = part.match(
          /^(.+?(?:\(Es\)|GUEs|B Es Com|Cia C|Pel PE))\s+(.+)$/i
        );
        if (glued) {
          omText = glued[1].trim();
          const tail = glued[2].trim();
          if (looksLikeEfetivoText(tail)) {
            if (!bucket.efetivo) bucket.efetivo = tail;
          } else if (looksLikeSoldierName(tail)) {
            rawSoldier = tail;
          }
          continue;
        }
        omText = part;
        continue;
      }
      if (looksLikeSoldierName(part) || bucket.hasNamedSoldiers) {
        rawSoldier = rawSoldier ? `${rawSoldier} ${part}` : part;
      }
    }

    for (const d of days) {
      bucket.allDaysSeen.add(d);
      if (isFirstBiMecUnit(omText)) {
        bucket.unitDaysMap.set(d, { rawSoldier: rawSoldier || undefined });
      }
    }
  }

  // Merge Carcerária (Reserva) into Carcerária (Sobreaviso) only if both exist and neither has conflicting data,
  // or keep them separate if Reserva has its own 1º BI Mec days.
  const carcerariaMain = buckets.get('carceraria_sobreaviso');
  const carcerariaRes = buckets.get('carceraria_reserva');
  if (carcerariaMain && carcerariaRes && carcerariaRes.unitDaysMap.size === 0) {
    buckets.delete('carceraria_reserva');
  }

  // Build final GuesParsedService array with matched battalion personnel display names
  const services: GuesParsedService[] = [];
  for (const bucket of buckets.values()) {
    const sortedDays = [...bucket.unitDaysMap.entries()].sort((a, b) => a[0] - b[0]);
    const daysForUnit: GuesUnitDay[] = sortedDays.map(([day, info]) => {
      const dateIso = formatDateIso(year, month0, day);
      let matchedDisplay: string | undefined;
      if (info.rawSoldier) {
        const parsedMil = parseMilitaryInput(info.rawSoldier);
        if (parsedMil) {
          const matched = findMatchingPersonnel(
            {
              fullName: parsedMil.fullName,
              warName: parsedMil.warName,
              rank: parsedMil.rank,
            },
            personnel
          );
          matchedDisplay = matched
            ? formatPersonnelDisplay(matched)
            : parsedMil.rank
            ? `${parsedMil.rank} ${parsedMil.warName}`
            : parsedMil.warName;
        } else {
          matchedDisplay = info.rawSoldier.trim();
        }
      }
      return {
        day,
        dateIso,
        rawSoldier: info.rawSoldier,
        matchedDisplay,
      };
    });

    services.push({
      key: bucket.key,
      title: bucket.title,
      canonicalKey: bucket.canonicalKey,
      efetivo: bucket.efetivo,
      daysForUnit,
      totalDaysInDoc: bucket.allDaysSeen.size,
      hasNamedSoldiers: bucket.hasNamedSoldiers || daysForUnit.some((d) => Boolean(d.rawSoldier)),
    });
  }

  return {
    fileName: file.name,
    year,
    month0,
    monthDetectedFromDoc: detected,
    updatedHeader,
    services,
  };
}

/** Matches a parsed GUEs service to 0, 1, or multiple schedule columns currently configured in the app */
function findMatchingTargetsForService(
  service: GuesParsedService,
  schedules: ScheduleModel[]
): GuesMappedTarget[] {
  const targets: GuesMappedTarget[] = [];
  const added = new Set<string>();

  const addTarget = (schedule: ScheduleModel, colId: string, colLabel: string) => {
    const key = `${schedule.id}::${colId}`;
    if (added.has(key)) return;
    added.add(key);
    targets.push({
      scheduleId: schedule.id,
      scheduleName: schedule.name,
      columnId: colId,
      columnLabel: colLabel,
    });
  };

  const ck = service.canonicalKey;

  for (const schedule of schedules) {
    for (const col of schedule.columns) {
      const cid = col.id.toLowerCase();
      const clabel = normalizeMilitaryText(col.label);
      const sname = normalizeMilitaryText(schedule.name);

      // Direct canonical matches
      if (ck === 'aux_sup_dia_cml') {
        if (cid === 'aux_sup_dia_cml' || (clabel.includes('AUX') && clabel.includes('CML'))) {
          addTarget(schedule, col.id, col.label);
        }
      } else if (ck === 'sup_dia_1de') {
        if (
          cid === 'sup_dia_1de' ||
          (clabel.includes('SUP') &&
            clabel.includes('1') &&
            clabel.includes('DE') &&
            !clabel.includes('AUX') &&
            !clabel.includes('REF'))
        ) {
          addTarget(schedule, col.id, col.label);
        }
      } else if (ck === 'aux_sup_dia_1de') {
        if (
          cid === 'aux_sup_dia_1de' ||
          (clabel.includes('AUX') &&
            clabel.includes('1') &&
            clabel.includes('DE') &&
            !clabel.includes('REF'))
        ) {
          addTarget(schedule, col.id, col.label);
        }
      } else if (ck === 'ref_aux_sp_dia_1de') {
        if (
          cid === 'ref_aux_sp_dia_1de' ||
          (clabel.includes('REF') && clabel.includes('AUX') && clabel.includes('1') && clabel.includes('DE'))
        ) {
          addTarget(schedule, col.id, col.label);
        }
      } else if (ck === 'adj_of_dia_1de') {
        if (
          cid === 'adj_of_dia_1de' ||
          (clabel.includes('ADJ') && clabel.includes('1') && clabel.includes('DE'))
        ) {
          addTarget(schedule, col.id, col.label);
        }
      } else if (ck === 'adj_of_dia_gues') {
        if (
          cid === 'adj_of_dia_gues' ||
          (clabel.includes('ADJ') && clabel.includes('GUES'))
        ) {
          addTarget(schedule, col.id, col.label);
        }
      } else if (ck === 'of_dia_gues') {
        if (
          cid === 'of_dia_gues' ||
          (clabel.includes('OF') && clabel.includes('DIA') && clabel.includes('GUES') && !clabel.includes('ADJ'))
        ) {
          addTarget(schedule, col.id, col.label);
        }
      } else if (ck === 'cmt_2_pel_seg') {
        if (
          cid === 'cmt_2_pel_seg' ||
          (clabel.includes('CMT') && clabel.includes('2') && clabel.includes('PEL') && !clabel.includes('REF')) ||
          ((clabel.includes('MOTORISTA') || clabel.includes('SEGURANCA')) &&
            clabel.includes('2') &&
            clabel.includes('PEL') &&
            !clabel.includes('REF'))
        ) {
          addTarget(schedule, col.id, col.label);
        }
      } else if (ck === 'ref_cmt_2_pel_seg') {
        if (
          cid === 'ref_cmt_2_pel_seg' ||
          (clabel.includes('REF') && clabel.includes('2') && clabel.includes('PEL'))
        ) {
          addTarget(schedule, col.id, col.label);
        }
      } else if (ck.startsWith('g_seg_')) {
        const roman = ck.replace('g_seg_', '').toUpperCase();
        const romanRx = new RegExp(`\\bG\\s*SEG\\s*${roman}\\b`);
        if (cid.endsWith(`_g_seg_${roman.toLowerCase()}`) || romanRx.test(clabel)) {
          addTarget(schedule, col.id, col.label);
        }
      } else if (ck === 'carceraria_sobreaviso' || ck === 'carceraria_reserva') {
        if (cid.includes('carceraria') || clabel.includes('CARCERARIA')) {
          addTarget(schedule, col.id, col.label);
        }
      } else if (ck === 'padioleiro_hgerj') {
        if (cid.includes('padioleiro') || clabel.includes('PADIOLEIRO') || clabel.includes('HGERJ')) {
          addTarget(schedule, col.id, col.label);
        }
      } else if (ck === 'corneteiro_dia_gues') {
        if (cid.includes('corneteiro') || clabel.includes('CORNETEIRO')) {
          addTarget(schedule, col.id, col.label);
        }
      } else {
        // Generic matching for newly created custom schedules/columns
        const serviceNorm = normalizeMilitaryText(service.title).replace(/–.*$/, '').trim();
        if (
          cid === ck ||
          (serviceNorm.length >= 6 && (clabel.includes(serviceNorm) || sname.includes(serviceNorm)))
        ) {
          addTarget(schedule, col.id, col.label);
        }
      }
    }
  }

  return targets;
}

/**
 * Checks whether extra EFETIVO sub-roles (e.g., Motorista & Segurança for Cmt 2º Pel Seg)
 * are missing dedicated columns in the site so the admin gets an immediate alert & one-click creation option.
 */
function detectMissingExtraRoles(
  service: GuesParsedService,
  matchedTargets: GuesMappedTarget[],
  schedules: ScheduleModel[]
): GuesMissingRoleSuggestion[] {
  if (service.daysForUnit.length === 0 || !service.efetivo) return [];
  const normEf = normalizeMilitaryText(service.efetivo);
  const suggestions: GuesMissingRoleSuggestion[] = [];

  if (service.canonicalKey === 'cmt_2_pel_seg' || service.canonicalKey === 'ref_cmt_2_pel_seg') {
    const isRef = service.canonicalKey === 'ref_cmt_2_pel_seg';
    const prefix = isRef ? 'Ref 2º Pel Seg' : 'Cmt 2º Pel Seg';
    const allCols = schedules.flatMap((s) =>
      s.columns.map((c) => ({ scheduleId: s.id, labelNorm: normalizeMilitaryText(c.label) }))
    );

    const checkSubRole = (keyword: string, roleLabel: string, suggestedLabel: string) => {
      if (!normEf.includes(keyword)) return;
      const alreadyExists = allCols.some((c) => {
        const hasKeyword = c.labelNorm.includes(keyword);
        const hasPel = c.labelNorm.includes('2') && c.labelNorm.includes('PEL');
        const matchesRef = isRef ? c.labelNorm.includes('REF') : !c.labelNorm.includes('REF');
        return hasKeyword && hasPel && matchesRef;
      });
      if (!alreadyExists) {
        suggestions.push({
          id: `${service.canonicalKey}_${keyword.toLowerCase()}`,
          parentServiceKey: service.key,
          parentServiceTitle: service.title,
          roleLabel,
          suggestedColumnLabel: suggestedLabel,
          suggestedScheduleId: matchedTargets[0]?.scheduleId,
          daysForUnit: service.daysForUnit,
        });
      }
    };

    checkSubRole('MOTORISTA', 'Motorista', `Motorista ${prefix}`);
    checkSubRole('SEGURANCA', 'Segurança', `Segurança ${prefix}`);
  }

  return suggestions;
}

export function matchGuesServicesToSchedules(
  doc: GuesParsedDocument,
  schedules: ScheduleModel[]
): GuesImportPlan {
  const matchedServices: GuesMatchedServiceItem[] = [];
  const unmatchedServices: GuesParsedService[] = [];
  const unmatchedExtraRoles: GuesMissingRoleSuggestion[] = [];
  const otherUnitOnlyServices: GuesParsedService[] = [];

  for (const service of doc.services) {
    const targets = findMatchingTargetsForService(service, schedules);
    if (targets.length > 0) {
      matchedServices.push({ service, targets });
      const missingRoles = detectMissingExtraRoles(service, targets, schedules);
      unmatchedExtraRoles.push(...missingRoles);
    } else if (service.daysForUnit.length > 0) {
      unmatchedServices.push(service);
    } else {
      otherUnitOnlyServices.push(service);
    }
  }

  return {
    matchedServices,
    unmatchedServices,
    unmatchedExtraRoles,
    otherUnitOnlyServices,
  };
}

/**
 * Generates exact per-schedule month entries to apply the imported GUEs schedule:
 * - Only touches columns mapped from the GUEs document (internal battalion columns remain untouched!).
 * - On days where 1º BI Mec (Es) IS scheduled: unlocks the cell (removes 'X', pre-fills soldier if named in PDF, keeps existing typed soldier if already present).
 * - On days where 1º BI Mec (Es) is NOT scheduled: locks the cell with 'X' (sem serviço nosso).
 * - Automatically creates any missing dates for the target month!
 */
export function buildGuesMonthUpdates(params: {
  year: number;
  month0: number;
  selectedItems: GuesMatchedServiceItem[];
  schedules: ScheduleModel[];
  entriesBySchedule: Record<string, ScheduleEntry[]>;
}): GuesScheduleBatchUpdate[] {
  const { year, month0, selectedItems, schedules, entriesBySchedule } = params;
  const daysInMonth = getDaysInMonth(year, month0);

  // Group column instructions by scheduleId -> columnId -> Map<dateIso, { unlocked: boolean; prefill?: string }>
  const instructionsBySchedule = new Map<
    string,
    Map<string, Map<string, { unlocked: boolean; prefill?: string }>>
  >();

  for (const item of selectedItems) {
    const unitDayByIso = new Map<string, GuesUnitDay>();
    for (const d of item.service.daysForUnit) {
      const recalculatedIso = formatDateIso(year, month0, d.day);
      unitDayByIso.set(recalculatedIso, { ...d, dateIso: recalculatedIso });
    }

    for (const target of item.targets) {
      let colMap = instructionsBySchedule.get(target.scheduleId);
      if (!colMap) {
        colMap = new Map();
        instructionsBySchedule.set(target.scheduleId, colMap);
      }
      let dateMap = colMap.get(target.columnId);
      if (!dateMap) {
        dateMap = new Map();
        colMap.set(target.columnId, dateMap);
      }

      for (let day = 1; day <= daysInMonth; day++) {
        const dateIso = formatDateIso(year, month0, day);
        const unitDay = unitDayByIso.get(dateIso);
        const existingInstruction = dateMap.get(dateIso);

        if (unitDay) {
          dateMap.set(dateIso, {
            unlocked: true,
            prefill: unitDay.matchedDisplay || existingInstruction?.prefill,
          });
        } else if (!existingInstruction) {
          dateMap.set(dateIso, { unlocked: false });
        }
      }
    }
  }

  const updates: GuesScheduleBatchUpdate[] = [];

  for (const [scheduleId, colMap] of instructionsBySchedule.entries()) {
    const schedule = schedules.find((s) => s.id === scheduleId);
    if (!schedule) continue;

    const existingEntries = entriesBySchedule[scheduleId] ?? [];
    const existingByDate = new Map(existingEntries.map((e) => [e.date, e]));

    const entriesToSave: ScheduleEntry[] = [];
    let unlockedCells = 0;
    let lockedCells = 0;
    let prefilledCells = 0;
    let newDatesCreated = 0;

    for (let day = 1; day <= daysInMonth; day++) {
      const dateIso = formatDateIso(year, month0, day);
      const existing = existingByDate.get(dateIso);
      const dow = existing?.dayOfWeek ?? getDayOfWeekPt(dateIso);
      const isWeekend = dow === 'Sáb' || dow === 'Dom';

      const nextAssignments: Record<string, string> = existing
        ? { ...existing.assignments }
        : Object.fromEntries(schedule.columns.map((c) => [c.id, '']));

      let rowChanged = !existing;
      if (!existing) newDatesCreated += 1;

      for (const [colId, dateMap] of colMap.entries()) {
        const instr = dateMap.get(dateIso);
        if (!instr) continue;

        const prevVal = (nextAssignments[colId] ?? '').trim();
        let nextVal = prevVal;

        if (instr.unlocked) {
          unlockedCells += 1;
          if (instr.prefill) {
            nextVal = instr.prefill;
            prefilledCells += 1;
          } else if (isNoServiceMarker(prevVal)) {
            nextVal = '';
          }
        } else {
          lockedCells += 1;
          nextVal = NO_SERVICE_MARKER;
        }

        if (nextVal !== prevVal) {
          nextAssignments[colId] = nextVal;
          rowChanged = true;
        }
      }

      if (rowChanged) {
        entriesToSave.push({
          scheduleId: schedule.id,
          date: dateIso,
          dayOfWeek: dow,
          isRedScale: existing ? existing.isRedScale : isWeekend,
          holidayLabel: existing ? existing.holidayLabel : '',
          assignments: nextAssignments,
          notes: existing ? existing.notes : '',
        });
      }
    }

    if (entriesToSave.length > 0) {
      updates.push({
        schedule,
        entriesToSave,
        unlockedCells,
        lockedCells,
        prefilledCells,
        newDatesCreated,
      });
    }
  }

  return updates;
}
