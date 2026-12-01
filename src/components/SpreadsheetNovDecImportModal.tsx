import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  AlertCircle,
  CalendarDays,
  CheckCircle2,
  CloudDownload,
  ExternalLink,
  FileSpreadsheet,
  RefreshCw,
  Umbrella,
  Upload,
  X,
} from 'lucide-react';
import { generateCalendarMonthEntries } from '../data/initialSchedules';
import {
  BACKUP_SPREADSHEET_URL,
  GoogleSheetsAuthError,
  importNovDec2026FromLinkedSpreadsheet,
  parseNovDec2026FromExcelBuffer,
  type SpreadsheetNovDecImportPreview,
} from '../lib/googleSheetsService';
import {
  formatIsoDateBrShort,
  formatPersonnelDisplay,
  getPersonVacationPeriods,
  isNoServiceMarker,
} from '../lib/matrixEngine';
import { SPRING_MODAL, TRANSITION_MICRO } from '../lib/motion';
import { batchApplySpreadsheetPersonnelData } from '../lib/personnelService';
import { saveEntriesBatch } from '../lib/scheduleService';
import type {
  BlockedPeriod,
  CalendarDayOverride,
  PersonnelProfile,
  ScheduleEntry,
  ScheduleModel,
} from '../types/schedule';

interface SpreadsheetNovDecImportModalProps {
  isOpen: boolean;
  onClose: () => void;
  adminToken: string;
  isCloudSynced: boolean;
  googleAccessToken: string | null;
  onConnectGoogle: () => Promise<string | null>;
  onGoogleTokenExpired: () => void;
  schedules: ScheduleModel[];
  entriesBySchedule: Record<string, ScheduleEntry[]>;
  personnel: PersonnelProfile[];
  calendarDays: Record<string, CalendarDayOverride>;
  onImported: (summary: {
    dutiesApplied: number;
    vacationsApplied: number;
    folgasApplied: number;
  }) => void;
  onActionError: (err: unknown) => void;
}

