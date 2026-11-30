import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  FileText,
  FileUp,
  Lock,
  Plus,
  Unlock,
  Upload,
  X,
} from 'lucide-react';
import { slugifyId } from '../data/initialSchedules';
import { clearWorkingDraft } from '../lib/autoUpdate';
import {
  buildGuesMonthUpdates,
  getDaysInMonth,
  matchGuesServicesToSchedules,
  MONTH_NAMES_PT_FULL,
  parseGuesScheduleFile,
  type GuesMissingRoleSuggestion,
  type GuesParsedDocument,
  type GuesParsedService,
} from '../lib/guesDocumentParser';
import { SPRING_MODAL, TRANSITION_MICRO } from '../lib/motion';
import {
  createScheduleModel,
  saveEntriesBatch,
  updateScheduleModel,
} from '../lib/scheduleService';
import type {
  PersonnelProfile,
  ScheduleColumn,
  ScheduleEntry,
  ScheduleModel,
} from '../types/schedule';

interface GuesImportModalProps {
  isOpen: boolean;
  onClose: () => void;
  adminToken: string;
  isCloudSynced: boolean;
  schedules: ScheduleModel[];
  entriesBySchedule: Record<string, ScheduleEntry[]>;
  personnel: PersonnelProfile[];
  initialFile?: File | null;
  onConsumeInitialFile?: () => void;
  onImported: (info: {
    year: number;
    month0: number;
    schedulesUpdated: number;
    unlockedCells: number;
    lockedCells: number;
    prefilledCells: number;
  }) => void;
  onActionError: (err: unknown) => void;
}

