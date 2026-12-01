import React, { useMemo, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { ArrowDownUp, CheckCircle2, ShieldAlert, X } from 'lucide-react';
import {
  comparePersonnelBySeniority,
  formatPersonnelDisplay,
  getRankOrder,
  normalizeMilitaryText,
  normalizeRankLabel,
} from '../lib/matrixEngine';
import { SPRING_MODAL, TRANSITION_MICRO } from '../lib/motion';
import { BLUEPRINT_LIMITS, MILITARY_RANKS, type PersonnelProfile } from '../types/schedule';

export interface SeniorityPlacementResult {
  seniorityOrder: number;
  summaryText: string;
}

/** Returns peers in the same rank sorted from most senior to most junior */
export function getSameRankPeers(
  rank: string,
  personnel: PersonnelProfile[],
  excludePersonId?: string
): PersonnelProfile[] {
  const normRank = normalizeMilitaryText(normalizeRankLabel(rank));
  if (!normRank) return [];
  return personnel
    .filter(
      (p) =>
        p.active &&
        p.id !== excludePersonId &&
        normalizeMilitaryText(normalizeRankLabel(p.rank)) === normRank
    )
    .sort(comparePersonnelBySeniority);
}

/**
 * Computes a clean numeric seniorityOrder for placing a soldier in a specific position
 * relative to existing peers of the same rank without needing to renumber other records.
 */
export function computeSeniorityOrderForPlacement(
  placement: string, // 'bottom' | 'top' | 'manual' | `after:${peerId}`
  manualValue: string,
  rank: string,
  personnel: PersonnelProfile[],
  excludePersonId?: string
): SeniorityPlacementResult {
  const peers = getSameRankPeers(rank, personnel, excludePersonId);
  const rankLabel = normalizeRankLabel(rank) || 'sem graduação';

  const getOrd = (p: PersonnelProfile, fallbackIndex: number): number =>
    typeof p.seniorityOrder === 'number' && Number.isFinite(p.seniorityOrder)
      ? p.seniorityOrder
      : getRankOrder(p.rank) * 100 + fallbackIndex + 1;

  if (placement === 'manual') {
    const parsed = Number(manualValue.replace(',', '.'));
    if (Number.isFinite(parsed) && parsed >= 0.001 && parsed <= 99999) {
      const clean = Math.round(parsed * 1000) / 1000;
      return {
        seniorityOrder: clean,
        summaryText: `Antiguidade manual definida: #${clean} (${rankLabel}).`,
      };
    }
  }

  if (peers.length === 0) {
    const base = Math.max(1, getRankOrder(rank) * 100 + 1);
    return {
      seniorityOrder: base,
      summaryText: `Primeiro militar cadastrado em ${rankLabel} (#${base}).`,
    };
  }

  if (placement === 'top') {
    const firstOrd = getOrd(peers[0], 0);
    const nextOrd =
      firstOrd > 1
        ? Math.max(0.001, Math.round((firstOrd - 0.5) * 1000) / 1000)
        : Math.max(0.001, Math.round((firstOrd / 2) * 1000) / 1000);
    return {
      seniorityOrder: nextOrd,
      summaryText: `Mais antigo de ${rankLabel}: ficará acima de ${formatPersonnelDisplay(peers[0])}.`,
    };
  }

  if (placement.startsWith('after:')) {
    const targetId = placement.slice('after:'.length);
    const idx = peers.findIndex((p) => p.id === targetId);
    if (idx >= 0) {
      const prevPeer = peers[idx];
      const prevOrd = getOrd(prevPeer, idx);
      const nextPeer = peers[idx + 1];
      if (nextPeer) {
        const nextOrd = getOrd(nextPeer, idx + 1);
        const mid =
          nextOrd > prevOrd
            ? Math.round(((prevOrd + nextOrd) / 2) * 1000) / 1000
            : Math.round((prevOrd + 0.01) * 1000) / 1000;
        return {
          seniorityOrder: Math.min(99999, Math.max(0.001, mid)),
          summaryText: `Ficará logo após ${formatPersonnelDisplay(prevPeer)} e antes de ${formatPersonnelDisplay(nextPeer)}.`,
        };
      }
      const afterLast = Math.min(99999, Math.round((prevOrd + 1) * 1000) / 1000);
      return {
        seniorityOrder: afterLast,
        summaryText: `Ficará logo após ${formatPersonnelDisplay(prevPeer)} (mais moderno de ${rankLabel}).`,
      };
    }
  }

  // Default: 'bottom' (most junior in this rank)
  const lastPeer = peers[peers.length - 1];
  const lastOrd = getOrd(lastPeer, peers.length - 1);
  const bottomOrd = Math.min(99999, Math.round((lastOrd + 1) * 1000) / 1000);
  return {
    seniorityOrder: bottomOrd,
    summaryText: `Mais moderno de ${rankLabel}: ficará logo após ${formatPersonnelDisplay(lastPeer)}.`,
  };
}

/** Infers the initial placement dropdown key for an existing soldier being edited */
export function inferInitialPlacement(
  person: PersonnelProfile | undefined,
  rank: string,
  personnel: PersonnelProfile[]
): { placement: string; manualValue: string } {
  if (!person || person.seniorityOrder === undefined) {
    return { placement: 'bottom', manualValue: '' };
  }
  const peers = getSameRankPeers(rank, personnel, person.id);
  if (peers.length === 0) {
    return { placement: 'manual', manualValue: String(person.seniorityOrder) };
  }
  const ord = person.seniorityOrder;
  const firstOrd = peers[0].seniorityOrder ?? Number.MAX_SAFE_INTEGER;
  if (ord < firstOrd) {
    return { placement: 'top', manualValue: String(ord) };
  }
  const lastOrd = peers[peers.length - 1].seniorityOrder ?? 0;
  if (ord > lastOrd) {
    return { placement: 'bottom', manualValue: String(ord) };
  }
  for (let i = 0; i < peers.length; i += 1) {
    const curOrd = peers[i].seniorityOrder ?? 0;
    const nextOrd = peers[i + 1]?.seniorityOrder ?? Number.MAX_SAFE_INTEGER;
    if (ord >= curOrd && ord <= nextOrd) {
      return { placement: `after:${peers[i].id}`, manualValue: String(ord) };
    }
  }
  return { placement: 'manual', manualValue: String(ord) };
}

interface SenioritySelectorProps {
  rank: string;
  personnel: PersonnelProfile[];
  excludePersonId?: string;
  placement: string;
  manualValue: string;
  onChangePlacement: (placement: string) => void;
  onChangeManualValue: (val: string) => void;
}

export const SenioritySelector: React.FC<SenioritySelectorProps> = ({
  rank,
  personnel,
  excludePersonId,
  placement,
  manualValue,
  onChangePlacement,
  onChangeManualValue,
}) => {
  const peers = useMemo(
    () => getSameRankPeers(rank, personnel, excludePersonId),
    [rank, personnel, excludePersonId]
  );

  const computed = useMemo(
    () =>
      computeSeniorityOrderForPlacement(
        placement,
        manualValue,
        rank,
        personnel,
        excludePersonId
      ),
    [placement, manualValue, rank, personnel, excludePersonId]
  );

  return (
    <div className="space-y-2 p-3.5 rounded-lg bg-[#0D1210] border border-[#28352F]">
      <div className="flex items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[#DFBE78]">
          <ArrowDownUp className="w-3.5 h-3.5" />
          <span>Antiguidade na graduação</span>
        </span>
        <span className="font-mono text-[11px] text-[#8CC4A7] tabular-nums">
          Ordem #{computed.seniorityOrder}
        </span>
      </div>

      <select
        value={placement}
        onChange={(e) => onChangePlacement(e.target.value)}
        aria-label="Posição de antiguidade"
        className="btl-select px-3 py-2 text-xs font-normal"
      >
        <option value="bottom">Mais moderno da graduação (final da lista)</option>
        <option value="top">Mais antigo da graduação (topo da lista)</option>
        {peers.length > 0 && (
          <optgroup label={`Posicionar logo após (${peers.length} na graduação)`}>
            {peers.map((peer, idx) => (
              <option key={peer.id} value={`after:${peer.id}`}>
                Logo após #{idx + 1} · {formatPersonnelDisplay(peer)}
                {peer.seniorityOrder ? ` (Ant. #${peer.seniorityOrder})` : ''}
              </option>
            ))}
          </optgroup>
        )}
        <option value="manual">Informar número de antiguidade manual</option>
      </select>

      {placement === 'manual' && (
        <label className="block space-y-1 text-[11px] text-[#A4B3AB]">
          <span>Número da antiguidade (ex: 120 ou 120.5 para intercalar)</span>
          <input
            type="number"
            step="any"
            min="0.001"
            max="99999"
            required
            value={manualValue}
            onChange={(e) => onChangeManualValue(e.target.value)}
            placeholder="Ex: 120"
            className="btl-input px-3 py-1.5 text-xs font-mono"
          />
        </label>
      )}

      <p className="text-[11px] text-[#A4B3AB] leading-relaxed">{computed.summaryText}</p>
    </div>
  );
};

export interface ConfirmedNewPersonnelPayload {
  fullName: string;
  warName: string;
  rank: string;
  company: string;
  seniorityOrder: number;
}

interface ConfirmNewPersonnelModalProps {
  isOpen: boolean;
  initialData: {
    fullName: string;
    warName: string;
    rank: string;
    company?: string;
  } | null;
  personnel: PersonnelProfile[];
  busy?: boolean;
  onCancel: () => void;
  onConfirm: (payload: ConfirmedNewPersonnelPayload) => void;
}

export const ConfirmNewPersonnelModal: React.FC<ConfirmNewPersonnelModalProps> = ({
  isOpen,
  initialData,
  personnel,
  busy = false,
  onCancel,
  onConfirm,
}) => {
  const [fullName, setFullName] = useState(initialData?.fullName ?? '');
  const [warName, setWarName] = useState(initialData?.warName ?? '');
  const [rank, setRank] = useState(initialData?.rank ?? '');
  const [company, setCompany] = useState(initialData?.company ?? '');
  const [placement, setPlacement] = useState('bottom');
  const [manualValue, setManualValue] = useState('');

  React.useEffect(() => {
    if (isOpen && initialData) {
      setFullName(initialData.fullName);
      setWarName(initialData.warName);
      setRank(initialData.rank);
      setCompany(initialData.company ?? '');
      setPlacement('bottom');
      setManualValue('');
    }
  }, [isOpen, initialData]);

  const computed = useMemo(
    () => computeSeniorityOrderForPlacement(placement, manualValue, rank, personnel),
    [placement, manualValue, rank, personnel]
  );

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const cleanFull = fullName.trim();
    const cleanWar = (warName.trim() || cleanFull).toUpperCase();
    if (cleanFull.length < 2 || cleanWar.length < 2) return;
    onConfirm({
      fullName: cleanFull,
      warName: cleanWar,
      rank: rank.trim(),
      company: company.trim(),
      seniorityOrder: computed.seniorityOrder,
    });
  };

  return (
    <AnimatePresence>
      {isOpen && initialData && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={TRANSITION_MICRO}
          className="fixed inset-0 z-[60] flex items-center justify-center bg-[#050706]/85 p-4"
          role="dialog"
          aria-modal="true"
        >
          <motion.form
            initial={{ opacity: 0, scale: 0.98, y: 6 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.98, y: 4 }}
            transition={SPRING_MODAL}
            onSubmit={handleSubmit}
            className="w-full max-w-lg btl-modal overflow-hidden max-h-[90vh] flex flex-col"
          >
            <div className="px-6 py-4 bg-[#161D1A] border-b border-[#1F2924] flex items-center justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <ShieldAlert className="w-4 h-4 text-[#DFBE78] shrink-0" />
                <h3 className="font-display text-base font-semibold text-[#F1F5F3]">
                  Confirmar Cadastro de Novo Militar
                </h3>
              </div>
              <button
                type="button"
                onClick={onCancel}
                className="p-1.5 text-[#A4B3AB] hover:text-[#F1F5F3] hover:bg-[#1C2521] rounded-lg transition-colors cursor-pointer"
                aria-label="Cancelar"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-6 overflow-y-auto schedule-scroll flex-1 space-y-4">
              <p className="text-xs text-[#C8D4CD] bg-[#1C1810] border border-[#63512C] rounded-lg px-3.5 py-2.5 leading-relaxed">
                Confira se o <strong className="text-[#F1F5F3]">nome completo</strong>, o{' '}
                <strong className="text-[#F1F5F3]">nome de guerra</strong> e a{' '}
                <strong className="text-[#DFBE78]">antiguidade</strong> estão corretos antes de
                cadastrar este militar.
              </p>

              <div className="grid grid-cols-2 gap-3">
                <label className="space-y-1 text-xs font-semibold text-[#C8D4CD]">
                  <span>Graduação</span>
                  <input
                    list="confirm-military-ranks-list"
                    type="text"
                    maxLength={BLUEPRINT_LIMITS.MAX_RANK_LEN}
                    value={rank}
                    onChange={(e) => {
                      setRank(e.target.value);
                      setPlacement('bottom');
                    }}
                    placeholder="Ex: 3º Sgt"
                    className="btl-input px-3 py-2 font-normal"
                  />
                  <datalist id="confirm-military-ranks-list">
                    {MILITARY_RANKS.map((r) => (
                      <option key={r} value={r} />
                    ))}
                  </datalist>
                </label>

                <label className="space-y-1 text-xs font-semibold text-[#C8D4CD]">
                  <span>Companhia (opcional)</span>
                  <input
                    type="text"
                    maxLength={BLUEPRINT_LIMITS.MAX_COMPANY_LEN}
                    value={company}
                    onChange={(e) => setCompany(e.target.value)}
                    placeholder="Ex: 1ª Cia"
                    className="btl-input px-3 py-2 font-normal"
                  />
                </label>
              </div>

              <label className="block space-y-1 text-xs font-semibold text-[#C8D4CD]">
                <span>Nome completo está certo?</span>
                <input
                  type="text"
                  required
                  minLength={2}
                  maxLength={BLUEPRINT_LIMITS.MAX_NAME_LEN}
                  value={fullName}
                  onChange={(e) => setFullName(e.target.value)}
                  placeholder="Nome completo do militar"
                  className="btl-input px-3 py-2 font-normal"
                />
              </label>

              <label className="block space-y-1 text-xs font-semibold text-[#C8D4CD]">
                <span>Nome de guerra está certo?</span>
                <input
                  type="text"
                  required
                  minLength={2}
                  maxLength={BLUEPRINT_LIMITS.MAX_WAR_NAME_LEN}
                  value={warName}
                  onChange={(e) => setWarName(e.target.value)}
                  placeholder="NOME DE GUERRA"
                  className="btl-input px-3 py-2 font-normal uppercase"
                />
              </label>

              <SenioritySelector
                rank={rank}
                personnel={personnel}
                placement={placement}
                manualValue={manualValue}
                onChangePlacement={setPlacement}
                onChangeManualValue={setManualValue}
              />
            </div>

            <div className="px-6 py-4 bg-[#0D1210] border-t border-[#1F2924] flex justify-end gap-2.5 shrink-0">
              <button
                type="button"
                onClick={onCancel}
                disabled={busy}
                className="btl-btn btl-btn-secondary text-sm"
              >
                Cancelar
              </button>
              <button
                type="submit"
                disabled={busy}
                className="btl-btn btl-btn-primary text-sm px-5"
              >
                <CheckCircle2 className="w-4 h-4" />
                <span>Confirmar cadastro</span>
              </button>
            </div>
          </motion.form>
        </motion.div>
      )}
    </AnimatePresence>
  );
};
