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
  return (
    /(?:^|[^0-9])1\s*[º°O]?\s*B\.?\s*I\.?\s*MEC\b/.test(norm) ||
    /(?:^|[^0-9])1\s*[º°O]?\s*BIMEC\b/.test(norm)
  );
}

function isKnownOtherOm(text: string): boolean {
  const norm = normalizeMilitaryText(text);
  return (
    /(?:^|[^0-9])(?:2|57|11|12|32)\s*[º°O]?\s*B\.?\s*I\.?\s*MTZ/.test(norm) ||
    /(?:^|[^0-9])15\s*[º°O]?\s*R\.?\s*C\.?\s*MEC/.test(norm) ||
    /(?:^|[^0-9])(?:31|21|11|8)\s*[º°O]?\s*G\.?\s*A\.?\s*C/.test(norm) ||
    /(?:^|[^0-9])(?:25|21)\s*[º°O]?\s*B\.?\s*LOG/.test(norm) ||
    /(?:^|[^0-9])1\s*[º°O]?\s*B\.?\s*P\.?\s*E\b/.test(norm) ||
    /(?:^|[^0-9])1\s*[º°O]?\s*B\.?\s*G\b/.test(norm) ||
    /(?:^|[^0-9])1\s*[º°O]?\s*B\.?\s*E\.?\s*CMB\b/.test(norm) ||
    /(?:^|[^0-9])1\s*[º°O]?\s*B\.?\s*ENG\b|\bB\s*ES\s*ENG\b/.test(norm) ||
    /(?:^|[^0-9])9\s*[ªA]?\s*CIA\s*E\.?\s*CMB\b|\bCIA\s*E\.?\s*CMB\b/.test(norm) ||
    /(?:^|[^0-9])9\s*[º°O]?\s*B\.?\s*COM\b|\bB\s*ES\s*COM\b/.test(norm) ||
    /(?:^|[^0-9])1\s*[º°O]?\s*G\.?\s*A\.?\s*A\.?\s*AE\b/.test(norm) ||
    /(?:^|[^0-9])[12]\s*[º°O]?\s*R\.?\s*C\.?\s*G\b/.test(norm) ||
    /(?:^|[^0-9])1\s*[º°O]?\s*D\.?\s*SUP\b/.test(norm) ||
    /\bB\s*ADM\s*AP\b|\bBTL\s*DQBRN\b/.test(norm) ||
    /\bB\s*MNT\b|\bPQ\s*R\s*MNT\b/.test(norm) ||
    /\bCMDO\s*GUES\b|\bCMDO\s*9\s*[ªA]?\s*BDA\b/.test(norm) ||
    /\bCMDO\s*\/\s*CIA\s*C\b/.test(norm) ||
    /\bCIA\s*C\b/.test(norm) ||
    /\bCIA\s*CMDO\b/.test(norm) ||
    /\bBIA\s*C\b/.test(norm) ||
    /(?:^|[^0-9])9\s*[º°O]?\s*PEL\s*PE/.test(norm) ||
    /\b(?:HGERJ|HCE|ESAO|ESIE|ESEFEX|ESEQEX|ESACOSAAE)\b/.test(norm) ||
    /^A\s+CARGO\s+D[OA]/.test(norm)
  );
}

function isAnyOmText(text: string): boolean {
  return isFirstBiMecUnit(text) || isKnownOtherOm(text);
}

