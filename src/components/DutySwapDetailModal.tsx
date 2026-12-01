import React from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { ArrowLeftRight, CalendarDays, Lock, ShieldCheck, X } from 'lucide-react';
import { formatFullDatePt } from '../data/initialSchedules';
import { parseDutyCell } from '../lib/matrixEngine';
import { SPRING_MODAL, TRANSITION_MICRO } from '../lib/motion';

export interface SwapDetailTarget {
  scheduleName: string;
  columnLabel: string;
  date: string;
  scheduledLabel: string;
  substituteLabel: string;
}

interface DutySwapDetailModalProps {
  detail: SwapDetailTarget | null;
  onClose: () => void;
}

export const DutySwapDetailModal: React.FC<DutySwapDetailModalProps> = ({ detail, onClose }) => {
  return (
    <AnimatePresence>
      {detail && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={TRANSITION_MICRO}
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#050706]/80 p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="swap-detail-title"
          onClick={onClose}
        >
          <motion.div
            initial={{ opacity: 0, scale: 0.98, y: 6 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.98, y: 4 }}
            transition={SPRING_MODAL}
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md btl-modal overflow-hidden"
          >
            <div className="px-6 py-4 bg-[#161D1A] border-b border-[#1F2924] flex items-center justify-between gap-3">
              <div className="flex items-center gap-2.5 min-w-0">
                <span className="inline-flex items-center justify-center w-8 h-8 rounded-lg bg-[#102431] border border-[#275776] text-[#7DD3FC] shrink-0">
                  <ArrowLeftRight className="w-4 h-4" />
                </span>
                <div className="min-w-0">
                  <h3
                    id="swap-detail-title"
                    className="font-display text-base font-semibold text-[#F1F5F3] truncate"
                  >
                    Troca de Serviço
                  </h3>
                  <p className="text-xs text-[#A4B3AB] truncate">
                    {detail.scheduleName} · {detail.columnLabel}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={onClose}
                className="p-1.5 text-[#A4B3AB] hover:text-[#F1F5F3] rounded-lg cursor-pointer"
                aria-label="Fechar detalhes da troca"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-6 space-y-4">
              <div className="flex items-center gap-2 text-xs text-[#C8D4CD] font-mono tabular-nums">
                <CalendarDays className="w-4 h-4 text-[#DFBE78] shrink-0" />
                <span>{formatFullDatePt(detail.date)}</span>
              </div>

              <div className="space-y-3">
                <div className="p-3.5 rounded-lg bg-[#13281E] border border-[#2D6248] space-y-1">
                  <div className="text-xs font-medium text-[#8CC4A7]">
                    Deveria estar escalado (conta na escala)
                  </div>
                  <div className="text-base font-bold text-[#F1F5F3]">
                    {detail.scheduledLabel}
                  </div>
                </div>

                <div className="p-3.5 rounded-lg bg-[#102431] border border-[#275776] space-y-1">
                  <div className="text-xs font-medium text-[#7DD3FC]">
                    Ficou no lugar (troca)
                  </div>
                  <div className="text-base font-bold text-[#E0F2FE]">
                    {detail.substituteLabel}
                  </div>
                </div>
              </div>

              <div className="flex items-start gap-2 text-xs text-[#A4B3AB] leading-relaxed pt-1">
                <ShieldCheck className="w-4 h-4 text-[#C8A45D] shrink-0 mt-0.5" />
                <span>
                  Este serviço conta exclusivamente na escala e na folga de{' '}
                  <strong className="text-[#F1F5F3]">{detail.scheduledLabel}</strong>, sem
                  alterar a folga de{' '}
                  <strong className="text-[#7DD3FC]">{detail.substituteLabel}</strong>.
                </span>
              </div>
            </div>

            <div className="px-6 py-3.5 bg-[#0D1210] border-t border-[#1F2924] flex justify-end">
              <button
                type="button"
                onClick={onClose}
                className="btl-btn btl-btn-secondary text-sm px-4"
              >
                Fechar
              </button>
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
};

interface DutyAssignmentBadgeProps {
  rawValue: string;
  highlightTerm?: string;
  onInspectSwap?: (scheduledLabel: string, substituteLabel: string) => void;
  emptyFallback?: React.ReactNode;
}

function normalizeForMatch(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

export const DutyAssignmentBadge: React.FC<DutyAssignmentBadgeProps> = ({
  rawValue,
  highlightTerm = '',
  onInspectSwap,
  emptyFallback = <span className="text-[#4F6056] select-none">—</span>,
}) => {
  const parsed = parseDutyCell(rawValue);
  if (parsed.isNoService) {
    return (
      <span
        title="Dia bloqueado — sem serviço do 1º BI Mec (Es)"
        aria-label="Dia bloqueado — sem serviço do 1º BI Mec (Es)"
        className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded border border-[#5B6774] bg-[#252B32] font-mono text-xs font-bold text-[#CBD5E1] select-none"
      >
        <Lock className="w-3 h-3 text-[#94A3B8] shrink-0" />
        <span>X</span>
        <span className="font-sans text-[10px] font-semibold uppercase tracking-wide text-[#94A3B8]">
          Bloqueado
        </span>
      </span>
    );
  }
  if (!parsed.raw) {
    return <>{emptyFallback}</>;
  }

  const isMatch =
    highlightTerm.length > 0 && normalizeForMatch(parsed.raw).includes(highlightTerm);

  if (parsed.isSwap && parsed.substituteLabel) {
    const subLabel = parsed.substituteLabel;
    return (
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          onInspectSwap?.(parsed.scheduledLabel, subLabel);
        }}
        title={`Troca de serviço: ficou ${subLabel} no lugar de ${parsed.scheduledLabel} — clique para detalhes`}
        className={`inline-flex flex-col items-start px-2 py-1 rounded-md border text-left bg-[#102431] border-[#275776] hover:bg-[#153143] hover:border-[#38BDF8] transition-colors cursor-pointer max-w-full ${
          isMatch ? 'ring-2 ring-[#DFBE78]' : ''
        }`}
      >
        <span className="inline-flex items-center gap-1.5 text-xs sm:text-[13px] font-semibold text-[#7DD3FC] leading-tight">
          <ArrowLeftRight className="w-3 h-3 text-[#38BDF8] shrink-0" />
          <span className="truncate">{parsed.substituteLabel}</span>
        </span>
        <span className="text-[10px] font-normal text-[#A4B3AB] leading-tight mt-0.5 truncate max-w-full">
          Esc: {parsed.scheduledLabel}
        </span>
      </button>
    );
  }

  const highlightClass = isMatch
    ? 'bg-[#2C2415] text-[#F1F5F3] ring-1 ring-[#C8A45D] px-1.5 py-0.5 -mx-1 rounded'
    : '';

  return (
    <span className={`font-semibold text-[#F1F5F3] ${highlightClass}`}>
      {parsed.scheduledLabel}
    </span>
  );
};
