import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { signOut } from 'firebase/auth';
import { FileUp } from 'lucide-react';
import { AnimatePresence, motion, MotionConfig } from 'motion/react';
import { AdminAuthModal } from './components/AdminAuthModal';
import { AdminDashboard } from './components/AdminDashboard';
import { AutoUpdateBanner } from './components/AutoUpdateBanner';
import { DynamicMatrixView } from './components/DynamicMatrixView';
import { ErrorBoundary } from './components/ErrorBoundary';
import { GuesImportModal } from './components/GuesImportModal';
import { Header, MobileBottomNav, type AppView } from './components/Header';
import { HomeOverview } from './components/HomeOverview';
import { OfflineIndicator } from './components/PWAInstallButton';
import { PublicMissionsView } from './components/PublicMissionsView';
import { ScheduleViewer } from './components/ScheduleViewer';
import { SoldierSearchView } from './components/SoldierSearchView';
import { BATTALION_PERSONNEL } from './data/battalionPersonnel';
import { getTodayIsoLocal, INITIAL_SCHEDULES } from './data/initialSchedules';
import { logoutAdminToken } from './lib/adminApi';
import {
  consumeAutoUpdateSnapshot,
  getRestoredSlice,
  isAutoUpdateReloading,
  registerSnapshotProvider,
} from './lib/autoUpdate';
import { auth } from './lib/firebase';
import { TRANSITION_VIEW, VIEW_VARIANTS } from './lib/motion';
import {
  subscribeToCalendarDays,
  subscribeToMissions,
  subscribeToPersonnel,
} from './lib/personnelService';
import {
  subscribeToAuditLogs,
  subscribeToScheduleEntries,
  subscribeToSchedules,
} from './lib/scheduleService';
import type {
  AdminAccount,
  AuditLogEntry,
  CalendarDayOverride,
  MissionRecord,
  PersonnelProfile,
  ScheduleEntry,
  ScheduleModel,
} from './types/schedule';

interface AppRestoredState {
  activeView: AppView;
  selectedScheduleId: string;
  viewMode: 'table' | 'daily';
  focusedDate: string;
  searchSeedQuery: string;
  adminToken: string | null;
  currentAdmin?: AdminAccount | null;
}

