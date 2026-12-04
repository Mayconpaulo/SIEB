export type DayOfWeek = 'Dom' | 'Seg' | 'Ter' | 'Qua' | 'Qui' | 'Sex' | 'Sáb';

export type ColumnKind = 'primary' | 'secondary' | 'reference';

export interface ScheduleColumn {
  id: string;
  label: string;
  kind: ColumnKind;
  allowedRanks?: string[]; // Optional rank(s) eligible to pull this specific function/column
}

export interface ScheduleModel {
  id: string;
  name: string;
  shortCode: string;
  description: string;
  order: number;
  columns: ScheduleColumn[];
  active: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export interface ScheduleEntry {
  scheduleId: string;
  date: string; // YYYY-MM-DD
  dayOfWeek: DayOfWeek;
  isRedScale: boolean;
  holidayLabel: string;
  assignments: Record<string, string>;
  notes: string;
  updatedAt?: string;
}

export type PersonnelScaleMode = 'both' | 'black_only' | 'red_only' | 'none';

export const SCALE_MODE_LABELS: Record<PersonnelScaleMode, string> = {
  both: 'Preta e Vermelha',
  black_only: 'Somente Preta',
  red_only: 'Somente Vermelha',
  none: 'Não concorre',
};

export type BlockedPeriodScope = 'all' | 'black' | 'red';

export const BLOCKED_SCOPE_LABELS: Record<BlockedPeriodScope, string> = {
  all: 'Preta e Vermelha',
  black: 'Somente Preta',
  red: 'Somente Vermelha',
};

export interface BlockedPeriod {
  id: string;
  startDate: string; // YYYY-MM-DD
  endDate: string; // YYYY-MM-DD
  scope: BlockedPeriodScope;
  reason: string;
  type?: 'vacation' | 'blocked';
}

export interface PersonnelProfile {
  id: string;
  fullName: string;
  warName: string;
  rank: string;
  company: string;
  normalizedKey: string;
  active: boolean;
  seniorityOrder?: number; // 1-based official battalion seniority order (antiguidade)
  scaleMode?: PersonnelScaleMode; // Defaults to 'both' when omitted on legacy records
  blockedPeriods?: BlockedPeriod[]; // Specific date intervals (férias or blocks) where soldier cannot pull duty
  folgaSeedDate?: string; // Implied last duty date (YYYY-MM-DD) imported from spreadsheet baseline folga
  importedDutyDates?: string[]; // Generic duty dates (YYYY-MM-DD) imported from folga spreadsheet without specific service name
  assignedScheduleIds?: string[]; // Explicit schedule IDs this soldier belongs to (overrides default rank grouping)
  createdAt?: string;
  updatedAt?: string;
}

export interface CalendarDayOverride {
  date: string; // YYYY-MM-DD
  isRedScale: boolean;
  holidayLabel: string;
  updatedAt?: string;
}

export type RecordStatus = 'active' | 'cancelled';

export interface MissionRecord {
  id: string;
  title: string;
  location: string;
  startDate: string; // YYYY-MM-DD
  endDate: string; // YYYY-MM-DD
  personnelIds: string[];
  notes: string;
  status: RecordStatus;
  createdAt?: string;
  updatedAt?: string;
}

export type ActivityCode = 'P' | 'V' | 'M' | 'R' | 'F' | 'X' | '—';

export type ActiveEventCode = 'P' | 'V' | 'M';

export interface MatrixDayEvent {
  code: ActiveEventCode;
  source: 'schedule' | 'mission';
  label: string;
  detail: string;
  shortLabel: string;
  restBeforeDuty?: number | null;
  scheduleId?: string;
  missionId?: string;
  isSwap?: boolean;
  scheduledLabel?: string;
  substituteLabel?: string;
  isGenericImported?: boolean;
}

export interface MatrixCellData {
  date: string;
  primaryCode: ActivityCode;
  codes: ActiveEventCode[];
  events: MatrixDayEvent[];
  displayLabel?: string;
  restDayNumber?: number;
  blockedReason?: string;
  isVacation?: boolean;
}

export interface MatrixRowSummary {
  blackCount: number; // P
  redCount: number; // V
  missionDays: number; // M days
  missionCount: number; // distinct missions in period
  restDays: number; // Automatic folga days (1, 2, 3...) counted in period
  currentRestDays: number | null; // Most recent consecutive folga day number in period
  vacationDays: number; // F (Férias / black shaded days)
  blockedDays: number; // X (days where soldier does not compete for that scale)
  engagedDays: number; // unique days with P, V, or M
  unregisteredDays: number; // days with '—' before first duty
}

export interface RestOrderCandidate {
  person: PersonnelProfile;
  eligibleForScale: boolean;
  isOnVacation?: boolean;
  ineligibleReason?: string;
  busyOnTargetDate: boolean;
  busyReason?: string;
  daysSinceLastDuty: number | null; // null = never pulled this scale (most rested!)
  lastDutyDate: string | null;
  lastDutyLabel?: string | null;
  totalDutiesOnScale: number;
  lastAnyDutyDate: string | null;
  lastAnyDutyLabel?: string | null;
}

export interface MatrixPersonnelRow {
  person: PersonnelProfile;
  cellsByDate: Record<string, MatrixCellData>;
  summary: MatrixRowSummary;
  historyInPeriod: {
    date: string;
    dayOfWeek: DayOfWeek;
    events: MatrixDayEvent[];
  }[];
}

export interface ImportRowCandidate {
  fullName: string;
  warName: string;
  rank: string;
  company: string;
  seniorityOrder?: number;
}

export interface ImportPreviewItem {
  candidate: ImportRowCandidate;
  action: 'create' | 'update' | 'unchanged';
  matchedProfile?: PersonnelProfile;
  changesSummary?: string;
}

export type AuditAction =
  | 'create_schedule'
  | 'update_schedule'
  | 'delete_schedule'
  | 'update_entries'
  | 'create_period'
  | 'delete_entry'
  | 'seed_initial'
  | 'create_personnel'
  | 'update_personnel'
  | 'deactivate_personnel'
  | 'import_personnel'
  | 'create_mission'
  | 'update_mission'
  | 'delete_mission'
  | 'create_leave'
  | 'delete_leave'
  | 'update_calendar_day'
  | 'create_admin'
  | 'update_admin'
  | 'delete_admin';

export interface AdminAccount {
  uid: string;
  username: string;
  displayName: string;
  role: 'admin';
  active: boolean;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface AuditLogEntry {
  id: string;
  action: AuditAction;
  scheduleId: string;
  scheduleName: string;
  summary: string;
  details: string;
  actorLabel: string;
  createdAt: string;
}

export const MILITARY_RANKS = [
  'Cel',
  'Ten Cel',
  'Maj',
  'Cap',
  '1º Ten',
  '2º Ten',
  'Asp Of',
  'Subten',
  '1º Sgt',
  '2º Sgt',
  '3º Sgt',
  'Cb',
] as const;

// Validation constants synchronized with firebase-blueprint.json & firestore.rules
export const BLUEPRINT_LIMITS = {
  ID_REGEX: /^[a-zA-Z0-9_-]+$/,
  DATE_REGEX: /^\d{4}-\d{2}-\d{2}$/,
  MAX_ID_LEN: 100,
  MIN_NAME_LEN: 2,
  MAX_NAME_LEN: 120,
  MAX_WAR_NAME_LEN: 80,
  MAX_RANK_LEN: 40,
  MAX_COMPANY_LEN: 60,
  MAX_NORMALIZED_KEY_LEN: 140,
  MAX_SHORT_CODE_LEN: 24,
  MAX_DESC_LEN: 400,
  MAX_COLUMNS: 50,
  MAX_HOLIDAY_LEN: 60,
  MAX_NOTES_LEN: 300,
  MAX_ASSIGNMENT_LEN: 120,
  MAX_LOCATION_LEN: 120,
  MAX_REASON_LEN: 120,
  MAX_MISSION_PERSONNEL: 100,
  MAX_ASSIGNED_SCHEDULES: 20,
  MAX_SUMMARY_LEN: 240,
  MAX_DETAILS_LEN: 1000,
} as const;
