import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  ArrowLeftRight,
  CalendarRange,
  ChevronLeft,
  ChevronRight,
  LayoutGrid,
  Pencil,
  Plus,
  Save,
  Search,
  Table2,
  Trash2,
  Umbrella,
  User,
  X,
} from 'lucide-react';
import { formatFullDatePt, formatShortDatePt } from '../data/initialSchedules';
import { getRestoredSlice, registerSnapshotProvider } from '../lib/autoUpdate';
import {
  buildDynamicMatrix,
  formatIsoDateBrShort,
  formatPersonnelDisplay,
  getEffectiveScaleMode,
  getMonthDateRange,
  getPersonVacationPeriods,
  isVacationPeriod,
  matchesMatrixSheet,
  MATRIX_RANK_SHEETS,
  type MatrixSheetId,
} from '../lib/matrixEngine';
import { SPRING_MODAL, SPRING_TAB, TRANSITION_MICRO } from '../lib/motion';
import {
  BLUEPRINT_LIMITS,
  SCALE_MODE_LABELS,
  type ActiveEventCode,
  type ActivityCode,
  type BlockedPeriod,
  type CalendarDayOverride,
  type MatrixCellData,
  type MatrixPersonnelRow,
  type MissionRecord,
  type PersonnelProfile,
  type PersonnelScaleMode,
  type ScheduleEntry,
  type ScheduleModel,
} from '../types/schedule';

interface DynamicMatrixViewProps {
  personnel: PersonnelProfile[];
  schedules: ScheduleModel[];
  entriesBySchedule: Record<string, ScheduleEntry[]>;
  missions: MissionRecord[];
  calendarDays?: Record<string, CalendarDayOverride>;
  todayIso: string;
  isAdmin?: boolean;
  initialScheduleId?: string;
  initialYear?: number;
  initialMonth0?: number;
  compactModal?: boolean;
  onSaveDayScale?: (date: string, isRedScale: boolean, holidayLabel: string) => Promise<void>;
  onSavePersonScaleMode?: (
    person: PersonnelProfile,
    scaleMode: PersonnelScaleMode
  ) => Promise<void>;
  onSavePersonBlockedPeriods?: (
    person: PersonnelProfile,
    blockedPeriods: BlockedPeriod[]
  ) => Promise<void>;
}

