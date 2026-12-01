import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion } from 'motion/react';
import {
  AlertCircle,
  ExternalLink,
  Maximize2,
  MonitorUp,
  PictureInPicture2,
  TableProperties,
  X,
} from 'lucide-react';
import { SPRING_MODAL, TRANSITION_MICRO } from '../lib/motion';
import type {
  BlockedPeriod,
  CalendarDayOverride,
  MissionRecord,
  PersonnelProfile,
  PersonnelScaleMode,
  ScheduleEntry,
  ScheduleModel,
} from '../types/schedule';
import { DynamicMatrixView } from './DynamicMatrixView';

interface FolgaTablePopupModalProps {
  isOpen: boolean;
  onClose: () => void;
  personnel: PersonnelProfile[];
  schedules: ScheduleModel[];
  entriesBySchedule: Record<string, ScheduleEntry[]>;
  missions: MissionRecord[];
  calendarDays: Record<string, CalendarDayOverride>;
  todayIso: string;
  activeScheduleId?: string;
  activeYear?: number;
  activeMonth0?: number;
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

interface DocumentPiPWindowAPI {
  requestWindow: (options?: { width?: number; height?: number }) => Promise<Window>;
}

function cloneStylesToExternalWindow(targetWin: Window, title: string): HTMLElement {
  const targetDoc = targetWin.document;
  targetDoc.title = title;

  // Ensure meta charset & viewport exist
  const existingHead = targetDoc.head;
  existingHead.innerHTML = '';

  const charsetMeta = targetDoc.createElement('meta');
  charsetMeta.setAttribute('charset', 'UTF-8');
  existingHead.appendChild(charsetMeta);

  const viewportMeta = targetDoc.createElement('meta');
  viewportMeta.setAttribute('name', 'viewport');
  viewportMeta.setAttribute('content', 'width=device-width, initial-scale=1.0');
  existingHead.appendChild(viewportMeta);

  // Copy all <style> and <link rel="stylesheet"> tags (including Tailwind Vite injected styles)
  const styleNodes = document.querySelectorAll('style, link[rel="stylesheet"], link[rel="preconnect"]');
  styleNodes.forEach((node) => {
    try {
      existingHead.appendChild(node.cloneNode(true));
    } catch {
      // Ignore cross-origin or non-cloneable nodes
    }
  });

  // Also serialize accessible CSSStyleSheet rules as a fallback for dev HMR adopted sheets
  try {
    let extraCss = '';
    for (const sheet of Array.from(document.styleSheets)) {
      if (sheet.ownerNode && (sheet.ownerNode as Element).tagName === 'STYLE') continue;
      if (sheet.href) continue;
      try {
        for (const rule of Array.from(sheet.cssRules)) {
          extraCss += `${rule.cssText}\n`;
        }
      } catch {
        // Cross-origin stylesheet; already copied via <link>
      }
    }
    if (extraCss.trim()) {
      const styleEl = targetDoc.createElement('style');
      styleEl.textContent = extraCss;
      existingHead.appendChild(styleEl);
    }
  } catch {
    // Ignore stylesheet inspection failures
  }

  targetDoc.documentElement.className = document.documentElement.className;
  targetDoc.body.className = 'bg-[#0A0D0C] text-[#E4EAE6] antialiased min-h-screen m-0 p-0';
  targetDoc.body.innerHTML = '';

  const mountRoot = targetDoc.createElement('div');
  mountRoot.id = 'sieb-folga-popout-root';
  mountRoot.className = 'min-h-screen bg-[#0A0D0C] text-[#E4EAE6]';
  targetDoc.body.appendChild(mountRoot);

  return mountRoot;
}

export const FolgaTablePopupModal: React.FC<FolgaTablePopupModalProps> = ({
  isOpen,
  onClose,
  personnel,
  schedules,
  entriesBySchedule,
  missions,
  calendarDays,
  todayIso,
  activeScheduleId,
  activeYear,
  activeMonth0,
  onSaveDayScale,
  onSavePersonScaleMode,
  onSavePersonBlockedPeriods,
}) => {
  const [popoutMode, setPopoutMode] = useState<'none' | 'window' | 'pip'>('none');
  const [popoutContainer, setPopoutContainer] = useState<HTMLElement | null>(null);
  const [popoutBlockedNotice, setPopoutBlockedNotice] = useState(false);
  const popoutWindowRef = useRef<Window | null>(null);

  const supportsDocumentPiP = useMemo(
    () => typeof window !== 'undefined' && 'documentPictureInPicture' in window,
    []
  );

  const standaloneUrl = useMemo(() => {
    if (typeof window === 'undefined') return '?view=folga';
    const url = new URL(window.location.href);
    url.searchParams.set('view', 'folga');
    if (activeScheduleId) url.searchParams.set('schedule', activeScheduleId);
    if (typeof activeYear === 'number') url.searchParams.set('year', String(activeYear));
    if (typeof activeMonth0 === 'number') url.searchParams.set('month', String(activeMonth0 + 1));
    return url.toString();
  }, [activeScheduleId, activeYear, activeMonth0]);

  const closePopoutWindow = useCallback(() => {
    const win = popoutWindowRef.current;
    popoutWindowRef.current = null;
    setPopoutContainer(null);
    setPopoutMode('none');
    if (win && !win.closed) {
      try {
        win.close();
      } catch {
        // Ignore close errors
      }
    }
  }, []);

  // Clean up external window on unmount
  useEffect(() => {
    return () => {
      const win = popoutWindowRef.current;
      if (win && !win.closed) {
        try {
          win.close();
        } catch {
          // Ignore
        }
      }
    };
  }, []);

  // Close with Escape when in-app modal is open
  useEffect(() => {
    if (!isOpen || popoutMode !== 'none') return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [isOpen, popoutMode, onClose]);

  const attachPopoutWindow = useCallback(
    (win: Window, mode: 'window' | 'pip') => {
      closePopoutWindow();
      popoutWindowRef.current = win;
      const mountRoot = cloneStylesToExternalWindow(
        win,
        'SIEB · Planilha de Folga (2ª Tela)'
      );
      const handleBeforeUnload = () => {
        if (popoutWindowRef.current === win) {
          popoutWindowRef.current = null;
          setPopoutContainer(null);
          setPopoutMode('none');
        }
      };
      win.addEventListener('beforeunload', handleBeforeUnload);
      win.addEventListener('pagehide', handleBeforeUnload);
      setPopoutContainer(mountRoot);
      setPopoutMode(mode);
      setPopoutBlockedNotice(false);
    },
    [closePopoutWindow]
  );

  const handlePopoutSecondMonitor = () => {
    setPopoutBlockedNotice(false);
    try {
      const features =
        'popup=yes,width=1320,height=820,left=120,top=60,resizable=yes,scrollbars=yes';
      const externalWin = window.open('', 'sieb_folga_second_monitor', features);
      if (!externalWin || externalWin.closed) {
        setPopoutBlockedNotice(true);
        return;
      }
      externalWin.focus();
      attachPopoutWindow(externalWin, 'window');
    } catch {
      setPopoutBlockedNotice(true);
    }
  };

  const handlePopoutFloatingPiP = async () => {
    setPopoutBlockedNotice(false);
    try {
      const pipApi = (
        window as unknown as { documentPictureInPicture?: DocumentPiPWindowAPI }
      ).documentPictureInPicture;
      if (!pipApi) {
        handlePopoutSecondMonitor();
        return;
      }
      const pipWin = await pipApi.requestWindow({ width: 1180, height: 740 });
      attachPopoutWindow(pipWin, 'pip');
    } catch {
      handlePopoutSecondMonitor();
    }
  };

  const handleBringBackToApp = () => {
    closePopoutWindow();
  };

  const handleCloseAll = () => {
    closePopoutWindow();
    onClose();
  };

  const activeScheduleName = useMemo(
    () => schedules.find((s) => s.id === activeScheduleId)?.name ?? 'Planilha de Folga',
    [schedules, activeScheduleId]
  );

  const matrixContent = (
    <DynamicMatrixView
      personnel={personnel}
      schedules={schedules}
      entriesBySchedule={entriesBySchedule}
      missions={missions}
      calendarDays={calendarDays}
      todayIso={todayIso}
      isAdmin
      compactModal
      initialScheduleId={activeScheduleId}
      initialYear={activeYear}
      initialMonth0={activeMonth0}
      onSaveDayScale={onSaveDayScale}
      onSavePersonScaleMode={onSavePersonScaleMode}
      onSavePersonBlockedPeriods={onSavePersonBlockedPeriods}
    />
  );

  return (
    <>
      {/* 1. In-App Pop-Up Modal (when open and NOT detached to 2nd monitor) */}
      <AnimatePresence>
        {isOpen && popoutMode === 'none' && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={TRANSITION_MICRO}
            className="fixed inset-0 z-50 flex items-center justify-center bg-[#050706]/85 p-2 sm:p-4"
            role="dialog"
            aria-modal="true"
            aria-labelledby="folga-popup-title"
            onClick={onClose}
          >
            <motion.div
              initial={{ opacity: 0, scale: 0.98, y: 8 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.98, y: 6 }}
              transition={SPRING_MODAL}
              onClick={(e) => e.stopPropagation()}
              className="w-full max-w-[96vw] xl:max-w-[1440px] h-[92vh] btl-modal overflow-hidden flex flex-col"
            >
              {/* Pop-Up Header */}
              <div className="px-4 sm:px-6 py-3.5 bg-[#161D1A] border-b border-[#28352F] flex flex-wrap items-center justify-between gap-3 shrink-0">
                <div className="flex items-center gap-2.5 min-w-0">
                  <span className="inline-flex items-center justify-center w-9 h-9 rounded-lg bg-[#13281E] border border-[#2D6248] text-[#DFBE78] shrink-0">
                    <TableProperties className="w-4 h-4" />
                  </span>
                  <div className="min-w-0">
                    <h3
                      id="folga-popup-title"
                      className="font-display text-base font-semibold text-[#F1F5F3] truncate"
                    >
                      Planilha de Folga Completa · {activeScheduleName}
                    </h3>
                    <p className="text-xs text-[#A4B3AB] truncate">
                      Atualização em tempo real com a escala em edição — destaque para outra tela se desejar
                    </p>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={handlePopoutSecondMonitor}
                    title="Destacar em uma janela externa para arrastar para um segundo monitor"
                    className="btl-btn btl-btn-gold min-h-[36px] px-3 py-1.5 text-xs"
                  >
                    <MonitorUp className="w-3.5 h-3.5" />
                    <span>Abrir em 2ª tela</span>
                  </button>

                  {supportsDocumentPiP && (
                    <button
                      type="button"
                      onClick={() => void handlePopoutFloatingPiP()}
                      title="Abrir em janela flutuante sempre visível"
                      className="btl-btn btl-btn-secondary min-h-[36px] px-3 py-1.5 text-xs"
                    >
                      <PictureInPicture2 className="w-3.5 h-3.5 text-[#8CC4A7]" />
                      <span className="hidden sm:inline">Janela flutuante</span>
                    </button>
                  )}

                  <a
                    href={standaloneUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    title="Abrir em nova aba sincronizada para arrastar para outro monitor"
                    className="btl-btn btl-btn-secondary min-h-[36px] px-3 py-1.5 text-xs"
                  >
                    <ExternalLink className="w-3.5 h-3.5 text-[#A4B3AB]" />
                    <span className="hidden md:inline">Nova aba</span>
                  </a>

                  <button
                    type="button"
                    onClick={onClose}
                    className="p-2 text-[#A4B3AB] hover:text-[#F1F5F3] hover:bg-[#1C2521] rounded-lg transition-colors cursor-pointer"
                    aria-label="Fechar pop-up da planilha de folga"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>
              </div>

              {/* Fallback notice if browser blocked window.open */}
              {popoutBlockedNotice && (
                <div className="px-4 sm:px-6 py-2.5 bg-[#1C1810] border-b border-[#63512C] flex flex-wrap items-center justify-between gap-2 text-xs text-[#DFBE78] shrink-0">
                  <div className="flex items-center gap-2">
                    <AlertCircle className="w-4 h-4 shrink-0" />
                    <span>
                      O navegador bloqueou a janela pop-out. Use o botão ao lado para abrir em nova aba sincronizada e arrastar para o 2º monitor.
                    </span>
                  </div>
                  <a
                    href={standaloneUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="btl-btn btl-btn-gold min-h-[32px] px-3 py-1 text-xs"
                  >
                    <ExternalLink className="w-3.5 h-3.5" />
                    <span>Abrir em nova aba (2ª tela)</span>
                  </a>
                </div>
              )}

              {/* Full Interactive Folga Matrix Body */}
              <div className="flex-1 overflow-y-auto schedule-scroll p-4 sm:p-5 bg-[#0A0D0C]">
                {matrixContent}
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* 2. External Second-Monitor / Floating Window Portal */}
      {popoutMode !== 'none' &&
        popoutContainer &&
        createPortal(
          <div className="min-h-screen flex flex-col bg-[#0A0D0C] text-[#E4EAE6]">
            <header className="sticky top-0 z-30 px-4 sm:px-6 py-3 bg-[#111614] border-b border-[#28352F] flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2.5 min-w-0">
                <span className="inline-flex items-center justify-center w-8 h-8 rounded-lg bg-[#13281E] border border-[#2D6248] text-[#DFBE78] shrink-0">
                  <MonitorUp className="w-4 h-4" />
                </span>
                <div className="min-w-0">
                  <div className="font-display text-sm sm:text-base font-semibold text-[#F1F5F3] truncate">
                    SIEB · Planilha de Folga (2ª Tela Sincronizada)
                  </div>
                  <div className="text-[11px] text-[#8CC4A7] truncate">
                    Escala em edição refletida automaticamente aqui
                  </div>
                </div>
              </div>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={handleBringBackToApp}
                  className="btl-btn btl-btn-secondary min-h-[34px] px-3 py-1 text-xs"
                >
                  <Maximize2 className="w-3.5 h-3.5 text-[#DFBE78]" />
                  <span>Voltar ao app</span>
                </button>
                <button
                  type="button"
                  onClick={handleCloseAll}
                  className="btl-btn btl-btn-danger min-h-[34px] px-3 py-1 text-xs"
                >
                  <X className="w-3.5 h-3.5" />
                  <span>Fechar</span>
                </button>
              </div>
            </header>
            <main className="flex-1 p-4 sm:p-5">{matrixContent}</main>
          </div>,
          popoutContainer
        )}

      {/* 3. Non-Blocking Compact Dock Bar on Monitor 1 while 2nd Monitor Window is Active */}
      {popoutMode !== 'none' && (
        <div className="fixed bottom-4 right-4 z-40 rounded-xl bg-[#111614] border border-[#C8A45D] shadow-[0_14px_32px_rgba(0,0,0,0.65)] px-3.5 py-2.5 flex items-center gap-3 text-xs">
          <MonitorUp className="w-4 h-4 text-[#DFBE78] shrink-0" />
          <div className="min-w-0">
            <div className="font-semibold text-[#F1F5F3]">Planilha aberta na 2ª tela</div>
            <div className="text-[11px] text-[#8CC4A7]">Sincronizada com sua edição</div>
          </div>
          <div className="flex items-center gap-1.5 ml-1">
            <button
              type="button"
              onClick={handleBringBackToApp}
              className="btl-btn btl-btn-secondary min-h-[30px] px-2.5 py-1 text-[11px]"
            >
              Trazer de volta
            </button>
            <button
              type="button"
              onClick={handleCloseAll}
              className="p-1.5 rounded-lg text-[#FCA5A5] hover:bg-[#241214] cursor-pointer"
              aria-label="Fechar janela da 2ª tela"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}
    </>
  );
};
