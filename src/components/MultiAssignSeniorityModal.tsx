import React, { useEffect, useMemo, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  ArrowDown,
  ArrowDownUp,
  ArrowUp,
  Ban,
  Check,
  Clock,
  Lock,
  Search,
  TableProperties,
  Trash2,
  Users,
  X,
} from 'lucide-react';
import { formatFullDatePt, formatShortDatePt } from '../data/initialSchedules';
import {
  comparePersonnelBySeniority,
  computeRestOrderCandidates,
  doesPersonBelongToSchedule,
  findMatchingPersonnel,
  formatPersonnelDisplay,
  isNoServiceMarker,
  normalizeMilitaryText,
  parseDutyCell,
  parseProgressiveSearchQuery,
  scoreProgressivePersonnelMatch,
  sortMilitaryRanks,
} from '../lib/matrixEngine';
import { SPRING_MODAL, TRANSITION_MICRO } from '../lib/motion';
import type {
  CalendarDayOverride,
  MissionRecord,
  PersonnelProfile,
  ScheduleEntry,
  ScheduleModel,
} from '../types/schedule';

interface MultiAssignSeniorityModalProps {
  isOpen: boolean;
  onClose: () => void;
  schedule: ScheduleModel | null;
  schedules: ScheduleModel[];
  entry: ScheduleEntry | null;
  personnel: PersonnelProfile[];
  entriesBySchedule: Record<string, ScheduleEntry[]>;
  missions: MissionRecord[];
  calendarDays: Record<string, CalendarDayOverride>;
  onApply: (date: string, assignmentsPatch: Record<string, string>) => void;
  onOpenFullFolga?: () => void;
}