const MONTH_NAMES_PT = [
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

const SCALE_MODE_OPTIONS: PersonnelScaleMode[] = ['both', 'black_only', 'red_only', 'none'];

const BLOCKED_CELL_CLASS =
  'bg-[repeating-linear-gradient(135deg,#2C333A_0px,#2C333A_5px,#1D2228_5px,#1D2228_10px)]';

function getCellBadgeStyle(code: ActivityCode): string {
  switch (code) {
    case 'P':
      return 'bg-[#13281E] text-[#8CC4A7] border-[#2D6248]';
    case 'V':
      return 'bg-[#241214] text-[#FCA5A5] border-[#5A262B]';
    case 'M':
      return 'bg-[#1C1810] text-[#DFBE78] border-[#63512C]';
    case 'R':
      return 'bg-[#102431] text-[#7DD3FC] border-[#275776]';
    case 'F':
      return 'bg-[#050606] text-[#F1F5F3] border-[#3B4741]';
    case 'X':
      return `${BLOCKED_CELL_CLASS} text-[#CBD5E1] border-[#47525E]`;
    default:
      return 'bg-transparent text-[#4B5A53] border-transparent';
  }
}

function getScaleModeShortTag(mode: PersonnelScaleMode): string | null {
  switch (mode) {
    case 'red_only':
      return 'Só V';
    case 'black_only':
      return 'Só P';
    case 'none':
      return 'Disp.';
    default:
      return null;
  }
}

function getEventDotLabel(code: ActiveEventCode): string {
  switch (code) {
    case 'P':
      return 'Escala Preta';
    case 'V':
      return 'Escala Vermelha';
    case 'M':
      return 'Missão';
  }
}

export const DynamicMatrixView: React.FC<DynamicMatrixViewProps> = ({
  personnel,
  schedules,
  entriesBySchedule,
  missions,
  calendarDays,
  todayIso,
  isAdmin = false,
  initialScheduleId,
  initialYear,
  initialMonth0,
  compactModal = false,
  onSaveDayScale,
  onSavePersonScaleMode,
  onSavePersonBlockedPeriods,
}) => {
  const initialDate = useMemo(() => {
    const [y, m] = todayIso.split('-').map(Number);
    return { year: y || 2026, month0: (m || 11) - 1 };
  }, [todayIso]);

  const restoredMatrix = useMemo(
    () =>
      compactModal
        ? null
        : getRestoredSlice<{
            groupMode?: 'service' | 'rank';
            activeSheet?: MatrixSheetId;
            activeScheduleId?: string;
            activeColumnId?: string;
            periodMode?: 'month' | 'custom';
            selectedYear?: number;
            selectedMonth0?: number;
            customStart?: string;
            customEnd?: string;
            searchQuery?: string;
            rankFilter?: string;
            companyFilter?: string;
            mobileDisplay?: 'grid' | 'cards';
            inspectedPersonId?: { personId: string; focusDate?: string } | null;
            editingDay?: { date: string; isRedScale: boolean; holidayLabel: string } | null;
          }>('matrix'),
    [compactModal]
  );

  const defaultGroupMode: 'service' | 'rank' =
    isAdmin || Boolean(initialScheduleId) ? 'service' : 'rank';

  const [groupMode, setGroupMode] = useState<'service' | 'rank'>(
    compactModal
      ? defaultGroupMode
      : restoredMatrix?.groupMode === 'service' || restoredMatrix?.groupMode === 'rank'
      ? restoredMatrix.groupMode
      : defaultGroupMode
  );

  const isServiceMode = groupMode === 'service' && schedules.length > 0;

  const safeInitialSheet: MatrixSheetId = useMemo(() => {
    const candidate = restoredMatrix?.activeSheet;
    if (candidate && MATRIX_RANK_SHEETS.some((s) => s.id === candidate)) {
      return candidate;
    }
    return 'tenentes';
  }, [restoredMatrix?.activeSheet]);

  const [activeSheet, setActiveSheet] = useState<MatrixSheetId>(safeInitialSheet);
  const [activeScheduleId, setActiveScheduleId] = useState<string>(
    initialScheduleId ?? restoredMatrix?.activeScheduleId ?? schedules[0]?.id ?? ''
  );
  const [activeColumnId, setActiveColumnId] = useState<string>(
    restoredMatrix?.activeColumnId ?? 'all'
  );
  const [periodMode, setPeriodMode] = useState<'month' | 'custom'>(
    compactModal ? 'month' : restoredMatrix?.periodMode ?? 'month'
  );
  const [selectedYear, setSelectedYear] = useState<number>(
    initialYear ?? restoredMatrix?.selectedYear ?? initialDate.year
  );
  const [selectedMonth0, setSelectedMonth0] = useState<number>(
    initialMonth0 ?? restoredMatrix?.selectedMonth0 ?? initialDate.month0
  );

  useEffect(() => {
    if (compactModal && initialScheduleId && schedules.some((s) => s.id === initialScheduleId)) {
      setActiveScheduleId(initialScheduleId);
      setActiveColumnId('all');
    }
  }, [compactModal, initialScheduleId, schedules]);

  useEffect(() => {
    if (compactModal && typeof initialYear === 'number') {
      setSelectedYear(initialYear);
    }
  }, [compactModal, initialYear]);

  useEffect(() => {
    if (compactModal && typeof initialMonth0 === 'number') {
      setSelectedMonth0(initialMonth0);
    }
  }, [compactModal, initialMonth0]);

  const initialRange = useMemo(
    () => getMonthDateRange(initialDate.year, initialDate.month0),
    [initialDate]
  );
  const [customStart, setCustomStart] = useState<string>(
    restoredMatrix?.customStart ?? initialRange.startDate
  );
  const [customEnd, setCustomEnd] = useState<string>(
    restoredMatrix?.customEnd ?? initialRange.endDate
  );

  const [searchQuery, setSearchQuery] = useState(restoredMatrix?.searchQuery ?? '');
  const [rankFilter, setRankFilter] = useState(restoredMatrix?.rankFilter ?? 'all');
  const [companyFilter, setCompanyFilter] = useState(restoredMatrix?.companyFilter ?? 'all');
  const [mobileDisplay, setMobileDisplay] = useState<'grid' | 'cards'>(
    restoredMatrix?.mobileDisplay ?? 'grid'
  );
  const [visibleRows, setVisibleRows] = useState(60);

  const activeSheetDef = useMemo(
    () => MATRIX_RANK_SHEETS.find((s) => s.id === activeSheet) ?? MATRIX_RANK_SHEETS[0],
    [activeSheet]
  );

  const activeSchedule = useMemo(
    () => schedules.find((s) => s.id === activeScheduleId) ?? schedules[0] ?? null,
    [schedules, activeScheduleId]
  );

  useEffect(() => {
    if (isServiceMode && schedules.length > 0 && !schedules.some((s) => s.id === activeScheduleId)) {
      setActiveScheduleId(schedules[0].id);
      setActiveColumnId('all');
    }
  }, [isServiceMode, schedules, activeScheduleId]);

  const activeColumn = useMemo(
    () =>
      activeSchedule && activeColumnId !== 'all'
        ? activeSchedule.columns.find((c) => c.id === activeColumnId) ?? null
        : null,
    [activeSchedule, activeColumnId]
  );

  useEffect(() => {
    setVisibleRows(60);
  }, [
    groupMode,
    activeSheet,
    activeScheduleId,
    activeColumnId,
    searchQuery,
    rankFilter,
    companyFilter,
    selectedYear,
    selectedMonth0,
    periodMode,
  ]);

  // Detail modal state (individual soldier history + optional focused date)
  const [inspectedPersonId, setInspectedPersonId] = useState<{
    personId: string;
    focusDate?: string;
  } | null>(restoredMatrix?.inspectedPersonId ?? null);

  // Day Red-Scale override modal (Admin mode)
  const [editingDay, setEditingDay] = useState<{
    date: string;
    isRedScale: boolean;
    holidayLabel: string;
  } | null>(restoredMatrix?.editingDay ?? null);
  const [savingDay, setSavingDay] = useState(false);
  const [savingScaleMode, setSavingScaleMode] = useState(false);
  const [savingVacation, setSavingVacation] = useState(false);
  const [newVacStart, setNewVacStart] = useState('');
  const [newVacEnd, setNewVacEnd] = useState('');
  const [vacFormError, setVacFormError] = useState('');

  const matrixSnapshotRef = useRef({
    groupMode,
    activeSheet,
    activeScheduleId,
    activeColumnId,
    periodMode,
    selectedYear,
    selectedMonth0,
    customStart,
    customEnd,
    searchQuery,
    rankFilter,
    companyFilter,
    mobileDisplay,
    inspectedPersonId,
    editingDay,
  });
  matrixSnapshotRef.current = {
    groupMode,
    activeSheet,
    activeScheduleId,
    activeColumnId,
    periodMode,
    selectedYear,
    selectedMonth0,
    customStart,
    customEnd,
    searchQuery,
    rankFilter,
    companyFilter,
    mobileDisplay,
    inspectedPersonId,
    editingDay,
  };

  useEffect(() => {
    if (compactModal) return;
    return registerSnapshotProvider('matrix', () => matrixSnapshotRef.current);
  }, [compactModal]);

  const sheetCounts = useMemo(() => {
    const activePersonnel = personnel.filter((p) => p.active);
    const counts = {} as Record<MatrixSheetId, number>;
    for (const sheet of MATRIX_RANK_SHEETS) {
      counts[sheet.id] = sheet.ranks
        ? activePersonnel.filter((p) => matchesMatrixSheet(p.rank, sheet)).length
        : activePersonnel.length;
    }
    return counts;
  }, [personnel]);

  const activeRange = useMemo(() => {
    if (periodMode === 'month') {
      return getMonthDateRange(selectedYear, selectedMonth0);
    }
    return { startDate: customStart, endDate: customEnd };
  }, [periodMode, selectedYear, selectedMonth0, customStart, customEnd]);

  const effectiveRankFilter = isServiceMode || activeSheet === 'all' ? rankFilter : 'all';

  const matrix = useMemo(
    () =>
      buildDynamicMatrix({
        personnel,
        schedules,
        entriesBySchedule,
        missions,
        calendarDays,
        startDate: activeRange.startDate,
        endDate: activeRange.endDate,
        filters: {
          searchQuery,
          rankGroup: isServiceMode ? null : activeSheetDef.ranks,
          scheduleFilter:
            isServiceMode && activeSchedule
              ? {
                  scheduleId: activeSchedule.id,
                  columnId: activeColumn ? activeColumn.id : 'all',
                }
              : undefined,
          rankFilter: effectiveRankFilter,
          companyFilter,
        },
      }),
    [
      personnel,
      schedules,
      entriesBySchedule,
      missions,
      calendarDays,
      activeRange.startDate,
      activeRange.endDate,
      searchQuery,
      isServiceMode,
      activeSheetDef.ranks,
      activeSchedule,
      activeColumn,
      effectiveRankFilter,
      companyFilter,
    ]
  );

  const visibleMatrixRows = useMemo(
    () => matrix.rows.slice(0, visibleRows),
    [matrix.rows, visibleRows]
  );

  // Keep inspected modal row reactive whenever personnel/scaleMode or matrix updates
  const inspectedRow = useMemo<{ row: MatrixPersonnelRow; focusDate?: string } | null>(() => {
    if (!inspectedPersonId) return null;
    const found = matrix.rows.find((r) => r.person.id === inspectedPersonId.personId);
    return found ? { row: found, focusDate: inspectedPersonId.focusDate } : null;
  }, [inspectedPersonId, matrix.rows]);

  const stepMonth = (delta: number) => {
    setPeriodMode('month');
    const next = new Date(selectedYear, selectedMonth0 + delta, 1);
    setSelectedYear(next.getFullYear());
    setSelectedMonth0(next.getMonth());
  };

  const yearOptions = useMemo(() => {
    const base = initialDate.year;
    return [base - 1, base, base + 1, base + 2];
  }, [initialDate.year]);

  const handleConfirmDayEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingDay || !onSaveDayScale || savingDay) return;
    setSavingDay(true);
    try {
      await onSaveDayScale(editingDay.date, editingDay.isRedScale, editingDay.holidayLabel);
      setEditingDay(null);
    } finally {
      setSavingDay(false);
    }
  };

  const handleChangeScaleMode = async (person: PersonnelProfile, mode: PersonnelScaleMode) => {
    if (!onSavePersonScaleMode || savingScaleMode || getEffectiveScaleMode(person) === mode) return;
    setSavingScaleMode(true);
    try {
      await onSavePersonScaleMode(person, mode);
    } finally {
      setSavingScaleMode(false);
    }
  };

  const handleAddVacationPeriod = async (person: PersonnelProfile) => {
    if (!onSavePersonBlockedPeriods || savingVacation) return;
    setVacFormError('');
    const start = newVacStart.trim();
    const end = newVacEnd.trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end)) {
      setVacFormError('Informe a data de início e a data de término das férias.');
      return;
    }
    if (end < start) {
      setVacFormError('A data final deve ser igual ou posterior à data inicial.');
      return;
    }
    const existing = person.blockedPeriods ?? [];
    const duplicate = existing.some(
      (b) => isVacationPeriod(b) && b.startDate === start && b.endDate === end
    );
    if (duplicate) {
      setVacFormError('Este período de férias já está cadastrado.');
      return;
    }
    const nextList: BlockedPeriod[] = [
      ...existing,
      {
        id: `vac_${start}_${end}`,
        startDate: start,
        endDate: end,
        scope: 'all',
        reason: 'Férias',
        type: 'vacation',
      },
    ];
    setSavingVacation(true);
    try {
      await onSavePersonBlockedPeriods(person, nextList);
      setNewVacStart('');
      setNewVacEnd('');
    } finally {
      setSavingVacation(false);
    }
  };

  const handleRemoveVacationPeriod = async (
    person: PersonnelProfile,
    target: BlockedPeriod
  ) => {
    if (!onSavePersonBlockedPeriods || savingVacation) return;
    const existing = person.blockedPeriods ?? [];
    const nextList = existing.filter(
      (b) =>
        !(
          b.startDate === target.startDate &&
          b.endDate === target.endDate &&
          (b.reason ?? '') === (target.reason ?? '')
        )
    );
    setSavingVacation(true);
    try {
      await onSavePersonBlockedPeriods(person, nextList);
    } finally {
      setSavingVacation(false);
    }
  };

  const renderCellContent = (cell: MatrixCellData) => {
    if (cell.primaryCode === 'F') {
      return (
        <span
          title={cell.blockedReason ?? 'Férias'}
          aria-label={cell.blockedReason ?? 'Férias'}
          className={`inline-flex items-center justify-center w-full min-w-[44px] h-[28px] px-1.5 rounded-md border font-mono text-[10px] font-bold tracking-wider ${getCellBadgeStyle(
            'F'
          )} select-none`}
        >
          FÉR
        </span>
      );
    }
    if (cell.primaryCode === 'X') {
      return (
        <span
          title={cell.blockedReason ?? 'Não concorre a esta escala'}
          aria-label={cell.blockedReason ?? 'Não concorre'}
          className={`inline-flex items-center justify-center w-full min-w-[44px] h-[28px] rounded-md border ${getCellBadgeStyle(
            'X'
          )} select-none`}
        >
          <span className="w-2.5 h-0.5 rounded-full bg-[#4B5A53]" />
        </span>
      );
    }
    if (cell.primaryCode === 'R' && cell.restDayNumber !== undefined) {
      return (
        <span
          title={`Folga · ${cell.restDayNumber}º dia sem serviço`}
          className="inline-flex items-center justify-center min-w-[26px] h-[26px] px-1.5 rounded-md font-mono text-xs font-semibold tabular-nums text-[#7DD3FC] bg-[#102431] border border-[#275776] select-none"
        >
          {cell.restDayNumber}
        </span>
      );
    }
    if (cell.primaryCode === '—') {
      return <span className="text-[#4B5A53] select-none">—</span>;
    }

    const label = cell.displayLabel || cell.primaryCode;
    const hasMissionOverlay =
      (cell.primaryCode === 'P' || cell.primaryCode === 'V') && cell.codes.includes('M');
    const hasSwap = cell.events.some((ev) => ev.isSwap);

    return (
      <span
        className={`inline-flex flex-col items-center justify-center w-full min-h-[28px] px-1.5 py-0.5 rounded-md border font-mono text-[10px] leading-[1.15] font-bold tracking-tight text-center ${getCellBadgeStyle(
          cell.primaryCode
        )} ${hasSwap ? 'ring-1 ring-[#38BDF8]/80' : ''}`}
      >
        <span className="inline-flex items-center justify-center gap-0.5 break-words">
          {hasSwap && <ArrowLeftRight className="w-2.5 h-2.5 text-[#7DD3FC] shrink-0" />}
          <span>{label}</span>
        </span>
        {hasMissionOverlay && (
          <span className="text-[8px] leading-none text-[#DFBE78] font-semibold mt-0.5">
            +M
          </span>
        )}
      </span>
    );
  };

  const headingTitle = isServiceMode
    ? activeColumn
      ? activeColumn.label
      : activeSchedule?.name ?? 'Escalas de Serviço'
    : activeSheetDef.title;

  return (
    <div className="space-y-5">
      {/* Top Heading & Period Mode Switcher */}
      <div className="flex flex-col md:flex-row md:items-end justify-between gap-4">
        <div className="space-y-1">
          <h1 className="font-display text-2xl font-bold text-[#F1F5F3]">
            Planilha de Folga · {headingTitle}
          </h1>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-[#A4B3AB] font-mono tabular-nums">
            <span className="text-[#DFBE78] font-semibold">
              {matrix.rows.length} {matrix.rows.length === 1 ? 'militar' : 'militares'}
            </span>
            <span aria-hidden="true" className="text-[#4B5A53]">·</span>
            <span>{matrix.dates.length} dias</span>
            {matrix.dates.length > 0 && (
              <>
                <span aria-hidden="true" className="text-[#4B5A53]">·</span>
                <span>
                  {formatShortDatePt(matrix.dates[0].date)} –{' '}
                  {formatShortDatePt(matrix.dates[matrix.dates.length - 1].date)}
                </span>
              </>
            )}
          </div>
        </div>

        {/* Fixed Color Legend */}
        <div
          aria-label="Legenda da planilha"
          className="btl-panel px-3.5 py-2.5 flex flex-wrap items-center gap-x-4 gap-y-2 text-xs"
        >
          <span className="inline-flex items-center gap-1.5 text-[#C8D4CD]">
            <span className="inline-flex items-center justify-center px-1.5 h-5 rounded border font-mono text-[10px] font-bold bg-[#13281E] text-[#8CC4A7] border-[#2D6248]">
              SV
            </span>
            <span>Preta</span>
          </span>
          <span className="inline-flex items-center gap-1.5 text-[#C8D4CD]">
            <span className="inline-flex items-center justify-center px-1.5 h-5 rounded border font-mono text-[10px] font-bold bg-[#241214] text-[#FCA5A5] border-[#5A262B]">
              SV
            </span>
            <span>Vermelha</span>
          </span>
          <span className="inline-flex items-center gap-1.5 text-[#C8D4CD]">
            <span className="inline-flex items-center justify-center w-6 h-5 rounded border font-mono text-[11px] font-bold bg-[#1C1810] text-[#DFBE78] border-[#63512C]">
              M
            </span>
            <span>Missão</span>
          </span>
          <span className="inline-flex items-center gap-1.5 text-[#C8D4CD]">
            <span className="inline-flex items-center justify-center px-1.5 h-5 rounded border font-mono text-[11px] font-semibold bg-[#102431] text-[#7DD3FC] border-[#275776]">
              1 2 3
            </span>
            <span>Folga</span>
          </span>
          <span className="inline-flex items-center gap-1.5 text-[#F1F5F3]">
            <span className="inline-flex items-center justify-center px-1.5 h-5 rounded border font-mono text-[10px] font-bold bg-[#050606] text-[#F1F5F3] border-[#3B4741]">
              FÉR
            </span>
            <span>Férias</span>
          </span>
          <span className="inline-flex items-center gap-1.5 text-[#A4B3AB]">
            <span
              className={`inline-flex items-center justify-center w-6 h-5 rounded border ${BLOCKED_CELL_CLASS} border-[#28352F]`}
            />
            <span>Não concorre</span>
          </span>
          <span className="inline-flex items-center gap-1.5 text-[#A4B3AB]">
            <span className="inline-flex items-center justify-center w-5 h-5 font-mono text-xs font-bold text-[#6E7E76]">
              —
            </span>
            <span>Sem registro</span>
          </span>
        </div>
      </div>

      {/* View Mode Switcher (Por Serviço vs Por Graduação) + Active Selector */}
      <div className="space-y-2.5">
        {schedules.length > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div
              role="group"
              aria-label="Modo de visualização da planilha de folga"
              className="btl-tab-track inline-flex items-center gap-1 p-1"
            >
              <button
                type="button"
                onClick={() => {
                  setGroupMode('service');
                  setRankFilter('all');
                }}
                className={`relative inline-flex items-center min-h-[34px] px-3 py-1 text-xs font-semibold rounded-lg transition-colors cursor-pointer ${
                  isServiceMode ? 'text-[#F1F5F3]' : 'text-[#A4B3AB] hover:text-[#F1F5F3]'
                }`}
              >
                {isServiceMode && (
                  <motion.span
                    layoutId={compactModal ? 'matrix-group-mode-modal' : 'matrix-group-mode'}
                    transition={SPRING_TAB}
                    className="absolute inset-0 rounded-lg bg-[#24533C] border border-[#367657]"
                  />
                )}
                <span className="relative z-10">Por Serviço</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setGroupMode('rank');
                  setRankFilter('all');
                }}
                className={`relative inline-flex items-center min-h-[34px] px-3 py-1 text-xs font-semibold rounded-lg transition-colors cursor-pointer ${
                  !isServiceMode ? 'text-[#F1F5F3]' : 'text-[#A4B3AB] hover:text-[#F1F5F3]'
                }`}
              >
                {!isServiceMode && (
                  <motion.span
                    layoutId={compactModal ? 'matrix-group-mode-modal' : 'matrix-group-mode'}
                    transition={SPRING_TAB}
                    className="absolute inset-0 rounded-lg bg-[#24533C] border border-[#367657]"
                  />
                )}
                <span className="relative z-10">Por Graduação</span>
              </button>
            </div>
            <span className="text-[11px] text-[#8E9E95]">
              {isServiceMode
                ? 'Exibindo folga agrupada por escala / serviço'
                : 'Exibindo folga agrupada por posto / graduação'}
            </span>
          </div>
        )}

        {isServiceMode ? (
          <div className="space-y-2.5">
            <div
              role="tablist"
              aria-label="Planilhas de folga por escala de serviço"
              className="btl-tab-track flex items-center gap-1 overflow-x-auto schedule-scroll p-1"
            >
              {schedules.map((sched) => {
                const isSelected = activeSchedule?.id === sched.id;
                return (
                  <button
                    key={sched.id}
                    type="button"
                    role="tab"
                    aria-selected={isSelected}
                    onClick={() => {
                      setActiveScheduleId(sched.id);
                      setActiveColumnId('all');
                      setRankFilter('all');
                    }}
                    className={`relative inline-flex items-center gap-1.5 min-h-[38px] px-3 py-1.5 text-xs sm:text-[13px] font-medium rounded-lg whitespace-nowrap transition-colors cursor-pointer shrink-0 ${
                      isSelected ? 'text-[#F1F5F3]' : 'text-[#A4B3AB] hover:text-[#F1F5F3]'
                    }`}
                  >
                    {isSelected && (
                      <motion.span
                        layoutId={
                          compactModal ? 'matrix-admin-schedule-tab-modal' : 'matrix-admin-schedule-tab'
                        }
                        transition={SPRING_TAB}
                        className="absolute inset-0 rounded-lg bg-[#1C2521] border border-[#63512C]"
                      />
                    )}
                    <span className="relative z-10">{sched.name}</span>
                    <span
                      className={`relative z-10 font-mono text-[10px] tabular-nums ${
                        isSelected ? 'text-[#DFBE78]' : 'text-[#6E7E76]'
                      }`}
                    >
                      {sched.columns.length}
                    </span>
                  </button>
                );
              })}
            </div>

            {activeSchedule && activeSchedule.columns.length > 1 && (
              <div className="flex items-center gap-1.5 overflow-x-auto schedule-scroll pb-0.5">
                <button
                  type="button"
                  onClick={() => setActiveColumnId('all')}
                  className={`min-h-[32px] px-3 py-1 rounded-lg text-xs font-medium whitespace-nowrap border transition-colors cursor-pointer shrink-0 ${
                    activeColumnId === 'all'
                      ? 'bg-[#24533C] border-[#367657] text-[#F1F5F3]'
                      : 'bg-[#111614] border-[#1F2924] text-[#A4B3AB] hover:text-[#F1F5F3] hover:border-[#374840]'
                  }`}
                >
                  Todos os serviços ({activeSchedule.columns.length})
                </button>
                {activeSchedule.columns.map((col) => {
                  const isSelected = activeColumnId === col.id;
                  return (
                    <button
                      key={col.id}
                      type="button"
                      onClick={() => setActiveColumnId(col.id)}
                      className={`min-h-[32px] px-3 py-1 rounded-lg text-xs font-medium whitespace-nowrap border transition-colors cursor-pointer shrink-0 ${
                        isSelected
                          ? 'bg-[#1C2521] border-[#63512C] text-[#DFBE78]'
                          : 'bg-[#111614] border-[#1F2924] text-[#A4B3AB] hover:text-[#F1F5F3] hover:border-[#374840]'
                      }`}
                    >
                      {col.label}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        ) : (
          <div
            role="tablist"
            aria-label="Planilhas por graduação"
            className="btl-tab-track flex items-center gap-1 overflow-x-auto schedule-scroll p-1"
          >
            {MATRIX_RANK_SHEETS.map((sheet) => {
              const isSelected = activeSheet === sheet.id;
              const count = sheetCounts[sheet.id] ?? 0;
              return (
                <button
                  key={sheet.id}
                  type="button"
                  role="tab"
                  aria-selected={isSelected}
                  onClick={() => {
                    setActiveSheet(sheet.id);
                    if (sheet.id !== 'all') setRankFilter('all');
                  }}
                  className={`relative inline-flex items-center gap-1.5 min-h-[38px] px-3 py-1.5 text-xs sm:text-[13px] font-medium rounded-lg whitespace-nowrap transition-colors cursor-pointer shrink-0 ${
                    isSelected ? 'text-[#F1F5F3]' : 'text-[#A4B3AB] hover:text-[#F1F5F3]'
                  }`}
                >
                  {isSelected && (
                    <motion.span
                      layoutId={compactModal ? 'matrix-rank-sheet-tab-modal' : 'matrix-rank-sheet-tab'}
                      transition={SPRING_TAB}
                      className="absolute inset-0 rounded-lg bg-[#1C2521] border border-[#63512C]"
                    />
                  )}
                  <span className="relative z-10">{sheet.tabLabel}</span>
                  <span
                    className={`relative z-10 font-mono text-[10px] tabular-nums ${
                      isSelected ? 'text-[#DFBE78]' : 'text-[#6E7E76]'
                    }`}
                  >
                    {count}
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* Period Navigation & Filters Bar */}
      <div className="btl-panel p-4 space-y-3">
        <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-3">
          {/* Month Navigation or Custom Range */}
          <div className="flex flex-wrap items-center gap-2">
            <div className="btl-tab-track inline-flex items-center gap-1">
              <button
                type="button"
                onClick={() => setPeriodMode('month')}
                className={`relative min-h-[36px] px-3 py-1.5 text-xs font-medium rounded-lg cursor-pointer ${
                  periodMode === 'month' ? 'text-[#F1F5F3]' : 'text-[#A4B3AB] hover:text-[#F1F5F3]'
                }`}
              >
                {periodMode === 'month' && (
                  <motion.span
                    layoutId="matrix-period-mode"
                    transition={SPRING_TAB}
                    className="absolute inset-0 rounded-lg bg-[#24533C] border border-[#367657]"
                  />
                )}
                <span className="relative z-10">Mês / Ano</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setCustomStart(activeRange.startDate);
                  setCustomEnd(activeRange.endDate);
                  setPeriodMode('custom');
                }}
                className={`relative inline-flex items-center gap-1.5 min-h-[36px] px-3 py-1.5 text-xs font-medium rounded-lg cursor-pointer ${
                  periodMode === 'custom' ? 'text-[#F1F5F3]' : 'text-[#A4B3AB] hover:text-[#F1F5F3]'
                }`}
              >
                {periodMode === 'custom' && (
                  <motion.span
                    layoutId="matrix-period-mode"
                    transition={SPRING_TAB}
                    className="absolute inset-0 rounded-lg bg-[#24533C] border border-[#367657]"
                  />
                )}
                <CalendarRange className="w-3.5 h-3.5 relative z-10" />
                <span className="relative z-10">Personalizado</span>
              </button>
            </div>

            {periodMode === 'month' ? (
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => stepMonth(-1)}
                  aria-label="Mês anterior"
                  className="btl-btn btl-btn-secondary min-w-[40px] min-h-[40px] p-0"
                >
                  <ChevronLeft className="w-4 h-4" />
                </button>
                <select
                  value={selectedMonth0}
                  onChange={(e) => setSelectedMonth0(Number(e.target.value))}
                  aria-label="Mês"
                  className="btl-select w-auto min-h-[40px] px-3 py-1.5 text-xs sm:text-sm"
                >
                  {MONTH_NAMES_PT.map((label, idx) => (
                    <option key={label} value={idx}>
                      {label}
                    </option>
                  ))}
                </select>
                <select
                  value={selectedYear}
                  onChange={(e) => setSelectedYear(Number(e.target.value))}
                  aria-label="Ano"
                  className="btl-select w-auto min-h-[40px] px-3 py-1.5 text-xs sm:text-sm font-mono"
                >
                  {yearOptions.map((yr) => (
                    <option key={yr} value={yr}>
                      {yr}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  onClick={() => stepMonth(1)}
                  aria-label="Próximo mês"
                  className="btl-btn btl-btn-secondary min-w-[40px] min-h-[40px] p-0"
                >
                  <ChevronRight className="w-4 h-4" />
                </button>
              </div>
            ) : (
              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="date"
                  value={customStart}
                  onChange={(e) => setCustomStart(e.target.value)}
                  aria-label="Data inicial"
                  className="btl-input w-auto min-h-[40px] px-2.5 py-1.5 text-xs sm:text-sm font-mono"
                />
                <span className="text-xs text-[#98A89F]">até</span>
                <input
                  type="date"
                  value={customEnd}
                  onChange={(e) => setCustomEnd(e.target.value)}
                  aria-label="Data final"
                  className="btl-input w-auto min-h-[40px] px-2.5 py-1.5 text-xs sm:text-sm font-mono"
                />
              </div>
            )}
          </div>

          {/* Mobile compact toggle */}
          <div className="md:hidden btl-tab-track inline-flex items-center gap-1 self-start">
            <button
              type="button"
              onClick={() => setMobileDisplay('grid')}
              className={`inline-flex items-center gap-1.5 min-h-[34px] px-3 py-1 text-xs font-medium rounded-lg cursor-pointer ${
                mobileDisplay === 'grid'
                  ? 'bg-[#24533C] text-[#F1F5F3]'
                  : 'text-[#A4B3AB]'
              }`}
            >
              <Table2 className="w-3.5 h-3.5" />
              <span>Grade</span>
            </button>
            <button
              type="button"
              onClick={() => setMobileDisplay('cards')}
              className={`inline-flex items-center gap-1.5 min-h-[34px] px-3 py-1 text-xs font-medium rounded-lg cursor-pointer ${
                mobileDisplay === 'cards'
                  ? 'bg-[#24533C] text-[#F1F5F3]'
                  : 'text-[#A4B3AB]'
              }`}
            >
              <LayoutGrid className="w-3.5 h-3.5" />
              <span>Resumo</span>
            </button>
          </div>
        </div>

        {/* Search + Rank + Company Filters */}
        <div className="flex flex-col md:flex-row items-stretch md:items-center gap-2.5">
          <div className="relative flex-1 min-w-0">
            <Search className="w-4 h-4 text-[#C8A45D] absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Pesquisar por nome de guerra..."
              aria-label="Pesquisar por nome de guerra"
              className="btl-input min-h-[40px] pl-10 pr-9 py-1.5"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 text-[#A4B3AB] hover:text-[#F1F5F3] cursor-pointer"
                aria-label="Limpar pesquisa"
              >
                <X className="w-4 h-4" />
              </button>
            )}
          </div>

          {(isServiceMode || activeSheet === 'all') && matrix.availableRanks.length > 1 && (
            <select
              value={rankFilter}
              onChange={(e) => setRankFilter(e.target.value)}
              aria-label="Filtrar por graduação"
              className="btl-select md:w-44 min-h-[40px] px-3 py-1.5"
            >
              <option value="all">Todas graduações</option>
              {matrix.availableRanks.map((r) => (
                <option key={r} value={r}>
                  {r}
                </option>
              ))}
            </select>
          )}

          {matrix.availableCompanies.length > 0 && (
            <select
              value={companyFilter}
              onChange={(e) => setCompanyFilter(e.target.value)}
              aria-label="Filtrar por companhia"
              className="btl-select md:w-44 min-h-[40px] px-3 py-1.5"
            >
              <option value="all">Todas companhias</option>
              {matrix.availableCompanies.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          )}
        </div>
      </div>

      {/* Empty State */}
      {matrix.rows.length === 0 ? (
        <div className="btl-card p-10 text-center space-y-2">
          <User className="w-6 h-6 text-[#C8A45D] mx-auto" />
          <p className="text-sm font-semibold text-[#F1F5F3]">
            {personnel.length === 0
              ? 'Nenhum militar cadastrado no efetivo ainda'
              : 'Nenhum militar encontrado para os filtros aplicados'}
          </p>
          {personnel.length === 0 && (
            <p className="text-xs text-[#A4B3AB] max-w-md mx-auto">
              Os perfis são criados automaticamente conforme os militares forem inseridos nas escalas, missões ou importados na Área Administrativa.
            </p>
          )}
        </div>
      ) : (
        <>
          {/* Mobile Compact Summary Cards (shown on mobile only when 'Resumo' is active) */}
          {mobileDisplay === 'cards' && (
            <div className="md:hidden space-y-3">
              {visibleMatrixRows.map((row) => (
                <button
                  key={row.person.id}
                  type="button"
                  onClick={() => setInspectedPersonId({ personId: row.person.id })}
                  className="btl-home-card w-full p-4 text-left space-y-3 cursor-pointer"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="font-display text-sm font-bold text-[#F1F5F3] truncate">
                        {formatPersonnelDisplay(row.person)}
                      </div>
                      {row.person.company && (
                        <div className="text-[11px] text-[#A4B3AB] mt-0.5">
                          {row.person.company}
                        </div>
                      )}
                    </div>
                    <span className="text-[11px] font-medium text-[#DFBE78] shrink-0">
                      Histórico
                    </span>
                  </div>

                  <div className="grid grid-cols-6 gap-1.5 text-center font-mono tabular-nums text-xs">
                    <div className="rounded-lg bg-[#13281E] border border-[#2D6248] py-1.5">
                      <div className="text-[10px] text-[#8CC4A7]">P</div>
                      <div className="font-bold text-[#F1F5F3]">{row.summary.blackCount}</div>
                    </div>
                    <div className="rounded-lg bg-[#241214] border border-[#5A262B] py-1.5">
                      <div className="text-[10px] text-[#FCA5A5]">V</div>
                      <div className="font-bold text-[#F1F5F3]">{row.summary.redCount}</div>
                    </div>
                    <div className="rounded-lg bg-[#1C1810] border border-[#63512C] py-1.5">
                      <div className="text-[10px] text-[#DFBE78]">M</div>
                      <div className="font-bold text-[#F1F5F3]">{row.summary.missionDays}</div>
                    </div>
                    <div className="rounded-lg bg-[#102431] border border-[#275776] py-1.5">
                      <div className="text-[10px] text-[#7DD3FC]">Folga</div>
                      <div className="font-bold text-[#F1F5F3]">{row.summary.restDays}</div>
                    </div>
                    <div className="rounded-lg bg-[#161D1A] border border-[#28352F] py-1.5">
                      <div className="text-[10px] text-[#A4B3AB]">Emp</div>
                      <div className="font-bold text-[#F1F5F3]">{row.summary.engagedDays}</div>
                    </div>
                    <div className="rounded-lg bg-[#0D1210] border border-[#1F2924] py-1.5">
                      <div className="text-[10px] text-[#6E7E76]">S/R</div>
                      <div className="font-bold text-[#A4B3AB]">
                        {row.summary.unregisteredDays}
                      </div>
                    </div>
                  </div>
                </button>
              ))}
              {matrix.rows.length > visibleRows && (
                <div className="btl-panel p-3 flex flex-wrap items-center justify-between gap-2 text-xs text-[#98A89F]">
                  <span className="font-mono tabular-nums">
                    {visibleMatrixRows.length} de {matrix.rows.length}
                  </span>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setVisibleRows((c) => c + 60)}
                      className="btl-btn btl-btn-secondary min-h-[34px] px-3 py-1 text-xs"
                    >
                      Carregar mais (+60)
                    </button>
                    <button
                      type="button"
                      onClick={() => setVisibleRows(matrix.rows.length)}
                      className="btl-btn btl-btn-secondary min-h-[34px] px-3 py-1 text-xs"
                    >
                      Todos
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Full Dynamic Matrix Table (Desktop always; Mobile when 'Grade' selected) */}
          <div
            className={`${
              mobileDisplay === 'cards' ? 'hidden md:block' : 'block'
            } btl-card overflow-hidden`}
          >
            <div className="overflow-x-auto schedule-scroll">
              <table className="w-full border-collapse text-left">
                <thead>
                  <tr className="bg-[#161D1A] text-[#F1F5F3] border-b border-[#28352F]">
                    <th
                      scope="col"
                      className="sticky left-0 z-20 bg-[#161D1A] px-3.5 py-3 text-xs font-semibold border-r border-[#28352F] whitespace-nowrap min-w-[185px] sm:min-w-[215px]"
                    >
                      Militar
                    </th>

                    {matrix.dates.map((d) => {
                      const isToday = d.date === todayIso;
                      const headerContent = (
                        <>
                          <div className="text-[10px] font-medium leading-none opacity-85 flex items-center justify-center gap-0.5">
                            <span>{d.dayOfWeek}</span>
                            {isAdmin && onSaveDayScale && (
                              <Pencil className="w-2.5 h-2.5 opacity-45 group-hover:opacity-100" />
                            )}
                          </div>
                          <div className="font-mono text-xs font-bold tabular-nums mt-1 leading-none">
                            {d.dayNumber}
                          </div>
                          {d.holidayLabel && (
                            <div className="text-[8px] font-medium truncate max-w-[66px] mt-0.5 text-[#FCA5A5]">
                              {d.holidayLabel}
                            </div>
                          )}
                        </>
                      );

                      return (
                        <th
                          key={d.date}
                          scope="col"
                          title={
                            d.holidayLabel
                              ? `${formatFullDatePt(d.date)} · ${d.holidayLabel}${isAdmin ? ' (clique para editar)' : ''}`
                              : `${formatFullDatePt(d.date)} · ${d.isRedScale ? 'Escala Vermelha' : 'Escala Preta'}${isAdmin ? ' (clique para editar)' : ''}`
                          }
                          className={`p-0 text-center border-r border-[#1F2924] min-w-[68px] sm:min-w-[78px] ${
                            isToday
                              ? 'bg-[#13281E] text-[#8CC4A7]'
                              : d.isRedScale
                              ? 'bg-[#221214] text-[#FCA5A5]'
                              : ''
                          }`}
                        >
                          {isAdmin && onSaveDayScale ? (
                            <button
                              type="button"
                              onClick={() =>
                                setEditingDay({
                                  date: d.date,
                                  isRedScale: d.isRedScale,
                                  holidayLabel: d.holidayLabel,
                                })
                              }
                              className="group w-full h-full px-1.5 py-2.5 cursor-pointer hover:bg-[#1C2521] transition-colors flex flex-col items-center justify-center"
                            >
                              {headerContent}
                            </button>
                          ) : (
                            <div className="px-1.5 py-2.5 flex flex-col items-center justify-center">
                              {headerContent}
                            </div>
                          )}
                        </th>
                      );
                    })}

                    {/* Individual Summary Columns */}
                    <th
                      scope="col"
                      title="Serviços na Escala Preta"
                      className="px-2.5 py-3 text-center text-xs font-mono font-bold text-[#8CC4A7] bg-[#13281E] border-l border-[#28352F] min-w-[42px]"
                    >
                      P
                    </th>
                    <th
                      scope="col"
                      title="Serviços na Escala Vermelha"
                      className="px-2.5 py-3 text-center text-xs font-mono font-bold text-[#FCA5A5] bg-[#221214] border-l border-[#1F2924] min-w-[42px]"
                    >
                      V
                    </th>
                    <th
                      scope="col"
                      title="Dias em Missão"
                      className="px-2.5 py-3 text-center text-xs font-mono font-bold text-[#DFBE78] bg-[#1C1810] border-l border-[#1F2924] min-w-[42px]"
                    >
                      M
                    </th>
                    <th
                      scope="col"
                      title="Dias de Folga Automática no Período"
                      className="px-2.5 py-3 text-center text-[11px] font-mono font-bold text-[#7DD3FC] bg-[#102431] border-l border-[#1F2924] whitespace-nowrap min-w-[52px]"
                    >
                      Folga
                    </th>
                    <th
                      scope="col"
                      title="Dias Empenhados (Serviços + Missões)"
                      className="px-2.5 py-3 text-center text-[11px] font-mono font-semibold text-[#F1F5F3] bg-[#161D1A] border-l border-[#28352F] whitespace-nowrap min-w-[54px]"
                    >
                      Emp.
                    </th>
                    <th
                      scope="col"
                      title="Dias sem Serviço Anterior Registrado"
                      className="px-2.5 py-3 text-center text-[11px] font-mono font-semibold text-[#A4B3AB] bg-[#161D1A] border-l border-[#1F2924] whitespace-nowrap min-w-[58px]"
                    >
                      S/ Reg.
                    </th>
                  </tr>
                </thead>

                <tbody className="divide-y divide-[#1C2521] text-sm">
                  {visibleMatrixRows.map((row) => (
                    <tr
                      key={row.person.id}
                      className="hover:bg-[#161D1A] transition-colors"
                    >
                      {/* Fixed Soldier Column */}
                      <th
                        scope="row"
                        className="sticky left-0 z-10 bg-[#111614] px-3.5 py-2.5 border-r border-[#28352F] whitespace-nowrap text-left font-normal align-middle"
                      >
                        <button
                          type="button"
                          onClick={() => setInspectedPersonId({ personId: row.person.id })}
                          className="w-full text-left group cursor-pointer"
                        >
                          <div className="flex items-center gap-1.5">
                            <span className="text-xs sm:text-[13px] font-semibold text-[#F1F5F3] group-hover:text-[#DFBE78] transition-colors truncate max-w-[155px] sm:max-w-[180px]">
                              {formatPersonnelDisplay(row.person)}
                            </span>
                            {(() => {
                              const tag = getScaleModeShortTag(getEffectiveScaleMode(row.person));
                              return tag ? (
                                <span className="text-[9px] font-mono font-semibold px-1 py-0.5 rounded bg-[#1C1810] text-[#DFBE78] border border-[#63512C]">
                                  {tag}
                                </span>
                              ) : null;
                            })()}
                            {row.summary.vacationDays > 0 && (
                              <span
                                title={`${row.summary.vacationDays} dia(s) de férias neste período`}
                                className="text-[9px] font-mono font-bold px-1.5 py-0.5 rounded bg-[#050606] text-[#F1F5F3] border border-[#3B4741]"
                              >
                                FÉRIAS
                              </span>
                            )}
                            {!row.person.active && (
                              <span className="text-[10px] font-mono text-[#FCA5A5]">
                                (Inat.)
                              </span>
                            )}
                          </div>
                          {row.person.company && (
                            <div className="text-[10px] text-[#6E7E76] truncate">
                              {row.person.company}
                            </div>
                          )}
                        </button>
                      </th>

                      {/* Day Cells */}
                      {matrix.dates.map((d) => {
                        const cell = row.cellsByDate[d.date];
                        const isToday = d.date === todayIso;
                        const hasEvents = cell.events.length > 0;
                        const isBlocked = cell.primaryCode === 'X';
                        const isVacation = cell.primaryCode === 'F';
                        return (
                          <td
                            key={d.date}
                            className={`p-1 text-center border-r border-[#1C2521] align-middle ${
                              isVacation
                                ? 'bg-[#050606]'
                                : isBlocked
                                ? 'bg-[#0D1210]'
                                : isToday
                                ? 'bg-[#13281E]/55'
                                : d.isRedScale
                                ? 'bg-[#221214]/55'
                                : ''
                            }`}
                          >
                            {hasEvents ? (
                              <button
                                type="button"
                                title={cell.events
                                  .map((ev) => {
                                    const folgaNote =
                                      ev.restBeforeDuty !== null && ev.restBeforeDuty !== undefined
                                        ? ` · Folga ${ev.restBeforeDuty}×1`
                                        : '';
                                    if (ev.isGenericImported) {
                                      return `Em serviço (${getEventDotLabel(ev.code)}${folgaNote})`;
                                    }
                                    const swapNote =
                                      ev.isSwap && ev.substituteLabel
                                        ? ` · Troca: ficou ${ev.substituteLabel}`
                                        : '';
                                    return `${ev.detail} — ${ev.label} (${getEventDotLabel(ev.code)}${folgaNote}${swapNote})`;
                                  })
                                  .join(' | ')}
                                onClick={() =>
                                  setInspectedPersonId({
                                    personId: row.person.id,
                                    focusDate: d.date,
                                  })
                                }
                                className="w-full inline-flex items-center justify-center cursor-pointer hover:brightness-110 transition-all"
                              >
                                {renderCellContent(cell)}
                              </button>
                            ) : (
                              renderCellContent(cell)
                            )}
                          </td>
                        );
                      })}

                      {/* Individual Summary Cells */}
                      <td className="px-2 py-2 text-center font-mono text-xs font-bold tabular-nums text-[#8CC4A7] bg-[#13281E]/50 border-l border-[#28352F]">
                        {row.summary.blackCount}
                      </td>
                      <td className="px-2 py-2 text-center font-mono text-xs font-bold tabular-nums text-[#FCA5A5] bg-[#221214]/50 border-l border-[#1F2924]">
                        {row.summary.redCount}
                      </td>
                      <td className="px-2 py-2 text-center font-mono text-xs font-bold tabular-nums text-[#DFBE78] bg-[#1C1810]/50 border-l border-[#1F2924]">
                        {row.summary.missionDays}
                      </td>
                      <td className="px-2 py-2 text-center font-mono text-xs font-bold tabular-nums text-[#7DD3FC] bg-[#102431]/50 border-l border-[#1F2924]">
                        {row.summary.restDays}
                      </td>
                      <td className="px-2 py-2 text-center font-mono text-xs font-bold tabular-nums text-[#F1F5F3] border-l border-[#28352F]">
                        {row.summary.engagedDays}
                      </td>
                      <td className="px-2 py-2 text-center font-mono text-xs tabular-nums text-[#A4B3AB] border-l border-[#1F2924]">
                        {row.summary.unregisteredDays}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {matrix.rows.length > visibleRows && (
              <div className="px-4 py-3 bg-[#0D1210] border-t border-[#1F2924] flex flex-wrap items-center justify-between gap-2 text-xs text-[#A4B3AB]">
                <span className="font-mono tabular-nums">
                  Exibindo {visibleMatrixRows.length} de {matrix.rows.length} militares
                </span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setVisibleRows((c) => c + 60)}
                    className="btl-btn btl-btn-secondary min-h-[34px] px-3 py-1 text-xs"
                  >
                    Carregar mais (+60)
                  </button>
                  <button
                    type="button"
                    onClick={() => setVisibleRows(matrix.rows.length)}
                    className="btl-btn btl-btn-secondary min-h-[34px] px-3 py-1 text-xs"
                  >
                    Mostrar todos ({matrix.rows.length})
                  </button>
                </div>
              </div>
            )}
          </div>
        </>
      )}

      {/* Individual Soldier History Modal */}
      <AnimatePresence>
        {inspectedRow && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={TRANSITION_MICRO}
            className="fixed inset-0 z-50 flex items-center justify-center bg-[#050706]/80 p-4"
            role="dialog"
            aria-modal="true"
            onClick={() => setInspectedPersonId(null)}
          >
            <motion.div
              initial={{ opacity: 0, scale: 0.98, y: 6 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.98, y: 4 }}
              transition={SPRING_MODAL}
              onClick={(e) => e.stopPropagation()}
              className="w-full max-w-lg btl-modal overflow-hidden max-h-[85vh] flex flex-col"
            >
              <div className="px-6 py-4 bg-[#161D1A] border-b border-[#1F2924] flex items-start justify-between gap-4">
                <div className="min-w-0">
                  <h2 className="font-display text-base sm:text-lg font-bold text-[#F1F5F3] truncate">
                    {formatPersonnelDisplay(inspectedRow.row.person)}
                  </h2>
                  <div className="flex flex-wrap items-center gap-x-2 text-xs text-[#A4B3AB] mt-0.5">
                    <span>{inspectedRow.row.person.fullName}</span>
                    {inspectedRow.row.person.company && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span>{inspectedRow.row.person.company}</span>
                      </>
                    )}
                    <span aria-hidden="true">·</span>
                    <span className="text-[#DFBE78]">
                      {SCALE_MODE_LABELS[getEffectiveScaleMode(inspectedRow.row.person)]}
                    </span>
                    {!inspectedRow.row.person.active && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="text-[#FCA5A5]">Cadastro inativo</span>
                      </>
                    )}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setInspectedPersonId(null)}
                  className="p-1.5 text-[#A4B3AB] hover:text-[#F1F5F3] hover:bg-[#1C2521] rounded-lg transition-colors cursor-pointer"
                  aria-label="Fechar histórico individual"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              {/* Admin-only quick scale eligibility switcher + Férias (Período em Preto) */}
              {isAdmin && (onSavePersonScaleMode || onSavePersonBlockedPeriods) && (
                <div className="px-6 py-3.5 bg-[#0D1210] border-b border-[#1F2924] space-y-3">
                  {onSavePersonScaleMode && (
                    <div className="space-y-2">
                      <div className="text-[11px] font-semibold text-[#C8D4CD]">
                        Concorrência de Escala
                      </div>
                      <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5">
                        {SCALE_MODE_OPTIONS.map((mode) => {
                          const active = getEffectiveScaleMode(inspectedRow.row.person) === mode;
                          return (
                            <button
                              key={mode}
                              type="button"
                              disabled={savingScaleMode}
                              onClick={() => void handleChangeScaleMode(inspectedRow.row.person, mode)}
                              className={`px-2.5 py-1.5 rounded-lg text-[11px] font-medium border transition-colors cursor-pointer ${
                                active
                                  ? 'bg-[#1C1810] text-[#DFBE78] border-[#63512C]'
                                  : 'bg-[#111614] text-[#A4B3AB] border-[#1F2924] hover:text-[#F1F5F3]'
                              }`}
                            >
                              {SCALE_MODE_LABELS[mode]}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {onSavePersonBlockedPeriods && (() => {
                    const vacPeriods = getPersonVacationPeriods(inspectedRow.row.person);
                    return (
                      <div className="space-y-2 pt-2.5 border-t border-[#1F2924]">
                        <div className="flex items-center justify-between gap-2">
                          <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-[#F1F5F3]">
                            <span className="inline-block w-3 h-3 rounded bg-[#050606] border border-[#3B4741]" />
                            <Umbrella className="w-3.5 h-3.5 text-[#DFBE78]" />
                            <span>Férias (Período em Preto)</span>
                          </span>
                          {vacPeriods.length > 0 && (
                            <span className="text-[10px] font-mono text-[#A4B3AB]">
                              {vacPeriods.length} período(s)
                            </span>
                          )}
                        </div>

                        {vacPeriods.length > 0 && (
                          <div className="flex flex-wrap gap-1.5">
                            {vacPeriods.map((vac) => (
                              <span
                                key={`${vac.startDate}-${vac.endDate}`}
                                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-[#050606] border border-[#3B4741] text-[11px] font-mono text-[#F1F5F3]"
                              >
                                <span>
                                  {formatIsoDateBrShort(vac.startDate)} a{' '}
                                  {formatIsoDateBrShort(vac.endDate)}
                                </span>
                                <button
                                  type="button"
                                  disabled={savingVacation}
                                  onClick={() =>
                                    void handleRemoveVacationPeriod(inspectedRow.row.person, vac)
                                  }
                                  aria-label={`Remover férias de ${vac.startDate} a ${vac.endDate}`}
                                  className="text-[#A4B3AB] hover:text-[#FCA5A5] cursor-pointer"
                                >
                                  <Trash2 className="w-3 h-3" />
                                </button>
                              </span>
                            ))}
                          </div>
                        )}

                        <div className="grid grid-cols-1 sm:grid-cols-12 gap-2 items-end">
                          <label className="sm:col-span-4 space-y-1 text-[10px] text-[#A4B3AB]">
                            <span>De</span>
                            <input
                              type="date"
                              value={newVacStart}
                              onChange={(e) => {
                                setVacFormError('');
                                setNewVacStart(e.target.value);
                              }}
                              className="btl-input min-h-[34px] px-2 py-1 text-xs font-mono"
                            />
                          </label>
                          <label className="sm:col-span-4 space-y-1 text-[10px] text-[#A4B3AB]">
                            <span>Até</span>
                            <input
                              type="date"
                              value={newVacEnd}
                              onChange={(e) => {
                                setVacFormError('');
                                setNewVacEnd(e.target.value);
                              }}
                              className="btl-input min-h-[34px] px-2 py-1 text-xs font-mono"
                            />
                          </label>
                          <button
                            type="button"
                            disabled={savingVacation || !newVacStart || !newVacEnd}
                            onClick={() => void handleAddVacationPeriod(inspectedRow.row.person)}
                            className="sm:col-span-4 btl-btn btl-btn-secondary min-h-[34px] px-2.5 py-1 text-xs disabled:opacity-50"
                          >
                            <Plus className="w-3.5 h-3.5 text-[#DFBE78]" />
                            <span>{savingVacation ? 'Salvando...' : 'Adicionar férias'}</span>
                          </button>
                        </div>

                        {vacFormError && (
                          <div className="text-[11px] text-[#FCA5A5]">{vacFormError}</div>
                        )}
                      </div>
                    );
                  })()}
                </div>
              )}

              {/* Public read-only vacation banner when soldier has registered vacations */}
              {!isAdmin && (() => {
                const vacPeriods = getPersonVacationPeriods(inspectedRow.row.person);
                if (vacPeriods.length === 0) return null;
                return (
                  <div className="px-6 py-3 bg-[#050606] border-b border-[#28352F] flex flex-wrap items-center gap-2 text-xs">
                    <span className="inline-flex items-center gap-1.5 font-semibold text-[#F1F5F3]">
                      <Umbrella className="w-3.5 h-3.5 text-[#DFBE78]" />
                      <span>Férias:</span>
                    </span>
                    {vacPeriods.map((vac) => (
                      <span
                        key={`${vac.startDate}-${vac.endDate}`}
                        className="px-2 py-0.5 rounded bg-[#111614] border border-[#3B4741] font-mono text-[11px] text-[#F1F5F3]"
                      >
                        {formatIsoDateBrShort(vac.startDate)} a {formatIsoDateBrShort(vac.endDate)}
                      </span>
                    ))}
                  </div>
                );
              })()}

              {/* Individual Period Counters */}
              <div className="px-6 py-4 bg-[#0D1210] border-b border-[#1F2924] grid grid-cols-3 sm:grid-cols-6 gap-2 text-center font-mono tabular-nums">
                <div className="rounded-lg bg-[#13281E] border border-[#2D6248] py-2">
                  <div className="text-[10px] text-[#8CC4A7]">Preta</div>
                  <div className="text-sm font-bold text-[#F1F5F3]">
                    {inspectedRow.row.summary.blackCount}
                  </div>
                </div>
                <div className="rounded-lg bg-[#241214] border border-[#5A262B] py-2">
                  <div className="text-[10px] text-[#FCA5A5]">Vermelha</div>
                  <div className="text-sm font-bold text-[#F1F5F3]">
                    {inspectedRow.row.summary.redCount}
                  </div>
                </div>
                <div className="rounded-lg bg-[#1C1810] border border-[#63512C] py-2">
                  <div className="text-[10px] text-[#DFBE78]">Missões</div>
                  <div className="text-sm font-bold text-[#F1F5F3]">
                    {inspectedRow.row.summary.missionCount}
                  </div>
                </div>
                <div className="rounded-lg bg-[#102431] border border-[#275776] py-2">
                  <div className="text-[10px] text-[#7DD3FC]">Folgas</div>
                  <div className="text-sm font-bold text-[#F1F5F3]">
                    {inspectedRow.row.summary.restDays}
                  </div>
                </div>
                <div className="rounded-lg bg-[#161D1A] border border-[#28352F] py-2">
                  <div className="text-[10px] text-[#C8D4CD]">Empenh.</div>
                  <div className="text-sm font-bold text-[#F1F5F3]">
                    {inspectedRow.row.summary.engagedDays}
                  </div>
                </div>
                <div className="rounded-lg bg-[#111614] border border-[#1F2924] py-2">
                  <div className="text-[10px] text-[#6E7E76]">S/ Reg.</div>
                  <div className="text-sm font-bold text-[#A4B3AB]">
                    {inspectedRow.row.summary.unregisteredDays}
                  </div>
                </div>
              </div>

              {/* Chronological Activities in Selected Period */}
              <div className="p-6 overflow-y-auto flex-1 space-y-3">
                {inspectedRow.row.historyInPeriod.length === 0 ? (
                  <p className="text-sm text-[#A4B3AB] text-center py-6">
                    Nenhuma atividade registrada neste período.
                  </p>
                ) : (
                  <div className="divide-y divide-[#1C2521]">
                    {inspectedRow.row.historyInPeriod.map((item) => {
                      const isFocused = inspectedRow.focusDate === item.date;
                      return (
                        <div
                          key={item.date}
                          className={`py-3 first:pt-0 last:pb-0 space-y-2 ${
                            isFocused ? 'bg-[#1C1810] -mx-3 px-3 rounded-lg border border-[#63512C]' : ''
                          }`}
                        >
                          <div className="font-mono text-xs font-semibold text-[#DFBE78] tabular-nums">
                            {formatFullDatePt(item.date)}
                          </div>
                          <div className="space-y-1.5">
                            {item.events.map((ev, idx) => (
                              <div
                                key={`${ev.source}-${ev.label}-${idx}`}
                                className="flex items-start gap-2.5 text-xs"
                              >
                                <span
                                  className={`inline-flex items-center justify-center min-w-[28px] h-5 px-1.5 rounded border font-mono text-[10px] font-bold shrink-0 ${getCellBadgeStyle(
                                    ev.code
                                  )}`}
                                >
                                  {ev.shortLabel}
                                </span>
                                <div className="min-w-0 flex-1">
                                  {ev.isGenericImported ? (
                                    <>
                                      <span className="font-semibold text-[#F1F5F3]">
                                        Em serviço
                                      </span>
                                      <span className="text-[#4B5A53] mx-1.5">·</span>
                                      <span className="text-[#A4B3AB]">
                                        {getEventDotLabel(ev.code)}
                                      </span>
                                    </>
                                  ) : (
                                    <>
                                      <span className="font-semibold text-[#F1F5F3]">
                                        {ev.detail}
                                      </span>
                                      <span className="text-[#4B5A53] mx-1.5">·</span>
                                      <span className="text-[#A4B3AB]">
                                        {ev.label} ({getEventDotLabel(ev.code)})
                                      </span>
                                    </>
                                  )}
                                  {ev.restBeforeDuty !== null && ev.restBeforeDuty !== undefined && (
                                    <span className="ml-2 inline-flex items-center px-1.5 py-0.5 rounded bg-[#102431] border border-[#275776] font-mono text-[10px] font-semibold text-[#7DD3FC]">
                                      Folga {ev.restBeforeDuty}×1
                                    </span>
                                  )}
                                  {ev.isSwap && ev.substituteLabel && (
                                    <div className="mt-1 inline-flex items-center gap-1.5 px-2 py-0.5 rounded bg-[#102431] border border-[#275776] text-[11px] text-[#7DD3FC]">
                                      <ArrowLeftRight className="w-3 h-3 shrink-0" />
                                      <span>
                                        Troca: ficou <strong>{ev.substituteLabel}</strong> no lugar
                                        (serviço contabilizado para{' '}
                                        {ev.scheduledLabel ||
                                          formatPersonnelDisplay(inspectedRow.row.person)}
                                        )
                                      </span>
                                    </div>
                                  )}
                                </div>
                              </div>
                            ))}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
      {/* Admin Day Scale Editor Modal (Toggle Red Scale directly from Matrix header) */}
      <AnimatePresence>
        {editingDay && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={TRANSITION_MICRO}
            className="fixed inset-0 z-50 flex items-center justify-center bg-[#050706]/80 p-4"
            role="dialog"
            aria-modal="true"
            onClick={() => setEditingDay(null)}
          >
            <motion.form
              initial={{ opacity: 0, scale: 0.98, y: 6 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.98, y: 4 }}
              transition={SPRING_MODAL}
              onClick={(e) => e.stopPropagation()}
              onSubmit={handleConfirmDayEdit}
              className="w-full max-w-sm btl-modal overflow-hidden"
            >
              <div className="px-6 py-4 bg-[#161D1A] border-b border-[#1F2924] flex items-center justify-between">
                <h3 className="font-display text-base font-semibold text-[#F1F5F3]">
                  Configurar Dia
                </h3>
                <button
                  type="button"
                  onClick={() => setEditingDay(null)}
                  className="p-1.5 text-[#A4B3AB] hover:text-[#F1F5F3] hover:bg-[#1C2521] rounded-lg transition-colors cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div className="p-6 space-y-4">
                <div className="font-mono text-sm font-semibold text-[#DFBE78]">
                  {formatFullDatePt(editingDay.date)}
                </div>

                <label className="flex items-center gap-3 p-3 rounded-lg bg-[#0D1210] border border-[#28352F] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={editingDay.isRedScale}
                    onChange={(e) =>
                      setEditingDay({ ...editingDay, isRedScale: e.target.checked })
                    }
                    className="w-4 h-4 accent-[#F87171]"
                  />
                  <span className="text-sm font-medium text-[#F1F5F3]">
                    Dia de Escala Vermelha (V)
                  </span>
                </label>

                <label className="block space-y-1 text-xs font-semibold text-[#C8D4CD]">
                  <span>Feriado / Rótulo (opcional)</span>
                  <input
                    type="text"
                    maxLength={BLUEPRINT_LIMITS.MAX_HOLIDAY_LEN}
                    value={editingDay.holidayLabel}
                    onChange={(e) =>
                      setEditingDay({ ...editingDay, holidayLabel: e.target.value })
                    }
                    placeholder="Ex: Feriado, Ponto Facultativo..."
                    className="btl-input px-3 py-2 font-normal"
                  />
                </label>
              </div>

              <div className="px-6 py-4 bg-[#0D1210] border-t border-[#1F2924] flex justify-end gap-2.5">
                <button
                  type="button"
                  onClick={() => setEditingDay(null)}
                  className="btl-btn btl-btn-secondary text-sm"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  disabled={savingDay}
                  className="btl-btn btl-btn-primary text-sm px-4"
                >
                  <Save className="w-4 h-4" />
                  <span>{savingDay ? 'Salvando...' : 'Salvar'}</span>
                </button>
              </div>
            </motion.form>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
};