export const SpreadsheetNovDecImportModal: React.FC<SpreadsheetNovDecImportModalProps> = ({
  isOpen,
  onClose,
  adminToken,
  isCloudSynced,
  googleAccessToken,
  onConnectGoogle,
  onGoogleTokenExpired,
  schedules,
  entriesBySchedule,
  personnel,
  calendarDays,
  onImported,
  onActionError,
}) => {
  const [loading, setLoading] = useState(false);
  const [applying, setApplying] = useState(false);
  const [progressMsg, setProgressMsg] = useState('');
  const [errorMsg, setErrorMsg] = useState('');
  const [preview, setPreview] = useState<SpreadsheetNovDecImportPreview | null>(null);

  // Per-tab target override: tabTitle -> `${scheduleId}::${columnId}`
  const [tabTargetMap, setTabTargetMap] = useState<Record<string, string>>({});
  const [importDuties, setImportDuties] = useState(true);
  const [importFolgas, setImportFolgas] = useState(true);
  const [importVacations, setImportVacations] = useState(true);
  const [preserveExistingDuties, setPreserveExistingDuties] = useState(true);

  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!isOpen) {
      setErrorMsg('');
      setProgressMsg('');
    }
  }, [isOpen]);

  const scheduleColOptions = useMemo(() => {
    const opts: { key: string; label: string }[] = [];
    for (const s of schedules) {
      for (const c of s.columns) {
        opts.push({
          key: `${s.id}::${c.id}`,
          label: `${s.name} · ${c.label}`,
        });
      }
    }
    return opts;
  }, [schedules]);

  const hydratePreview = (result: SpreadsheetNovDecImportPreview) => {
    setPreview(result);
    const map: Record<string, string> = {};
    for (const tab of result.tabs) {
      map[tab.tabTitle] = `${tab.defaultScheduleId}::${tab.defaultColumnId}`;
    }
    setTabTargetMap(map);
  };

  const handleLoadFromGoogle = async () => {
    setErrorMsg('');
    setLoading(true);
    setProgressMsg('Conectando e lendo planilha vinculada (Nov e Dez 2026)...');
    try {
      let token = googleAccessToken;
      if (!token) {
        token = await onConnectGoogle();
        if (!token) {
          setErrorMsg('Autorização do Google cancelada. Conecte para ler a planilha vinculada.');
          return;
        }
      }
      const res = await importNovDec2026FromLinkedSpreadsheet(token, personnel, schedules);
      hydratePreview(res);
      if (res.tabs.length === 0) {
        setErrorMsg(
          'Nenhuma aba com datas de Novembro ou Dezembro de 2026 foi identificada na planilha vinculada.'
        );
      }
    } catch (err) {
      if (err instanceof GoogleSheetsAuthError) {
        onGoogleTokenExpired();
        setErrorMsg(err.message);
      } else {
        setErrorMsg(err instanceof Error ? err.message : 'Falha ao ler a planilha vinculada.');
      }
    } finally {
      setLoading(false);
      setProgressMsg('');
    }
  };

  const handleLocalFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setErrorMsg('');
    setLoading(true);
    setProgressMsg(`Analisando "${file.name}" (Nov e Dez 2026)...`);
    try {
      const buf = await file.arrayBuffer();
      const res = await parseNovDec2026FromExcelBuffer(buf, file.name, personnel, schedules);
      hydratePreview(res);
      if (res.tabs.length === 0) {
        setErrorMsg(
          'Nenhuma aba com datas de Novembro ou Dezembro de 2026 foi encontrada neste arquivo.'
        );
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Erro ao ler o arquivo Excel.');
    } finally {
      setLoading(false);
      setProgressMsg('');
    }
  };

  const handleApplyImport = async () => {
    if (!preview) return;
    if (!isCloudSynced) {
      setErrorMsg('Publique primeiro as escalas iniciais no banco online.');
      return;
    }

    setApplying(true);
    setErrorMsg('');
    let dutiesApplied = 0;
    let vacationsApplied = 0;
    let folgasApplied = 0;

    try {
      // 1. Apply SV (duties) strictly for Nov & Dec 2026
      if (importDuties && preview.duties.length > 0) {
        // Group duties by target scheduleId -> date -> columnId -> soldierLabel
        const dutiesBySchedule = new Map<string, Map<string, Map<string, string>>>();
        for (const d of preview.duties) {
          const overrideKey = tabTargetMap[d.tabTitle];
          let targetScheduleId = d.suggestedScheduleId;
          let targetColumnId = d.suggestedColumnId;

          // If the cell didn't have a specific note overriding the tab default, respect admin's tab mapping selector
          if (overrideKey && !d.note) {
            const [sid, cid] = overrideKey.split('::');
            if (sid && cid) {
              targetScheduleId = sid;
              targetColumnId = cid;
            }
          }
          if (!targetScheduleId || !targetColumnId) continue;

          let byDate = dutiesBySchedule.get(targetScheduleId);
          if (!byDate) {
            byDate = new Map();
            dutiesBySchedule.set(targetScheduleId, byDate);
          }
          let byCol = byDate.get(d.date);
          if (!byCol) {
            byCol = new Map();
            byDate.set(d.date, byCol);
          }
          const displayLabel = formatPersonnelDisplay(d.person);
          if (!byCol.has(targetColumnId)) {
            byCol.set(targetColumnId, displayLabel);
          }
        }

        const customHolidays: Record<string, string> = {};
        for (const [iso, ov] of Object.entries(calendarDays)) {
          if (ov.isRedScale) customHolidays[iso] = ov.holidayLabel || 'Feriado';
        }

        for (const [schedId, byDate] of dutiesBySchedule.entries()) {
          const schedule = schedules.find((s) => s.id === schedId);
          if (!schedule) continue;

          setProgressMsg(`Gravando serviços de Nov/Dez 2026 em "${schedule.name}"...`);

          const existingByDate = new Map(
            (entriesBySchedule[schedule.id] ?? []).map((e) => [e.date, e])
          );
          const colIds = schedule.columns.map((c) => c.id);
          const templateNovDec = [
            ...generateCalendarMonthEntries(schedule.id, 2026, 10, colIds, customHolidays),
            ...generateCalendarMonthEntries(schedule.id, 2026, 11, colIds, customHolidays),
          ];
          const templateByDate = new Map(templateNovDec.map((t) => [t.date, t]));

          const toSave: ScheduleEntry[] = [];
          for (const [date, colAssignments] of byDate.entries()) {
            const base = existingByDate.get(date) ?? templateByDate.get(date);
            if (!base) continue;

            const nextAssignments = { ...base.assignments };
            let changed = false;
            for (const [colId, soldierLabel] of colAssignments.entries()) {
              const current = (nextAssignments[colId] ?? '').trim();
              if (preserveExistingDuties && current && !isNoServiceMarker(current)) {
                continue;
              }
              if (current !== soldierLabel) {
                nextAssignments[colId] = soldierLabel;
                changed = true;
                dutiesApplied += 1;
              }
            }
            if (changed) {
              toSave.push({
                ...base,
                assignments: nextAssignments,
              });
            }
          }

          if (toSave.length > 0) {
            await saveEntriesBatch(
              adminToken,
              schedule,
              toSave,
              [],
              'update_entries',
              `Importação da planilha (Nov/Dez 2026): ${toSave.length} data(s)`,
              `Serviços importados da planilha "${preview.fileName}" para Nov e Dez 2026.`
            );
          }
        }
      }

      // 2. Apply Vacations (black cells) and Baseline Folgas (folgaSeedDate) to personnel
      const personnelUpdatesMap = new Map<
        string,
        { person: PersonnelProfile; blockedPeriods?: BlockedPeriod[]; folgaSeedDate?: string }
      >();

      if (importVacations && preview.vacations.length > 0) {
        for (const vac of preview.vacations) {
          // Merge imported Nov/Dec 2026 vacation intervals with any non-overlapping existing blocks
          const existingBlocks = (vac.person.blockedPeriods ?? []).filter(
            (bp) =>
              !(
                bp.startDate >= '2026-11-01' &&
                bp.endDate <= '2026-12-31' &&
                (bp.type === 'vacation' || /ferias/i.test(bp.reason))
              )
          );
          const merged = [...existingBlocks, ...vac.periods];
          personnelUpdatesMap.set(vac.person.id, {
            person: vac.person,
            blockedPeriods: merged,
          });
          vacationsApplied += vac.periods.length;
        }
      }

      if (importFolgas && preview.folgaBaselines.length > 0) {
        for (const fb of preview.folgaBaselines) {
          const existing = personnelUpdatesMap.get(fb.person.id);
          if (existing) {
            existing.folgaSeedDate = fb.computedFolgaSeedDate;
          } else {
            personnelUpdatesMap.set(fb.person.id, {
              person: fb.person,
              folgaSeedDate: fb.computedFolgaSeedDate,
            });
          }
          folgasApplied += 1;
        }
      }

      if (personnelUpdatesMap.size > 0) {
        setProgressMsg(
          `Salvando férias e folgas iniciais para ${personnelUpdatesMap.size} militar(es)...`
        );
        await batchApplySpreadsheetPersonnelData(
          adminToken,
          Array.from(personnelUpdatesMap.values())
        );
      }

      onImported({ dutiesApplied, vacationsApplied, folgasApplied });
      onClose();
    } catch (err) {
      onActionError(err);
      setErrorMsg(err instanceof Error ? err.message : 'Erro ao gravar dados importados.');
    } finally {
      setApplying(false);
      setProgressMsg('');
    }
  };

  const totalVacationPeriods = preview
    ? preview.vacations.reduce((acc, v) => acc + v.periods.length, 0)
    : 0;

  return (
    <AnimatePresence>
      {isOpen && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={TRANSITION_MICRO}
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#050706]/85 p-4"
          role="dialog"
          aria-modal="true"
        >
          <motion.div
            initial={{ opacity: 0, scale: 0.98, y: 6 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.98, y: 4 }}
            transition={SPRING_MODAL}
            className="w-full max-w-3xl max-h-[90vh] btl-modal overflow-hidden flex flex-col"
          >
            {/* Header */}
            <div className="px-6 py-4 bg-[#161D1A] border-b border-[#1F2924] flex items-center justify-between gap-4">
              <div className="flex items-center gap-3 min-w-0">
                <div className="w-9 h-9 rounded-lg bg-[#13281E] border border-[#2D6248] flex items-center justify-center shrink-0">
                  <FileSpreadsheet className="w-4.5 h-4.5 text-[#8CC4A7]" />
                </div>
                <div className="min-w-0">
                  <h3 className="font-display text-base font-semibold text-[#F1F5F3] truncate">
                    Importar SV, Folgas e Férias (Nov e Dez 2026)
                  </h3>
                  <p className="text-[11px] text-[#A4B3AB] truncate">
                    Lê somente Novembro e Dezembro de 2026 da planilha vinculada · Células em preto = Férias
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={onClose}
                className="p-1.5 text-[#A4B3AB] hover:text-[#F1F5F3] hover:bg-[#1C2521] rounded-lg transition-colors cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Body */}
            <div className="p-6 overflow-y-auto schedule-scroll flex-1 space-y-5">
              {/* Source Actions */}
              <div className="rounded-xl border border-[#24322B] bg-[#0D1210] p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="space-y-1 min-w-0">
                  <div className="text-xs font-semibold text-[#F1F5F3]">
                    Planilha vinculada no Google Drive / Planilhas
                  </div>
                  <a
                    href={BACKUP_SPREADSHEET_URL}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 text-[11px] text-[#DFBE78] hover:underline break-all"
                  >
                    <ExternalLink className="w-3 h-3 shrink-0" />
                    <span>Abrir planilha vinculada</span>
                  </a>
                </div>
                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  <button
                    type="button"
                    disabled={loading || applying}
                    onClick={() => void handleLoadFromGoogle()}
                    className="btl-btn btl-btn-primary text-xs px-3.5 py-2"
                  >
                    {loading ? (
                      <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <CloudDownload className="w-3.5 h-3.5" />
                    )}
                    <span>
                      {preview ? 'Reler da planilha Google' : 'Ler da planilha vinculada'}
                    </span>
                  </button>
                  <button
                    type="button"
                    disabled={loading || applying}
                    onClick={() => fileInputRef.current?.click()}
                    className="btl-btn btl-btn-secondary text-xs px-3 py-2"
                  >
                    <Upload className="w-3.5 h-3.5" />
                    <span>Ou enviar .xlsx</span>
                  </button>
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept=".xlsx,.xlsm"
                    onChange={(e) => void handleLocalFileChange(e)}
                    className="hidden"
                  />
                </div>
              </div>

              {progressMsg && (
                <div className="rounded-xl border border-[#2D6248] bg-[#13281E] px-4 py-3 flex items-center gap-2.5 text-xs text-[#8CC4A7]">
                  <RefreshCw className="w-4 h-4 animate-spin shrink-0" />
                  <span>{progressMsg}</span>
                </div>
              )}

              {errorMsg && (
                <div className="rounded-xl border border-[#5A262B] bg-[#241214] px-4 py-3 flex items-start gap-2.5 text-xs text-[#FCA5A5]">
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>{errorMsg}</span>
                </div>
              )}

              {preview && (
                <div className="space-y-5">
                  {/* Counters */}
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                    <div className="rounded-xl border border-[#1F2924] bg-[#111614] p-3">
                      <div className="text-[11px] text-[#A4B3AB]">Arquivo</div>
                      <div className="text-xs font-semibold text-[#F1F5F3] truncate mt-0.5" title={preview.fileName}>
                        {preview.fileName}
                      </div>
                      <div className="text-[10px] text-[#DFBE78] mt-0.5">
                        {preview.fileFormat === 'xlsx' ? 'Excel (.xlsx) no Drive' : 'Google Planilhas'}
                      </div>
                    </div>
                    <div className="rounded-xl border border-[#2D6248] bg-[#13281E] p-3">
                      <div className="text-[11px] text-[#8CC4A7]">SV (Nov/Dez 2026)</div>
                      <div className="font-mono text-lg font-bold text-[#F1F5F3] tabular-nums">
                        {preview.duties.length}
                      </div>
                    </div>
                    <div className="rounded-xl border border-[#275776] bg-[#102431] p-3">
                      <div className="text-[11px] text-[#7DD3FC]">Folgas iniciais</div>
                      <div className="font-mono text-lg font-bold text-[#F1F5F3] tabular-nums">
                        {preview.folgaBaselines.length}
                      </div>
                    </div>
                    <div className="rounded-xl border border-[#3B4741] bg-[#050606] p-3">
                      <div className="text-[11px] text-[#C8D4CD]">Férias (em preto)</div>
                      <div className="font-mono text-lg font-bold text-[#F1F5F3] tabular-nums">
                        {preview.vacations.length} mil. ({totalVacationPeriods})
                      </div>
                    </div>
                  </div>

                  {/* What to import toggles */}
                  <div className="rounded-xl border border-[#1F2924] bg-[#0D1210] p-4 space-y-2.5 text-xs">
                    <div className="font-semibold text-[#C8D4CD]">Itens para importar (somente Nov e Dez 2026):</div>
                    <label className="flex items-center gap-2.5 text-[#F1F5F3] cursor-pointer">
                      <input
                        type="checkbox"
                        checked={importDuties}
                        onChange={(e) => setImportDuties(e.target.checked)}
                        className="accent-[#8CC4A7]"
                      />
                      <span>Importar serviços (SV) cadastrados ({preview.duties.length})</span>
                    </label>
                    {importDuties && (
                      <label className="flex items-center gap-2.5 pl-6 text-[#A4B3AB] cursor-pointer">
                        <input
                          type="checkbox"
                          checked={preserveExistingDuties}
                          onChange={(e) => setPreserveExistingDuties(e.target.checked)}
                          className="accent-[#DFBE78]"
                        />
                        <span>Preservar células já preenchidas no site (importar apenas datas vazias)</span>
                      </label>
                    )}
                    <label className="flex items-center gap-2.5 text-[#F1F5F3] cursor-pointer">
                      <input
                        type="checkbox"
                        checked={importFolgas}
                        onChange={(e) => setImportFolgas(e.target.checked)}
                        className="accent-[#7DD3FC]"
                      />
                      <span>Importar contagem inicial de folgas ({preview.folgaBaselines.length} militar(es))</span>
                    </label>
                    <label className="flex items-center gap-2.5 text-[#F1F5F3] cursor-pointer">
                      <input
                        type="checkbox"
                        checked={importVacations}
                        onChange={(e) => setImportVacations(e.target.checked)}
                        className="accent-[#DFBE78]"
                      />
                      <span>Importar períodos em preto como Férias ({preview.vacations.length} militar(es))</span>
                    </label>
                  </div>

                  {/* Per-tab schedule mapping */}
                  {preview.tabs.length > 0 && (
                    <div className="space-y-2">
                      <h4 className="text-xs font-semibold text-[#C8D4CD] flex items-center gap-1.5">
                        <CalendarDays className="w-3.5 h-3.5 text-[#DFBE78]" />
                        <span>Abas detectadas (Nov/Dez 2026) e destino dos serviços</span>
                      </h4>
                      <div className="rounded-xl border border-[#1F2924] bg-[#111614] divide-y divide-[#1C2521]">
                        {preview.tabs.map((tab) => (
                          <div
                            key={tab.tabTitle}
                            className="p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 text-xs"
                          >
                            <div className="min-w-0">
                              <div className="font-semibold text-[#F1F5F3]">{tab.tabTitle}</div>
                              <div className="text-[11px] text-[#A4B3AB] font-mono tabular-nums">
                                {tab.datesFoundCount} dias · {tab.matchedSoldiersCount} mil. ·{' '}
                                {tab.dutiesCount} SV · {tab.folgasCount} folgas ·{' '}
                                {tab.vacationSoldiersCount} férias
                              </div>
                            </div>
                            {tab.dutiesCount > 0 && scheduleColOptions.length > 0 && (
                              <select
                                value={tabTargetMap[tab.tabTitle] ?? ''}
                                onChange={(e) =>
                                  setTabTargetMap((prev) => ({
                                    ...prev,
                                    [tab.tabTitle]: e.target.value,
                                  }))
                                }
                                className="btl-select px-2.5 py-1.5 text-xs max-w-xs"
                              >
                                {scheduleColOptions.map((opt) => (
                                  <option key={opt.key} value={opt.key}>
                                    {opt.label}
                                  </option>
                                ))}
                              </select>
                            )}
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {/* Detected Vacations preview */}
                  {preview.vacations.length > 0 && (
                    <div className="space-y-2">
                      <h4 className="text-xs font-semibold text-[#C8D4CD] flex items-center gap-1.5">
                        <Umbrella className="w-3.5 h-3.5 text-[#DFBE78]" />
                        <span>Férias identificadas (células em preto)</span>
                      </h4>
                      <div className="max-h-48 overflow-y-auto schedule-scroll rounded-xl border border-[#1F2924] bg-[#0D1210] divide-y divide-[#1C2521]">
                        {preview.vacations.map((vac) => {
                          const existingVac = getPersonVacationPeriods(vac.person);
                          return (
                            <div
                              key={vac.person.id}
                              className="px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs"
                            >
                              <div className="font-semibold text-[#F1F5F3]">
                                {formatPersonnelDisplay(vac.person)}
                                <span className="ml-2 text-[10px] font-normal text-[#6E7E76]">
                                  ({vac.tabTitle})
                                </span>
                              </div>
                              <div className="flex flex-wrap items-center gap-1.5">
                                {vac.periods.map((p) => (
                                  <span
                                    key={p.id}
                                    className="px-2 py-0.5 rounded bg-[#050606] border border-[#3B4741] font-mono text-[11px] text-[#F1F5F3]"
                                  >
                                    {formatIsoDateBrShort(p.startDate)} a{' '}
                                    {formatIsoDateBrShort(p.endDate)}
                                  </span>
                                ))}
                                {existingVac.length > 0 && (
                                  <span className="text-[10px] text-[#A4B3AB]">(atualizará)</span>
                                )}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {/* Unmatched warning */}
                  {preview.unmatchedNames.length > 0 && (
                    <div className="rounded-xl border border-[#63512C] bg-[#1C1810] p-3.5 text-xs space-y-1">
                      <div className="font-semibold text-[#DFBE78]">
                        {preview.unmatchedNames.length} nome(s) da planilha não encontrado(s) no efetivo:
                      </div>
                      <p className="text-[11px] text-[#C8D4CD] leading-relaxed">
                        {preview.unmatchedNames
                          .slice(0, 12)
                          .map((u) => `${u.rawName} (${u.tabTitle})`)
                          .join(', ')}
                        {preview.unmatchedNames.length > 12
                          ? ` e mais ${preview.unmatchedNames.length - 12}...`
                          : ''}
                      </p>
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* Footer */}
            <div className="px-6 py-4 bg-[#0D1210] border-t border-[#1F2924] flex items-center justify-end gap-2.5">
              <button
                type="button"
                onClick={onClose}
                className="btl-btn btl-btn-secondary text-sm"
              >
                Fechar
              </button>
              <button
                type="button"
                disabled={
                  !preview ||
                  applying ||
                  loading ||
                  (!importDuties && !importFolgas && !importVacations)
                }
                onClick={() => void handleApplyImport()}
                className="btl-btn btl-btn-primary text-sm px-5 disabled:opacity-50"
              >
                <CheckCircle2 className="w-4 h-4" />
                <span>
                  {applying ? 'Importando...' : 'Confirmar importação (Nov/Dez 2026)'}
                </span>
              </button>
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
};
