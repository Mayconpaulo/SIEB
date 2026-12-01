import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  ArrowDownUp,
  CheckCircle2,
  CloudUpload,
  FileSpreadsheet,
  Pencil,
  Plus,
  Search,
  ShieldAlert,
  Trash2,
  Umbrella,
  Upload,
  UserCheck,
  UserMinus,
  X,
} from 'lucide-react';
import * as XLSX from 'xlsx';
import { getRestoredSlice, registerSnapshotProvider } from '../lib/autoUpdate';
import {
  connectGoogleSheetsPopup,
  formatGoogleOAuthError,
  getGoogleAccessToken,
  setGoogleAccessToken,
} from '../lib/firebase';
import {
  fetchOfficialRosterFromGoogleSheets,
  GoogleSheetsAuthError,
} from '../lib/googleSheetsService';
import {
  buildImportMergePlan,
  comparePersonnelBySeniority,
  formatIsoDateBrShort,
  formatPersonnelDisplay,
  getPersonVacationPeriods,
  getRankOrder,
  isVacationPeriod,
  normalizeMilitaryText,
  normalizeRankLabel,
  parseMilitaryInput,
  parseProgressiveSearchQuery,
  scoreProgressivePersonnelMatch,
  sortMilitaryRanks,
} from '../lib/matrixEngine';
import { SPRING_MODAL, TRANSITION_MICRO } from '../lib/motion';
import {
  countPendingBattalionSync,
  createPersonnelProfile,
  importPersonnelBatch,
  setPersonnelActiveStatus,
  syncBattalionPersonnelToFirestore,
  updatePersonnelProfile,
} from '../lib/personnelService';
import {
  BLUEPRINT_LIMITS,
  MILITARY_RANKS,
  SCALE_MODE_LABELS,
  type BlockedPeriod,
  type ImportRowCandidate,
  type PersonnelProfile,
  type PersonnelScaleMode,
  type ScheduleModel,
} from '../types/schedule';
import {
  computeSeniorityOrderForPlacement,
  getSameRankPeers,
  inferInitialPlacement,
  SenioritySelector,
} from './ConfirmNewPersonnelModal';

interface AdminPersonnelTabProps {
  adminToken: string;
  personnel: PersonnelProfile[];
  schedules: ScheduleModel[];
  personnelLoaded?: boolean;
  busyMessage: string;
  setBusyMessage: (msg: string) => void;
  setFeedback: (fb: { type: 'success' | 'error'; text: string } | null) => void;
  onActionError: (err: unknown) => void;
}

function extractCandidatesFromSheetRows(rows: Record<string, unknown>[]): ImportRowCandidate[] {
  const candidates: ImportRowCandidate[] = [];

  for (const row of rows) {
    const entries = Object.entries(row);
    const getVal = (patterns: RegExp[]): string => {
      for (const [k, v] of entries) {
        const keyNorm = normalizeMilitaryText(k);
        if (patterns.some((p) => p.test(keyNorm))) {
          return String(v ?? '').trim();
        }
      }
      return '';
    };

    const fullName = getVal([/NOME COMPLETO/, /^NOME$/, /MILITAR/]);
    const warName = getVal([/GUERRA/, /NOME DE GUERRA/, /NG/]);
    const rank = getVal([/GRAD/, /POSTO/, /P\/G/, /PG/]);
    const company = getVal([/CIA/, /COMPANHIA/, /SU/, /SUBUNIDADE/, /PELOT/]);
    const ordRaw = getVal([/^ORD$/, /^ANT/, /ANTIGUIDADE/, /^NR$/, /^N[º°]$/]);
    const parsedOrd = ordRaw ? Number(ordRaw.replace(',', '.')) : NaN;
    const seniorityOrder =
      Number.isFinite(parsedOrd) && parsedOrd >= 0.001 && parsedOrd <= 99999
        ? Math.round(parsedOrd * 1000) / 1000
        : undefined;

    if (fullName || warName) {
      const parsed = !rank ? parseMilitaryInput(fullName || warName) : null;
      candidates.push({
        fullName: (parsed ? parsed.fullName : fullName) || warName,
        warName: (warName || (parsed ? parsed.warName : fullName)).toUpperCase(),
        rank: rank || parsed?.rank || '',
        company,
        ...(seniorityOrder !== undefined ? { seniorityOrder } : {}),
      });
    } else {
      // Fallback: join non-empty cells and parse single-column roster
      const joined = entries
        .map(([, v]) => String(v ?? '').trim())
        .filter(Boolean)
        .join(' ');
      const parsed = parseMilitaryInput(joined);
      if (parsed) {
        candidates.push({
          fullName: parsed.fullName,
          warName: parsed.warName,
          rank: parsed.rank,
          company: '',
          ...(seniorityOrder !== undefined ? { seniorityOrder } : {}),
        });
      }
    }
  }

  return candidates;
}

function parsePlainTextLines(text: string): ImportRowCandidate[] {
  const candidates: ImportRowCandidate[] = [];
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  for (const line of lines) {
    const parts = line.split(/[;\t,]/).map((p) => p.trim());
    if (parts.length >= 2) {
      // Support formats: "3º Sgt; Paulo Silva; PAULO SILVA; 1ª Cia" or "Paulo Silva; 3º Sgt"
      const firstIsRank = parseMilitaryInput(`${parts[0]} TESTE`)?.rank;
      if (firstIsRank) {
        candidates.push({
          rank: parts[0],
          fullName: parts[1] || '',
          warName: (parts[2] || parts[1] || '').toUpperCase(),
          company: parts[3] || '',
        });
        continue;
      }
      candidates.push({
        fullName: parts[0],
        warName: (parts[1] || parts[0]).toUpperCase(),
        rank: parts[2] || '',
        company: parts[3] || '',
      });
    } else {
      const parsed = parseMilitaryInput(line);
      if (parsed) {
        candidates.push({
          fullName: parsed.fullName,
          warName: parsed.warName,
          rank: parsed.rank,
          company: '',
        });
      }
    }
  }
  return candidates;
}