export const GuesImportModal: React.FC<GuesImportModalProps> = ({
  isOpen,
  onClose,
  adminToken,
  isCloudSynced,
  schedules,
  entriesBySchedule,
  personnel,
  initialFile = null,
  onConsumeInitialFile,
  onImported,
  onActionError,
}) => {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const dragDepthRef = useRef(0);
  const processingRef = useRef(false);
  const [isDraggingFile, setIsDraggingFile] = useState(false);
  const [parsing, setParsing] = useState(false);
  const [applying, setApplying] = useState(false);
  const [creatingKey, setCreatingKey] = useState<string | null>(null);
  const [progressText, setProgressText] = useState('');
  const [errorText, setErrorText] = useState('');

  const [parsedDoc, setParsedDoc] = useState<GuesParsedDocument | null>(null);
  const [selectedYear, setSelectedYear] = useState<number>(2026);
  const [selectedMonth0, setSelectedMonth0] = useState<number>(11);
  const [excludedKeys, setExcludedKeys] = useState<Set<string>>(new Set());
  const [showOtherOmServices, setShowOtherOmServices] = useState(false);
  const [expandedDayEditorKey, setExpandedDayEditorKey] = useState<string | null>(null);

  // Per-missing-item target schedule selection when clicking "Adicionar coluna"
  const [targetScheduleByMissingKey, setTargetScheduleByMissingKey] = useState<
    Record<string, string>
  >({});

  const resetState = () => {
    setParsedDoc(null);
    setErrorText('');
    setProgressText('');
    setExcludedKeys(new Set());
    setShowOtherOmServices(false);
    setExpandedDayEditorKey(null);
    setTargetScheduleByMissingKey({});
  };

  const toggleDayForService = (serviceKey: string, dayNum: number) => {
    setParsedDoc((prev) => {
      if (!prev) return prev;
      const dateIso = `${selectedYear}-${String(selectedMonth0 + 1).padStart(2, '0')}-${String(
        dayNum
      ).padStart(2, '0')}`;
      return {
        ...prev,
        services: prev.services.map((svc) => {
          if (svc.key !== serviceKey) return svc;
          const exists = svc.daysForUnit.some((d) => d.day === dayNum);
          const nextDays = exists
            ? svc.daysForUnit.filter((d) => d.day !== dayNum)
            : [...svc.daysForUnit, { day: dayNum, dateIso }].sort((a, b) => a.day - b.day);
          return { ...svc, daysForUnit: nextDays };
        }),
      };
    });
  };

  const handleClose = () => {
    if (applying || parsing) return;
    resetState();
    onClose();
  };

  const processSelectedFile = useCallback(
    async (file: File) => {
      if (processingRef.current || parsing || applying) return;
      const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
      if (!['pdf', 'docx', 'txt'].includes(ext)) {
        setErrorText(
          'Formato não suportado. Envie ou arraste um arquivo PDF (.pdf), Word (.docx) ou texto (.txt) da Escala GUEs.'
        );
        return;
      }

      processingRef.current = true;
      setErrorText('');
      setParsing(true);
      setProgressText(`Analisando "${file.name}"...`);

      try {
        const doc = await parseGuesScheduleFile(file, personnel);
        if (doc.services.length === 0) {
          setErrorText(
            'Nenhuma tabela de escala no padrão GUEs foi reconhecida neste arquivo. Verifique se o arquivo é o PDF/DOCX da Previsão da Escala de Serviço.'
          );
          setParsedDoc(null);
        } else {
          setParsedDoc(doc);
          setSelectedYear(doc.year);
          setSelectedMonth0(doc.month0);
          setExcludedKeys(new Set());
          setExpandedDayEditorKey(null);
        }
      } catch (err) {
        const msg =
          err instanceof Error
            ? err.message
            : 'Não foi possível ler o arquivo selecionado.';
        setErrorText(`Erro ao processar arquivo: ${msg}`);
        setParsedDoc(null);
      } finally {
        processingRef.current = false;
        setParsing(false);
        setProgressText('');
        if (fileInputRef.current) fileInputRef.current.value = '';
      }
    },
    [parsing, applying, personnel]
  );

  // Process a file dropped directly onto the page before opening the modal
  useEffect(() => {
    if (isOpen && initialFile) {
      const fileToLoad = initialFile;
      onConsumeInitialFile?.();
      void processSelectedFile(fileToLoad);
    }
  }, [isOpen, initialFile, onConsumeInitialFile, processSelectedFile]);

  // Prevent browser default navigation/new-tab opening whenever a file is dragged while modal is open
  useEffect(() => {
    if (!isOpen) {
      dragDepthRef.current = 0;
      setIsDraggingFile(false);
      return;
    }
    const handleWindowDragOver = (e: DragEvent) => {
      e.preventDefault();
      if (e.dataTransfer) {
        e.dataTransfer.dropEffect = 'copy';
      }
    };
    const handleWindowDrop = (e: DragEvent) => {
      e.preventDefault();
      dragDepthRef.current = 0;
      setIsDraggingFile(false);
      const droppedFile = e.dataTransfer?.files?.[0];
      if (droppedFile) {
        void processSelectedFile(droppedFile);
      }
    };
    window.addEventListener('dragover', handleWindowDragOver);
    window.addEventListener('drop', handleWindowDrop);
    return () => {
      window.removeEventListener('dragover', handleWindowDragOver);
      window.removeEventListener('drop', handleWindowDrop);
    };
  }, [isOpen, processSelectedFile]);

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    await processSelectedFile(file);
  };

  const handleModalDragEnter = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current += 1;
    if (e.dataTransfer?.types?.includes('Files')) {
      setIsDraggingFile(true);
    }
  };

  const handleModalDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.dataTransfer) {
      e.dataTransfer.dropEffect = 'copy';
    }
    if (!isDraggingFile && e.dataTransfer?.types?.includes('Files')) {
      setIsDraggingFile(true);
    }
  };

  const handleModalDragLeave = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setIsDraggingFile(false);
    }
  };

  const handleModalDrop = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current = 0;
    setIsDraggingFile(false);
    const droppedFile = e.dataTransfer?.files?.[0];
    if (droppedFile) {
      void processSelectedFile(droppedFile);
    }
  };

  // Re-run matching reactively whenever schedules change (e.g., after creating a missing scale/column)
  const importPlan = useMemo(() => {
    if (!parsedDoc) return null;
    return matchGuesServicesToSchedules(parsedDoc, schedules);
  }, [parsedDoc, schedules]);

  const activeMatchedItems = useMemo(() => {
    if (!importPlan) return [];
    return importPlan.matchedServices.filter((m) => !excludedKeys.has(m.service.key));
  }, [importPlan, excludedKeys]);

  const previewSummary = useMemo(() => {
    if (!importPlan) {
      return {
        columnsCount: 0,
        unlockedCells: 0,
        lockedCells: 0,
        prefilledCells: 0,
      };
    }
    const daysInMonth = getDaysInMonth(selectedYear, selectedMonth0);
    let columnsCount = 0;
    let unlockedCells = 0;
    let lockedCells = 0;
    let prefilledCells = 0;

    for (const item of activeMatchedItems) {
      const unitDays = item.service.daysForUnit.length;
      const prefilled = item.service.daysForUnit.filter((d) => Boolean(d.matchedDisplay)).length;
      const targetCount = item.targets.length;
      columnsCount += targetCount;
      unlockedCells += unitDays * targetCount;
      lockedCells += Math.max(0, daysInMonth - unitDays) * targetCount;
      prefilledCells += prefilled * targetCount;
    }

    return { columnsCount, unlockedCells, lockedCells, prefilledCells };
  }, [importPlan, activeMatchedItems, selectedYear, selectedMonth0]);

  const toggleServiceKey = (key: string) => {
    setExcludedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const handleCreateColumnInExistingSchedule = async (
    key: string,
    columnLabel: string,
    scheduleId: string
  ) => {
    if (!isCloudSynced) {
      setErrorText('Publique primeiro as escalas iniciais no banco online antes de criar colunas.');
      return;
    }
    const targetSchedule = schedules.find((s) => s.id === scheduleId);
    if (!targetSchedule) return;

    const cleanLabel = columnLabel.trim().slice(0, 64);
    const colId = slugifyId(cleanLabel, 'col').replace(/-/g, '_').slice(0, 56);
    if (targetSchedule.columns.some((c) => c.id === colId)) {
      setErrorText(`A coluna "${cleanLabel}" já existe na escala "${targetSchedule.name}".`);
      return;
    }

    setCreatingKey(key);
    setErrorText('');
    try {
      const nextColumns: ScheduleColumn[] = [
        ...targetSchedule.columns,
        { id: colId, label: cleanLabel, kind: 'secondary' },
      ];
      await updateScheduleModel(
        adminToken,
        {
          ...targetSchedule,
          columns: nextColumns,
        },
        `Coluna "${cleanLabel}" adicionada via importação Escala GUEs`
      );
    } catch (err) {
      onActionError(err);
    } finally {
      setCreatingKey(null);
    }
  };

  const handleCreateNewScheduleForService = async (
    key: string,
    title: string,
    columnLabel: string
  ) => {
    if (!isCloudSynced) {
      setErrorText('Publique primeiro as escalas iniciais no banco online antes de criar escalas.');
      return;
    }
    const cleanName = title.replace(/\s*–.*$/, '').trim().slice(0, 80);
    const scheduleId = slugifyId(cleanName, 'escala');
    const colLabel = columnLabel.replace(/\s*–.*$/, '').trim().slice(0, 64);
    const colId = slugifyId(colLabel, 'funcao').replace(/-/g, '_').slice(0, 56);

    setCreatingKey(key);
    setErrorText('');
    try {
      await createScheduleModel(
        adminToken,
        {
          id: schedules.some((s) => s.id === scheduleId)
            ? `${scheduleId}-${Date.now().toString(36).slice(-4)}`
            : scheduleId,
          name: cleanName,
          shortCode: cleanName.slice(0, 20),
          description: `Escala criada automaticamente a partir do documento GUEs (${parsedDoc?.fileName ?? ''}).`,
          order: schedules.length + 1,
          columns: [{ id: colId, label: colLabel, kind: 'primary' }],
          active: true,
        },
        []
      );
    } catch (err) {
      onActionError(err);
    } finally {
      setCreatingKey(null);
    }
  };

  const handleApplyImport = async () => {
    if (!parsedDoc || !importPlan || activeMatchedItems.length === 0) return;
    if (!isCloudSynced) {
      setErrorText('Publique primeiro as escalas iniciais no banco online para importar o arquivo.');
      return;
    }

    setApplying(true);
    setErrorText('');
    try {
      const updates = buildGuesMonthUpdates({
        year: selectedYear,
        month0: selectedMonth0,
        selectedItems: activeMatchedItems,
        schedules,
        entriesBySchedule,
      });

      if (updates.length === 0) {
        setErrorText('Nenhuma alteração necessária: os dias deste mês já correspondem ao documento.');
        setApplying(false);
        return;
      }

      let totalUnlocked = 0;
      let totalLocked = 0;
      let totalPrefilled = 0;
      const monthLabel = `${MONTH_NAMES_PT_FULL[selectedMonth0]}/${selectedYear}`;

      for (let i = 0; i < updates.length; i++) {
        const u = updates[i];
        setProgressText(
          `Aplicando ${u.schedule.name} (${i + 1}/${updates.length})...`
        );
        await saveEntriesBatch(
          adminToken,
          u.schedule,
          u.entriesToSave,
          [],
          'update_entries',
          `Importação Escala GUEs (${monthLabel})`,
          `Arquivo: ${parsedDoc.fileName} | ${u.unlockedCells} célula(s) liberada(s) 1º BI Mec, ${u.lockedCells} marcada(s) com X, ${u.prefilledCells} militar(es) pré-preenchido(s).`
        );
        // Clear any stale local draft so previously open cells never override newly locked 'X' cells
        clearWorkingDraft(`schedule_draft_${u.schedule.id}`);
        totalUnlocked += u.unlockedCells;
        totalLocked += u.lockedCells;
        totalPrefilled += u.prefilledCells;
      }

      onImported({
        year: selectedYear,
        month0: selectedMonth0,
        schedulesUpdated: updates.length,
        unlockedCells: totalUnlocked,
        lockedCells: totalLocked,
        prefilledCells: totalPrefilled,
      });
      resetState();
      onClose();
    } catch (err) {
      onActionError(err);
      setErrorText(
        err instanceof Error ? err.message : 'Erro ao aplicar a Escala GUEs no banco online.'
      );
    } finally {
      setApplying(false);
      setProgressText('');
    }
  };

  const renderMissingRow = (
    key: string,
    title: string,
    subtitle: string,
    suggestedColumnLabel: string,
    defaultScheduleId: string,
    daysCount: number,
    daysNumbers: number[]
  ) => {
    const chosenScheduleId =
      targetScheduleByMissingKey[key] ?? defaultScheduleId ?? schedules[0]?.id ?? '';
    const isBusy = creatingKey === key;

    return (
      <div
        key={key}
        className="p-3.5 rounded-lg bg-[#1A150D] border border-[#63512C] space-y-2.5"
      >
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="text-xs sm:text-sm font-semibold text-[#F1F5F3]">{title}</div>
            <div className="text-[11px] text-[#DFBE78] mt-0.5">{subtitle}</div>
            <div className="text-[11px] text-[#A4B3AB] font-mono mt-1">
              1º BI Mec ({daysCount} {daysCount === 1 ? 'dia' : 'dias'}):{' '}
              {daysNumbers.map((d) => String(d).padStart(2, '0')).join(', ')}
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 pt-1 border-t border-[#3B301B]">
          {schedules.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 flex-1 min-w-[220px]">
              <select
                value={chosenScheduleId}
                onChange={(e) =>
                  setTargetScheduleByMissingKey((prev) => ({
                    ...prev,
                    [key]: e.target.value,
                  }))
                }
                aria-label={`Escolher escala para ${suggestedColumnLabel}`}
                className="btl-select min-h-[34px] px-2.5 py-1 text-xs flex-1 min-w-[160px]"
              >
                {schedules.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
              <button
                type="button"
                disabled={isBusy || applying}
                onClick={() =>
                  void handleCreateColumnInExistingSchedule(
                    key,
                    suggestedColumnLabel,
                    chosenScheduleId
                  )
                }
                className="btl-btn btl-btn-secondary min-h-[34px] px-2.5 py-1 text-xs shrink-0"
              >
                <Plus className="w-3.5 h-3.5 text-[#DFBE78]" />
                <span>{isBusy ? 'Adicionando...' : 'Adicionar coluna'}</span>
              </button>
            </div>
          )}

          <button
            type="button"
            disabled={isBusy || applying}
            onClick={() =>
              void handleCreateNewScheduleForService(key, suggestedColumnLabel, suggestedColumnLabel)
            }
            className="btl-btn btl-btn-gold min-h-[34px] px-3 py-1 text-xs shrink-0"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>{isBusy ? 'Criando...' : 'Criar nova escala'}</span>
          </button>
        </div>
      </div>
    );
  };

  const yearOptions = useMemo(() => {
    const base = new Date().getFullYear();
    const set = new Set([base - 1, base, base + 1, base + 2, selectedYear]);
    return [...set].sort((a, b) => a - b);
  }, [selectedYear]);

  const totalAlerts =
    (importPlan?.unmatchedServices.length ?? 0) +
    (importPlan?.unmatchedExtraRoles.length ?? 0);

  return (
    <AnimatePresence>
      {isOpen && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={TRANSITION_MICRO}
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#050706]/80 p-3 sm:p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="gues-import-title"
          onClick={handleClose}
          onDragEnter={handleModalDragEnter}
          onDragOver={handleModalDragOver}
          onDragLeave={handleModalDragLeave}
          onDrop={handleModalDrop}
        >
          <motion.div
            initial={{ opacity: 0, scale: 0.98, y: 6 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.98, y: 4 }}
            transition={SPRING_MODAL}
            onClick={(e) => e.stopPropagation()}
            className={`relative w-full max-w-4xl btl-modal overflow-hidden max-h-[90vh] flex flex-col transition-colors ${
              isDraggingFile ? 'ring-2 ring-[#C8A45D]' : ''
            }`}
          >
            {isDraggingFile && (
              <div className="pointer-events-none absolute inset-0 z-30 flex flex-col items-center justify-center gap-3 bg-[#0A0D0C]/92 border-2 border-dashed border-[#C8A45D] rounded-xl p-6 text-center">
                <Upload className="w-10 h-10 text-[#DFBE78]" />
                <div className="font-display text-lg font-semibold text-[#F1F5F3]">
                  Solte o arquivo da Escala GUEs aqui
                </div>
                <p className="text-xs text-[#A4B3AB]">
                  Suporta arquivos PDF (.pdf), Word (.docx) ou texto (.txt)
                </p>
              </div>
            )}
            {/* Header */}
            <div className="px-5 sm:px-6 py-4 bg-[#161D1A] border-b border-[#1F2924] flex items-center justify-between gap-3 shrink-0">
              <div className="flex items-center gap-2.5 min-w-0">
                <span className="inline-flex items-center justify-center w-9 h-9 rounded-lg bg-[#13281E] border border-[#2D6248] text-[#DFBE78] shrink-0">
                  <FileUp className="w-4 h-4" />
                </span>
                <div className="min-w-0">
                  <h3
                    id="gues-import-title"
                    className="font-display text-base font-semibold text-[#F1F5F3] truncate"
                  >
                    Importar Previsão da Escala GUEs (1º BI Mec)
                  </h3>
                  <p className="text-xs text-[#A4B3AB] truncate">
                    Libera somente os dias do 1º BI Mec (Es), pré-preenche militares nomeados e bloqueia os demais dias com X.
                  </p>
                </div>
              </div>
              <button
                type="button"
                disabled={applying || parsing}
                onClick={handleClose}
                className="p-1.5 text-[#A4B3AB] hover:text-[#F1F5F3] hover:bg-[#1C2521] rounded-lg cursor-pointer"
                aria-label="Fechar importação GUEs"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Body */}
            <div className="p-5 sm:p-6 overflow-y-auto schedule-scroll flex-1 space-y-5">
              {errorText && (
                <div className="rounded-xl border border-[#5A262B] bg-[#241214] px-4 py-3 text-xs sm:text-sm text-[#FECACA] flex items-start gap-2.5">
                  <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-[#FCA5A5]" />
                  <span>{errorText}</span>
                </div>
              )}

              {!parsedDoc ? (
                <div className="space-y-4">
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept=".pdf,.docx,.txt"
                    onChange={(e) => void handleFileChange(e)}
                    className="hidden"
                  />
                  <button
                    type="button"
                    disabled={parsing}
                    onClick={() => fileInputRef.current?.click()}
                    className={`w-full border-2 border-dashed rounded-xl p-8 sm:p-10 flex flex-col items-center justify-center gap-3 text-center transition-colors cursor-pointer disabled:opacity-60 ${
                      isDraggingFile
                        ? 'border-[#C8A45D] bg-[#13281E]'
                        : 'border-[#63512C] hover:border-[#C8A45D] bg-[#0D1210] hover:bg-[#161D1A]'
                    }`}
                  >
                    <Upload className="w-8 h-8 text-[#DFBE78]" />
                    <div className="space-y-1">
                      <div className="text-sm sm:text-base font-semibold text-[#F1F5F3]">
                        {parsing
                          ? progressText || 'Lendo documento...'
                          : isDraggingFile
                          ? 'Solte o arquivo aqui para iniciar a leitura'
                          : 'Arraste o arquivo da Escala GUEs aqui ou clique para selecionar (.pdf ou .docx)'}
                      </div>
                      <p className="text-xs text-[#A4B3AB] max-w-lg mx-auto leading-relaxed">
                        Envie ou arraste o arquivo mensal no padrão <strong>PREVISÃO DA ESCALA DE SERVIÇO / REFORÇO</strong> (GUEs / 9ª Bda Inf Mtz). O sistema identifica automaticamente todos os dias do <strong>1º BI Mec (Es)</strong>.
                      </p>
                    </div>
                  </button>

                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
                    <div className="rounded-lg bg-[#0D1210] border border-[#1F2924] p-3.5 space-y-1">
                      <div className="font-semibold text-[#8CC4A7] flex items-center gap-1.5">
                        <Unlock className="w-3.5 h-3.5" />
                        <span>Dias do 1º BI Mec (Es)</span>
                      </div>
                      <p className="text-[#A4B3AB]">
                        Liberados para edição e já pré-preenchidos quando o documento indicar o militar.
                      </p>
                    </div>
                    <div className="rounded-lg bg-[#0D1210] border border-[#1F2924] p-3.5 space-y-1">
                      <div className="font-semibold text-[#A4B3AB] flex items-center gap-1.5">
                        <Lock className="w-3.5 h-3.5" />
                        <span>Dias de outras OM</span>
                      </div>
                      <p className="text-[#A4B3AB]">
                        Marcados automaticamente com <strong className="font-mono text-[#F1F5F3]">X</strong> e bloqueados para evitar escalação indevida.
                      </p>
                    </div>
                    <div className="rounded-lg bg-[#0D1210] border border-[#1F2924] p-3.5 space-y-1">
                      <div className="font-semibold text-[#DFBE78] flex items-center gap-1.5">
                        <AlertTriangle className="w-3.5 h-3.5" />
                        <span>Serviços não cadastrados</span>
                      </div>
                      <p className="text-[#A4B3AB]">
                        Sinalizados na hora com opção de criar escala ou adicionar coluna antes de aplicar.
                      </p>
                    </div>
                  </div>
                </div>
              ) : (
                importPlan && (
                  <div className="space-y-5">
                    {/* File + Month/Year Confirmation Strip */}
                    <div className="rounded-xl bg-[#0D1210] border border-[#1F2924] p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                      <div className="flex items-start gap-2.5 min-w-0">
                        <FileText className="w-4 h-4 text-[#DFBE78] shrink-0 mt-0.5" />
                        <div className="min-w-0">
                          <div className="text-xs sm:text-sm font-semibold text-[#F1F5F3] truncate">
                            {parsedDoc.fileName}
                          </div>
                          {parsedDoc.updatedHeader && (
                            <div className="text-[11px] text-[#A4B3AB] truncate">
                              {parsedDoc.updatedHeader}
                            </div>
                          )}
                        </div>
                      </div>

                      <div className="flex items-center gap-2 shrink-0">
                        <span className="text-xs text-[#A4B3AB]">Referência:</span>
                        <select
                          value={selectedMonth0}
                          onChange={(e) => setSelectedMonth0(Number(e.target.value))}
                          aria-label="Mês de referência"
                          className="btl-select w-auto min-h-[34px] px-2.5 py-1 text-xs"
                        >
                          {MONTH_NAMES_PT_FULL.map((m, idx) => (
                            <option key={m} value={idx}>
                              {m}
                            </option>
                          ))}
                        </select>
                        <select
                          value={selectedYear}
                          onChange={(e) => setSelectedYear(Number(e.target.value))}
                          aria-label="Ano de referência"
                          className="btl-select w-auto min-h-[34px] px-2.5 py-1 text-xs font-mono"
                        >
                          {yearOptions.map((y) => (
                            <option key={y} value={y}>
                              {y}
                            </option>
                          ))}
                        </select>
                      </div>
                    </div>

                    {/* Summary Metrics */}
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 text-center">
                      <div className="rounded-lg bg-[#161D1A] border border-[#1F2924] p-3">
                        <div className="font-mono text-lg font-bold text-[#F1F5F3] tabular-nums">
                          {previewSummary.columnsCount}
                        </div>
                        <div className="text-[11px] text-[#A4B3AB]">Colunas vinculadas</div>
                      </div>
                      <div className="rounded-lg bg-[#13281E] border border-[#2D6248] p-3">
                        <div className="font-mono text-lg font-bold text-[#8CC4A7] tabular-nums">
                          {previewSummary.unlockedCells}
                        </div>
                        <div className="text-[11px] text-[#8CC4A7]">Dias 1º BI Mec abertos</div>
                      </div>
                      <div className="rounded-lg bg-[#0D1210] border border-[#28352F] p-3">
                        <div className="font-mono text-lg font-bold text-[#A4B3AB] tabular-nums">
                          {previewSummary.lockedCells}
                        </div>
                        <div className="text-[11px] text-[#A4B3AB]">Células bloqueadas (X)</div>
                      </div>
                      <div className="rounded-lg bg-[#1C1810] border border-[#63512C] p-3">
                        <div className="font-mono text-lg font-bold text-[#DFBE78] tabular-nums">
                          {previewSummary.prefilledCells}
                        </div>
                        <div className="text-[11px] text-[#DFBE78]">Militares pré-escalados</div>
                      </div>
                    </div>

                    {/* ALERTS: Unmatched Services & Extra EFETIVO Roles */}
                    {totalAlerts > 0 && (
                      <div className="space-y-3">
                        <div className="flex items-center gap-2 text-xs sm:text-sm font-semibold text-[#DFBE78]">
                          <AlertTriangle className="w-4 h-4 shrink-0" />
                          <span>
                            Atenção: {totalAlerts}{' '}
                            {totalAlerts === 1
                              ? 'serviço/função do documento ainda não está cadastrado no site'
                              : 'serviços/funções do documento ainda não estão cadastrados no site'}
                          </span>
                        </div>

                        <div className="space-y-2.5">
                          {importPlan.unmatchedServices.map((svc: GuesParsedService) =>
                            renderMissingRow(
                              `unmatched_${svc.key}`,
                              svc.title,
                              `Serviço com escalação do 1º BI Mec (Es) não encontrado em nenhuma escala atual.${
                                svc.efetivo ? ` Efetivo: ${svc.efetivo}` : ''
                              }`,
                              svc.title.replace(/\s*–.*$/, '').trim(),
                              schedules[0]?.id ?? '',
                              svc.daysForUnit.length,
                              svc.daysForUnit.map((d) => d.day)
                            )
                          )}

                          {importPlan.unmatchedExtraRoles.map((role: GuesMissingRoleSuggestion) =>
                            renderMissingRow(
                              `role_${role.id}`,
                              `${role.roleLabel} — ${role.parentServiceTitle}`,
                              `O efetivo do documento prevê "${role.roleLabel}" além do comandante já vinculado. Crie uma coluna ou escala se desejar controlar este posto no SIEB.`,
                              role.suggestedColumnLabel,
                              role.suggestedScheduleId ?? schedules[0]?.id ?? '',
                              role.daysForUnit.length,
                              role.daysForUnit.map((d) => d.day)
                            )
                          )}
                        </div>
                      </div>
                    )}

                    {/* MATCHED SERVICES LIST */}
                    <div className="space-y-2.5">
                      <div className="flex items-center justify-between gap-2">
                        <h4 className="text-xs sm:text-sm font-semibold text-[#F1F5F3] flex items-center gap-1.5">
                          <CheckCircle2 className="w-4 h-4 text-[#8CC4A7]" />
                          <span>
                            Serviços encontrados e vinculados ({importPlan.matchedServices.length})
                          </span>
                        </h4>
                        <span className="text-[11px] text-[#A4B3AB]">
                          Escalas internas do batalhão não serão alteradas
                        </span>
                      </div>

                      <div className="rounded-xl border border-[#1F2924] divide-y divide-[#1C2521] bg-[#0D1210]">
                        {importPlan.matchedServices.map(({ service, targets }) => {
                          const included = !excludedKeys.has(service.key);
                          const hasUnitDays = service.daysForUnit.length > 0;
                          const namedDays = service.daysForUnit.filter((d) => Boolean(d.matchedDisplay));

                          return (
                            <div
                              key={service.key}
                              className={`p-3.5 space-y-2 transition-opacity ${
                                included ? 'opacity-100' : 'opacity-45'
                              }`}
                            >
                              <div className="flex items-start justify-between gap-3">
                                <label className="flex items-start gap-2.5 cursor-pointer min-w-0">
                                  <input
                                    type="checkbox"
                                    checked={included}
                                    onChange={() => toggleServiceKey(service.key)}
                                    className="mt-1 accent-[#24533C]"
                                  />
                                  <div className="min-w-0">
                                    <div className="text-xs sm:text-sm font-semibold text-[#F1F5F3]">
                                      {service.title}
                                    </div>
                                    <div className="flex flex-wrap items-center gap-1.5 mt-1">
                                      {targets.map((t) => (
                                        <span
                                          key={`${t.scheduleId}_${t.columnId}`}
                                          className="inline-flex items-center px-2 py-0.5 rounded bg-[#161D1A] border border-[#28352F] text-[11px] text-[#C8D4CD]"
                                        >
                                          {t.scheduleName} →{' '}
                                          <strong className="ml-1 text-[#DFBE78]">
                                            {t.columnLabel}
                                          </strong>
                                        </span>
                                      ))}
                                    </div>
                                  </div>
                                </label>

                                <div className="flex items-center gap-1.5 shrink-0">
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setExpandedDayEditorKey((prev) =>
                                        prev === service.key ? null : service.key
                                      )
                                    }
                                    className="px-2 py-0.5 rounded border border-[#28352F] bg-[#161D1A] hover:border-[#C8A45D] text-[11px] font-medium text-[#C8D4CD] hover:text-[#DFBE78] cursor-pointer transition-colors"
                                  >
                                    {expandedDayEditorKey === service.key ? 'Ocultar dias' : 'Revisar dias'}
                                  </button>
                                  <span
                                    className={`font-mono text-[11px] font-semibold px-2 py-0.5 rounded border tabular-nums ${
                                      hasUnitDays
                                        ? 'bg-[#13281E] text-[#8CC4A7] border-[#2D6248]'
                                        : 'bg-[#161D1A] text-[#6E7E76] border-[#28352F]'
                                    }`}
                                  >
                                    {hasUnitDays
                                      ? `${service.daysForUnit.length} ${
                                          service.daysForUnit.length === 1 ? 'dia' : 'dias'
                                        }`
                                      : '0 dias (tudo X)'}
                                  </span>
                                </div>
                              </div>

                              {service.efetivo && (
                                <div className="pl-6 text-[11px] text-[#A4B3AB]">
                                  Efetivo previsto: <span className="text-[#C8D4CD]">{service.efetivo}</span>
                                </div>
                              )}

                              {hasUnitDays ? (
                                <div className="pl-6 space-y-1">
                                  <div className="text-[11px] font-mono text-[#8CC4A7]">
                                    Dias liberados (1º BI Mec):{' '}
                                    {service.daysForUnit
                                      .map((d) => String(d.day).padStart(2, '0'))
                                      .join(', ')}
                                  </div>
                                  {namedDays.length > 0 && (
                                    <div className="flex flex-wrap gap-1.5 pt-0.5">
                                      {namedDays.map((d) => (
                                        <span
                                          key={d.day}
                                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-[#1C1810] border border-[#63512C] text-[11px] text-[#DFBE78]"
                                        >
                                          <span className="font-mono font-bold">
                                            Dia {String(d.day).padStart(2, '0')}:
                                          </span>
                                          <span className="text-[#F1F5F3] font-semibold">
                                            {d.matchedDisplay}
                                          </span>
                                        </span>
                                      ))}
                                    </div>
                                  )}
                                </div>
                              ) : (
                                <div className="pl-6 text-[11px] text-[#6E7E76]">
                                  1º BI Mec (Es) não foi escalado neste mês — todos os dias do mês receberão X.
                                </div>
                              )}

                              {expandedDayEditorKey === service.key && (
                                <div className="pl-6 pt-2 space-y-1.5">
                                  <div className="text-[11px] text-[#A4B3AB]">
                                    Clique em qualquer dia para alternar entre <strong className="text-[#8CC4A7]">Liberado (1º BI Mec)</strong> e <strong className="text-[#94A3B8]">Bloqueado (X)</strong>:
                                  </div>
                                  <div className="flex flex-wrap gap-1">
                                    {Array.from(
                                      { length: getDaysInMonth(selectedYear, selectedMonth0) },
                                      (_, i) => i + 1
                                    ).map((dayNum) => {
                                      const isOpen = service.daysForUnit.some(
                                        (d) => d.day === dayNum
                                      );
                                      return (
                                        <button
                                          key={dayNum}
                                          type="button"
                                          onClick={() => toggleDayForService(service.key, dayNum)}
                                          className={`w-8 h-7 rounded font-mono text-[11px] font-bold border transition-colors cursor-pointer tabular-nums ${
                                            isOpen
                                              ? 'bg-[#24533C] border-[#4B9973] text-[#F1F5F3]'
                                              : 'bg-[repeating-linear-gradient(135deg,#2D343B_0px,#2D343B_4px,#1E2329_4px,#1E2329_8px)] border-[#4B5662] text-[#94A3B8] hover:border-[#C8A45D]'
                                          }`}
                                          title={
                                            isOpen
                                              ? `Dia ${dayNum}: Liberado (clique para bloquear com X)`
                                              : `Dia ${dayNum}: Bloqueado com X (clique para liberar)`
                                          }
                                        >
                                          {String(dayNum).padStart(2, '0')}
                                        </button>
                                      );
                                    })}
                                  </div>
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </div>

                    {/* Informational Collapsible: Services of other OMs only (0 days for 1º BI Mec) */}
                    {importPlan.otherUnitOnlyServices.length > 0 && (
                      <div className="rounded-xl border border-[#1F2924] bg-[#0D1210] overflow-hidden">
                        <button
                          type="button"
                          onClick={() => setShowOtherOmServices((v) => !v)}
                          className="w-full px-4 py-2.5 flex items-center justify-between gap-2 text-xs text-[#A4B3AB] hover:text-[#F1F5F3] cursor-pointer"
                        >
                          <span>
                            Outros serviços do documento sem dias do 1º BI Mec (Es) (
                            {importPlan.otherUnitOnlyServices.length})
                          </span>
                          {showOtherOmServices ? (
                            <ChevronUp className="w-4 h-4" />
                          ) : (
                            <ChevronDown className="w-4 h-4" />
                          )}
                        </button>
                        {showOtherOmServices && (
                          <div className="px-4 pb-3 pt-1 border-t border-[#1F2924] flex flex-wrap gap-1.5">
                            {importPlan.otherUnitOnlyServices.map((s) => (
                              <span
                                key={s.key}
                                className="px-2 py-0.5 rounded bg-[#161D1A] border border-[#28352F] text-[11px] text-[#6E7E76]"
                              >
                                {s.title}
                              </span>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )
              )}
            </div>

            {/* Footer */}
            <div className="px-5 sm:px-6 py-3.5 bg-[#0D1210] border-t border-[#1F2924] flex flex-wrap items-center justify-between gap-2.5 shrink-0">
              {parsedDoc ? (
                <button
                  type="button"
                  disabled={applying}
                  onClick={resetState}
                  className="btl-btn btl-btn-secondary text-xs sm:text-sm"
                >
                  Escolher outro arquivo
                </button>
              ) : (
                <span />
              )}

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={applying || parsing}
                  onClick={handleClose}
                  className="btl-btn btl-btn-secondary text-xs sm:text-sm"
                >
                  Fechar
                </button>
                {parsedDoc && importPlan && (
                  <button
                    type="button"
                    disabled={applying || activeMatchedItems.length === 0 || !isCloudSynced}
                    onClick={() => void handleApplyImport()}
                    className="btl-btn btl-btn-gold text-xs sm:text-sm px-5"
                  >
                    <Check className="w-4 h-4" />
                    <span>
                      {applying
                        ? progressText || 'Aplicando...'
                        : `Aplicar ${MONTH_NAMES_PT_FULL[selectedMonth0]}/${selectedYear} (${activeMatchedItems.length})`}
                    </span>
                  </button>
                )}
              </div>
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
};