export const MultiAssignSeniorityModal: React.FC<MultiAssignSeniorityModalProps> = ({
  isOpen,
  onClose,
  schedule,
  schedules,
  entry,
  personnel,
  entriesBySchedule,
  missions,
  calendarDays,
  onApply,
  onOpenFullFolga,
}) => {
  const [searchQuery, setSearchQuery] = useState('');
  const [sortMode, setSortMode] = useState<'rest' | 'seniority'>('rest');
  const [selectedRankFilter, setSelectedRankFilter] = useState<string>('schedule');
  const [selectedPeople, setSelectedPeople] = useState<PersonnelProfile[]>([]);
  const [autoSortBySeniority, setAutoSortBySeniority] = useState(true);

  const activePersonnel = useMemo(
    () => personnel.filter((p) => p.active).sort(comparePersonnelBySeniority),
    [personnel]
  );

  // Split columns into open (assignable) and locked ('X' - sem serviço 1º BI Mec)
  const { openColumns, lockedColumnIds } = useMemo(() => {
    if (!schedule || !entry) {
      return { openColumns: [], lockedColumnIds: new Set<string>() };
    }
    const locked = new Set<string>();
    const open = [];
    for (const col of schedule.columns) {
      const val = entry.assignments[col.id] ?? '';
      if (isNoServiceMarker(val)) {
        locked.add(col.id);
      } else {
        open.push(col);
      }
    }
    return { openColumns: open, lockedColumnIds: locked };
  }, [schedule, entry]);

  const scheduleMembersCount = useMemo(() => {
    if (!schedule) return 0;
    return activePersonnel.filter((p) => doesPersonBelongToSchedule(p, schedule)).length;
  }, [activePersonnel, schedule]);

  const availableRanks = useMemo(
    () =>
      sortMilitaryRanks(
        Array.from(new Set(activePersonnel.map((p) => p.rank.trim()).filter(Boolean)))
      ),
    [activePersonnel]
  );

  // Hydrate initial selection strictly from open (non-X) column assignments when opening
  useEffect(() => {
    if (!isOpen || !schedule || !entry) return;
    setSearchQuery('');
    setAutoSortBySeniority(true);
    setSelectedRankFilter(scheduleMembersCount > 0 ? 'schedule' : 'all');

    const initial: PersonnelProfile[] = [];
    const seenIds = new Set<string>();
    for (const col of openColumns) {
      const raw = entry.assignments[col.id] ?? '';
      if (!raw.trim() || isNoServiceMarker(raw)) continue;
      const parsed = parseDutyCell(raw);
      if (parsed.scheduledPerson) {
        const matched = findMatchingPersonnel(
          {
            fullName: parsed.scheduledPerson.fullName,
            warName: parsed.scheduledPerson.warName,
            rank: parsed.scheduledPerson.rank,
          },
          activePersonnel
        );
        if (matched && !seenIds.has(matched.id) && initial.length < openColumns.length) {
          seenIds.add(matched.id);
          initial.push(matched);
        }
      }
    }
    setSelectedPeople(initial);
  }, [isOpen, schedule, entry, activePersonnel, openColumns, scheduleMembersCount]);

  const selectedIds = useMemo(() => new Set(selectedPeople.map((p) => p.id)), [selectedPeople]);

  const restCandidatesMap = useMemo(() => {
    if (!isOpen || !entry) return new Map();
    const list = computeRestOrderCandidates({
      personnel: activePersonnel,
      entriesBySchedule,
      schedules,
      schedule,
      missions,
      calendarDays,
      targetDate: entry.date,
      isRedScale: entry.isRedScale,
      query: '',
      rankFilter: 'all',
    });
    return new Map(list.map((c) => [c.person.id, c]));
  }, [isOpen, entry, activePersonnel, entriesBySchedule, schedules, schedule, missions, calendarDays]);

  const filteredCandidates = useMemo(() => {
    if (!isOpen || !entry) return [];
    const parsedQuery = parseProgressiveSearchQuery(searchQuery);
    const rawNorm = normalizeMilitaryText(searchQuery);

    const pool = activePersonnel.filter((p) => {
      if (selectedRankFilter === 'schedule' && schedule) {
        if (!doesPersonBelongToSchedule(p, schedule)) return false;
      } else if (selectedRankFilter !== 'all' && selectedRankFilter !== 'schedule') {
        if (p.rank !== selectedRankFilter) return false;
      }
      if (!rawNorm) return true;
      return scoreProgressivePersonnelMatch(p, parsedQuery) > 0;
    });

    const enriched = pool.map((person) => ({
      person,
      rest: restCandidatesMap.get(person.id),
      queryScore: rawNorm ? scoreProgressivePersonnelMatch(person, parsedQuery) : 0,
    }));

    if (rawNorm) {
      enriched.sort(
        (a, b) =>
          b.queryScore - a.queryScore || comparePersonnelBySeniority(a.person, b.person)
      );
    } else if (sortMode === 'seniority') {
      enriched.sort((a, b) => comparePersonnelBySeniority(a.person, b.person));
    } else {
      enriched.sort((a, b) => {
        const ra = a.rest;
        const rb = b.rest;
        if (!ra || !rb) return comparePersonnelBySeniority(a.person, b.person);
        if (ra.eligibleForScale !== rb.eligibleForScale) return ra.eligibleForScale ? -1 : 1;
        if (ra.busyOnTargetDate !== rb.busyOnTargetDate) return ra.busyOnTargetDate ? 1 : -1;
        const da = ra.daysSinceLastDuty === null ? 99999 : ra.daysSinceLastDuty;
        const db = rb.daysSinceLastDuty === null ? 99999 : rb.daysSinceLastDuty;
        if (da !== db) return db - da;
        return comparePersonnelBySeniority(a.person, b.person);
      });
    }

    return enriched;
  }, [
    isOpen,
    entry,
    schedule,
    activePersonnel,
    searchQuery,
    selectedRankFilter,
    sortMode,
    restCandidatesMap,
  ]);

  const maxSlots = openColumns.length;

  const toggleSelectPerson = (person: PersonnelProfile) => {
    setSelectedPeople((prev) => {
      const exists = prev.some((p) => p.id === person.id);
      if (exists) {
        return prev.filter((p) => p.id !== person.id);
      }
      if (prev.length >= maxSlots) return prev;
      const next = [...prev, person];
      if (autoSortBySeniority) {
        next.sort(comparePersonnelBySeniority);
      }
      return next;
    });
  };

  const moveAssignedSlot = (idx: number, direction: -1 | 1) => {
    const targetIdx = idx + direction;
    if (targetIdx < 0 || targetIdx >= selectedPeople.length) return;
    setAutoSortBySeniority(false);
    setSelectedPeople((prev) => {
      const next = [...prev];
      const [moved] = next.splice(idx, 1);
      next.splice(targetIdx, 0, moved);
      return next;
    });
  };

  const handleReorderBySeniority = () => {
    setAutoSortBySeniority(true);
    setSelectedPeople((prev) => [...prev].sort(comparePersonnelBySeniority));
  };

  const handleConfirm = () => {
    if (!schedule || !entry) return;
    const patch: Record<string, string> = {};

    // Map selectedPeople[0..k] onto openColumns[0..k] (preserving any existing swap if same scheduled person)
    openColumns.forEach((col, idx) => {
      const person = selectedPeople[idx];
      if (!person) {
        patch[col.id] = '';
        return;
      }
      const nextDisplay = formatPersonnelDisplay(person);
      const currentRaw = entry.assignments[col.id] ?? '';
      const parsed = parseDutyCell(currentRaw);
      if (
        parsed.isSwap &&
        parsed.scheduledLabel &&
        normalizeMilitaryText(parsed.scheduledLabel) === normalizeMilitaryText(nextDisplay)
      ) {
        patch[col.id] = currentRaw;
      } else {
        patch[col.id] = nextDisplay;
      }
    });

    onApply(entry.date, patch);
    onClose();
  };

  return (
    <AnimatePresence>
      {isOpen && schedule && entry && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={TRANSITION_MICRO}
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#050706]/80 p-3 sm:p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="multi-assign-title"
          onClick={onClose}
        >
          <motion.div
            initial={{ opacity: 0, scale: 0.98, y: 6 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.98, y: 4 }}
            transition={SPRING_MODAL}
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-4xl btl-modal overflow-hidden max-h-[90vh] flex flex-col"
          >
            {/* Header */}
            <div className="px-5 sm:px-6 py-4 bg-[#161D1A] border-b border-[#1F2924] flex items-center justify-between gap-3 shrink-0">
              <div className="flex items-center gap-2.5 min-w-0">
                <span className="inline-flex items-center justify-center w-9 h-9 rounded-lg bg-[#13281E] border border-[#2D6248] text-[#DFBE78] shrink-0">
                  <Users className="w-4 h-4" />
                </span>
                <div className="min-w-0">
                  <h3
                    id="multi-assign-title"
                    className="font-display text-base font-semibold text-[#F1F5F3] truncate"
                  >
                    Escalar por Antiguidade · {formatFullDatePt(entry.date)}
                  </h3>
                  <p className="text-xs text-[#A4B3AB] truncate">
                    {schedule.name} ·{' '}
                    <span className="font-mono text-[#DFBE78]">
                      {selectedPeople.length}/{maxSlots}{' '}
                      {maxSlots === 1 ? 'vaga aberta' : 'vagas abertas'}
                    </span>
                    {lockedColumnIds.size > 0 && (
                      <span className="text-[#94A3B8]">
                        {' '}
                        · {lockedColumnIds.size} bloqueada(s) com X
                      </span>
                    )}
                  </p>
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                {onOpenFullFolga && (
                  <button
                    type="button"
                    onClick={onOpenFullFolga}
                    title="Abrir planilha completa de folga em pop-up sem sair desta tela"
                    className="btl-btn btl-btn-gold min-h-[34px] px-3 py-1 text-xs"
                  >
                    <TableProperties className="w-3.5 h-3.5" />
                    <span>Ver mais</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={onClose}
                  className="p-1.5 text-[#A4B3AB] hover:text-[#F1F5F3] hover:bg-[#1C2521] rounded-lg cursor-pointer"
                  aria-label="Fechar seleção múltipla"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            {maxSlots === 0 ? (
              <div className="p-8 text-center space-y-2">
                <Lock className="w-6 h-6 text-[#6E7E76] mx-auto" />
                <p className="text-sm font-semibold text-[#F1F5F3]">
                  Todas as funções desta data estão marcadas com X (sem serviço do 1º BI Mec)
                </p>
                <p className="text-xs text-[#A4B3AB]">
                  Libere manualmente uma célula na tabela caso precise escalar alguém nesta data.
                </p>
              </div>
            ) : (
              /* Two-Column Body */
              <div className="grid grid-cols-1 lg:grid-cols-12 flex-1 min-h-0 overflow-hidden">
                {/* Left Pane: Personnel Picker */}
                <div className="lg:col-span-7 border-b lg:border-b-0 lg:border-r border-[#1F2924] flex flex-col min-h-0 max-h-[44vh] lg:max-h-none">
                  <div className="p-4 space-y-2.5 bg-[#0D1210] border-b border-[#1F2924] shrink-0">
                    <div className="flex items-center gap-2">
                      <div className="relative flex-1">
                        <Search className="w-4 h-4 text-[#C8A45D] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                        <input
                          type="search"
                          value={searchQuery}
                          onChange={(e) => setSearchQuery(e.target.value)}
                          placeholder="Digitar nome ou graduação..."
                          className="btl-input min-h-[38px] pl-9 pr-3 py-1.5 text-xs sm:text-sm"
                        />
                      </div>

                      <div className="btl-tab-track inline-flex items-center gap-0.5 shrink-0">
                        <button
                          type="button"
                          onClick={() => setSortMode('rest')}
                          className={`px-2.5 py-1.5 rounded text-[11px] font-medium cursor-pointer transition-colors ${
                            sortMode === 'rest'
                              ? 'bg-[#24533C] text-[#F1F5F3]'
                              : 'text-[#A4B3AB] hover:text-[#F1F5F3]'
                          }`}
                        >
                          Folga
                        </button>
                        <button
                          type="button"
                          onClick={() => setSortMode('seniority')}
                          className={`px-2.5 py-1.5 rounded text-[11px] font-medium cursor-pointer transition-colors ${
                            sortMode === 'seniority'
                              ? 'bg-[#24533C] text-[#F1F5F3]'
                              : 'text-[#A4B3AB] hover:text-[#F1F5F3]'
                          }`}
                        >
                          Antiguidade
                        </button>
                      </div>
                    </div>

                    {/* Rank & Schedule Filter Chips */}
                    <div className="flex items-center gap-1 overflow-x-auto pb-0.5 schedule-scroll">
                      {scheduleMembersCount > 0 && (
                        <button
                          type="button"
                          onClick={() => setSelectedRankFilter('schedule')}
                          className={`px-2.5 py-1 rounded text-[11px] font-medium whitespace-nowrap cursor-pointer border transition-colors ${
                            selectedRankFilter === 'schedule'
                              ? 'bg-[#1C2521] text-[#DFBE78] border-[#63512C]'
                              : 'bg-[#111614] text-[#A4B3AB] border-[#1F2924] hover:text-[#F1F5F3]'
                          }`}
                        >
                          Da escala ({scheduleMembersCount})
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => setSelectedRankFilter('all')}
                        className={`px-2.5 py-1 rounded text-[11px] font-medium whitespace-nowrap cursor-pointer border transition-colors ${
                          selectedRankFilter === 'all'
                            ? 'bg-[#1C2521] text-[#DFBE78] border-[#63512C]'
                            : 'bg-[#111614] text-[#A4B3AB] border-[#1F2924] hover:text-[#F1F5F3]'
                        }`}
                      >
                        Todos
                      </button>
                      {availableRanks.map((rank) => (
                        <button
                          key={rank}
                          type="button"
                          onClick={() => setSelectedRankFilter(rank)}
                          className={`px-2.5 py-1 rounded text-[11px] font-medium whitespace-nowrap cursor-pointer border transition-colors ${
                            selectedRankFilter === rank
                              ? 'bg-[#1C2521] text-[#DFBE78] border-[#63512C]'
                              : 'bg-[#111614] text-[#A4B3AB] border-[#1F2924] hover:text-[#F1F5F3]'
                          }`}
                        >
                          {rank}
                        </button>
                      ))}
                    </div>

                    {selectedPeople.length >= maxSlots && maxSlots > 0 && (
                      <div className="px-2.5 py-1.5 rounded-md bg-[#1C1810] border border-[#63512C] text-[11px] text-[#DFBE78] flex items-center justify-between gap-2">
                        <span>
                          Limite atingido: {selectedPeople.length}/{maxSlots}{' '}
                          {maxSlots === 1 ? 'vaga aberta' : 'vagas abertas'} neste dia
                          {lockedColumnIds.size > 0
                            ? ` (${lockedColumnIds.size} bloqueada(s) com X)`
                            : ''}
                          .
                        </span>
                      </div>
                    )}
                  </div>

                  {/* Candidates List */}
                  <div className="flex-1 overflow-y-auto schedule-scroll divide-y divide-[#1C2521]">
                    {filteredCandidates.length === 0 ? (
                      <div className="p-6 text-center text-xs text-[#A4B3AB]">
                        Nenhum militar encontrado para o filtro atual.
                      </div>
                    ) : (
                      filteredCandidates.slice(0, 180).map(({ person, rest }) => {
                        const isSelected = selectedIds.has(person.id);
                        const disabledAdd = !isSelected && selectedPeople.length >= maxSlots;
                        return (
                          <button
                            key={person.id}
                            type="button"
                            disabled={disabledAdd}
                            onClick={() => toggleSelectPerson(person)}
                            className={`w-full px-4 py-2.5 text-left flex items-center justify-between gap-2.5 text-xs transition-colors ${
                              isSelected
                                ? 'bg-[#13281E] text-[#F1F5F3]'
                                : disabledAdd
                                ? 'opacity-45 cursor-not-allowed'
                                : 'hover:bg-[#161D1A] text-[#F1F5F3] cursor-pointer'
                            }`}
                          >
                            <div className="flex items-center gap-2.5 min-w-0">
                              <span
                                className={`w-5 h-5 rounded flex items-center justify-center border shrink-0 ${
                                  isSelected
                                    ? 'bg-[#24533C] border-[#C8A45D] text-[#F1F5F3]'
                                    : 'bg-[#0D1210] border-[#28352F] text-transparent'
                                }`}
                              >
                                <Check className="w-3.5 h-3.5" />
                              </span>
                              <span className="font-mono text-[10px] text-[#6E7E76] w-8 shrink-0 tabular-nums">
                                {person.seniorityOrder ? `#${person.seniorityOrder}` : '—'}
                              </span>
                              <div className="min-w-0">
                                <div className="font-semibold truncate">
                                  {formatPersonnelDisplay(person)}
                                </div>
                                {person.fullName.toUpperCase() !== person.warName.toUpperCase() && (
                                  <div className="text-[10px] text-[#6E7E76] truncate">
                                    {person.fullName}
                                  </div>
                                )}
                              </div>
                            </div>

                            <div className="text-right shrink-0 max-w-[195px]">
                              {rest && !rest.eligibleForScale ? (
                                rest.isOnVacation ? (
                                  <span
                                    title={rest.ineligibleReason || 'Em férias'}
                                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-[#050606] border border-[#3B4741] text-[10px] font-mono font-bold text-[#F1F5F3]"
                                  >
                                    <span>FÉRIAS</span>
                                  </span>
                                ) : (
                                  <span className="inline-flex items-center gap-1 text-[10px] text-[#FCA5A5]">
                                    <Ban className="w-3 h-3 shrink-0" />
                                    <span>{rest.ineligibleReason || 'Não concorre'}</span>
                                  </span>
                                )
                              ) : rest && rest.busyOnTargetDate ? (
                                <span className="text-[10px] text-[#DFBE78]">
                                  {rest.busyReason}
                                </span>
                              ) : rest ? (
                                (() => {
                                  const lastDate = rest.lastDutyDate ?? rest.lastAnyDutyDate;
                                  const lastLabel = rest.lastDutyLabel ?? rest.lastAnyDutyLabel;
                                  const folgaText =
                                    rest.daysSinceLastDuty === null
                                      ? 'Sem serviço'
                                      : rest.daysSinceLastDuty === 0
                                      ? '0 dias (Dobra)'
                                      : rest.daysSinceLastDuty === 1
                                      ? '1 dia de folga'
                                      : `${rest.daysSinceLastDuty} dias de folga`;
                                  const lastSummary = lastDate
                                    ? `Últ: ${formatShortDatePt(lastDate)}${
                                        lastLabel ? ` · ${lastLabel}` : ''
                                      }`
                                    : 'Sem registro anterior';
                                  return (
                                    <div>
                                      <div
                                        className={`font-mono text-[11px] font-bold tabular-nums ${
                                          rest.daysSinceLastDuty === 0
                                            ? 'text-[#FCA5A5]'
                                            : 'text-[#8CC4A7]'
                                        }`}
                                      >
                                        {folgaText}
                                      </div>
                                      <div
                                        title={lastSummary}
                                        className="text-[10px] text-[#A4B3AB] truncate"
                                      >
                                        {lastSummary}
                                      </div>
                                    </div>
                                  );
                                })()
                              ) : (
                                <span className="inline-flex items-center gap-1 text-[10px] text-[#8CC4A7]">
                                  <Clock className="w-3 h-3" />
                                  <span>Sem serviço</span>
                                </span>
                              )}
                            </div>
                          </button>
                        );
                      })
                    )}
                  </div>
                </div>

                {/* Right Pane: Distribution Preview by Seniority */}
                <div className="lg:col-span-5 flex flex-col min-h-0 bg-[#111614]">
                  <div className="px-4 py-3 bg-[#161D1A] border-b border-[#1F2924] flex items-center justify-between gap-2 shrink-0">
                    <div>
                      <div className="text-xs font-semibold text-[#F1F5F3]">
                        Distribuição nos Serviços
                      </div>
                      <div className="text-[11px] text-[#A4B3AB]">
                        Mais antigo no 1º serviço → mais moderno no último
                      </div>
                    </div>
                    <button
                      type="button"
                      disabled={selectedPeople.length < 2}
                      onClick={handleReorderBySeniority}
                      title="Ordenar selecionados pela antiguidade oficial"
                      className="btl-btn btl-btn-secondary min-h-[30px] px-2.5 py-1 text-[11px] shrink-0"
                    >
                      <ArrowDownUp className="w-3 h-3 text-[#DFBE78]" />
                      <span>Antiguidade</span>
                    </button>
                  </div>

                  <div className="flex-1 overflow-y-auto schedule-scroll p-4 space-y-2">
                    {schedule.columns.map((col) => {
                      if (lockedColumnIds.has(col.id)) {
                        return (
                          <div
                            key={col.id}
                            className="px-3 py-2.5 rounded-lg border border-[#47525E] bg-[repeating-linear-gradient(135deg,#2C333A_0px,#2C333A_6px,#1D2228_6px,#1D2228_12px)] flex items-center justify-between gap-2 select-none"
                          >
                            <div className="min-w-0">
                              <div className="text-[11px] font-semibold text-[#CBD5E1] truncate">
                                {col.label}
                              </div>
                              <div className="inline-flex items-center gap-1 text-[11px] font-mono font-bold text-[#94A3B8] mt-0.5">
                                <span>X · BLOQUEADO (Sem serviço 1º BI Mec)</span>
                              </div>
                            </div>
                            <Lock className="w-4 h-4 text-[#94A3B8] shrink-0" />
                          </div>
                        );
                      }

                      const openIdx = openColumns.findIndex((c) => c.id === col.id);
                      const assigned = selectedPeople[openIdx] ?? null;

                      return (
                        <div
                          key={col.id}
                          className={`px-3 py-2.5 rounded-lg border flex items-center justify-between gap-2 transition-colors ${
                            assigned
                              ? 'bg-[#13281E] border-[#2D6248]'
                              : 'bg-[#0D1210] border-dashed border-[#28352F]'
                          }`}
                        >
                          <div className="min-w-0">
                            <div className="text-[11px] font-medium text-[#A4B3AB] truncate">
                              {openIdx + 1}. {col.label}
                            </div>
                            {assigned ? (
                              <div className="flex items-center gap-1.5 mt-0.5">
                                {assigned.seniorityOrder && (
                                  <span className="font-mono text-[10px] text-[#DFBE78] tabular-nums">
                                    #{assigned.seniorityOrder}
                                  </span>
                                )}
                                <span className="text-xs sm:text-sm font-semibold text-[#F1F5F3] truncate">
                                  {formatPersonnelDisplay(assigned)}
                                </span>
                              </div>
                            ) : (
                              <div className="text-xs text-[#55665E] mt-0.5">
                                Aguardando seleção...
                              </div>
                            )}
                          </div>

                          {assigned && (
                            <div className="flex items-center gap-0.5 shrink-0">
                              <button
                                type="button"
                                disabled={openIdx <= 0}
                                onClick={() => moveAssignedSlot(openIdx, -1)}
                                className="p-1 text-[#A4B3AB] hover:text-[#F1F5F3] disabled:opacity-30 cursor-pointer"
                                aria-label="Mover para cima"
                              >
                                <ArrowUp className="w-3.5 h-3.5" />
                              </button>
                              <button
                                type="button"
                                disabled={openIdx >= selectedPeople.length - 1}
                                onClick={() => moveAssignedSlot(openIdx, 1)}
                                className="p-1 text-[#A4B3AB] hover:text-[#F1F5F3] disabled:opacity-30 cursor-pointer"
                                aria-label="Mover para baixo"
                              >
                                <ArrowDown className="w-3.5 h-3.5" />
                              </button>
                              <button
                                type="button"
                                onClick={() => toggleSelectPerson(assigned)}
                                className="p-1 text-[#FCA5A5] hover:bg-[#241214] rounded cursor-pointer"
                                aria-label={`Remover ${assigned.warName}`}
                              >
                                <X className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              </div>
            )}

            {/* Footer */}
            <div className="px-5 sm:px-6 py-3.5 bg-[#0D1210] border-t border-[#1F2924] flex flex-wrap items-center justify-between gap-2.5 shrink-0">
              <button
                type="button"
                disabled={selectedPeople.length === 0}
                onClick={() => setSelectedPeople([])}
                className="btl-btn btl-btn-secondary text-xs sm:text-sm"
              >
                <Trash2 className="w-3.5 h-3.5 text-[#FCA5A5]" />
                <span>Limpar seleção</span>
              </button>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={onClose}
                  className="btl-btn btl-btn-secondary text-xs sm:text-sm"
                >
                  Cancelar
                </button>
                <button
                  type="button"
                  disabled={maxSlots === 0}
                  onClick={handleConfirm}
                  className="btl-btn btl-btn-gold text-xs sm:text-sm px-5"
                >
                  <Check className="w-4 h-4" />
                  <span>Aplicar na escala</span>
                </button>
              </div>
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
};
