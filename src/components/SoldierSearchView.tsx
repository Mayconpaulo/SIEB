import React, { useEffect, useMemo, useState } from 'react';
import { motion } from 'motion/react';
import { ArrowUpRight, Search, Umbrella, X } from 'lucide-react';
import { formatFullDatePt, getDayOfWeekPt } from '../data/initialSchedules';
import {
  formatIsoDateBrShort,
  formatPersonnelDisplay,
  getPersonVacationPeriods,
  parseDutyCell,
  resolveDayScaleInfo,
} from '../lib/matrixEngine';
import { STAGGER_CONTAINER, STAGGER_ITEM } from '../lib/motion';
import type { PersonnelProfile, ScheduleEntry, ScheduleModel } from '../types/schedule';
import {
  DutyAssignmentBadge,
  DutySwapDetailModal,
  type SwapDetailTarget,
} from './DutySwapDetailModal';

interface SoldierSearchViewProps {
  schedules: ScheduleModel[];
  entriesBySchedule: Record<string, ScheduleEntry[]>;
  personnel?: PersonnelProfile[];
  initialQuery: string;
  todayIso: string;
  onJumpToDuty: (scheduleId: string, dateIso: string) => void;
}

interface DutyMatch {
  scheduleId: string;
  scheduleName: string;
  date: string;
  dayOfWeek: string;
  isRedScale: boolean;
  holidayLabel: string;
  columnLabel: string;
  rawValue: string;
  isGenericImported?: boolean;
}