function isWeekdayOnlyText(text: string): boolean {
  const norm = normalizeMilitaryText(text).replace(/[.\-()]/g, '').trim();
  return /^(?:SEG|TER|QUA|QUI|SEX|SAB|DOM|SEGUNDA|TERCA|QUARTA|QUINTA|SEXTA|SABADO|DOMINGO|2A|3A|4A|5A|6A|2ª|3ª|4ª|5ª|6ª)(?:\s*FEIRA)?$/.test(
    norm
  );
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

/**
 * Parses day tokens such as:
 * - "14" or "1º"
 * - "1 A 31"
 * - "8, 15, 25 E 29"
 * - Wrapped multi-line fragments like "1, 5, 9, 13," or "e 29" or "1 a 5, 10 e 12"
 * Strictly rejects any token containing OM names, ranks, or EFETIVO text.
 */
function parseDaysListToken(token: string, maxDays: number): number[] {
  let norm = normalizeMilitaryText(token)
    // Normalize ordinal "1º" / "1°" only when NOT followed by military unit/rank keywords
    .replace(/\b(\d{1,2})\s*[º°](?!\s*(?:BI|BIMEC|RC|GAC|PEL|SGT|TEN|BPE|BG|B\s*LOG|DE|BDA))/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();

  if (!norm) return [];
  // Reject immediately if it looks like an OM, rank, or efetivo phrase
  if (isAnyOmText(norm) || looksLikeEfetivoText(norm) || /\b(?:SGT|TEN|CB|SD|MAJ|CAP|SUBTEN|ST|PEL|BI|RC|GAC|LOG|COM|CMDO|CIA|DE)\b/.test(norm)) {
    return [];
  }

  // Strip leading/trailing list punctuation from line wraps ("1, 5, 9," or ", 13 e 17" or "e 29")
  norm = norm
    .replace(/^(?:[,;/]+|E\s+)+/i, '')
    .replace(/(?:[,;/]+|\s+E)+$/i, '')
    .trim();

  if (!norm) return [];

  // Only allow digits, spaces, commas, slashes, hyphens, "A" (range), and "E" (conjunction)
  if (!/^[\d\s,/;\-AE]+$/.test(norm)) {
    return [];
  }

  const days = new Set<number>();
  // Split into comma/semicolon/"E"/slash segments; each segment is either "N" or "N A M" or "N - M"
  const segments = norm
    .split(/\s*(?:,|;|\/|\bE\b)\s*/)
    .map((s) => s.trim())
    .filter(Boolean);

  if (segments.length === 0) return [];

  for (const seg of segments) {
    const rangeMatch = seg.match(/^(\d{1,2})\s*(?:A|-)\s*(\d{1,2})$/);
    if (rangeMatch) {
      const a = Number(rangeMatch[1]);
      const b = Number(rangeMatch[2]);
      if (a >= 1 && b >= a && b <= 31) {
        for (let d = a; d <= Math.min(b, maxDays); d++) days.add(d);
        continue;
      }
      return [];
    }

    if (/^\d{1,2}$/.test(seg)) {
      const n = Number(seg);
      if (n >= 1 && n <= maxDays) {
        days.add(n);
        continue;
      }
      if (n >= 1 && n <= 31) {
        // Valid calendar day beyond this month's max (e.g. 31 in 30-day month) -> ignore safely
        continue;
      }
      return [];
    }

    // Any unrecognized segment invalidates the token as a pure day list
    return [];
  }

  return [...days].sort((a, b) => a - b);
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
      .replace(/\b(\d{1,2})\s*[º°]/g, '$1')
      .match(new RegExp(`^(\\d{1,2})(?:\\s+(?:DE\\s+)?${monthsRx})?(?:\\s+(?:DE\\s+)?(20\\d{2}|\\d{2}))?$`));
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

function isReforcoBannerLine(text: string): boolean {
  const norm = normalizeMilitaryText(text).replace(/[–\-:]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!norm || norm.includes('/')) return false; // Ignore combined "SERVIÇO / REFORÇO" document header
  return (
    norm === 'REFORCO' ||
    norm === 'ESCALA DE REFORCO' ||
    norm === 'SERVICO DE REFORCO' ||
    norm === 'SERVICOS DE REFORCO' ||
    norm === 'PREVISAO DE REFORCO' ||
    /^REFORCO\s+D[EA]\s+ESCALA/.test(norm)
  );
}

function classifyCanonicalServiceKey(rawTitle: string, inReforcoSection = false): string {
  const norm = normalizeMilitaryText(rawTitle);
  const isRef = /\bREFORC|\bREF\.?\b/.test(norm) || inReforcoSection;

  if (/\bAUX(?:ILIAR)?\b/.test(norm) && norm.includes('CML')) return 'aux_sup_dia_cml';
  if (/\bAUX(?:ILIAR)?\b/.test(norm) && norm.includes('1') && norm.includes('DE') && isRef) {
    return 'ref_aux_sp_dia_1de';
  }
  if (/\bAUX(?:ILIAR)?\b/.test(norm) && norm.includes('1') && norm.includes('DE')) {
    return 'aux_sup_dia_1de';
  }
  if (norm.includes('SUPERIOR') && norm.includes('1') && norm.includes('DE')) {
    return 'sup_dia_1de';
  }
  if (norm.includes('ADJ') && norm.includes('1') && norm.includes('DE')) {
    return 'adj_of_dia_1de';
  }
  if (isRef && norm.includes('2') && norm.includes('PEL') && (norm.includes('CMT') || norm.includes('SEG'))) {
    return 'ref_cmt_2_pel_seg';
  }
  if (norm.includes('2') && norm.includes('PEL') && (norm.includes('CMT') || norm.includes('SEG'))) {
    return 'cmt_2_pel_seg';
  }
  if (isRef && norm.includes('3') && norm.includes('PEL') && (norm.includes('CMT') || norm.includes('SEG'))) {
    return 'ref_cmt_3_pel_seg';
  }
  if (norm.includes('3') && norm.includes('PEL') && (norm.includes('CMT') || norm.includes('SEG'))) {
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
    (/\bDIAS?\b/.test(joined) &&
      (/\bOM\b/.test(joined) ||
        /\bOF[\s-]*DE[\s-]*DIA\b/.test(joined) ||
        /\bADJUNTO\b/.test(joined) ||
        /\bEFETIVO\b/.test(joined))) ||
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
  if (/^PAGINA\s+\d+/.test(norm) || /^\d+\s*\/\s*\d+$/.test(norm)) return true;
  return false;
}

function isTitleContinuationLine(text: string): boolean {
  const norm = normalizeMilitaryText(text);
  if (!norm || norm.length > 48) return false;
  if (isAnyOmText(norm) || isTableHeaderRow([norm]) || looksLikeEfetivoText(norm)) return false;
  return (
    /^\(?\s*(?:REFORCO|REF\.?)\s*\)?$/.test(norm) ||
    /^\(?\s*SOBREAVISO\s*\)?$/.test(norm) ||
    /^\(?\s*RESERVA\s*\)?$/.test(norm) ||
    /^[–\-]\s*(?:1\s*[ªA]\s*DE|QG\s*GUES|CML|9\s*[ªA]\s*BDA|REFORC|REF\b)/.test(norm)
  );
}

function isSectionTitleLine(text: string): boolean {
  const norm = normalizeMilitaryText(text);
  if (!norm || isNoiseOrDocumentHeaderLine(norm)) return false;
  if (norm.startsWith('OBS')) return false;
  // Don't mistake a numbered data row, OM row, soldier name, weekday, or EFETIVO text for a section title
  if (/^\d{1,2}\b/.test(norm)) return false;
  if (isAnyOmText(norm)) return false;
  if (isWeekdayOnlyText(norm)) return false;
  if (looksLikeEfetivoText(norm)) return false;
  if (isTableHeaderRow([norm])) return false;

  return (
    norm.includes('SUPERIOR DE DIA') ||
    norm.includes('ADJ AO OF DIA') ||
    norm.includes('ADJUNTO AO OF') ||
    norm.includes('PEL SEG') ||
    norm.includes('G SEG') ||
    norm.includes('POLICIAL DE DIA') ||
    norm.includes('CARCERARIA') ||
    norm.includes('PADIOLEIRO') ||
    norm.includes('MONITORAMENTO') ||
    norm.includes('SERVICO AO QG') ||
    norm.includes('CORNETEIRO') ||
    // Generic fallback for any new uppercase service heading
    (text.length >= 6 &&
      text.length <= 105 &&
      !norm.includes('A CARGO DO') &&
      !looksLikeSoldierName(text) &&
      /(?:SERVICO|ESCALA|REFORCO|OFICIAL|ADJUNTO|GUARDA|COMANDANTE|CMT|SARGENTO|CABO|MOTORISTA|PLANTAO|SOBRE\s*AVISO|DE\s+DIA)/.test(
        norm
      ))
  );
}

function looksLikeEfetivoText(text: string): boolean {
  const norm = normalizeMilitaryText(text);
  return (
    /\d+\s*\((?:UM|UMA|DOIS|DUAS|TRES|QUATRO|CINCO|SEIS|SETE|OITO|NOVE|DEZ)\)/.test(norm) ||
    /\b(?:MOTORISTA|SEGURANCA)\b/.test(norm) ||
    (/\bSGT\b/.test(norm) && /\bCB\b/.test(norm)) ||
    /\bTEN\b.*\b(?:MOT|SEG|SD|CB)\b/.test(norm)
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
  fontSize?: number;
}

interface PositionedRow {
  y: number;
  pageNum?: number;
  chunks: PositionedChunk[];
}

/**
 * Splits a chunk that accidentally contains two adjacent OM labels (e.g. "57º BI Mtz (Es) 1º BI Mec (Es)")
 * into separate positioned sub-chunks proportionally along [xStart, xEnd].
 */
const OM_TOKEN_REGEX =
  /(?:(?:1|2|57|11|12|32)\s*[º°oO]?\s*B\.?\s*I\.?\s*(?:Mec|Mtz)(?:\s*\(Es\))?|15\s*[º°oO]?\s*R\.?\s*C\.?\s*Mec(?:\s*\(Es\))?|31\s*[º°oO]?\s*G\.?\s*A\.?\s*C(?:\s*\(Es\))?|25\s*[º°oO]?\s*B\.?\s*Log(?:\s*\(Es\))?|B\s*Es\s*Com|Cmdo\s*\/?\s*Cia\s*C|Cmdo\s*GUEs|9\s*[º°oO]?\s*Pel\s*PE|1\s*[º°oO]?\s*BPE|Cia\s*C\b)/gi;

function splitMultiOmChunk(chunk: PositionedChunk): PositionedChunk[] {
  const matches = Array.from(chunk.text.matchAll(OM_TOKEN_REGEX));
  if (matches.length <= 1) return [chunk];

  const totalLen = Math.max(1, chunk.text.length);
  const totalWidth = Math.max(1, chunk.xEnd - chunk.xStart);
  const parts: PositionedChunk[] = [];

  for (let i = 0; i < matches.length; i++) {
    const startIdx = i === 0 ? 0 : (matches[i].index ?? 0);
    const endIdx = i + 1 < matches.length ? (matches[i + 1].index ?? totalLen) : totalLen;
    const subText = chunk.text.slice(startIdx, endIdx).trim();
    if (!subText) continue;
    const xStart = chunk.xStart + (startIdx / totalLen) * totalWidth;
    const xEnd = chunk.xStart + (endIdx / totalLen) * totalWidth;
    parts.push({ text: subText, xStart, xEnd, fontSize: chunk.fontSize });
  }

  return parts.length > 0 ? parts : [chunk];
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
      fontSize: number;
    }

    const runs: RawRun[] = [];
    for (const item of content.items) {
      if (!('str' in item)) continue;
      const str = String(item.str ?? '').replace(/\s+/g, ' ');
      if (!str.trim()) continue;
      const transform = item.transform as number[];
      const x = Number(transform[4] ?? 0);
      const y = Number(transform[5] ?? 0);
      const fontSize =
        Math.hypot(Number(transform[0] ?? 0), Number(transform[1] ?? 0)) ||
        Math.abs(Number(transform[3] ?? 10)) ||
        10;
      const width = Number(item.width ?? str.length * fontSize * 0.5);
      runs.push({ str, x, y, width, fontSize });
    }

    // Group runs by visual row with tight font-size-aware vertical tolerance
    runs.sort((a, b) => b.y - a.y || a.x - b.x);
    const pageRows: { y: number; fontSize: number; runs: RawRun[] }[] = [];

    for (const run of runs) {
      const yTol = Math.max(2.6, Math.min(4.0, run.fontSize * 0.36));
      const existing = pageRows.find((r) => Math.abs(r.y - run.y) <= yTol);
      if (existing) {
        existing.runs.push(run);
      } else {
        pageRows.push({ y: run.y, fontSize: run.fontSize, runs: [run] });
      }
    }

    // Sort runs left-to-right and merge only genuinely contiguous intra-cell pieces (never across table cell gaps)
    for (const row of pageRows) {
      row.runs.sort((a, b) => a.x - b.x);
      const chunks: PositionedChunk[] = [];

      for (const run of row.runs) {
        const last = chunks[chunks.length - 1];
        const gap = last ? run.x - last.xEnd : Infinity;
        const refSize = last ? Math.max(last.fontSize ?? 10, run.fontSize) : run.fontSize;
        const maxMergeGap = Math.max(3.0, Math.min(5.8, refSize * 0.52));

        // Never merge a pure OM chunk with a second OM chunk even if tightly spaced
        const wouldMergeTwoOms =
          Boolean(last) && isAnyOmText(last.text) && isAnyOmText(run.str);

        if (last && gap <= maxMergeGap && !wouldMergeTwoOms) {
          const needsSpace = gap > 1.2 && !last.text.endsWith(' ') && !run.str.startsWith(' ');
          last.text = `${last.text}${needsSpace ? ' ' : ''}${run.str}`.replace(/\s+/g, ' ').trim();
          last.xEnd = Math.max(last.xEnd, run.x + run.width);
          last.fontSize = refSize;
        } else {
          chunks.push({
            text: run.str.trim(),
            xStart: run.x,
            xEnd: run.x + run.width,
            fontSize: run.fontSize,
          });
        }
      }

      const finalChunks = chunks.flatMap(splitMultiOmChunk);
      if (finalChunks.length > 0) {
        allRows.push({ y: row.y, pageNum, chunks: finalChunks });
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

interface TableColumnLayout {
  mode: 'standard' | 'om_first' | 'carceraria' | 'qg_gues_multi';
  /** If a table is laid out two-up side-by-side (e.g. DIAS | OM | DIAS | OM), splitX separates left & right halves */
  splitX?: number;
  diasX?: number;
  omX?: number;
  nomeX?: number;
  efetivoX?: number;
  /** For qg_gues_multi */
  diaX?: number;
  semX?: number;
  ofDiaX?: number;
  adjuntoX?: number;
  guardaX?: number;
}

function chunkCenter(c: PositionedChunk): number {
  return (c.xStart + c.xEnd) / 2;
}

function detectHeaderLayout(row: PositionedRow, normLine: string): TableColumnLayout {
  const findChunks = (rx: RegExp) =>
    row.chunks.filter((c) => rx.test(normalizeMilitaryText(c.text)));

  if (
    normLine.includes('OF-DE-DIA') ||
    normLine.includes('OF DE DIA') ||
    (normLine.includes('ADJUNTO') && normLine.includes('GUARDA'))
  ) {
    const findCenter = (rx: RegExp): number | undefined => {
      const c = row.chunks.find((ch) => rx.test(normalizeMilitaryText(ch.text)));
      return c ? chunkCenter(c) : undefined;
    };
    return {
      mode: 'qg_gues_multi',
      diaX: findCenter(/\bDIAS?\b/),
      semX: findCenter(/\b(?:SEM|DIA\s*SEM|SEMANA)\b/),
      ofDiaX: findCenter(/OF[\s-]*DE[\s-]*DIA/) ?? 160,
      adjuntoX: findCenter(/ADJUNTO/) ?? 300,
      guardaX: findCenter(/GUARDA/) ?? 440,
    };
  }

  const diasChunks = findChunks(/\bDIAS?\b/);
  const omChunks = findChunks(/\bOM\b/);
  const nomeChunks = findChunks(/\b(?:NOME|POSTO|GRADUACAO|MILITAR)\b/);
  const efetivoChunks = findChunks(/\bEFETIVO\b/);

  // Detect side-by-side two-up table (e.g. DIAS | OM | DIAS | OM)
  let splitX: number | undefined;
  if (diasChunks.length >= 2 && omChunks.length >= 2) {
    const leftEnd = Math.max(diasChunks[0].xEnd, omChunks[0].xEnd);
    const rightStart = Math.min(diasChunks[1].xStart, omChunks[1].xStart);
    if (rightStart > leftEnd) {
      splitX = (leftEnd + rightStart) / 2;
    }
  }

  const firstOmX = omChunks[0] ? chunkCenter(omChunks[0]) : undefined;
  const firstDiasX = diasChunks[0] ? chunkCenter(diasChunks[0]) : undefined;
  const firstNomeX = nomeChunks[0] ? chunkCenter(nomeChunks[0]) : undefined;
  const firstEfetivoX = efetivoChunks[0] ? chunkCenter(efetivoChunks[0]) : undefined;

  if (
    firstNomeX !== undefined &&
    firstOmX !== undefined &&
    firstDiasX !== undefined &&
    firstOmX < firstDiasX
  ) {
    return {
      mode: 'carceraria',
      omX: firstOmX,
      nomeX: firstNomeX,
      diasX: firstDiasX,
    };
  }

  if (firstOmX !== undefined && firstDiasX !== undefined && firstOmX < firstDiasX) {
    return {
      mode: 'om_first',
      splitX,
      omX: firstOmX,
      diasX: firstDiasX,
      efetivoX: firstEfetivoX,
    };
  }

  return {
    mode: 'standard',
    splitX,
    diasX: firstDiasX,
    omX: firstOmX,
    nomeX: firstNomeX,
    efetivoX: firstEfetivoX,
  };
}

/**
 * Guarded leading day extraction for standard rows when DIAS and OM are glued in one chunk.
 * Rejects ordinal prefixes like "1º BI Mec", "2º BI Mtz", "3º Sgt", "1 (um) Ten", "9º Pel PE".
 */
function extractLeadingDayAndTail(
  rawChunk: string,
  maxDays: number
): { days: number[]; tail: string } | null {
  const trimmed = rawChunk.trim();
  if (!trimmed || looksLikeEfetivoText(trimmed) || isAnyOmText(trimmed)) {
    // Only allow if it explicitly starts with day(s) followed by space and an OM
    const dayThenOm = trimmed.match(
      /^(\d{1,2}(?:\s+a\s+\d{1,2})?)\s+(.+)$/i
    );
    if (!dayThenOm) return null;
    const candidateTail = dayThenOm[2].trim();
    // Reject "1 (um)..." or "1º..." where the digit belongs to a rank/OM/efetivo
    if (/^\(/.test(candidateTail) || /^[º°]/.test(candidateTail)) return null;
    if (!isAnyOmText(candidateTail) && !isWeekdayOnlyText(candidateTail.split(/\s+/)[0] ?? '')) {
      return null;
    }
    const parsedDays = parseDaysListToken(dayThenOm[1], maxDays);
    if (parsedDays.length === 0) return null;
    return { days: parsedDays, tail: candidateTail };
  }

  const m = trimmed.match(/^(\d{1,2}(?:\s+a\s+\d{1,2})?)\s+(.+)$/i);
  if (!m) return null;
  const tail = m[2].trim();
  if (/^\(/.test(tail) || /^[º°]/.test(tail)) return null;
  const parsedDays = parseDaysListToken(m[1], maxDays);
  if (parsedDays.length === 0) return null;
  return { days: parsedDays, tail };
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
  let layout: TableColumnLayout = { mode: 'standard' };
  let justSetTitle = false;
  let reachedObs = false;
  let inReforcoSection = false;

  // Separate continuation contexts for left/right halves (handles two-up tables AND vertically-centered OM cells)
  interface HalfRowContext {
    lastOmWasFirstBiMec: boolean | null;
    lastDays: number[];
    pendingDays: number[];
    pendingSoldier: string;
  }

  const createRowContext = (): HalfRowContext => ({
    lastOmWasFirstBiMec: null,
    lastDays: [],
    pendingDays: [],
    pendingSoldier: '',
  });

  let leftCtx: HalfRowContext = createRowContext();
  let rightCtx: HalfRowContext = createRowContext();

  const flushPendingToLastOm = (ctx: HalfRowContext, bucket: InternalSectionBucket | undefined) => {
    if (ctx.pendingDays.length === 0) return;
    if (bucket && ctx.lastOmWasFirstBiMec !== null) {
      for (const d of ctx.pendingDays) {
        bucket.allDaysSeen.add(d);
        if (ctx.lastOmWasFirstBiMec) {
          bucket.unitDaysMap.set(d, { rawSoldier: ctx.pendingSoldier || undefined });
        }
      }
      ctx.lastDays = [...ctx.pendingDays];
    }
    ctx.pendingDays = [];
    ctx.pendingSoldier = '';
  };

  const resetAllRowContexts = () => {
    const activeBucket = currentCanonical ? buckets.get(currentCanonical) : undefined;
    flushPendingToLastOm(leftCtx, activeBucket);
    flushPendingToLastOm(rightCtx, activeBucket);
    leftCtx = createRowContext();
    rightCtx = createRowContext();
  };

  const processStandardHalf = (
    halfChunks: PositionedChunk[],
    bucket: InternalSectionBucket,
    halfLayout: TableColumnLayout,
    ctx: HalfRowContext
  ) => {
    const texts = halfChunks.map((c) => c.text.trim()).filter(Boolean);
    if (texts.length === 0) return;
    const fullHalf = texts.join(' ').trim();

    if (texts.length === 1 && looksLikeEfetivoText(texts[0])) {
      if (!bucket.efetivo) bucket.efetivo = texts[0];
      return;
    }

    // Extract day(s), OM, soldier, efetivo using header X positions when available
    let days: number[] = [];
    let omText = '';
    let rawSoldier = '';

    const hasColumnPositions =
      halfLayout.diasX !== undefined &&
      halfLayout.omX !== undefined &&
      halfLayout.splitX === undefined;

    if (hasColumnPositions && halfChunks.length >= 2) {
      const colAnchors: { key: 'dias' | 'om' | 'nome' | 'efetivo'; x: number }[] = [
        { key: 'dias', x: halfLayout.diasX! },
        { key: 'om', x: halfLayout.omX! },
      ];
      if (halfLayout.nomeX !== undefined) colAnchors.push({ key: 'nome', x: halfLayout.nomeX });
      if (halfLayout.efetivoX !== undefined) {
        colAnchors.push({ key: 'efetivo', x: halfLayout.efetivoX });
      }

      const dayParts: string[] = [];
      const omParts: string[] = [];
      const nomeParts: string[] = [];
      const efParts: string[] = [];

      for (const ch of halfChunks) {
        const txt = ch.text.trim();
        if (!txt || isWeekdayOnlyText(txt)) continue;
        const cx = chunkCenter(ch);
        let best = colAnchors[0];
        let bestDist = Math.abs(cx - best.x);
        for (let i = 1; i < colAnchors.length; i++) {
          const d = Math.abs(cx - colAnchors[i].x);
          if (d < bestDist) {
            bestDist = d;
            best = colAnchors[i];
          }
        }
        if (looksLikeEfetivoText(txt)) {
          efParts.push(txt);
        } else if (best.key === 'dias') {
          const direct = parseDaysListToken(txt, maxDays);
          if (direct.length > 0) {
            dayParts.push(txt);
          } else {
            const split = extractLeadingDayAndTail(txt, maxDays);
            if (split) {
              dayParts.push(split.days.join(', '));
              omParts.push(split.tail);
            } else if (isAnyOmText(txt)) {
              omParts.push(txt);
            }
          }
        } else if (best.key === 'om') {
          const glued = txt.match(/^(.+?(?:\(Es\)|GUEs|B Es Com|Cia C|Pel PE))\s+(.+)$/i);
          if (glued) {
            omParts.push(glued[1].trim());
            const tail = glued[2].trim();
            if (looksLikeEfetivoText(tail)) efParts.push(tail);
            else if (looksLikeSoldierName(tail) || bucket.hasNamedSoldiers) nomeParts.push(tail);
          } else {
            omParts.push(txt);
          }
        } else if (best.key === 'nome') {
          nomeParts.push(txt);
        } else {
          efParts.push(txt);
        }
      }

      if (efParts.length > 0 && !bucket.efetivo) {
        bucket.efetivo = efParts.join(' ');
      }
      if (dayParts.length > 0) {
        days = parseDaysListToken(dayParts.join(', '), maxDays);
      }
      omText = omParts.join(' ').trim();
      rawSoldier = nomeParts.join(' ').trim();
    } else {
      // Positional order parsing (handles two-up halves and DOCX/TXT tables cleanly)
      let remaining: string[] = [];
      const directDays = parseDaysListToken(texts[0], maxDays);
      if (directDays.length > 0) {
        days = directDays;
        remaining = texts.slice(1);
      } else {
        const leading = extractLeadingDayAndTail(texts[0], maxDays);
        if (leading) {
          days = leading.days;
          remaining = [leading.tail, ...texts.slice(1)];
        } else {
          // No leading days: could be continuation line (OM-only centered cell, efetivo, or soldier name)
          if (looksLikeEfetivoText(fullHalf)) {
            if (!bucket.efetivo) bucket.efetivo = fullHalf;
            return;
          }
          if (isAnyOmText(fullHalf)) {
            remaining = texts;
          } else if (
            ctx.lastOmWasFirstBiMec &&
            ctx.lastDays.length > 0 &&
            bucket.hasNamedSoldiers &&
            looksLikeSoldierName(fullHalf)
          ) {
            for (const d of ctx.lastDays) {
              const prev = bucket.unitDaysMap.get(d);
              if (prev && !prev.rawSoldier) {
                bucket.unitDaysMap.set(d, { rawSoldier: fullHalf });
              }
            }
            return;
          } else {
            return;
          }
        }
      }

      for (const part of remaining) {
        if (!part || isWeekdayOnlyText(part)) continue;
        if (looksLikeEfetivoText(part)) {
          if (!bucket.efetivo) bucket.efetivo = part;
          continue;
        }
        if (!omText && isAnyOmText(part)) {
          omText = part;
          continue;
        }
        if (!omText) {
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
    }

    // Case 1: Days-only line (no OM on this visual row).
    // Buffer it so we know whether the next row is a vertically-centered OM or a fresh complete row!
    if (days.length > 0 && !omText) {
      ctx.pendingDays = [...ctx.pendingDays, ...days];
      if (rawSoldier && !ctx.pendingSoldier) ctx.pendingSoldier = rawSoldier;
      return;
    }

    // Case 2: OM-only line (vertically centered OM cell in Word-exported PDF).
    // Consume buffered pendingDays under THIS new OM!
    if (days.length === 0 && omText) {
      const isUnit = isFirstBiMecUnit(omText);
      ctx.lastOmWasFirstBiMec = isUnit;
      if (ctx.pendingDays.length > 0) {
        const soldier = rawSoldier || ctx.pendingSoldier || undefined;
        for (const d of ctx.pendingDays) {
          bucket.allDaysSeen.add(d);
          if (isUnit) {
            bucket.unitDaysMap.set(d, { rawSoldier: soldier });
          }
        }
        ctx.lastDays = [...ctx.pendingDays];
        ctx.pendingDays = [];
        ctx.pendingSoldier = '';
      }
      return;
    }

    // Case 3: Complete row (both days AND OM present).
    // Any buffered pendingDays belonged to the PREVIOUS row's wrapped continuation -> flush them first!
    if (days.length > 0 && omText) {
      flushPendingToLastOm(ctx, bucket);
      const isUnit = isFirstBiMecUnit(omText);
      ctx.lastOmWasFirstBiMec = isUnit;
      ctx.lastDays = days;
      for (const d of days) {
        bucket.allDaysSeen.add(d);
        if (isUnit) {
          bucket.unitDaysMap.set(d, { rawSoldier: rawSoldier || undefined });
        }
      }
    }
  };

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

    // 0. Check standalone REFORÇO section divider banner
    if (isReforcoBannerLine(fullLine)) {
      resetAllRowContexts();
      inReforcoSection = true;
      justSetTitle = false;
      continue;
    }

    // 1. Check if this line is a Table Header row
    if (isTableHeaderRow(texts)) {
      justSetTitle = false;
      resetAllRowContexts();
      layout = detectHeaderLayout(row, normLine);

      if (layout.mode === 'qg_gues_multi') {
        getOrCreateBucket(buckets, 'Oficial de Dia ao QG GUEs', 'of_dia_gues');
        getOrCreateBucket(buckets, 'Adjunto ao QG GUEs', 'adj_of_dia_gues');
        getOrCreateBucket(buckets, 'Guarda ao QG GUEs', 'guarda_qg_gues');
      } else if (currentSectionTitle) {
        const b = getOrCreateBucket(buckets, currentSectionTitle, currentCanonical || undefined);
        if (
          normLine.includes('POSTO') ||
          normLine.includes('GRADUACAO') ||
          normLine.includes('NOME')
        ) {
          b.hasNamedSoldiers = true;
        }
      }
      continue;
    }

    // 2. Check if this line is a continuation of the section title immediately above (e.g. "(REFORÇO)")
    if (justSetTitle && isTitleContinuationLine(fullLine)) {
      const prevKey = currentCanonical;
      const prevBucket = prevKey ? buckets.get(prevKey) : undefined;
      currentSectionTitle = `${currentSectionTitle} ${fullLine}`.replace(/\s+/g, ' ').trim();
      const nextCanonical = classifyCanonicalServiceKey(currentSectionTitle, inReforcoSection);
      if (
        prevBucket &&
        prevKey !== nextCanonical &&
        prevBucket.allDaysSeen.size === 0 &&
        prevBucket.unitDaysMap.size === 0
      ) {
        buckets.delete(prevKey);
      }
      currentCanonical = nextCanonical;
      const b = getOrCreateBucket(buckets, currentSectionTitle, currentCanonical);
      b.title = currentSectionTitle;
      if (
        currentCanonical === 'carceraria_sobreaviso' ||
        currentCanonical === 'carceraria_reserva'
      ) {
        layout = { mode: 'carceraria' };
        b.hasNamedSoldiers = true;
      }
      continue;
    }

    // 3. Check if this line is a Section Title (supports titles split across any number of text runs!)
    if (isSectionTitleLine(fullLine)) {
      resetAllRowContexts();
      currentSectionTitle = fullLine;
      currentCanonical = classifyCanonicalServiceKey(fullLine, inReforcoSection);
      justSetTitle = true;

      if (currentCanonical === 'servico_qg_gues_multi') {
        layout = { mode: 'qg_gues_multi' };
      } else if (
        currentCanonical === 'carceraria_sobreaviso' ||
        currentCanonical === 'carceraria_reserva'
      ) {
        layout = { mode: 'carceraria' };
        const b = getOrCreateBucket(buckets, currentSectionTitle, currentCanonical);
        b.hasNamedSoldiers = true;
      } else {
        layout = { mode: 'standard' };
        getOrCreateBucket(buckets, currentSectionTitle, currentCanonical);
      }
      continue;
    }

    justSetTitle = false;

    // 4. Parse table data rows according to layout.mode
    if (!currentSectionTitle) continue;

    // 4A. Multi-column SERVIÇO AO QG GUEs-9ªBda Inf Mtz
    if (layout.mode === 'qg_gues_multi') {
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

      // Extract OM chunks while strictly excluding weekday tokens (SEG/TER/QUA...)
      const colChunks: PositionedChunk[] = [];
      const restOfFirst = firstChunk.text.slice(dayMatch[0].length).trim();
      if (restOfFirst && !isWeekdayOnlyText(restOfFirst)) {
        const strippedWeekday = restOfFirst
          .replace(/^(?:SEG|TER|QUA|QUI|SEX|S[AÁ]B|DOM)\.?\s+/i, '')
          .trim();
        if (strippedWeekday && !isWeekdayOnlyText(strippedWeekday)) {
          colChunks.push({
            text: strippedWeekday,
            xStart: firstChunk.xStart + 30,
            xEnd: firstChunk.xEnd,
          });
        }
      }
      for (let i = 1; i < row.chunks.length; i++) {
        const ch = row.chunks[i];
        if (isWeekdayOnlyText(ch.text)) continue;
        // Skip chunks clearly positioned in the DIA or SEM column
        if (
          layout.semX !== undefined &&
          layout.ofDiaX !== undefined &&
          Math.abs(chunkCenter(ch) - layout.semX) < Math.abs(chunkCenter(ch) - layout.ofDiaX) &&
          !isAnyOmText(ch.text)
        ) {
          continue;
        }
        colChunks.push(ch);
      }

      const ofDiaX = layout.ofDiaX;
      const adjuntoX = layout.adjuntoX;
      const guardaX = layout.guardaX;

      if (ofDiaX !== undefined && adjuntoX !== undefined && guardaX !== undefined && colChunks.length > 0) {
        for (const chunk of colChunks) {
          const center = chunkCenter(chunk);
          const distOf = Math.abs(center - ofDiaX);
          const distAdj = Math.abs(center - adjuntoX);
          const distGda = Math.abs(center - guardaX);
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

    // 4B. Carcerária table: OM | NOME | DIAS (e.g. "57º BI Mtz (Es) | 3º Sgt MYLENA SANTOS | 7 a 14 Dez 26")
    if (layout.mode === 'carceraria') {
      const omText = texts[0] ?? '';
      const dateChunk = texts[texts.length - 1] ?? '';
      const soldierChunk = texts.length >= 3 ? texts.slice(1, -1).join(' ') : '';
      const days = parseDateRangeIntoTargetMonthDays(dateChunk, year, month0);
      if (days.length > 0) {
        const isUnit = isFirstBiMecUnit(omText);
        leftCtx.lastOmWasFirstBiMec = isUnit;
        for (const d of days) {
          bucket.allDaysSeen.add(d);
          if (isUnit) {
            bucket.unitDaysMap.set(d, { rawSoldier: soldierChunk || undefined });
          }
        }
      }
      continue;
    }

    // 4C. OM-first table (e.g. Cmt 3º PEL SEG: "B Es Com | 8, 15, 25 e 29 | 1 (um) Ten...")
    if (layout.mode === 'om_first') {
      if (texts.length === 1 && looksLikeEfetivoText(texts[0])) {
        if (!bucket.efetivo) bucket.efetivo = texts[0];
        continue;
      }

      // Separate OM, days, and efetivo cleanly (supporting vertically-centered OM cells)
      const firstIsOm = isAnyOmText(texts[0]);
      const firstIsPureDays = !firstIsOm && parseDaysListToken(texts[0], maxDays).length > 0;

      if (firstIsPureDays) {
        const contDays: number[] = [];
        for (const piece of texts) {
          if (looksLikeEfetivoText(piece)) {
            if (!bucket.efetivo) bucket.efetivo = piece;
            continue;
          }
          contDays.push(...parseDaysListToken(piece, maxDays));
        }
        if (contDays.length > 0) {
          leftCtx.pendingDays = [...leftCtx.pendingDays, ...contDays];
        }
        continue;
      }

      const rowDays: number[] = [];
      for (const piece of texts.slice(1)) {
        if (looksLikeEfetivoText(piece)) {
          if (!bucket.efetivo) bucket.efetivo = piece;
          continue;
        }
        rowDays.push(...parseDaysListToken(piece, maxDays));
      }

      const isUnitRow = isFirstBiMecUnit(texts[0]);
      if (rowDays.length === 0) {
        // OM-only centered cell -> assign buffered pendingDays to THIS new OM
        leftCtx.lastOmWasFirstBiMec = isUnitRow;
        if (leftCtx.pendingDays.length > 0) {
          for (const d of leftCtx.pendingDays) {
            bucket.allDaysSeen.add(d);
            if (isUnitRow) bucket.unitDaysMap.set(d, {});
          }
          leftCtx.lastDays = [...leftCtx.pendingDays];
          leftCtx.pendingDays = [];
        }
      } else {
        // Complete OM + days row -> flush any previous row's continuation days first
        flushPendingToLastOm(leftCtx, bucket);
        leftCtx.lastOmWasFirstBiMec = isUnitRow;
        leftCtx.lastDays = rowDays;
        for (const d of rowDays) {
          bucket.allDaysSeen.add(d);
          if (isUnitRow) {
            bucket.unitDaysMap.set(d, {});
          }
        }
      }
      continue;
    }

    // 4D. Standard Day-first table: DIAS | OM | [POSTO/NOME or EFETIVO] (supports two-up side-by-side layout)
    if (layout.splitX !== undefined) {
      const leftChunks = row.chunks.filter((c) => chunkCenter(c) < layout.splitX!);
      const rightChunks = row.chunks.filter((c) => chunkCenter(c) >= layout.splitX!);
      if (leftChunks.length > 0) processStandardHalf(leftChunks, bucket, layout, leftCtx);
      if (rightChunks.length > 0) processStandardHalf(rightChunks, bucket, layout, rightCtx);
    } else {
      processStandardHalf(row.chunks, bucket, layout, leftCtx);
    }
  }

  // Flush any trailing buffered wrapped days at end of document
  resetAllRowContexts();

  // Merge Carcerária (Reserva) into Carcerária (Sobreaviso) only if Reserva has 0 days for 1º BI Mec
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

const INTERNAL_BATTALION_COLUMN_IDS = new Set([
  'of_dia',
  'adj_of_dia',
  'cmt_gda_btl',
  'cb_vila_of',
  'cb_gda_btl',
  'apoio_spa',
  'tec_enfermagem_spa',
]);

const EXTERNAL_GUES_COLUMN_IDS = new Set([
  'aux_sup_dia_cml',
  'sup_dia_1de',
  'aux_sup_dia_1de',
  'ref_aux_sp_dia_1de',
  'cmt_2_pel_seg',
  'ref_cmt_2_pel_seg',
  'of_dia_gues',
  'adj_of_dia_gues',
  'adj_of_dia_1de',
  'padioleiro_hgerj',
  'carceraria_sobreaviso',
  'corneteiro_dia_gues',
]);

function isExternalGuesColumn(colId: string, colLabel: string): boolean {
  const cid = colId.toLowerCase();
  if (INTERNAL_BATTALION_COLUMN_IDS.has(cid)) return false;
  if (EXTERNAL_GUES_COLUMN_IDS.has(cid) || cid.includes('_g_seg_')) return true;

  const norm = normalizeMilitaryText(colLabel);
  return (
    /\bCML\b/.test(norm) ||
    /\bGUES\b/.test(norm) ||
    /\b1\s*[ªA]?\s*DE\b/.test(norm) ||
    /\bPEL\s*SEG\b/.test(norm) ||
    /\bG\s*SEG\b/.test(norm) ||
    /\bHGERJ\b/.test(norm) ||
    /\bCARCERARIA\b/.test(norm) ||
    /\bCORNETEIRO\b/.test(norm) ||
    /\bPADIOLEIRO\b/.test(norm) ||
    /\bREF(?:ORC|\.|\s)/.test(norm)
  );
}

export function matchGuesServicesToSchedules(
  doc: GuesParsedDocument,
  schedules: ScheduleModel[]
): GuesImportPlan {
  const matchedServices: GuesMatchedServiceItem[] = [];
  const unmatchedServices: GuesParsedService[] = [];
  const unmatchedExtraRoles: GuesMissingRoleSuggestion[] = [];
  const otherUnitOnlyServices: GuesParsedService[] = [];
  const coveredColumnKeys = new Set<string>();

  for (const service of doc.services) {
    const targets = findMatchingTargetsForService(service, schedules);
    if (targets.length > 0) {
      matchedServices.push({ service, targets });
      for (const t of targets) {
        coveredColumnKeys.add(`${t.scheduleId}::${t.columnId}`);
      }
      const missingRoles = detectMissingExtraRoles(service, targets, schedules);
      unmatchedExtraRoles.push(...missingRoles);
    } else if (service.daysForUnit.length > 0) {
      unmatchedServices.push(service);
    } else {
      otherUnitOnlyServices.push(service);
    }
  }

  // Ensure every external GUEs / 1ª DE / CML / Reforço column NOT mentioned in this month's document
  // (e.g. Ref Cmt 2º Pel Seg when no Reforço was ordered) is explicitly locked with X rather than left open!
  for (const schedule of schedules) {
    for (const col of schedule.columns) {
      const colKey = `${schedule.id}::${col.id}`;
      if (coveredColumnKeys.has(colKey)) continue;
      if (!isExternalGuesColumn(col.id, col.label)) continue;

      coveredColumnKeys.add(colKey);
      matchedServices.push({
        service: {
          key: `absent_${schedule.id}_${col.id}`,
          title: `${col.label} (Não previsto neste documento)`,
          canonicalKey: col.id.toLowerCase(),
          efetivo: '',
          daysForUnit: [],
          totalDaysInDoc: 0,
          hasNamedSoldiers: false,
        },
        targets: [
          {
            scheduleId: schedule.id,
            scheduleName: schedule.name,
            columnId: col.id,
            columnLabel: col.label,
          },
        ],
      });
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