export const AdminPersonnelTab: React.FC<AdminPersonnelTabProps> = ({
  adminToken,
  personnel,
  schedules,
  personnelLoaded = false,
  busyMessage,
  setBusyMessage,
  setFeedback,
  onActionError,
}) => {
  const restoredPersonnel = useMemo(
    () =>
      getRestoredSlice<{
        search?: string;
        statusFilter?: 'active' | 'inactive' | 'all';
        rankFilter?: string;
        editingPerson?: {
          mode: 'create' | 'edit';
          original?: PersonnelProfile;
          fullName: string;
          warName: string;
          rank: string;
          company: string;
          scaleMode: PersonnelScaleMode;
          assignedScheduleIds?: string[];
          blockedPeriods?: BlockedPeriod[];
          seniorityPlacement?: string;
          seniorityManual?: string;
          confirmingCreate?: boolean;
        } | null;
      }>('personnel'),
    []
  );

  const [search, setSearch] = useState(restoredPersonnel?.search ?? '');
  const [statusFilter, setStatusFilter] = useState<'active' | 'inactive' | 'all'>(
    restoredPersonnel?.statusFilter ?? 'active'
  );
  const [rankFilter, setRankFilter] = useState(restoredPersonnel?.rankFilter ?? 'all');

  const [editingPerson, setEditingPerson] = useState<{
    mode: 'create' | 'edit';
    original?: PersonnelProfile;
    fullName: string;
    warName: string;
    rank: string;
    company: string;
    scaleMode: PersonnelScaleMode;
    assignedScheduleIds: string[];
    blockedPeriods: BlockedPeriod[];
    newVacStart: string;
    newVacEnd: string;
    vacError?: string;
    seniorityPlacement: string;
    seniorityManual: string;
    confirmingCreate: boolean;
  } | null>(
    restoredPersonnel?.editingPerson
      ? {
          ...restoredPersonnel.editingPerson,
          assignedScheduleIds: restoredPersonnel.editingPerson.assignedScheduleIds ?? [],
          blockedPeriods: restoredPersonnel.editingPerson.blockedPeriods ?? [],
          newVacStart: '',
          newVacEnd: '',
          seniorityPlacement: restoredPersonnel.editingPerson.seniorityPlacement ?? 'bottom',
          seniorityManual: restoredPersonnel.editingPerson.seniorityManual ?? '',
          confirmingCreate: restoredPersonnel.editingPerson.confirmingCreate ?? false,
        }
      : null
  );

  const scheduleById = useMemo(
    () => new Map(schedules.map((s) => [s.id, s])),
    [schedules]
  );

  const personnelSnapshotRef = useRef({ search, statusFilter, rankFilter, editingPerson });
  personnelSnapshotRef.current = { search, statusFilter, rankFilter, editingPerson };

  useEffect(() => registerSnapshotProvider('personnel', () => personnelSnapshotRef.current), []);

  const [showImportModal, setShowImportModal] = useState(false);
  const [isDraggingImportFile, setIsDraggingImportFile] = useState(false);
  const [pasteText, setPasteText] = useState('');
  const [importDraftRows, setImportDraftRows] = useState<ImportRowCandidate[] | null>(null);
  const [importFileName, setImportFileName] = useState('');
  const [confirmNamesChecked, setConfirmNamesChecked] = useState(false);
  const [confirmSeniorityChecked, setConfirmSeniorityChecked] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [visibleCount, setVisibleCount] = useState(100);

  useEffect(() => {
    setVisibleCount(100);
  }, [search, statusFilter, rankFilter]);

  const availableRanks = useMemo(
    () => sortMilitaryRanks(Array.from(new Set(personnel.map((p) => p.rank).filter(Boolean)))),
    [personnel]
  );

  const pendingSyncCount = useMemo(
    () => (personnelLoaded ? countPendingBattalionSync(personnel) : 0),
    [personnel, personnelLoaded]
  );

  const handleManualSyncBattalion = async () => {
    if (pendingSyncCount <= 0) return;
    setBusyMessage(`Sincronizando ${pendingSyncCount} militar(es) no banco online...`);
    setFeedback(null);
    try {
      const { created, updated, deactivatedSoldiers } = await syncBattalionPersonnelToFirestore(
        adminToken,
        personnel
      );
      setFeedback({
        type: 'success',
        text: `Efetivo sincronizado no banco online: ${created} cadastrado(s), ${updated} atualizado(s)${
          deactivatedSoldiers > 0 ? `, ${deactivatedSoldiers} soldado(s) removido(s)` : ''
        }.`,
      });
    } catch (err) {
      onActionError(err);
    } finally {
      setBusyMessage('');
    }
  };

  const handleLoadFromGoogleSheetsRoster = async () => {
    setFeedback(null);
    setBusyMessage('Lendo relação oficial do efetivo no Google Sheets...');
    try {
      let token = getGoogleAccessToken();
      if (!token) {
        const res = await connectGoogleSheetsPopup();
        token = res.accessToken;
      }
      if (!token) {
        setFeedback({
          type: 'error',
          text: 'Não foi possível obter permissão do Google Sheets. Tente novamente.',
        });
        return;
      }
      const { sheetTitle, candidates } = await fetchOfficialRosterFromGoogleSheets(token);
      if (candidates.length === 0) {
        setFeedback({
          type: 'error',
          text: 'Nenhum militar encontrado na aba Ctr Efetivo da planilha Google.',
        });
        return;
      }
      const prepared = prepareImportDraftRows(candidates);
      setImportFileName(`Google Sheets — ${sheetTitle}`);
      setImportDraftRows(prepared);
      setConfirmNamesChecked(false);
      setConfirmSeniorityChecked(false);
      setShowImportModal(true);
    } catch (err) {
      if (err instanceof GoogleSheetsAuthError) {
        setGoogleAccessToken(null);
        setFeedback({
          type: 'error',
          text: 'Permissão do Google Sheets expirada ou não autorizada. Clique novamente para reconectar.',
        });
      } else if (typeof (err as { code?: string })?.code === 'string' && (err as { code: string }).code.startsWith('auth/')) {
        setFeedback({
          type: 'error',
          text: formatGoogleOAuthError(err),
        });
      } else {
        onActionError(err);
      }
    } finally {
      setBusyMessage('');
    }
  };

  const filtered = useMemo(() => {
    const parsedQuery = parseProgressiveSearchQuery(search);
    const rawNorm = normalizeMilitaryText(search);
    const matched: { person: PersonnelProfile; score: number }[] = [];

    for (const p of personnel) {
      if (statusFilter === 'active' && !p.active) continue;
      if (statusFilter === 'inactive' && p.active) continue;
      if (rankFilter !== 'all' && p.rank !== rankFilter) continue;

      if (rawNorm) {
        const progressiveScore = scoreProgressivePersonnelMatch(p, parsedQuery);
        if (progressiveScore > 0) {
          matched.push({ person: p, score: progressiveScore });
        } else if (
          rawNorm.length >= 2 &&
          normalizeMilitaryText(p.company).includes(rawNorm)
        ) {
          matched.push({ person: p, score: 5 });
        }
      } else {
        matched.push({ person: p, score: 0 });
      }
    }

    if (rawNorm) {
      matched.sort(
        (a, b) => b.score - a.score || comparePersonnelBySeniority(a.person, b.person)
      );
    } else {
      matched.sort((a, b) => comparePersonnelBySeniority(a.person, b.person));
    }

    return matched.map((m) => m.person);
  }, [personnel, search, statusFilter, rankFilter]);

  const visiblePersonnel = useMemo(
    () => filtered.slice(0, visibleCount),
    [filtered, visibleCount]
  );

  // Helper: assign smart initial seniority numbers to imported candidates (preserving existing or appending after rank)
  const prepareImportDraftRows = (candidates: ImportRowCandidate[]): ImportRowCandidate[] => {
    const nextByRank = new Map<string, number>();
    const getNextForRank = (rank: string): number => {
      const norm = normalizeMilitaryText(normalizeRankLabel(rank)) || '__NONE__';
      const existingNext = nextByRank.get(norm);
      if (existingNext !== undefined) {
        nextByRank.set(norm, existingNext + 1);
        return existingNext;
      }
      const peers = getSameRankPeers(rank, personnel);
      const lastOrd =
        peers.length > 0
          ? peers[peers.length - 1].seniorityOrder ?? getRankOrder(rank) * 100 + peers.length
          : getRankOrder(rank) * 100;
      const start = Math.floor(lastOrd) + 1;
      nextByRank.set(norm, start + 1);
      return start;
    };

    const initialPlan = buildImportMergePlan(candidates, personnel);
    return initialPlan.map((item) => ({
      ...item.candidate,
      seniorityOrder:
        item.candidate.seniorityOrder ??
        item.matchedProfile?.seniorityOrder ??
        getNextForRank(item.candidate.rank),
    }));
  };

  const applyBulkSeniorityToImport = (mode: 'doc_order' | 'rank_end') => {
    if (!importDraftRows) return;
    if (mode === 'doc_order') {
      setImportDraftRows(
        importDraftRows.map((row, idx) => ({
          ...row,
          seniorityOrder: idx + 1,
        }))
      );
      return;
    }
    const nextByRank = new Map<string, number>();
    setImportDraftRows(
      importDraftRows.map((row) => {
        const norm = normalizeMilitaryText(normalizeRankLabel(row.rank)) || '__NONE__';
        let nextOrd = nextByRank.get(norm);
        if (nextOrd === undefined) {
          const peers = getSameRankPeers(row.rank, personnel);
          const lastOrd =
            peers.length > 0
              ? peers[peers.length - 1].seniorityOrder ?? getRankOrder(row.rank) * 100 + peers.length
              : getRankOrder(row.rank) * 100;
          nextOrd = Math.floor(lastOrd) + 1;
        }
        nextByRank.set(norm, nextOrd + 1);
        return { ...row, seniorityOrder: nextOrd };
      })
    );
  };

  const editingComputedSeniority = useMemo(() => {
    if (!editingPerson) return null;
    return computeSeniorityOrderForPlacement(
      editingPerson.seniorityPlacement,
      editingPerson.seniorityManual,
      editingPerson.rank,
      personnel,
      editingPerson.original?.id
    );
  }, [editingPerson, personnel]);

  const handleSavePerson = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingPerson) return;

    // For new manual registrations, always ask the admin to confirm full name, war name, and seniority first
    if (editingPerson.mode === 'create' && !editingPerson.confirmingCreate) {
      setEditingPerson({ ...editingPerson, confirmingCreate: true });
      return;
    }

    const computedOrd = editingComputedSeniority?.seniorityOrder;

    setBusyMessage(
      editingPerson.mode === 'create' ? 'Cadastrando militar...' : 'Atualizando cadastro...'
    );
    setFeedback(null);
    try {
      if (editingPerson.mode === 'create') {
        const res = await createPersonnelProfile(
          adminToken,
          {
            fullName: editingPerson.fullName,
            warName: editingPerson.warName,
            rank: editingPerson.rank,
            company: editingPerson.company,
            seniorityOrder: computedOrd,
            scaleMode: editingPerson.scaleMode,
            assignedScheduleIds: editingPerson.assignedScheduleIds,
            blockedPeriods: editingPerson.blockedPeriods,
          },
          personnel
        );
        setEditingPerson(null);
        setFeedback({
          type: 'success',
          text: res.created
            ? `Militar ${formatPersonnelDisplay(res.profile)} cadastrado na base do efetivo (Antiguidade #${res.profile.seniorityOrder ?? '—'}).`
            : `O militar ${formatPersonnelDisplay(res.profile)} já estava cadastrado (duplicação evitada).`,
        });
      } else if (editingPerson.original) {
        await updatePersonnelProfile(adminToken, editingPerson.original, {
          fullName: editingPerson.fullName,
          warName: editingPerson.warName,
          rank: editingPerson.rank,
          company: editingPerson.company,
          seniorityOrder: computedOrd,
          scaleMode: editingPerson.scaleMode,
          assignedScheduleIds: editingPerson.assignedScheduleIds,
          blockedPeriods: editingPerson.blockedPeriods,
        });
        setEditingPerson(null);
        setFeedback({
          type: 'success',
          text: 'Cadastro, férias e antiguidade do militar atualizados com sucesso.',
        });
      }
    } catch (err) {
      onActionError(err);
    } finally {
      setBusyMessage('');
    }
  };

  const handleToggleActive = async (person: PersonnelProfile) => {
    setBusyMessage(person.active ? 'Desativando cadastro...' : 'Reativando cadastro...');
    setFeedback(null);
    try {
      await setPersonnelActiveStatus(adminToken, person, !person.active);
      setFeedback({
        type: 'success',
        text: person.active
          ? `${formatPersonnelDisplay(person)} desativado (histórico de serviços e missões preservado).`
          : `${formatPersonnelDisplay(person)} reativado no efetivo.`,
      });
    } catch (err) {
      onActionError(err);
    } finally {
      setBusyMessage('');
    }
  };

  const processImportFile = async (file: File) => {
    setImportFileName(file.name);

    try {
      const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
      let candidates: ImportRowCandidate[] = [];

      if (ext === 'xlsx' || ext === 'xls') {
        const buf = await file.arrayBuffer();
        const workbook = XLSX.read(buf, { type: 'array' });
        const sheetName = workbook.SheetNames[0];
        const sheet = workbook.Sheets[sheetName];
        const jsonRows = XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet, { defval: '' });
        candidates = extractCandidatesFromSheetRows(jsonRows);
      } else {
        const text = await file.text();
        candidates = parsePlainTextLines(text);
      }

      setImportDraftRows(prepareImportDraftRows(candidates));
      setConfirmNamesChecked(false);
      setConfirmSeniorityChecked(false);
    } catch {
      setFeedback({
        type: 'error',
        text: 'Não foi possível ler o arquivo. Utilize formatos Excel (.xlsx/.xls), CSV ou cole a lista de nomes.',
      });
    } finally {
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    await processImportFile(file);
  };

  const handleAnalyzePasted = () => {
    const candidates = parsePlainTextLines(pasteText);
    setImportFileName('Lista colada');
    setImportDraftRows(prepareImportDraftRows(candidates));
    setConfirmNamesChecked(false);
    setConfirmSeniorityChecked(false);
  };

  const importPlan = useMemo(() => {
    if (!importDraftRows) return null;
    return buildImportMergePlan(importDraftRows, personnel);
  }, [importDraftRows, personnel]);

  const handleConfirmImport = async () => {
    if (!importPlan || importPlan.length === 0) return;
    if (!confirmNamesChecked || !confirmSeniorityChecked) return;
    setBusyMessage('Importando e conciliando efetivo no banco online...');
    setFeedback(null);
    try {
      const summary = await importPersonnelBatch(adminToken, importPlan);
      setShowImportModal(false);
      setImportDraftRows(null);
      setConfirmNamesChecked(false);
      setConfirmSeniorityChecked(false);
      setPasteText('');
      setFeedback({
        type: 'success',
        text: `Importação confirmada: ${summary.created} novo(s), ${summary.updated} atualizado(s), ${summary.unchanged} já existente(s). Histórico preservado.`,
      });
    } catch (err) {
      onActionError(err);
    } finally {
      setBusyMessage('');
    }
  };

  const importCounts = useMemo(() => {
    if (!importPlan) return { create: 0, update: 0, unchanged: 0 };
    return {
      create: importPlan.filter((i) => i.action === 'create').length,
      update: importPlan.filter((i) => i.action === 'update').length,
      unchanged: importPlan.filter((i) => i.action === 'unchanged').length,
    };
  }, [importPlan]);

  return (
    <div className="space-y-4">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex items-baseline gap-2.5">
          <h2 className="font-display text-lg font-semibold text-[#F1F5F3]">
            Efetivo Cadastrado ({personnel.filter((p) => p.active).length} ativos)
          </h2>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {pendingSyncCount > 0 && (
            <button
              type="button"
              disabled={Boolean(busyMessage)}
              onClick={() => void handleManualSyncBattalion()}
              className="btl-btn btl-btn-secondary text-xs sm:text-sm"
            >
              <CloudUpload className="w-4 h-4 text-[#8CC4A7]" />
              <span>Sincronizar efetivo ({pendingSyncCount})</span>
            </button>
          )}
          <button
            type="button"
            disabled={Boolean(busyMessage)}
            onClick={() => void handleLoadFromGoogleSheetsRoster()}
            className="btl-btn btl-btn-secondary text-xs sm:text-sm"
          >
            <FileSpreadsheet className="w-4 h-4 text-[#8CC4A7]" />
            <span>Planilha Google</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setImportDraftRows(null);
              setConfirmNamesChecked(false);
              setConfirmSeniorityChecked(false);
              setPasteText('');
              setImportFileName('');
              setShowImportModal(true);
            }}
            className="btl-btn btl-btn-gold text-xs sm:text-sm"
          >
            <Upload className="w-4 h-4" />
            <span>Importar Excel / CSV</span>
          </button>
          <button
            type="button"
            onClick={() =>
              setEditingPerson({
                mode: 'create',
                fullName: '',
                warName: '',
                rank: '',
                company: '',
                scaleMode: 'both',
                assignedScheduleIds: [],
                blockedPeriods: [],
                newVacStart: '',
                newVacEnd: '',
                seniorityPlacement: 'bottom',
                seniorityManual: '',
                confirmingCreate: false,
              })
            }
            className="btl-btn btl-btn-primary text-xs sm:text-sm"
          >
            <Plus className="w-4 h-4" />
            <span>Novo militar</span>
          </button>
        </div>
      </div>

      {/* Filters */}
      <div className="btl-panel p-4 flex flex-col md:flex-row items-stretch md:items-center gap-2.5">
        <div className="relative flex-1">
          <Search className="w-4 h-4 text-[#C8A45D] absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Buscar militar por nome, guerra ou companhia..."
            className="btl-input min-h-[40px] pl-10 pr-4 py-1.5"
          />
        </div>
        <select
          value={rankFilter}
          onChange={(e) => setRankFilter(e.target.value)}
          className="btl-select md:w-40 min-h-[40px] px-3 py-1.5"
        >
          <option value="all">Todas graduações</option>
          {availableRanks.map((r) => (
            <option key={r} value={r}>
              {r}
            </option>
          ))}
        </select>
        <select
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value as 'active' | 'inactive' | 'all')}
          className="btl-select md:w-36 min-h-[40px] px-3 py-1.5"
        >
          <option value="active">Ativos</option>
          <option value="inactive">Inativos</option>
          <option value="all">Todos</option>
        </select>
      </div>

      {/* Personnel Table */}
      {filtered.length === 0 ? (
        <div className="btl-card p-10 text-center text-sm text-[#A4B3AB]">
          Nenhum militar encontrado com os filtros atuais.
        </div>
      ) : (
        <div className="btl-card overflow-hidden">
          <div className="overflow-x-auto schedule-scroll">
            <table className="w-full border-collapse text-left">
              <thead>
                <tr className="bg-[#161D1A] text-[#F1F5F3] border-b border-[#28352F] text-xs">
                  <th className="px-3 py-3 font-semibold w-14">Ant.</th>
                  <th className="px-4 py-3 font-semibold">Graduação</th>
                  <th className="px-4 py-3 font-semibold">Nome de Guerra</th>
                  <th className="px-4 py-3 font-semibold">Nome Completo</th>
                  <th className="px-4 py-3 font-semibold">Companhia</th>
                  <th className="px-4 py-3 font-semibold">Escalas</th>
                  <th className="px-4 py-3 font-semibold">Situação</th>
                  <th className="px-4 py-3 font-semibold text-right">Ações</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#1C2521] text-sm">
                {visiblePersonnel.map((p) => {
                  const mode = p.scaleMode ?? 'both';
                  return (
                    <tr key={p.id} className="hover:bg-[#161D1A] transition-colors">
                      <td className="px-3 py-3 font-mono text-xs text-[#6E7E76] tabular-nums whitespace-nowrap">
                        {p.seniorityOrder ? `#${p.seniorityOrder}` : '—'}
                      </td>
                      <td className="px-4 py-3 font-mono text-xs text-[#DFBE78] whitespace-nowrap">
                        {p.rank || '—'}
                      </td>
                      <td className="px-4 py-3 font-semibold text-[#F1F5F3] whitespace-nowrap">
                        {p.warName}
                      </td>
                      <td className="px-4 py-3 text-[#C8D4CD]">{p.fullName}</td>
                      <td className="px-4 py-3 text-xs text-[#A4B3AB] whitespace-nowrap">
                        {p.company || '—'}
                      </td>
                      <td className="px-4 py-3 text-xs">
                        <div className="space-y-0.5">
                          <div
                            className={
                              mode === 'none'
                                ? 'text-[#FCA5A5] font-medium whitespace-nowrap'
                                : mode === 'both'
                                ? 'text-[#A4B3AB] whitespace-nowrap'
                                : 'text-[#DFBE78] font-medium whitespace-nowrap'
                            }
                          >
                            {SCALE_MODE_LABELS[mode]}
                          </div>
                          {p.assignedScheduleIds && p.assignedScheduleIds.length > 0 && (
                            <div className="flex flex-wrap gap-1 pt-0.5">
                              {p.assignedScheduleIds.map((sid) => {
                                const sch = scheduleById.get(sid);
                                return (
                                  <span
                                    key={sid}
                                    title={sch?.name ?? sid}
                                    className="inline-flex items-center px-1.5 py-0.5 rounded bg-[#1C1810] border border-[#63512C] text-[10px] font-semibold text-[#DFBE78]"
                                  >
                                    {sch?.shortCode || sch?.name || sid}
                                  </span>
                                );
                              })}
                            </div>
                          )}
                          {(() => {
                            const vacs = getPersonVacationPeriods(p);
                            if (vacs.length === 0) return null;
                            return (
                              <div className="flex flex-wrap gap-1 pt-0.5">
                                {vacs.map((v) => (
                                  <span
                                    key={`${v.startDate}-${v.endDate}`}
                                    className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-[#050606] border border-[#3B4741] text-[10px] font-mono font-semibold text-[#F1F5F3]"
                                  >
                                    FÉRIAS · {formatIsoDateBrShort(v.startDate)}–
                                    {formatIsoDateBrShort(v.endDate)}
                                  </span>
                                ))}
                              </div>
                            );
                          })()}
                        </div>
                      </td>
                      <td className="px-4 py-3 text-xs whitespace-nowrap">
                        <span
                          className={
                            p.active ? 'text-[#8CC4A7] font-medium' : 'text-[#FCA5A5] font-medium'
                          }
                        >
                          {p.active ? 'Ativo' : 'Inativo'}
                        </span>
                      </td>
                      <td className="px-4 py-2.5 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => {
                              const initPos = inferInitialPlacement(p, p.rank, personnel);
                              setEditingPerson({
                                mode: 'edit',
                                original: p,
                                fullName: p.fullName,
                                warName: p.warName,
                                rank: p.rank,
                                company: p.company,
                                scaleMode: mode,
                                assignedScheduleIds: [...(p.assignedScheduleIds ?? [])],
                                blockedPeriods: [...(p.blockedPeriods ?? [])],
                                newVacStart: '',
                                newVacEnd: '',
                                seniorityPlacement: initPos.placement,
                                seniorityManual: initPos.manualValue,
                                confirmingCreate: false,
                              });
                            }}
                            className="btl-btn btl-btn-secondary min-h-[34px] px-2.5 py-1 text-xs"
                          >
                            <Pencil className="w-3.5 h-3.5 text-[#DFBE78]" />
                            <span>Editar</span>
                          </button>
                        <button
                          type="button"
                          disabled={Boolean(busyMessage)}
                          onClick={() => void handleToggleActive(p)}
                          className={`btl-btn min-h-[34px] px-2.5 py-1 text-xs ${
                            p.active ? 'btl-btn-danger' : 'btl-btn-primary'
                          }`}
                        >
                          {p.active ? (
                            <>
                              <UserMinus className="w-3.5 h-3.5" />
                              <span>Desativar</span>
                            </>
                          ) : (
                            <>
                              <UserCheck className="w-3.5 h-3.5" />
                              <span>Reativar</span>
                            </>
                          )}
                        </button>
                      </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {filtered.length > visibleCount && (
            <div className="px-4 py-3 bg-[#0D1210] border-t border-[#1F2924] flex flex-wrap items-center justify-between gap-2 text-xs text-[#A4B3AB]">
              <span className="font-mono tabular-nums">
                Exibindo {visiblePersonnel.length} de {filtered.length} militares
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setVisibleCount((c) => c + 100)}
                  className="btl-btn btl-btn-secondary min-h-[34px] px-3 py-1 text-xs"
                >
                  Carregar mais (+100)
                </button>
                <button
                  type="button"
                  onClick={() => setVisibleCount(filtered.length)}
                  className="btl-btn btl-btn-secondary min-h-[34px] px-3 py-1 text-xs"
                >
                  Mostrar todos ({filtered.length})
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Create / Edit Military Modal */}
      <AnimatePresence>
        {editingPerson && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={TRANSITION_MICRO}
            className="fixed inset-0 z-50 flex items-center justify-center bg-[#050706]/80 p-4"
            role="dialog"
            aria-modal="true"
          >
            <motion.form
              initial={{ opacity: 0, scale: 0.98, y: 6 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.98, y: 4 }}
              transition={SPRING_MODAL}
              onSubmit={handleSavePerson}
              className="w-full max-w-lg btl-modal overflow-hidden max-h-[92vh] flex flex-col"
            >
              <div className="px-6 py-4 bg-[#161D1A] border-b border-[#1F2924] flex items-center justify-between shrink-0">
                <h3 className="font-display text-base font-semibold text-[#F1F5F3]">
                  {editingPerson.mode === 'create'
                    ? editingPerson.confirmingCreate
                      ? 'Confirmar Cadastro de Militar'
                      : 'Cadastrar Militar'
                    : 'Editar Militar'}
                </h3>
                <button
                  type="button"
                  onClick={() => setEditingPerson(null)}
                  className="p-1.5 text-[#A4B3AB] hover:text-[#F1F5F3] hover:bg-[#1C2521] rounded-lg transition-colors cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              {editingPerson.mode === 'create' && editingPerson.confirmingCreate ? (
                <div className="p-6 space-y-4 overflow-y-auto schedule-scroll flex-1">
                  <div className="flex items-start gap-2.5 rounded-lg bg-[#1C1810] border border-[#63512C] p-3.5 text-xs text-[#DFBE78] leading-relaxed">
                    <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5" />
                    <span>
                      Confira se o <strong className="text-[#F1F5F3]">nome completo</strong>, o{' '}
                      <strong className="text-[#F1F5F3]">nome de guerra</strong> e a{' '}
                      <strong className="text-[#F1F5F3]">antiguidade</strong> estão corretos antes de
                      confirmar o cadastro.
                    </span>
                  </div>

                  <dl className="rounded-xl bg-[#0D1210] border border-[#1F2924] divide-y divide-[#1C2521] text-xs">
                    <div className="px-4 py-3 flex items-center justify-between gap-4">
                      <dt className="text-[#A4B3AB]">Graduação</dt>
                      <dd className="font-mono font-semibold text-[#DFBE78]">
                        {normalizeRankLabel(editingPerson.rank) || '—'}
                      </dd>
                    </div>
                    <div className="px-4 py-3 flex items-center justify-between gap-4">
                      <dt className="text-[#A4B3AB]">Nome Completo</dt>
                      <dd className="font-semibold text-[#F1F5F3] text-right">
                        {editingPerson.fullName.trim()}
                      </dd>
                    </div>
                    <div className="px-4 py-3 flex items-center justify-between gap-4">
                      <dt className="text-[#A4B3AB]">Nome de Guerra</dt>
                      <dd className="font-semibold text-[#8CC4A7] uppercase text-right">
                        {editingPerson.warName.trim().toUpperCase()}
                      </dd>
                    </div>
                    <div className="px-4 py-3 flex items-center justify-between gap-4">
                      <dt className="text-[#A4B3AB]">Antiguidade</dt>
                      <dd className="text-right space-y-0.5">
                        <div className="font-mono font-semibold text-[#DFBE78]">
                          #{editingComputedSeniority?.seniorityOrder ?? '—'}
                        </div>
                        {editingComputedSeniority?.summaryText && (
                          <div className="text-[11px] text-[#A4B3AB]">
                            {editingComputedSeniority.summaryText}
                          </div>
                        )}
                      </dd>
                    </div>
                    {editingPerson.company.trim() && (
                      <div className="px-4 py-3 flex items-center justify-between gap-4">
                        <dt className="text-[#A4B3AB]">Companhia</dt>
                        <dd className="font-medium text-[#C8D4CD]">
                          {editingPerson.company.trim()}
                        </dd>
                      </div>
                    )}
                    <div className="px-4 py-3 flex items-center justify-between gap-4">
                      <dt className="text-[#A4B3AB]">Concorrência</dt>
                      <dd className="font-medium text-[#C8D4CD]">
                        {SCALE_MODE_LABELS[editingPerson.scaleMode]}
                      </dd>
                    </div>
                    {editingPerson.blockedPeriods.filter(isVacationPeriod).length > 0 && (
                      <div className="px-4 py-3 flex items-start justify-between gap-4">
                        <dt className="text-[#A4B3AB]">Férias</dt>
                        <dd className="flex flex-wrap justify-end gap-1">
                          {editingPerson.blockedPeriods
                            .filter(isVacationPeriod)
                            .map((v) => (
                              <span
                                key={`${v.startDate}-${v.endDate}`}
                                className="px-2 py-0.5 rounded bg-[#050606] border border-[#3B4741] font-mono text-[11px] text-[#F1F5F3]"
                              >
                                {formatIsoDateBrShort(v.startDate)} a{' '}
                                {formatIsoDateBrShort(v.endDate)}
                              </span>
                            ))}
                        </dd>
                      </div>
                    )}
                  </dl>
                </div>
              ) : (
                <div className="p-6 space-y-4 overflow-y-auto schedule-scroll flex-1">
                  <div className="grid grid-cols-2 gap-3">
                    <label className="space-y-1 text-xs font-semibold text-[#C8D4CD]">
                      <span>Graduação</span>
                      <input
                        list="military-ranks-list"
                        type="text"
                        maxLength={BLUEPRINT_LIMITS.MAX_RANK_LEN}
                        value={editingPerson.rank}
                        onChange={(e) =>
                          setEditingPerson({
                            ...editingPerson,
                            rank: e.target.value,
                            seniorityPlacement:
                              editingPerson.mode === 'create'
                                ? 'bottom'
                                : editingPerson.seniorityPlacement,
                          })
                        }
                        placeholder="Ex: 3º Sgt"
                        className="btl-input px-3 py-2 font-normal"
                      />
                      <datalist id="military-ranks-list">
                        {MILITARY_RANKS.map((r) => (
                          <option key={r} value={r} />
                        ))}
                      </datalist>
                    </label>

                    <label className="space-y-1 text-xs font-semibold text-[#C8D4CD]">
                      <span>Companhia</span>
                      <input
                        type="text"
                        maxLength={BLUEPRINT_LIMITS.MAX_COMPANY_LEN}
                        value={editingPerson.company}
                        onChange={(e) =>
                          setEditingPerson({ ...editingPerson, company: e.target.value })
                        }
                        placeholder="Ex: 1ª Cia"
                        className="btl-input px-3 py-2 font-normal"
                      />
                    </label>
                  </div>

                  <label className="block space-y-1 text-xs font-semibold text-[#C8D4CD]">
                    <span>Nome completo</span>
                    <input
                      type="text"
                      required
                      minLength={2}
                      maxLength={BLUEPRINT_LIMITS.MAX_NAME_LEN}
                      value={editingPerson.fullName}
                      onChange={(e) =>
                        setEditingPerson({ ...editingPerson, fullName: e.target.value })
                      }
                      placeholder="Ex: Paulo Silva"
                      className="btl-input px-3 py-2 font-normal"
                    />
                  </label>

                  <label className="block space-y-1 text-xs font-semibold text-[#C8D4CD]">
                    <span>Nome de guerra</span>
                    <input
                      type="text"
                      required
                      minLength={2}
                      maxLength={BLUEPRINT_LIMITS.MAX_WAR_NAME_LEN}
                      value={editingPerson.warName}
                      onChange={(e) =>
                        setEditingPerson({ ...editingPerson, warName: e.target.value })
                      }
                      placeholder="Ex: PAULO SILVA"
                      className="btl-input px-3 py-2 font-normal uppercase"
                    />
                  </label>

                  {/* Seniority / Antiguidade Selector */}
                  <SenioritySelector
                    rank={editingPerson.rank}
                    personnel={personnel}
                    excludePersonId={editingPerson.original?.id}
                    placement={editingPerson.seniorityPlacement}
                    manualValue={editingPerson.seniorityManual}
                    onChangePlacement={(placement) =>
                      setEditingPerson({ ...editingPerson, seniorityPlacement: placement })
                    }
                    onChangeManualValue={(val) =>
                      setEditingPerson({ ...editingPerson, seniorityManual: val })
                    }
                  />

                  <label className="block space-y-1 text-xs font-semibold text-[#C8D4CD]">
                    <span>Concorrência de Escala</span>
                    <select
                      value={editingPerson.scaleMode}
                      onChange={(e) =>
                        setEditingPerson({
                          ...editingPerson,
                          scaleMode: e.target.value as PersonnelScaleMode,
                        })
                      }
                      className="btl-select px-3 py-2 font-normal"
                    >
                      <option value="both">Preta e Vermelha</option>
                      <option value="black_only">Somente Preta (não pega Vermelha)</option>
                      <option value="red_only">Somente Vermelha (não pega Preta)</option>
                      <option value="none">Não concorre (nem Preta nem Vermelha)</option>
                    </select>
                  </label>

                  {/* Férias (Período em Preto) Editor */}
                  <div className="space-y-2.5 pt-2 border-t border-[#1F2924]">
                    <div className="flex items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[#F1F5F3]">
                        <span className="inline-block w-3 h-3 rounded bg-[#050606] border border-[#3B4741]" />
                        <Umbrella className="w-3.5 h-3.5 text-[#DFBE78]" />
                        <span>Férias (Período em Preto)</span>
                      </span>
                      {editingPerson.blockedPeriods.filter(isVacationPeriod).length > 0 && (
                        <span className="font-mono text-[10px] text-[#A4B3AB]">
                          {editingPerson.blockedPeriods.filter(isVacationPeriod).length} período(s)
                        </span>
                      )}
                    </div>
                    <p className="text-[11px] text-[#A4B3AB] leading-relaxed">
                      Informe de quando até quando o militar estará de férias. Os dias serão
                      pintados em preto no site e na planilha vinculada, bloqueando o militar na
                      escala durante o período.
                    </p>

                    {editingPerson.blockedPeriods.filter(isVacationPeriod).length > 0 && (
                      <div className="flex flex-wrap gap-1.5">
                        {editingPerson.blockedPeriods
                          .filter(isVacationPeriod)
                          .map((vac) => (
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
                                onClick={() =>
                                  setEditingPerson({
                                    ...editingPerson,
                                    blockedPeriods: editingPerson.blockedPeriods.filter(
                                      (b) =>
                                        !(
                                          b.startDate === vac.startDate &&
                                          b.endDate === vac.endDate &&
                                          (b.reason ?? '') === (vac.reason ?? '')
                                        )
                                    ),
                                  })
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
                      <label className="sm:col-span-4 space-y-1 text-[11px] text-[#A4B3AB]">
                        <span>De</span>
                        <input
                          type="date"
                          value={editingPerson.newVacStart}
                          onChange={(e) =>
                            setEditingPerson({
                              ...editingPerson,
                              newVacStart: e.target.value,
                              vacError: '',
                            })
                          }
                          className="btl-input min-h-[36px] px-2.5 py-1 text-xs font-mono"
                        />
                      </label>
                      <label className="sm:col-span-4 space-y-1 text-[11px] text-[#A4B3AB]">
                        <span>Até</span>
                        <input
                          type="date"
                          value={editingPerson.newVacEnd}
                          onChange={(e) =>
                            setEditingPerson({
                              ...editingPerson,
                              newVacEnd: e.target.value,
                              vacError: '',
                            })
                          }
                          className="btl-input min-h-[36px] px-2.5 py-1 text-xs font-mono"
                        />
                      </label>
                      <button
                        type="button"
                        disabled={!editingPerson.newVacStart || !editingPerson.newVacEnd}
                        onClick={() => {
                          const start = editingPerson.newVacStart.trim();
                          const end = editingPerson.newVacEnd.trim();
                          if (end < start) {
                            setEditingPerson({
                              ...editingPerson,
                              vacError: 'A data final deve ser igual ou posterior à data inicial.',
                            });
                            return;
                          }
                          const exists = editingPerson.blockedPeriods.some(
                            (b) => isVacationPeriod(b) && b.startDate === start && b.endDate === end
                          );
                          if (exists) {
                            setEditingPerson({
                              ...editingPerson,
                              vacError: 'Este período de férias já está adicionado.',
                            });
                            return;
                          }
                          setEditingPerson({
                            ...editingPerson,
                            blockedPeriods: [
                              ...editingPerson.blockedPeriods,
                              {
                                id: `vac_${start}_${end}`,
                                startDate: start,
                                endDate: end,
                                scope: 'all',
                                reason: 'Férias',
                                type: 'vacation',
                              },
                            ],
                            newVacStart: '',
                            newVacEnd: '',
                            vacError: '',
                          });
                        }}
                        className="sm:col-span-4 btl-btn btl-btn-secondary min-h-[36px] px-2.5 py-1 text-xs disabled:opacity-50"
                      >
                        <Plus className="w-3.5 h-3.5 text-[#DFBE78]" />
                        <span>Adicionar férias</span>
                      </button>
                    </div>

                    {editingPerson.vacError && (
                      <div className="text-[11px] text-[#FCA5A5]">{editingPerson.vacError}</div>
                    )}
                  </div>

                  {/* Schedule Membership Reassignment */}
                  <div className="space-y-2 pt-2 border-t border-[#1F2924]">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-[#C8D4CD]">
                        Escala(s) a que pertence
                      </span>
                      {editingPerson.assignedScheduleIds.length > 0 && (
                        <button
                          type="button"
                          onClick={() =>
                            setEditingPerson({ ...editingPerson, assignedScheduleIds: [] })
                          }
                          className="text-[11px] text-[#DFBE78] hover:underline cursor-pointer"
                        >
                          Voltar ao automático
                        </button>
                      )}
                    </div>
                    <p className="text-[11px] text-[#A4B3AB] leading-relaxed">
                      {editingPerson.assignedScheduleIds.length === 0
                        ? 'Automático pela graduação. Marque uma ou mais escalas abaixo para transferir este militar (ex: mover um 3º Sgt para Adjunto).'
                        : 'Este militar aparecerá exclusivamente nas escalas marcadas abaixo, deixando a escala padrão da graduação.'}
                    </p>
                    <div className="max-h-44 overflow-y-auto schedule-scroll rounded-lg border border-[#1F2924] bg-[#0D1210] divide-y divide-[#1C2521]">
                      {schedules.map((sch) => {
                        const checked = editingPerson.assignedScheduleIds.includes(sch.id);
                        return (
                          <label
                            key={sch.id}
                            className={`px-3 py-2 flex items-center justify-between gap-2 text-xs cursor-pointer transition-colors ${
                              checked
                                ? 'bg-[#13281E] text-[#F1F5F3]'
                                : 'text-[#C8D4CD] hover:bg-[#161D1A]'
                            }`}
                          >
                            <div className="flex items-center gap-2.5 min-w-0">
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={(e) => {
                                  const nextIds = e.target.checked
                                    ? [...editingPerson.assignedScheduleIds, sch.id]
                                    : editingPerson.assignedScheduleIds.filter((id) => id !== sch.id);
                                  setEditingPerson({
                                    ...editingPerson,
                                    assignedScheduleIds: nextIds,
                                  });
                                }}
                                className="rounded border-[#374840] accent-[#C8A45D] shrink-0"
                              />
                              <span className="truncate font-medium">{sch.name}</span>
                            </div>
                            {sch.shortCode && (
                              <span className="font-mono text-[10px] text-[#6E7E76] shrink-0">
                                {sch.shortCode}
                              </span>
                            )}
                          </label>
                        );
                      })}
                    </div>
                  </div>
                </div>
              )}

              <div className="px-6 py-4 bg-[#0D1210] border-t border-[#1F2924] flex justify-end gap-2.5 shrink-0">
                {editingPerson.mode === 'create' && editingPerson.confirmingCreate ? (
                  <>
                    <button
                      type="button"
                      onClick={() =>
                        setEditingPerson({ ...editingPerson, confirmingCreate: false })
                      }
                      className="btl-btn btl-btn-secondary text-sm"
                    >
                      Voltar e corrigir
                    </button>
                    <button
                      type="submit"
                      disabled={Boolean(busyMessage)}
                      className="btl-btn btl-btn-primary text-sm px-5"
                    >
                      <CheckCircle2 className="w-4 h-4" />
                      <span>Sim, confirmar cadastro</span>
                    </button>
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      onClick={() => setEditingPerson(null)}
                      className="btl-btn btl-btn-secondary text-sm"
                    >
                      Cancelar
                    </button>
                    <button
                      type="submit"
                      disabled={Boolean(busyMessage)}
                      className="btl-btn btl-btn-primary text-sm px-5"
                    >
                      {editingPerson.mode === 'create' ? 'Revisar e confirmar' : 'Salvar alterações'}
                    </button>
                  </>
                )}
              </div>
            </motion.form>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Bulk Import & Conciliation Modal (Excel / CSV / Text) with Mandatory Name, War Name & Seniority Review */}
      <AnimatePresence>
        {showImportModal && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={TRANSITION_MICRO}
            className="fixed inset-0 z-50 flex items-center justify-center bg-[#050706]/80 p-4"
            onDragOver={(e) => {
              e.preventDefault();
              e.stopPropagation();
              if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
              if (!isDraggingImportFile) setIsDraggingImportFile(true);
            }}
            onDragLeave={(e) => {
              if (e.currentTarget === e.target) {
                setIsDraggingImportFile(false);
              }
            }}
            onDrop={(e) => {
              e.preventDefault();
              e.stopPropagation();
              setIsDraggingImportFile(false);
              const file = e.dataTransfer?.files?.[0];
              if (file) {
                void processImportFile(file);
              }
            }}
            role="dialog"
            aria-modal="true"
          >
            <motion.div
              initial={{ opacity: 0, scale: 0.98, y: 6 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.98, y: 4 }}
              transition={SPRING_MODAL}
              className={`w-full btl-modal overflow-hidden max-h-[90vh] flex flex-col ${
                importDraftRows ? 'max-w-5xl' : 'max-w-2xl'
              }`}
            >
              <div className="px-6 py-4 bg-[#161D1A] border-b border-[#1F2924] flex items-center justify-between shrink-0">
                <div className="flex items-center gap-2.5">
                  <FileSpreadsheet className="w-4 h-4 text-[#DFBE78]" />
                  <h3 className="font-display text-base font-semibold text-[#F1F5F3]">
                    {importDraftRows
                      ? 'Conferir Nomes, Nome de Guerra e Antiguidade'
                      : 'Importar Relação do Efetivo'}
                  </h3>
                </div>
                <button
                  type="button"
                  onClick={() => setShowImportModal(false)}
                  className="p-1.5 text-[#A4B3AB] hover:text-[#F1F5F3] hover:bg-[#1C2521] rounded-lg transition-colors cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div className="p-6 overflow-y-auto schedule-scroll flex-1 space-y-4">
                {!importDraftRows || !importPlan ? (
                  <>
                    <div className="space-y-2.5">
                      <input
                        ref={fileInputRef}
                        type="file"
                        accept=".xlsx,.xls,.csv,.tsv,.txt"
                        onChange={(e) => void handleFileUpload(e)}
                        className="hidden"
                      />
                      <button
                        type="button"
                        onClick={() => fileInputRef.current?.click()}
                        className={`w-full border border-dashed rounded-xl p-6 flex flex-col items-center justify-center gap-2 text-center transition-colors cursor-pointer ${
                          isDraggingImportFile
                            ? 'border-[#C8A45D] bg-[#272013]'
                            : 'border-[#63512C] hover:border-[#C8A45D] bg-[#0D1210] hover:bg-[#161D1A]'
                        }`}
                      >
                        <Upload className="w-6 h-6 text-[#DFBE78]" />
                        <span className="text-sm font-semibold text-[#F1F5F3]">
                          {isDraggingImportFile
                            ? 'Solte o arquivo Excel / CSV aqui'
                            : 'Clique ou arraste arquivo Excel (.xlsx / .xls) ou CSV'}
                        </span>
                        <span className="text-xs text-[#A4B3AB]">
                          Colunas reconhecidas: Ord/Antiguidade, Graduação, Nome Completo, Nome de Guerra, Companhia
                        </span>
                      </button>
                    </div>

                    <div className="space-y-2">
                      <label className="block text-xs font-semibold text-[#C8D4CD]">
                        Ou cole a lista diretamente (um militar por linha):
                      </label>
                      <textarea
                        rows={5}
                        value={pasteText}
                        onChange={(e) => setPasteText(e.target.value)}
                        placeholder={'3º Sgt; Paulo Silva; PAULO SILVA; 1ª Cia\nCb; Carlos Souza; SOUZA; CCAp'}
                        className="btl-input p-3 font-mono text-xs"
                      />
                      <div className="flex justify-end">
                        <button
                          type="button"
                          disabled={!pasteText.trim()}
                          onClick={handleAnalyzePasted}
                          className="btl-btn btl-btn-secondary text-xs"
                        >
                          Analisar lista colada
                        </button>
                      </div>
                    </div>
                  </>
                ) : (
                  <div className="space-y-4">
                    <div className="rounded-xl bg-[#1C1810] border border-[#63512C] p-3.5 space-y-2">
                      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                        <span className="font-semibold text-[#DFBE78] inline-flex items-center gap-1.5">
                          <ShieldAlert className="w-4 h-4 shrink-0" />
                          <span>
                            Conferência obrigatória — Origem: {importFileName}
                          </span>
                        </span>
                        <div className="flex items-center gap-3 font-mono tabular-nums">
                          <span className="text-[#8CC4A7]">{importCounts.create} novos</span>
                          <span className="text-[#DFBE78]">{importCounts.update} atualizações</span>
                          <span className="text-[#A4B3AB]">{importCounts.unchanged} iguais</span>
                        </div>
                      </div>
                      <p className="text-[11px] text-[#C8D4CD] leading-relaxed">
                        Verifique se o <strong className="text-[#F1F5F3]">Nome Completo</strong>, o{' '}
                        <strong className="text-[#F1F5F3]">Nome de Guerra</strong> e a{' '}
                        <strong className="text-[#DFBE78]">Antiguidade (#)</strong> de cada militar estão corretos. Você pode corrigir qualquer campo diretamente na tabela abaixo antes de importar.
                      </p>
                      <div className="flex flex-wrap items-center gap-2 pt-1">
                        <span className="text-[11px] text-[#A4B3AB] inline-flex items-center gap-1">
                          <ArrowDownUp className="w-3 h-3 text-[#DFBE78]" />
                          Definir antiguidade em lote:
                        </span>
                        <button
                          type="button"
                          onClick={() => applyBulkSeniorityToImport('doc_order')}
                          className="px-2.5 py-1 rounded-md bg-[#161D1A] border border-[#28352F] hover:border-[#C8A45D] text-[11px] text-[#F1F5F3] transition-colors cursor-pointer"
                        >
                          Seguir ordem do documento (1, 2, 3...)
                        </button>
                        <button
                          type="button"
                          onClick={() => applyBulkSeniorityToImport('rank_end')}
                          className="px-2.5 py-1 rounded-md bg-[#161D1A] border border-[#28352F] hover:border-[#C8A45D] text-[11px] text-[#F1F5F3] transition-colors cursor-pointer"
                        >
                          Colocar no final de cada graduação
                        </button>
                      </div>
                    </div>

                    <div className="max-h-[42vh] overflow-auto schedule-scroll rounded-xl border border-[#1F2924] bg-[#0D1210]">
                      <table className="w-full border-collapse text-left text-xs">
                        <thead className="sticky top-0 z-10 bg-[#161D1A] border-b border-[#28352F] text-[#C8D4CD]">
                          <tr>
                            <th className="px-2.5 py-2 font-semibold w-24">Ant. (#)</th>
                            <th className="px-2.5 py-2 font-semibold w-28">Grad.</th>
                            <th className="px-2.5 py-2 font-semibold min-w-[200px]">Nome Completo</th>
                            <th className="px-2.5 py-2 font-semibold min-w-[150px]">Nome de Guerra</th>
                            <th className="px-2.5 py-2 font-semibold w-24">Cia</th>
                            <th className="px-2.5 py-2 font-semibold w-24">Ação</th>
                            <th className="px-2 py-2 w-9" aria-label="Remover" />
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-[#1C2521]">
                          {importDraftRows.map((row, idx) => {
                            const matchedPlan = importPlan[idx];
                            const action = matchedPlan?.action ?? 'create';
                            return (
                              <tr key={idx} className="hover:bg-[#141B18]">
                                <td className="px-2 py-1.5">
                                  <input
                                    type="number"
                                    step="any"
                                    min="0.001"
                                    max="99999"
                                    value={row.seniorityOrder ?? ''}
                                    onChange={(e) => {
                                      const val = Number(e.target.value);
                                      setImportDraftRows((prev) =>
                                        prev
                                          ? prev.map((r, i) =>
                                              i === idx
                                                ? {
                                                    ...r,
                                                    seniorityOrder:
                                                      Number.isFinite(val) && val > 0 ? val : undefined,
                                                  }
                                                : r
                                            )
                                          : prev
                                      );
                                    }}
                                    aria-label={`Antiguidade linha ${idx + 1}`}
                                    className="btl-input px-2 py-1 text-xs font-mono w-20"
                                  />
                                </td>
                                <td className="px-2 py-1.5">
                                  <input
                                    type="text"
                                    list="military-ranks-list"
                                    value={row.rank}
                                    onChange={(e) =>
                                      setImportDraftRows((prev) =>
                                        prev
                                          ? prev.map((r, i) =>
                                              i === idx ? { ...r, rank: e.target.value } : r
                                            )
                                          : prev
                                      )
                                    }
                                    aria-label={`Graduação linha ${idx + 1}`}
                                    className="btl-input px-2 py-1 text-xs w-24"
                                  />
                                </td>
                                <td className="px-2 py-1.5">
                                  <input
                                    type="text"
                                    value={row.fullName}
                                    onChange={(e) =>
                                      setImportDraftRows((prev) =>
                                        prev
                                          ? prev.map((r, i) =>
                                              i === idx ? { ...r, fullName: e.target.value } : r
                                            )
                                          : prev
                                      )
                                    }
                                    aria-label={`Nome completo linha ${idx + 1}`}
                                    className="btl-input px-2 py-1 text-xs w-full"
                                  />
                                </td>
                                <td className="px-2 py-1.5">
                                  <input
                                    type="text"
                                    value={row.warName}
                                    onChange={(e) =>
                                      setImportDraftRows((prev) =>
                                        prev
                                          ? prev.map((r, i) =>
                                              i === idx
                                                ? { ...r, warName: e.target.value.toUpperCase() }
                                                : r
                                            )
                                          : prev
                                      )
                                    }
                                    aria-label={`Nome de guerra linha ${idx + 1}`}
                                    className="btl-input px-2 py-1 text-xs uppercase font-semibold w-full"
                                  />
                                </td>
                                <td className="px-2 py-1.5">
                                  <input
                                    type="text"
                                    value={row.company}
                                    onChange={(e) =>
                                      setImportDraftRows((prev) =>
                                        prev
                                          ? prev.map((r, i) =>
                                              i === idx ? { ...r, company: e.target.value } : r
                                            )
                                          : prev
                                      )
                                    }
                                    aria-label={`Companhia linha ${idx + 1}`}
                                    className="btl-input px-2 py-1 text-xs w-20"
                                  />
                                </td>
                                <td className="px-2.5 py-1.5 whitespace-nowrap">
                                  <span
                                    className={`font-mono text-[11px] font-semibold ${
                                      action === 'create'
                                        ? 'text-[#8CC4A7]'
                                        : action === 'update'
                                        ? 'text-[#DFBE78]'
                                        : 'text-[#6E7E76]'
                                    }`}
                                  >
                                    {action === 'create'
                                      ? 'Novo'
                                      : action === 'update'
                                      ? 'Atualizar'
                                      : 'Existente'}
                                  </span>
                                </td>
                                <td className="px-2 py-1.5 text-center">
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setImportDraftRows((prev) =>
                                        prev ? prev.filter((_, i) => i !== idx) : prev
                                      )
                                    }
                                    title="Remover desta importação"
                                    className="p-1 text-[#6E7E76] hover:text-[#FCA5A5] cursor-pointer"
                                  >
                                    <Trash2 className="w-3.5 h-3.5" />
                                  </button>
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>

                    {/* Mandatory confirmation questions */}
                    <div className="rounded-xl bg-[#111614] border border-[#28352F] p-4 space-y-2.5">
                      <div className="text-xs font-semibold text-[#F1F5F3]">
                        Confirmação obrigatória antes de salvar:
                      </div>
                      <label className="flex items-start gap-2.5 text-xs text-[#C8D4CD] cursor-pointer select-none">
                        <input
                          type="checkbox"
                          checked={confirmNamesChecked}
                          onChange={(e) => setConfirmNamesChecked(e.target.checked)}
                          className="mt-0.5 rounded border-[#374840] accent-[#C8A45D]"
                        />
                        <span>
                          Confirmo que os <strong className="text-[#F1F5F3]">nomes completos</strong> e os{' '}
                          <strong className="text-[#F1F5F3]">nomes de guerra</strong> dos militares acima estão corretos.
                        </span>
                      </label>
                      <label className="flex items-start gap-2.5 text-xs text-[#C8D4CD] cursor-pointer select-none">
                        <input
                          type="checkbox"
                          checked={confirmSeniorityChecked}
                          onChange={(e) => setConfirmSeniorityChecked(e.target.checked)}
                          className="mt-0.5 rounded border-[#374840] accent-[#C8A45D]"
                        />
                        <span>
                          Confirmo que a <strong className="text-[#DFBE78]">antiguidade (#)</strong> definida para cada militar está correta.
                        </span>
                      </label>
                    </div>
                  </div>
                )}
              </div>

              <div className="px-6 py-4 bg-[#0D1210] border-t border-[#1F2924] flex items-center justify-between gap-2.5 shrink-0">
                {importDraftRows ? (
                  <button
                    type="button"
                    onClick={() => {
                      setImportDraftRows(null);
                      setConfirmNamesChecked(false);
                      setConfirmSeniorityChecked(false);
                    }}
                    className="btl-btn btl-btn-secondary text-sm"
                  >
                    Voltar
                  </button>
                ) : (
                  <span />
                )}
                <div className="flex items-center gap-2.5">
                  <button
                    type="button"
                    onClick={() => setShowImportModal(false)}
                    className="btl-btn btl-btn-secondary text-sm"
                  >
                    Fechar
                  </button>
                  {importDraftRows && importPlan && (
                    <button
                      type="button"
                      disabled={
                        Boolean(busyMessage) ||
                        !confirmNamesChecked ||
                        !confirmSeniorityChecked ||
                        importCounts.create + importCounts.update === 0
                      }
                      onClick={() => void handleConfirmImport()}
                      className="btl-btn btl-btn-primary text-sm px-5"
                    >
                      <CheckCircle2 className="w-4 h-4" />
                      <span>
                        Confirmar e importar ({importCounts.create + importCounts.update})
                      </span>
                    </button>
                  )}
                </div>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
};