export default function App() {
  const todayIso = useMemo(() => getTodayIsoLocal(), []);
  const restoredApp = useMemo(() => getRestoredSlice<AppRestoredState>('app'), []);

  const standaloneFolgaParams = useMemo(() => {
    if (typeof window === 'undefined') return null;
    const params = new URLSearchParams(window.location.search);
    if (params.get('view') !== 'folga') return null;
    const yearRaw = Number(params.get('year'));
    const monthRaw = Number(params.get('month'));
    return {
      scheduleId: params.get('schedule') || undefined,
      year: Number.isFinite(yearRaw) && yearRaw >= 2020 ? yearRaw : undefined,
      month0:
        Number.isFinite(monthRaw) && monthRaw >= 1 && monthRaw <= 12
          ? monthRaw - 1
          : undefined,
    };
  }, []);

  const [syncedDraftEntries, setSyncedDraftEntries] = useState<
    Record<string, ScheduleEntry[]> | null
  >(null);
  const [syncedScheduleId, setSyncedScheduleId] = useState<string | undefined>(
    standaloneFolgaParams?.scheduleId
  );

  useEffect(() => {
    if (!standaloneFolgaParams || typeof BroadcastChannel === 'undefined') return;
    document.title = 'SIEB · Planilha de Folga (2ª Tela)';
    const channel = new BroadcastChannel('sieb-live-sync');
    const handleMessage = (event: MessageEvent) => {
      if (event.data?.type === 'LIVE_ENTRIES' && event.data.entriesBySchedule) {
        setSyncedDraftEntries(event.data.entriesBySchedule);
        if (event.data.activeScheduleId) {
          setSyncedScheduleId(event.data.activeScheduleId);
        }
      }
    };
    channel.addEventListener('message', handleMessage);
    channel.postMessage({ type: 'REQUEST_SYNC' });
    return () => {
      channel.removeEventListener('message', handleMessage);
      channel.close();
    };
  }, [standaloneFolgaParams]);

  const [activeView, setActiveView] = useState<AppView>(restoredApp?.activeView ?? 'home');
  const [schedules, setSchedules] = useState<ScheduleModel[]>(INITIAL_SCHEDULES);
  const [isCloudSynced, setIsCloudSynced] = useState(false);
  const [loadingSchedules, setLoadingSchedules] = useState(true);
  const [entriesBySchedule, setEntriesBySchedule] = useState<Record<string, ScheduleEntry[]>>({});
  const [personnel, setPersonnel] = useState<PersonnelProfile[]>(BATTALION_PERSONNEL);
  const [personnelLoaded, setPersonnelLoaded] = useState(false);
  const [missions, setMissions] = useState<MissionRecord[]>([]);
  const [calendarDays, setCalendarDays] = useState<Record<string, CalendarDayOverride>>({});
  const [auditLogs, setAuditLogs] = useState<AuditLogEntry[]>([]);

  // Viewer state
  const [selectedScheduleId, setSelectedScheduleId] = useState<string>(
    restoredApp?.selectedScheduleId ?? INITIAL_SCHEDULES[0].id
  );
  const [viewMode, setViewMode] = useState<'table' | 'daily'>(
    () =>
      restoredApp?.viewMode ??
      (typeof window !== 'undefined' && window.innerWidth < 640 ? 'daily' : 'table')
  );
  const [focusedDate, setFocusedDate] = useState<string>(restoredApp?.focusedDate ?? todayIso);
  const [searchSeedQuery, setSearchSeedQuery] = useState<string>(
    restoredApp?.searchSeedQuery ?? ''
  );

  // Admin session (held in JS memory; handed off strictly once during an automatic app update reload)
  const [adminToken, setAdminToken] = useState<string | null>(restoredApp?.adminToken ?? null);
  const [currentAdmin, setCurrentAdmin] = useState<AdminAccount | null>(
    restoredApp?.currentAdmin ?? null
  );
  const [showAdminModal, setShowAdminModal] = useState(false);
  const [showViewerGuesImport, setShowViewerGuesImport] = useState(false);
  const [droppedGuesFile, setDroppedGuesFile] = useState<File | null>(null);
  const [isGlobalFileDrag, setIsGlobalFileDrag] = useState(false);
  const globalDragDepthRef = useRef(0);
  const adminTokenRef = useRef<string | null>(null);
  adminTokenRef.current = adminToken;

  const appStateRef = useRef<AppRestoredState>({
    activeView,
    selectedScheduleId,
    viewMode,
    focusedDate,
    searchSeedQuery,
    adminToken,
    currentAdmin,
  });
  appStateRef.current = {
    activeView,
    selectedScheduleId,
    viewMode,
    focusedDate,
    searchSeedQuery,
    adminToken,
    currentAdmin,
  };

  // Register app-level state snapshot for zero-loss automatic update reloads
  useEffect(() => registerSnapshotProvider('app', () => appStateRef.current), []);

  // Restore scroll position after an automatic update reload
  useEffect(() => {
    const snap = consumeAutoUpdateSnapshot();
    if (snap && snap.scrollY > 0) {
      window.requestAnimationFrame(() => {
        window.scrollTo({ top: snap.scrollY, behavior: 'instant' as ScrollBehavior });
      });
    }
  }, []);

  // Real-time subscription to schedules list
  useEffect(() => {
    const unsub = subscribeToSchedules(
      (list, fromCloud) => {
        setSchedules(list);
        setIsCloudSynced(fromCloud);
        setLoadingSchedules(false);
        setSelectedScheduleId((prev) =>
          list.some((s) => s.id === prev) ? prev : list[0]?.id ?? ''
        );
      },
      () => {
        setLoadingSchedules(false);
      }
    );
    return () => unsub();
  }, []);

  // Real-time subscription to entries for every active schedule
  useEffect(() => {
    const unsubscribers = schedules.map((schedule) =>
      subscribeToScheduleEntries(schedule.id, isCloudSynced, (entries) => {
        setEntriesBySchedule((prev) => ({
          ...prev,
          [schedule.id]: entries,
        }));
      })
    );

    return () => {
      unsubscribers.forEach((unsub) => unsub());
    };
  }, [schedules, isCloudSynced]);

  // Real-time subscriptions to centralized personnel, missions, and calendar overrides
  const isAdminSessionActive = Boolean(adminToken);

  useEffect(() => {
    setPersonnelLoaded(false);
    const unsubPersonnel = subscribeToPersonnel(
      isAdminSessionActive,
      (list) => {
        setPersonnel(list);
        setPersonnelLoaded(true);
      },
      () => {
        setPersonnelLoaded(true);
      }
    );
    const unsubMissions = subscribeToMissions(isAdminSessionActive, setMissions);
    const unsubCalendarDays = subscribeToCalendarDays(setCalendarDays);
    return () => {
      unsubPersonnel();
      unsubMissions();
      unsubCalendarDays();
    };
  }, [isAdminSessionActive]);

  // Real-time subscription to audit logs — strictly restricted to authenticated Admin sessions
  useEffect(() => {
    if (!isAdminSessionActive) {
      setAuditLogs([]);
      return;
    }
    const unsub = subscribeToAuditLogs((logs) => {
      setAuditLogs(logs);
    });
    return () => {
      unsub();
      setAuditLogs([]);
    };
  }, [isAdminSessionActive]);

  // Revoke server session immediately when exiting Admin Area (forces login on every re-entry)
  const terminateAdminSession = useCallback(async () => {
    const tokenToRevoke = adminTokenRef.current;
    setAdminToken(null);
    setCurrentAdmin(null);
    if (tokenToRevoke) {
      await logoutAdminToken(tokenToRevoke, true);
    }
    try {
      if (auth.currentUser) {
        await signOut(auth);
      }
    } catch {
      // Ignore Firebase signOut errors
    }
  }, []);

  // Revoke active server session if user manually closes/refreshes tab (skip during automatic app update reload)
  useEffect(() => {
    const handleUnload = () => {
      if (isAutoUpdateReloading()) {
        return;
      }
      const token = adminTokenRef.current;
      if (token) {
        void logoutAdminToken(token, true);
      }
    };
    window.addEventListener('beforeunload', handleUnload);
    return () => window.removeEventListener('beforeunload', handleUnload);
  }, []);

  // Global drag-and-drop protection: never let the browser open a dragged file in a new tab,
  // and allow authenticated admins to drop a GUEs PDF/DOCX directly anywhere on the page.
  useEffect(() => {
    const hasDraggedFiles = (e: DragEvent): boolean =>
      Array.from(e.dataTransfer?.types ?? []).includes('Files');

    const handleWindowDragEnter = (e: DragEvent) => {
      if (!hasDraggedFiles(e)) return;
      e.preventDefault();
      globalDragDepthRef.current += 1;
      if (adminTokenRef.current && !document.querySelector('[role="dialog"]')) {
        setIsGlobalFileDrag(true);
      }
    };

    const handleWindowDragOver = (e: DragEvent) => {
      if (!hasDraggedFiles(e)) return;
      e.preventDefault();
      if (e.dataTransfer) {
        e.dataTransfer.dropEffect = adminTokenRef.current ? 'copy' : 'none';
      }
      if (adminTokenRef.current && !document.querySelector('[role="dialog"]')) {
        setIsGlobalFileDrag(true);
      }
    };

    const handleWindowDragLeave = (e: DragEvent) => {
      if (!hasDraggedFiles(e)) return;
      e.preventDefault();
      globalDragDepthRef.current = Math.max(0, globalDragDepthRef.current - 1);
      if (globalDragDepthRef.current === 0) {
        setIsGlobalFileDrag(false);
      }
    };

    const handleWindowDrop = (e: DragEvent) => {
      e.preventDefault();
      globalDragDepthRef.current = 0;
      setIsGlobalFileDrag(false);

      // If a modal dialog is already open (e.g., GuesImportModal or Efetivo Excel import), let it handle the drop
      if (document.querySelector('[role="dialog"]')) {
        return;
      }

      const file = e.dataTransfer?.files?.[0];
      if (!file || !adminTokenRef.current) return;

      const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
      if (['pdf', 'docx', 'txt'].includes(ext)) {
        setDroppedGuesFile(file);
        if (appStateRef.current.activeView !== 'admin') {
          setShowViewerGuesImport(true);
        }
      }
    };

    window.addEventListener('dragenter', handleWindowDragEnter);
    window.addEventListener('dragover', handleWindowDragOver);
    window.addEventListener('dragleave', handleWindowDragLeave);
    window.addEventListener('drop', handleWindowDrop);
    return () => {
      window.removeEventListener('dragenter', handleWindowDragEnter);
      window.removeEventListener('dragover', handleWindowDragOver);
      window.removeEventListener('dragleave', handleWindowDragLeave);
      window.removeEventListener('drop', handleWindowDrop);
    };
  }, []);

  const handleConsumeDroppedGuesFile = useCallback(() => {
    setDroppedGuesFile(null);
  }, []);

  // Navigating between tabs preserves the active admin session (only exits on explicit "Sair" or closing the page)
  const handleNavigate = (target: AppView) => {
    setActiveView(target);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const handleOpenAdmin = () => {
    if (adminToken) {
      setActiveView('admin');
      window.scrollTo({ top: 0, behavior: 'smooth' });
      return;
    }
    setShowAdminModal(true);
  };

  const handleLogoutAdmin = () => {
    void terminateAdminSession();
    if (activeView === 'admin') {
      setActiveView('home');
    }
  };

  const handleOpenSchedule = (
    scheduleId: string,
    preferredMode?: 'table' | 'daily',
    focusDate?: string
  ) => {
    setSelectedScheduleId(scheduleId);
    if (preferredMode) setViewMode(preferredMode);
    if (focusDate) setFocusedDate(focusDate);
    handleNavigate('schedules');
  };

  const handleOpenSearch = (initialQuery = '') => {
    setSearchSeedQuery(initialQuery);
    handleNavigate('search');
  };

  if (standaloneFolgaParams) {
    const mergedEntries = syncedDraftEntries
      ? { ...entriesBySchedule, ...syncedDraftEntries }
      : entriesBySchedule;
    return (
      <MotionConfig reducedMotion="user">
        <ErrorBoundary>
          <div className="min-h-screen flex flex-col bg-[#0A0D0C] text-[#E4EAE6]">
            <header className="sticky top-0 z-30 px-4 sm:px-6 py-3 bg-[#111614] border-b border-[#28352F] flex items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="font-display text-sm sm:text-base font-semibold text-[#F1F5F3] truncate">
                  SIEB · Planilha de Folga (2ª Tela)
                </div>
                <div className="text-[11px] text-[#8CC4A7] truncate">
                  {syncedDraftEntries
                    ? 'Sincronizada em tempo real com a janela principal'
                    : 'Dados em tempo real do batalhão'}
                </div>
              </div>
              <button
                type="button"
                onClick={() => window.close()}
                className="btl-btn btl-btn-secondary min-h-[34px] px-3 py-1 text-xs shrink-0"
              >
                Fechar janela
              </button>
            </header>
            <main className="flex-1 w-full px-4 sm:px-6 py-5">
              <DynamicMatrixView
                personnel={personnel}
                schedules={schedules}
                entriesBySchedule={mergedEntries}
                missions={missions}
                calendarDays={calendarDays}
                todayIso={todayIso}
                isAdmin
                compactModal
                initialScheduleId={syncedScheduleId ?? standaloneFolgaParams.scheduleId}
                initialYear={standaloneFolgaParams.year}
                initialMonth0={standaloneFolgaParams.month0}
              />
            </main>
          </div>
        </ErrorBoundary>
      </MotionConfig>
    );
  }

  return (
    <MotionConfig reducedMotion="user">
      <ErrorBoundary>
        <div className="min-h-screen flex flex-col bg-transparent text-[#E4EAE6]">
          <Header
            activeView={activeView}
            onNavigate={(v) => handleNavigate(v)}
            isAdminAuthenticated={Boolean(adminToken)}
            onOpenAdmin={handleOpenAdmin}
            onLogoutAdmin={handleLogoutAdmin}
          />

          <main className="flex-1 w-full max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-6 sm:py-8 pb-24 md:pb-12">
            <AnimatePresence mode="wait">
              <motion.div
                key={activeView}
                variants={VIEW_VARIANTS}
                initial="initial"
                animate="animate"
                exit="exit"
                transition={TRANSITION_VIEW}
              >
                {activeView === 'home' && (
                  <HomeOverview
                    schedules={schedules}
                    entriesBySchedule={entriesBySchedule}
                    todayIso={todayIso}
                    loading={loadingSchedules}
                    onOpenSchedule={handleOpenSchedule}
                    onOpenSearch={handleOpenSearch}
                  />
                )}

                {activeView === 'schedules' && (
                  <ScheduleViewer
                    schedules={schedules}
                    selectedScheduleId={selectedScheduleId}
                    onSelectSchedule={setSelectedScheduleId}
                    entries={entriesBySchedule[selectedScheduleId] ?? []}
                    todayIso={todayIso}
                    viewMode={viewMode}
                    onChangeViewMode={setViewMode}
                    focusedDate={focusedDate}
                    onChangeFocusedDate={setFocusedDate}
                    isAdmin={isAdminSessionActive}
                    onOpenGuesImport={() => setShowViewerGuesImport(true)}
                  />
                )}

                {activeView === 'missions' && (
                  <PublicMissionsView missions={missions} personnel={personnel} />
                )}

                {activeView === 'matrix' && (
                  <DynamicMatrixView
                    personnel={personnel}
                    schedules={schedules}
                    entriesBySchedule={entriesBySchedule}
                    missions={missions}
                    calendarDays={calendarDays}
                    todayIso={todayIso}
                  />
                )}

                {activeView === 'search' && (
                  <SoldierSearchView
                    schedules={schedules}
                    entriesBySchedule={entriesBySchedule}
                    personnel={personnel}
                    initialQuery={searchSeedQuery}
                    todayIso={todayIso}
                    onJumpToDuty={(scheduleId, dateIso) =>
                      handleOpenSchedule(
                        scheduleId,
                        window.innerWidth < 640 ? 'daily' : 'table',
                        dateIso
                      )
                    }
                  />
                )}

                {activeView === 'admin' && adminToken && (
                  <AdminDashboard
                    adminToken={adminToken}
                    currentAdmin={currentAdmin}
                    isCloudSynced={isCloudSynced}
                    schedules={schedules}
                    entriesBySchedule={entriesBySchedule}
                    personnel={personnel}
                    personnelLoaded={personnelLoaded}
                    missions={missions}
                    calendarDays={calendarDays}
                    auditLogs={auditLogs}
                    todayIso={todayIso}
                    droppedGuesFile={droppedGuesFile}
                    onConsumeDroppedGuesFile={handleConsumeDroppedGuesFile}
                    onSessionExpired={() => {
                      void terminateAdminSession();
                      setActiveView('home');
                      setShowAdminModal(true);
                    }}
                    onExitAdmin={() => {
                      void terminateAdminSession();
                      setActiveView('home');
                    }}
                  />
                )}
              </motion.div>
            </AnimatePresence>
          </main>

          <footer className="hidden md:block border-t border-[#1F2924] bg-[#0D1210]">
            <div className="max-w-7xl mx-auto px-6 lg:px-8 py-4 flex items-center justify-between text-xs text-[#6E7E76]">
              <span className="text-[#A4B3AB]">
                <strong className="text-[#F1F5F3] font-semibold tracking-wide">SIEB</strong>
                <span aria-hidden="true" className="mx-2 text-[#374840]">·</span>
                Sistema Integrado de Escalas do Batalhão
              </span>
            </div>
          </footer>

          <MobileBottomNav
            activeView={activeView}
            onNavigate={(v) => handleNavigate(v)}
            isAdminAuthenticated={Boolean(adminToken)}
            onOpenAdmin={handleOpenAdmin}
          />

          <AdminAuthModal
            isOpen={showAdminModal}
            onClose={() => setShowAdminModal(false)}
            onAuthenticated={(token, admin) => {
              setAdminToken(token);
              setCurrentAdmin(admin);
              setShowAdminModal(false);
              setActiveView('admin');
            }}
          />

          {adminToken && (
            <GuesImportModal
              isOpen={showViewerGuesImport}
              onClose={() => setShowViewerGuesImport(false)}
              adminToken={adminToken}
              isCloudSynced={isCloudSynced}
              schedules={schedules}
              entriesBySchedule={entriesBySchedule}
              personnel={personnel}
              initialFile={activeView !== 'admin' ? droppedGuesFile : null}
              onConsumeInitialFile={handleConsumeDroppedGuesFile}
              onImported={({ year, month0 }) => {
                const firstOfImportedMonth = `${year}-${String(month0 + 1).padStart(2, '0')}-01`;
                setFocusedDate(firstOfImportedMonth);
              }}
              onActionError={() => {
                // Errors are surfaced inside GuesImportModal
              }}
            />
          )}

          {isGlobalFileDrag && isAdminSessionActive && (
            <div className="fixed inset-0 z-50 pointer-events-none bg-[#050706]/85 p-6 flex items-center justify-center">
              <div className="w-full max-w-md rounded-2xl border-2 border-dashed border-[#C8A45D] bg-[#111614] px-8 py-10 text-center space-y-3 shadow-2xl">
                <div className="w-14 h-14 mx-auto rounded-xl bg-[#272013] border border-[#63512C] flex items-center justify-center">
                  <FileUp className="w-7 h-7 text-[#DFBE78]" />
                </div>
                <div className="font-display text-lg font-semibold text-[#F1F5F3]">
                  Solte o arquivo da Escala GUEs aqui
                </div>
                <p className="text-xs text-[#A4B3AB] leading-relaxed">
                  Aceita PDF (.pdf), Word (.docx) ou texto (.txt). Os dias do 1º BI Mec serão identificados automaticamente.
                </p>
              </div>
            </div>
          )}

          <OfflineIndicator />
          <AutoUpdateBanner />
        </div>
      </ErrorBoundary>
    </MotionConfig>
  );
}