function normalizeText(v: string): string {
  return v
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

export const SoldierSearchView: React.FC<SoldierSearchViewProps> = ({
  schedules,
  entriesBySchedule,
  personnel = [],
  initialQuery,
  todayIso,
  onJumpToDuty,
}) => {
  const [queryText, setQueryText] = useState(initialQuery);
  const [scheduleFilter, setScheduleFilter] = useState<string>('all');
  const [onlyUpcoming, setOnlyUpcoming] = useState(false);
  const [swapDetail, setSwapDetail] = useState<SwapDetailTarget | null>(null);

  useEffect(() => {
    if (initialQuery) {
      setQueryText(initialQuery);
    }
  }, [initialQuery]);

  const normalized = normalizeText(queryText.trim());

  const matchedVacations = useMemo(() => {
    if (!normalized) return [];
    const results: {
      person: PersonnelProfile;
      periods: { startDate: string; endDate: string; isActiveToday: boolean }[];
    }[] = [];
    for (const p of personnel) {
      if (!p.active) continue;
      const hay = normalizeText(`${p.rank} ${p.warName} ${p.fullName}`);
      if (!hay.includes(normalized)) continue;
      const vacs = getPersonVacationPeriods(p).filter((v) => !onlyUpcoming || v.endDate >= todayIso);
      if (vacs.length > 0) {
        results.push({
          person: p,
          periods: vacs.map((v) => ({
            startDate: v.startDate,
            endDate: v.endDate,
            isActiveToday: todayIso >= v.startDate && todayIso <= v.endDate,
          })),
        });
      }
    }
    return results;
  }, [personnel, normalized, onlyUpcoming, todayIso]);

  const matches = useMemo<DutyMatch[]>(() => {
    if (!normalized) return [];
    const results: DutyMatch[] = [];

    for (const schedule of schedules) {
      if (scheduleFilter !== 'all' && schedule.id !== scheduleFilter) continue;
      const entries = entriesBySchedule[schedule.id] ?? [];

      for (const entry of entries) {
        if (onlyUpcoming && entry.date < todayIso) continue;
        for (const col of schedule.columns) {
          const val = (entry.assignments[col.id] ?? '').trim();
          const parsedVal = parseDutyCell(val);
          if (val && !parsedVal.isNoService && normalizeText(val).includes(normalized)) {
            results.push({
              scheduleId: schedule.id,
              scheduleName: schedule.name,
              date: entry.date,
              dayOfWeek: entry.dayOfWeek,
              isRedScale: entry.isRedScale,
              holidayLabel: entry.holidayLabel,
              columnLabel: col.label,
              rawValue: val,
            });
          }
        }
      }
    }

    // Include generic SV dates imported from the folga spreadsheet (only when no specific service is recorded on that date)
    if (scheduleFilter === 'all') {
      const coveredDateByName = new Set(
        results.map((r) => `${r.date}|${normalizeText(parseDutyCell(r.rawValue).scheduledLabel || r.rawValue)}`)
      );

      for (const p of personnel) {
        if (!p.active || !p.importedDutyDates || p.importedDutyDates.length === 0) continue;
        const hay = normalizeText(`${p.rank} ${p.warName} ${p.fullName}`);
        if (!hay.includes(normalized)) continue;
        const display = formatPersonnelDisplay(p);
        const normDisplay = normalizeText(display);
        const normWar = normalizeText(p.warName);

        for (const dutyDate of p.importedDutyDates) {
          if (onlyUpcoming && dutyDate < todayIso) continue;
          const alreadyHasNamed =
            coveredDateByName.has(`${dutyDate}|${normDisplay}`) ||
            Array.from(coveredDateByName).some(
              (k) => k.startsWith(`${dutyDate}|`) && k.includes(normWar)
            );
          if (alreadyHasNamed) continue;

          const scaleInfo = resolveDayScaleInfo(dutyDate, undefined, entriesBySchedule);
          results.push({
            scheduleId: '__folga_import__',
            scheduleName: 'Planilha de Folga',
            date: dutyDate,
            dayOfWeek: getDayOfWeekPt(dutyDate),
            isRedScale: scaleInfo.isRedScale,
            holidayLabel: scaleInfo.holidayLabel,
            columnLabel: 'Em serviço',
            rawValue: display,
            isGenericImported: true,
          });
        }
      }
    }

    results.sort((a, b) => a.date.localeCompare(b.date));
    return results;
  }, [schedules, entriesBySchedule, personnel, normalized, scheduleFilter, onlyUpcoming, todayIso]);

  // Extract a few real frequent soldier names for quick one-click lookup (only if already populated)
  const suggestedNames = useMemo(() => {
    const counts = new Map<string, number>();
    for (const s of schedules) {
      for (const entry of entriesBySchedule[s.id] ?? []) {
        for (const val of Object.values(entry.assignments)) {
          const parsed = parseDutyCell(String(val ?? ''));
          const clean = parsed.scheduledLabel.replace(/^\*\s*/, '').trim();
          if (clean.length >= 3) {
            counts.set(clean, (counts.get(clean) ?? 0) + 1);
          }
        }
      }
    }
    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8)
      .map(([name]) => name);
  }, [schedules, entriesBySchedule]);

  return (
    <div className="space-y-6">
      <div>
        <h2 className="font-display text-xl sm:text-2xl font-bold tracking-tight text-[#F1F5F3]">
          Pesquisa por Militar
        </h2>
        <p className="text-xs text-[#A4B3AB] mt-1">
          Consulta exclusiva da administração · Localize todos os serviços, trocas e férias de um militar em todas as escalas.
        </p>
      </div>

      <div className="btl-panel p-5 space-y-4">
        <div className="flex flex-col md:flex-row gap-3">
          <div className="relative flex-1">
            <Search className="w-4 h-4 text-[#C8A45D] absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="search"
              value={queryText}
              onChange={(e) => setQueryText(e.target.value)}
              placeholder="Digite o nome de guerra do militar..."
              aria-label="Nome de guerra do militar"
              autoFocus
              className="btl-input min-h-[42px] pl-10 pr-9 py-2"
            />
            {queryText && (
              <button
                type="button"
                onClick={() => setQueryText('')}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 text-[#A4B3AB] hover:text-[#F1F5F3] cursor-pointer"
                aria-label="Limpar pesquisa"
              >
                <X className="w-4 h-4" />
              </button>
            )}
          </div>

          <select
            value={scheduleFilter}
            onChange={(e) => setScheduleFilter(e.target.value)}
            aria-label="Filtrar por escala"
            className="btl-select md:w-64 min-h-[42px] px-3.5 py-2"
          >
            <option value="all">Todas as escalas</option>
            {schedules.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>

          <label className="inline-flex items-center gap-2 min-h-[42px] px-3 text-sm text-[#C8D4CD] cursor-pointer select-none whitespace-nowrap">
            <input
              type="checkbox"
              checked={onlyUpcoming}
              onChange={(e) => setOnlyUpcoming(e.target.checked)}
              className="accent-[#C8A45D]"
            />
            <span>A partir de hoje</span>
          </label>
        </div>

        {!normalized && suggestedNames.length > 0 && (
          <div className="pt-3.5 border-t border-[#1F2924] flex flex-wrap items-center gap-2">
            <span className="text-xs text-[#A4B3AB] mr-1">Consulta rápida:</span>
            {suggestedNames.map((name) => (
              <button
                key={name}
                type="button"
                onClick={() => setQueryText(name)}
                className="btl-btn btl-btn-secondary min-h-[34px] px-3 py-1 text-xs"
              >
                {name}
              </button>
            ))}
          </div>
        )}
      </div>

      {normalized && (
        <div className="space-y-3">
          {matchedVacations.length > 0 && (
            <div className="rounded-xl bg-[#050606] border border-[#3B4741] p-4 space-y-2.5">
              <div className="flex items-center gap-2 text-xs font-semibold text-[#F1F5F3]">
                <Umbrella className="w-4 h-4 text-[#DFBE78]" />
                <span>Períodos de Férias Registrados</span>
              </div>
              <div className="divide-y divide-[#1C2521]">
                {matchedVacations.map(({ person, periods }) => (
                  <div
                    key={person.id}
                    className="py-2 first:pt-0 last:pb-0 flex flex-wrap items-center justify-between gap-2 text-xs"
                  >
                    <span className="font-semibold text-[#F1F5F3]">
                      {formatPersonnelDisplay(person)}
                    </span>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {periods.map((v) => (
                        <span
                          key={`${v.startDate}-${v.endDate}`}
                          className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded bg-[#111614] border border-[#3B4741] font-mono text-[11px] text-[#F1F5F3]"
                        >
                          <span>
                            FÉRIAS · {formatIsoDateBrShort(v.startDate)} a{' '}
                            {formatIsoDateBrShort(v.endDate)}
                          </span>
                          {v.isActiveToday && (
                            <span className="text-[10px] font-bold text-[#DFBE78]">(Em curso)</span>
                          )}
                        </span>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="flex items-center justify-between text-xs text-[#A4B3AB]">
            <span className="tabular-nums">
              <strong className="text-[#DFBE78]">{matches.length}</strong>{' '}
              {matches.length === 1 ? 'serviço encontrado' : 'serviços encontrados'} para “
              {queryText.trim()}”
            </span>
          </div>

          {matches.length === 0 ? (
            <div className="btl-card p-8 text-center">
              <p className="text-sm font-medium text-[#F1F5F3]">
                Nenhum serviço localizado com este termo.
              </p>
              <p className="text-xs text-[#A4B3AB] mt-1">
                Tente pesquisar apenas o sobrenome ou nome de guerra sem posto/graduação.
              </p>
            </div>
          ) : (
            <motion.div
              variants={STAGGER_CONTAINER}
              initial="hidden"
              animate="show"
              className="btl-card divide-y divide-[#1C2521] overflow-hidden"
            >
              {matches.map((m, i) => {
                const isToday = m.date === todayIso;
                return (
                  <motion.div
                    key={`${m.scheduleId}-${m.date}-${m.columnLabel}-${i}`}
                    variants={STAGGER_ITEM}
                    className={`px-5 py-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 transition-colors ${
                      isToday ? 'bg-[#13281E]' : 'hover:bg-[#161D1A]'
                    }`}
                  >
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
                        <span
                          className={`font-mono font-semibold tabular-nums ${
                            m.isRedScale
                              ? 'text-[#FCA5A5]'
                              : isToday
                              ? 'text-[#8CC4A7]'
                              : 'text-[#F1F5F3]'
                          }`}
                        >
                          {formatFullDatePt(m.date)}
                        </span>
                        {isToday && (
                          <>
                            <span aria-hidden="true" className="text-[#374840]">·</span>
                            <span className="font-semibold text-[#8CC4A7]">Hoje</span>
                          </>
                        )}
                        {m.isRedScale && (
                          <>
                            <span aria-hidden="true" className="text-[#374840]">·</span>
                            <span className="text-[#FCA5A5]">
                              {m.holidayLabel || 'Escala Vermelha'}
                            </span>
                          </>
                        )}
                        <span aria-hidden="true" className="text-[#374840]">·</span>
                        <span className="text-[#A4B3AB]">{m.scheduleName}</span>
                      </div>

                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                        <span className="text-xs font-medium text-[#A4B3AB]">
                          {m.isGenericImported ? 'Em serviço:' : `${m.columnLabel}:`}
                        </span>
                        <span className="text-sm font-semibold text-[#F1F5F3]">
                          <DutyAssignmentBadge
                            rawValue={m.rawValue}
                            highlightTerm={normalized}
                            onInspectSwap={(scheduledLabel, substituteLabel) =>
                              setSwapDetail({
                                scheduleName: m.scheduleName,
                                columnLabel: m.columnLabel,
                                date: m.date,
                                scheduledLabel,
                                substituteLabel,
                              })
                            }
                          />
                        </span>
                      </div>
                    </div>

                    {m.isGenericImported ? (
                      <span className="inline-flex items-center px-2.5 py-1 rounded-md bg-[#13281E] border border-[#2D6248] font-mono text-[11px] font-bold text-[#8CC4A7] whitespace-nowrap self-start sm:self-center">
                        SV
                      </span>
                    ) : (
                      <button
                        type="button"
                        onClick={() => onJumpToDuty(m.scheduleId, m.date)}
                        className="inline-flex items-center gap-1 text-xs font-medium text-[#DFBE78] hover:text-[#F1F5F3] hover:underline underline-offset-4 whitespace-nowrap self-start sm:self-center transition-colors cursor-pointer"
                      >
                        <span>Ver na escala</span>
                        <ArrowUpRight className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </motion.div>
                );
              })}
            </motion.div>
          )}
        </div>
      )}

      <DutySwapDetailModal detail={swapDetail} onClose={() => setSwapDetail(null)} />
    </div>
  );
};
