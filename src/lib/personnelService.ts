import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  Timestamp,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import { BATTALION_PERSONNEL, lookupOfficialSeniorityOrder } from '../data/battalionPersonnel';
import {
  BLUEPRINT_LIMITS,
  SCALE_MODE_LABELS,
  type BlockedPeriod,
  type BlockedPeriodScope,
  type CalendarDayOverride,
  type ImportPreviewItem,
  type MissionRecord,
  type PersonnelProfile,
  type PersonnelScaleMode,
  type ScheduleEntry,
  type ScheduleModel,
} from '../types/schedule';
import { db, handleFirestoreError, OperationType } from './firebase';
import {
  buildNormalizedKey,
  comparePersonnelBySeniority,
  extractMilitaryMentionsFromCell,
  findMatchingPersonnel,
  isEnlistedSoldierRank,
  normalizeRankLabel,
} from './matrixEngine';
import { verifyServerAdminToken } from './scheduleService';

function formatTimestamp(val: unknown): string {
  if (val instanceof Timestamp) {
    return val.toDate().toISOString();
  }
  if (typeof val === 'string') {
    return val;
  }
  return new Date().toISOString();
}

function createDocId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function sanitizeAssignedScheduleIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const unique = new Set<string>();
  for (const item of raw) {
    if (typeof item === 'string') {
      const clean = item.trim();
      if (clean && BLUEPRINT_LIMITS.ID_REGEX.test(clean) && clean.length <= BLUEPRINT_LIMITS.MAX_ID_LEN) {
        unique.add(clean);
      }
    }
    if (unique.size >= BLUEPRINT_LIMITS.MAX_ASSIGNED_SCHEDULES) break;
  }
  return Array.from(unique);
}

function sanitizeSeniorityOrder(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return undefined;
  const clamped = Math.min(99999, Math.max(0.001, Math.round(raw * 1000) / 1000));
  return clamped;
}

export function sanitizeBlockedPeriods(raw: unknown): BlockedPeriod[] {
  if (!Array.isArray(raw)) return [];
  const results: BlockedPeriod[] = [];
  for (let i = 0; i < raw.length && results.length < 20; i += 1) {
    const item = raw[i];
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const startDate = typeof obj.startDate === 'string' ? obj.startDate.trim() : '';
    const endDate = typeof obj.endDate === 'string' ? obj.endDate.trim() : '';
    if (
      !BLUEPRINT_LIMITS.DATE_REGEX.test(startDate) ||
      !BLUEPRINT_LIMITS.DATE_REGEX.test(endDate) ||
      endDate < startDate
    ) {
      continue;
    }
    const rawScope = obj.scope;
    const scope: BlockedPeriodScope =
      rawScope === 'black' || rawScope === 'red' ? rawScope : 'all';
    const rawReason = typeof obj.reason === 'string' ? obj.reason.trim() : '';
    const type: 'vacation' | 'blocked' =
      obj.type === 'vacation' || /ferias/i.test(rawReason.normalize('NFD').replace(/[\u0300-\u036f]/g, ''))
        ? 'vacation'
        : 'blocked';
    const reason = (rawReason || (type === 'vacation' ? 'Férias' : 'Indisponível')).slice(
      0,
      BLUEPRINT_LIMITS.MAX_REASON_LEN
    );
    const id =
      typeof obj.id === 'string' && obj.id.trim().length > 0
        ? obj.id.trim().slice(0, 64)
        : `bp_${startDate}_${endDate}_${i}`;
    results.push({
      id,
      startDate,
      endDate,
      scope,
      reason,
      type,
    });
  }
  results.sort((a, b) => a.startDate.localeCompare(b.startDate));
  return results;
}

function sanitizeFolgaSeedDate(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const clean = raw.trim();
  return BLUEPRINT_LIMITS.DATE_REGEX.test(clean) ? clean : undefined;
}

export function sanitizeImportedDutyDates(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const unique = new Set<string>();
  for (const item of raw) {
    if (typeof item === 'string') {
      const clean = item.trim();
      if (BLUEPRINT_LIMITS.DATE_REGEX.test(clean)) {
        unique.add(clean);
      }
    }
  }
  const sorted = Array.from(unique).sort();
  return sorted.length > 120 ? sorted.slice(-120) : sorted;
}

/**
 * Merges Firestore personnel records with the preloaded battalion roster when
 * the battalion roster has not yet been fully persisted to Firestore.
 */
function mergeWithBattalionBase(
  cloudList: PersonnelProfile[],
  isAdminMode: boolean
): PersonnelProfile[] {
  const filteredCloud: PersonnelProfile[] = cloudList
    .filter((p) => !isEnlistedSoldierRank(p.rank))
    .map((p) => ({
      ...p,
      seniorityOrder: lookupOfficialSeniorityOrder(p),
    }));

  const cloudIds = new Set(filteredCloud.map((p) => p.id));
  const syncedEfvCount = filteredCloud.filter((p) => p.id.startsWith('efv_')).length;

  // In public viewer mode (active-only query), once the battalion roster has been synced
  // to Firestore, trust Firestore as the authoritative source so deactivated profiles stay hidden.
  if (!isAdminMode && syncedEfvCount >= Math.floor(BATTALION_PERSONNEL.length * 0.8)) {
    filteredCloud.sort(comparePersonnelBySeniority);
    return filteredCloud;
  }

  const merged = [...filteredCloud];
  for (const basePerson of BATTALION_PERSONNEL) {
    if (cloudIds.has(basePerson.id)) continue;
    const matched = findMatchingPersonnel(
      { fullName: basePerson.fullName, warName: basePerson.warName, rank: basePerson.rank },
      filteredCloud
    );
    if (!matched) {
      merged.push(basePerson);
    }
  }

  merged.sort(comparePersonnelBySeniority);
  return merged;
}

export function countPendingBattalionSync(personnel: PersonnelProfile[]): number {
  const cloudOnly = personnel.filter((p) => Boolean(p.createdAt));
  const cloudById = new Map(cloudOnly.map((p) => [p.id, p]));
  let missing = 0;
  for (const basePerson of BATTALION_PERSONNEL) {
    const byId = cloudById.get(basePerson.id);
    if (byId) {
      if (byId.warName !== basePerson.warName || byId.fullName !== basePerson.fullName) {
        missing += 1;
      }
      continue;
    }
    const matched = findMatchingPersonnel(
      { fullName: basePerson.fullName, warName: basePerson.warName, rank: basePerson.rank },
      cloudOnly
    );
    if (!matched) {
      missing += 1;
    } else if (
      (basePerson.fullName.length > matched.fullName.length &&
        basePerson.fullName !== matched.fullName) ||
      basePerson.warName !== matched.warName
    ) {
      missing += 1;
    }
  }
  return missing;
}

/**
 * Idempotently persists the complete battalion roster into Firestore `personnel` collection:
 * - Creates any missing battalion soldiers using deterministic IDs (`efv_...`) in safe batches of 350.
 * - Enriches/updates previously synced profiles (fullName/rank/warName) in place without duplicating or losing history.
 */
export async function syncBattalionPersonnelToFirestore(
  adminToken: string,
  currentPersonnel: PersonnelProfile[]
): Promise<{ created: number; updated: number; deactivatedSoldiers: number }> {
  await verifyServerAdminToken(adminToken);

  const cloudOnly = currentPersonnel.filter((p) => Boolean(p.createdAt));
  const cloudById = new Map(cloudOnly.map((p) => [p.id, p]));

  type SyncOp =
    | { kind: 'create'; person: PersonnelProfile }
    | { kind: 'update'; existing: PersonnelProfile; base: PersonnelProfile }
    | { kind: 'deactivate'; id: string };

  const ops: SyncOp[] = [];
  const usedCloudIds = new Set<string>();

  for (const base of BATTALION_PERSONNEL) {
    const existingById = cloudById.get(base.id);
    if (existingById) {
      usedCloudIds.add(base.id);
      if (
        existingById.warName !== base.warName ||
        existingById.fullName !== base.fullName ||
        existingById.normalizedKey !== base.normalizedKey
      ) {
        ops.push({ kind: 'update', existing: existingById, base });
      }
      continue;
    }

    const availableCloud = cloudOnly.filter((p) => !usedCloudIds.has(p.id));
    const matched = findMatchingPersonnel(
      { fullName: base.fullName, warName: base.warName, rank: base.rank },
      availableCloud
    );

    if (matched) {
      usedCloudIds.add(matched.id);
      const needsEnrich =
        (base.fullName.length > matched.fullName.length && base.fullName !== matched.fullName) ||
        base.warName !== matched.warName ||
        (!matched.rank && Boolean(base.rank));
      if (needsEnrich) {
        ops.push({ kind: 'update', existing: matched, base });
      }
      continue;
    }

    ops.push({ kind: 'create', person: base });
  }

  // Soft-deactivate any legacy Sd / Sd EP / Sd EV records still marked active in Firestore
  try {
    const activeSnap = await getDocs(query(collection(db, 'personnel'), where('active', '==', true)));
    for (const snap of activeSnap.docs) {
      const rank = String(snap.data().rank ?? '');
      if (isEnlistedSoldierRank(rank)) {
        ops.push({ kind: 'deactivate', id: snap.id });
      }
    }
  } catch {
    // Non-fatal if query fails; UI already filters enlisted ranks
  }

  if (ops.length === 0) {
    return { created: 0, updated: 0, deactivatedSoldiers: 0 };
  }

  let created = 0;
  let updated = 0;
  let deactivatedSoldiers = 0;

  try {
    for (let i = 0; i < ops.length; i += 350) {
      const chunk = ops.slice(i, i + 350);
      const batch = writeBatch(db);

      for (const op of chunk) {
        if (op.kind === 'create') {
          const p = op.person;
          batch.set(doc(db, 'personnel', p.id), {
            id: p.id,
            fullName: p.fullName.slice(0, BLUEPRINT_LIMITS.MAX_NAME_LEN),
            warName: p.warName.slice(0, BLUEPRINT_LIMITS.MAX_WAR_NAME_LEN),
            rank: p.rank.slice(0, BLUEPRINT_LIMITS.MAX_RANK_LEN),
            company: p.company.slice(0, BLUEPRINT_LIMITS.MAX_COMPANY_LEN),
            normalizedKey: p.normalizedKey.slice(0, BLUEPRINT_LIMITS.MAX_NORMALIZED_KEY_LEN),
            active: true,
            scaleMode: p.scaleMode ?? 'both',
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
          created += 1;
        } else if (op.kind === 'update') {
          const { existing, base } = op;
          const nextFullName = (base.fullName || existing.fullName).slice(
            0,
            BLUEPRINT_LIMITS.MAX_NAME_LEN
          );
          const nextWarName = (base.warName || existing.warName).slice(
            0,
            BLUEPRINT_LIMITS.MAX_WAR_NAME_LEN
          );
          const nextRank = (existing.rank || base.rank).slice(0, BLUEPRINT_LIMITS.MAX_RANK_LEN);
          const nextKey = buildNormalizedKey(nextWarName, nextFullName).slice(
            0,
            BLUEPRINT_LIMITS.MAX_NORMALIZED_KEY_LEN
          );
          batch.update(doc(db, 'personnel', existing.id), {
            fullName: nextFullName,
            warName: nextWarName,
            rank: nextRank,
            company: existing.company,
            normalizedKey: nextKey,
            updatedAt: serverTimestamp(),
          });
          updated += 1;
        } else if (op.kind === 'deactivate') {
          batch.update(doc(db, 'personnel', op.id), {
            active: false,
            updatedAt: serverTimestamp(),
          });
          deactivatedSoldiers += 1;
        }
      }

      if (i + 350 >= ops.length) {
        batch.set(doc(db, 'audit_logs', createDocId('log')), {
          action: 'import_personnel',
          scheduleId: 'efetivo',
          scheduleName: 'Efetivo',
          summary: `Relação oficial do batalhão sincronizada: ${created} cadastrado(s), ${updated} atualizado(s)${
            deactivatedSoldiers > 0 ? `, ${deactivatedSoldiers} Sd/EV removido(s)` : ''
          }`.slice(0, BLUEPRINT_LIMITS.MAX_SUMMARY_LEN),
          details: 'Efetivo de Cabos e acima sincronizado na ordem oficial de antiguidade.',
          actorLabel: 'Administrador',
          createdAt: serverTimestamp(),
        });
      }

      await batch.commit();
    }

    return { created, updated, deactivatedSoldiers };
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, 'personnel');
  }
}

// --- Real-Time Subscriptions ---

export function subscribeToPersonnel(
  isAdminMode: boolean,
  onData: (list: PersonnelProfile[]) => void,
  onError?: (err: Error) => void
): () => void {
  const q = isAdminMode
    ? query(collection(db, 'personnel'))
    : query(collection(db, 'personnel'), where('active', '==', true));

  return onSnapshot(
    q,
    (snapshot) => {
      const list: PersonnelProfile[] = snapshot.docs.map((snap) => {
        const d = snap.data();
        const seniorityOrder = sanitizeSeniorityOrder(d.seniorityOrder);
        if (!isAdminMode) {
          return {
            id: snap.id,
            fullName: String(d.fullName ?? ''),
            warName: String(d.warName ?? ''),
            rank: String(d.rank ?? ''),
            company: String(d.company ?? ''),
            normalizedKey: String(d.normalizedKey ?? ''),
            active: Boolean(d.active),
            ...(seniorityOrder !== undefined ? { seniorityOrder } : {}),
            createdAt: formatTimestamp(d.createdAt),
            updatedAt: formatTimestamp(d.updatedAt),
          };
        }
        const rawMode = d.scaleMode;
        const scaleMode: PersonnelScaleMode =
          rawMode === 'black_only' || rawMode === 'red_only' || rawMode === 'none'
            ? rawMode
            : 'both';
        const assignedScheduleIds = sanitizeAssignedScheduleIds(d.assignedScheduleIds);
        const blockedPeriods = sanitizeBlockedPeriods(d.blockedPeriods);
        const folgaSeedDate = sanitizeFolgaSeedDate(d.folgaSeedDate);
        const importedDutyDates = sanitizeImportedDutyDates(d.importedDutyDates);
        return {
          id: snap.id,
          fullName: String(d.fullName ?? ''),
          warName: String(d.warName ?? ''),
          rank: String(d.rank ?? ''),
          company: String(d.company ?? ''),
          normalizedKey: String(d.normalizedKey ?? ''),
          active: Boolean(d.active),
          ...(seniorityOrder !== undefined ? { seniorityOrder } : {}),
          scaleMode,
          ...(blockedPeriods.length > 0 ? { blockedPeriods } : {}),
          ...(folgaSeedDate ? { folgaSeedDate } : {}),
          ...(importedDutyDates.length > 0 ? { importedDutyDates } : {}),
          ...(assignedScheduleIds.length > 0 ? { assignedScheduleIds } : {}),
          createdAt: formatTimestamp(d.createdAt),
          updatedAt: formatTimestamp(d.updatedAt),
        };
      });
      onData(mergeWithBattalionBase(list, isAdminMode));
    },
    (error) => {
      try {
        handleFirestoreError(error, OperationType.LIST, 'personnel');
      } catch (wrapped) {
        if (onError) onError(wrapped as Error);
      }
    }
  );
}

export function subscribeToMissions(
  isAdminMode: boolean,
  onData: (list: MissionRecord[]) => void,
  onError?: (err: Error) => void
): () => void {
  const q = isAdminMode
    ? query(collection(db, 'missions'))
    : query(collection(db, 'missions'), where('status', '==', 'active'));

  return onSnapshot(
    q,
    (snapshot) => {
      const list: MissionRecord[] = snapshot.docs.map((snap) => {
        const d = snap.data();
        return {
          id: snap.id,
          title: String(d.title ?? ''),
          location: String(d.location ?? ''),
          startDate: String(d.startDate ?? ''),
          endDate: String(d.endDate ?? ''),
          personnelIds: Array.isArray(d.personnelIds) ? d.personnelIds.map(String) : [],
          notes: String(d.notes ?? ''),
          status: d.status === 'cancelled' ? 'cancelled' : 'active',
          createdAt: formatTimestamp(d.createdAt),
          updatedAt: formatTimestamp(d.updatedAt),
        };
      });
      list.sort((a, b) => b.startDate.localeCompare(a.startDate) || a.title.localeCompare(b.title, 'pt-BR'));
      onData(list);
    },
    (error) => {
      try {
        handleFirestoreError(error, OperationType.LIST, 'missions');
      } catch (wrapped) {
        if (onError) onError(wrapped as Error);
      }
    }
  );
}

export function subscribeToCalendarDays(
  onData: (daysByDate: Record<string, CalendarDayOverride>) => void,
  onError?: (err: Error) => void
): () => void {
  const q = query(collection(db, 'calendar_days'), where('active', '==', true));
  return onSnapshot(
    q,
    (snapshot) => {
      const map: Record<string, CalendarDayOverride> = {};
      for (const snap of snapshot.docs) {
        const d = snap.data();
        const date = String(d.date ?? snap.id);
        if (BLUEPRINT_LIMITS.DATE_REGEX.test(date)) {
          map[date] = {
            date,
            isRedScale: Boolean(d.isRedScale),
            holidayLabel: String(d.holidayLabel ?? ''),
            updatedAt: formatTimestamp(d.updatedAt),
          };
        }
      }
      onData(map);
    },
    (error) => {
      try {
        handleFirestoreError(error, OperationType.LIST, 'calendar_days');
      } catch (wrapped) {
        if (onError) onError(wrapped as Error);
      }
    }
  );
}

/**
 * Saves a global Red/Black scale override for a specific date from the Dynamic Matrix
 * AND synchronously updates all existing schedule entries on that date.
 */
export async function saveCalendarDayOverride(
  adminToken: string,
  date: string,
  isRedScale: boolean,
  holidayLabel: string,
  schedules: ScheduleModel[],
  entriesBySchedule: Record<string, ScheduleEntry[]>
): Promise<number> {
  await verifyServerAdminToken(adminToken);

  if (!BLUEPRINT_LIMITS.DATE_REGEX.test(date)) {
    throw new Error('Data inválida.');
  }
  const cleanHoliday = holidayLabel.trim().slice(0, BLUEPRINT_LIMITS.MAX_HOLIDAY_LEN);

  try {
    const batch = writeBatch(db);
    batch.set(doc(db, 'calendar_days', date), {
      date,
      isRedScale,
      holidayLabel: cleanHoliday,
      active: true,
      updatedAt: serverTimestamp(),
    });

    let updatedSchedulesCount = 0;
    for (const schedule of schedules) {
      const entries = entriesBySchedule[schedule.id] ?? [];
      const existingEntry = entries.find((e) => e.date === date);
      if (existingEntry) {
        batch.update(doc(db, 'schedules', schedule.id, 'entries', date), {
          isRedScale,
          holidayLabel: cleanHoliday,
          updatedAt: serverTimestamp(),
        });
        updatedSchedulesCount += 1;
      }
    }

    batch.set(doc(db, 'audit_logs', createDocId('log')), {
      action: 'update_calendar_day',
      scheduleId: 'planilha',
      scheduleName: 'Planilha Dinâmica',
      summary: `${date}: definido como ${isRedScale ? 'Escala Vermelha (V)' : 'Escala Preta (P)'}`.slice(
        0,
        BLUEPRINT_LIMITS.MAX_SUMMARY_LEN
      ),
      details: `${cleanHoliday ? `Rótulo: ${cleanHoliday} · ` : ''}${updatedSchedulesCount} escala(s) sincronizada(s).`.slice(
        0,
        BLUEPRINT_LIMITS.MAX_DETAILS_LEN
      ),
      actorLabel: 'Administrador',
      createdAt: serverTimestamp(),
    });

    await batch.commit();
    return updatedSchedulesCount;
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `calendar_days/${date}`);
  }
}

// --- Personnel CRUD & Auto-Registration ---

export async function createPersonnelProfile(
  adminToken: string,
  input: {
    fullName: string;
    warName: string;
    rank: string;
    company: string;
    seniorityOrder?: number;
    scaleMode?: PersonnelScaleMode;
    blockedPeriods?: BlockedPeriod[];
    assignedScheduleIds?: string[];
  },
  existingPersonnel: PersonnelProfile[]
): Promise<{ profile: PersonnelProfile; created: boolean }> {
  await verifyServerAdminToken(adminToken);

  const fullName = input.fullName.trim().slice(0, BLUEPRINT_LIMITS.MAX_NAME_LEN);
  const warName = (input.warName.trim() || fullName).toUpperCase().slice(0, BLUEPRINT_LIMITS.MAX_WAR_NAME_LEN);
  const rank = normalizeRankLabel(input.rank).slice(0, BLUEPRINT_LIMITS.MAX_RANK_LEN);
  const company = input.company.trim().slice(0, BLUEPRINT_LIMITS.MAX_COMPANY_LEN);
  const seniorityOrder = sanitizeSeniorityOrder(input.seniorityOrder);
  const scaleMode: PersonnelScaleMode = input.scaleMode ?? 'both';
  const blockedPeriods = sanitizeBlockedPeriods(input.blockedPeriods);
  const assignedScheduleIds = sanitizeAssignedScheduleIds(input.assignedScheduleIds);

  if (fullName.length < 2 || warName.length < 2) {
    throw new Error('Informe um nome válido (mínimo 2 caracteres).');
  }

  // Deduplication guard: never create duplicates
  const existing = findMatchingPersonnel({ fullName, warName, rank }, existingPersonnel);
  if (existing) {
    return { profile: existing, created: false };
  }

  const normalizedKey = buildNormalizedKey(warName, fullName).slice(
    0,
    BLUEPRINT_LIMITS.MAX_NORMALIZED_KEY_LEN
  );
  const id = createDocId('mil');

  try {
    const batch = writeBatch(db);
    batch.set(doc(db, 'personnel', id), {
      id,
      fullName,
      warName,
      rank,
      company,
      normalizedKey,
      active: true,
      ...(seniorityOrder !== undefined ? { seniorityOrder } : {}),
      scaleMode,
      ...(blockedPeriods.length > 0 ? { blockedPeriods } : {}),
      ...(assignedScheduleIds.length > 0 ? { assignedScheduleIds } : {}),
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });

    batch.set(doc(db, 'audit_logs', createDocId('log')), {
      action: 'create_personnel',
      scheduleId: id,
      scheduleName: 'Efetivo',
      summary: `Militar cadastrado: ${rank ? `${rank} ` : ''}${warName}`.slice(
        0,
        BLUEPRINT_LIMITS.MAX_SUMMARY_LEN
      ),
      details: `Nome completo: ${fullName}${company ? ` · Companhia: ${company}` : ''}${
        seniorityOrder !== undefined ? ` · Antiguidade: #${seniorityOrder}` : ''
      } · Escala: ${SCALE_MODE_LABELS[scaleMode]}`.slice(
        0,
        BLUEPRINT_LIMITS.MAX_DETAILS_LEN
      ),
      actorLabel: 'Administrador',
      createdAt: serverTimestamp(),
    });

    await batch.commit();

    return {
      created: true,
      profile: {
        id,
        fullName,
        warName,
        rank,
        company,
        normalizedKey,
        active: true,
        ...(seniorityOrder !== undefined ? { seniorityOrder } : {}),
        scaleMode,
        ...(blockedPeriods.length > 0 ? { blockedPeriods } : {}),
        ...(assignedScheduleIds.length > 0 ? { assignedScheduleIds } : {}),
      },
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, `personnel/${id}`);
  }
}

/**
 * Automatically creates missing personnel profiles whenever new soldier names
 * are typed into schedule cells (never duplicates existing profiles).
 */
export async function autoRegisterPersonnelFromScheduleCells(
  adminToken: string,
  cellValues: string[],
  existingPersonnel: PersonnelProfile[]
): Promise<PersonnelProfile[]> {
  await verifyServerAdminToken(adminToken);

  const runningPool = [...existingPersonnel];
  const toCreate: PersonnelProfile[] = [];

  for (const raw of cellValues) {
    const { allMentions } = extractMilitaryMentionsFromCell(raw);
    for (const mention of allMentions) {
      if (isEnlistedSoldierRank(mention.rank)) continue;
      const existing = findMatchingPersonnel(mention, runningPool);
      if (existing) continue;

      const id = createDocId('mil');
      const profile: PersonnelProfile = {
        id,
        fullName: mention.fullName.slice(0, BLUEPRINT_LIMITS.MAX_NAME_LEN),
        warName: mention.warName.slice(0, BLUEPRINT_LIMITS.MAX_WAR_NAME_LEN),
        rank: mention.rank.slice(0, BLUEPRINT_LIMITS.MAX_RANK_LEN),
        company: '',
        normalizedKey: mention.normalizedKey.slice(0, BLUEPRINT_LIMITS.MAX_NORMALIZED_KEY_LEN),
        active: true,
      };
      runningPool.push(profile);
      toCreate.push(profile);
    }
  }

  if (toCreate.length === 0) {
    return [];
  }

  try {
    // Commit in safe chunks (max 400 writes per batch)
    for (let i = 0; i < toCreate.length; i += 400) {
      const chunk = toCreate.slice(i, i + 400);
      const batch = writeBatch(db);
      for (const p of chunk) {
        batch.set(doc(db, 'personnel', p.id), {
          id: p.id,
          fullName: p.fullName,
          warName: p.warName,
          rank: p.rank,
          company: p.company,
          normalizedKey: p.normalizedKey,
          active: true,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }
      if (i === 0) {
        batch.set(doc(db, 'audit_logs', createDocId('log')), {
          action: 'create_personnel',
          scheduleId: 'efetivo',
          scheduleName: 'Efetivo',
          summary: `${toCreate.length} militar(es) cadastrado(s) automaticamente pela escala`,
          details: toCreate
            .slice(0, 10)
            .map((p) => (p.rank ? `${p.rank} ${p.warName}` : p.warName))
            .join(', ')
            .slice(0, BLUEPRINT_LIMITS.MAX_DETAILS_LEN),
          actorLabel: 'Administrador',
          createdAt: serverTimestamp(),
        });
      }
      await batch.commit();
    }
    return toCreate;
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, 'personnel');
  }
}

export async function updatePersonnelProfile(
  adminToken: string,
  person: PersonnelProfile,
  patch: {
    fullName: string;
    warName: string;
    rank: string;
    company: string;
    seniorityOrder?: number;
    scaleMode?: PersonnelScaleMode;
    blockedPeriods?: BlockedPeriod[];
    assignedScheduleIds?: string[];
  }
): Promise<void> {
  await verifyServerAdminToken(adminToken);

  const fullName = patch.fullName.trim().slice(0, BLUEPRINT_LIMITS.MAX_NAME_LEN);
  const warName = (patch.warName.trim() || fullName).toUpperCase().slice(0, BLUEPRINT_LIMITS.MAX_WAR_NAME_LEN);
  const rank = normalizeRankLabel(patch.rank).slice(0, BLUEPRINT_LIMITS.MAX_RANK_LEN);
  const company = patch.company.trim().slice(0, BLUEPRINT_LIMITS.MAX_COMPANY_LEN);
  const seniorityOrder =
    patch.seniorityOrder !== undefined
      ? sanitizeSeniorityOrder(patch.seniorityOrder)
      : sanitizeSeniorityOrder(person.seniorityOrder);
  const scaleMode: PersonnelScaleMode = patch.scaleMode ?? person.scaleMode ?? 'both';
  const hasBlockedPatch = patch.blockedPeriods !== undefined;
  const blockedPeriods = hasBlockedPatch
    ? sanitizeBlockedPeriods(patch.blockedPeriods)
    : sanitizeBlockedPeriods(person.blockedPeriods);
  const hasSchedulePatch = patch.assignedScheduleIds !== undefined;
  const assignedScheduleIds = hasSchedulePatch
    ? sanitizeAssignedScheduleIds(patch.assignedScheduleIds)
    : sanitizeAssignedScheduleIds(person.assignedScheduleIds);
  const normalizedKey = buildNormalizedKey(warName, fullName).slice(
    0,
    BLUEPRINT_LIMITS.MAX_NORMALIZED_KEY_LEN
  );

  if (fullName.length < 2 || warName.length < 2) {
    throw new Error('Informe nome completo e nome de guerra válidos.');
  }

  try {
    const personRef = doc(db, 'personnel', person.id);
    const snap = await getDoc(personRef);
    const batch = writeBatch(db);
    if (snap.exists()) {
      batch.update(personRef, {
        fullName,
        warName,
        rank,
        company,
        normalizedKey,
        ...(seniorityOrder !== undefined ? { seniorityOrder } : {}),
        scaleMode,
        ...(hasBlockedPatch ? { blockedPeriods } : {}),
        ...(hasSchedulePatch ? { assignedScheduleIds } : {}),
        updatedAt: serverTimestamp(),
      });
    } else {
      batch.set(personRef, {
        id: person.id,
        fullName,
        warName,
        rank,
        company,
        normalizedKey,
        active: person.active,
        ...(seniorityOrder !== undefined ? { seniorityOrder } : {}),
        scaleMode,
        ...(blockedPeriods.length > 0 ? { blockedPeriods } : {}),
        ...(person.folgaSeedDate ? { folgaSeedDate: sanitizeFolgaSeedDate(person.folgaSeedDate) } : {}),
        ...(person.importedDutyDates?.length
          ? { importedDutyDates: sanitizeImportedDutyDates(person.importedDutyDates) }
          : {}),
        ...(assignedScheduleIds.length > 0 ? { assignedScheduleIds } : {}),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
    const scheduleDetail =
      assignedScheduleIds.length > 0
        ? ` · Escala(s) vinculada(s): ${assignedScheduleIds.join(', ')}`
        : ' · Escala: Automática pela graduação';
    batch.set(doc(db, 'audit_logs', createDocId('log')), {
      action: 'update_personnel',
      scheduleId: person.id,
      scheduleName: 'Efetivo',
      summary: `Cadastro atualizado: ${rank ? `${rank} ` : ''}${warName}`.slice(
        0,
        BLUEPRINT_LIMITS.MAX_SUMMARY_LEN
      ),
      details: `Anterior: ${person.rank ? `${person.rank} ` : ''}${person.warName} (${person.company || 'Sem Cia'}) → Novo: ${rank ? `${rank} ` : ''}${warName} (${company || 'Sem Cia'})${
        seniorityOrder !== undefined ? ` · Ant.: #${seniorityOrder}` : ''
      } · Escala: ${SCALE_MODE_LABELS[scaleMode]}${scheduleDetail}`.slice(
        0,
        BLUEPRINT_LIMITS.MAX_DETAILS_LEN
      ),
      actorLabel: 'Administrador',
      createdAt: serverTimestamp(),
    });
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `personnel/${person.id}`);
  }
}

export async function updatePersonnelScaleMode(
  adminToken: string,
  person: PersonnelProfile,
  scaleMode: PersonnelScaleMode
): Promise<void> {
  await verifyServerAdminToken(adminToken);

  try {
    const personRef = doc(db, 'personnel', person.id);
    const snap = await getDoc(personRef);
    const batch = writeBatch(db);
    if (snap.exists()) {
      batch.update(personRef, {
        scaleMode,
        updatedAt: serverTimestamp(),
      });
    } else {
      batch.set(personRef, {
        id: person.id,
        fullName: person.fullName.slice(0, BLUEPRINT_LIMITS.MAX_NAME_LEN),
        warName: person.warName.slice(0, BLUEPRINT_LIMITS.MAX_WAR_NAME_LEN),
        rank: person.rank.slice(0, BLUEPRINT_LIMITS.MAX_RANK_LEN),
        company: person.company.slice(0, BLUEPRINT_LIMITS.MAX_COMPANY_LEN),
        normalizedKey: person.normalizedKey.slice(0, BLUEPRINT_LIMITS.MAX_NORMALIZED_KEY_LEN),
        active: person.active,
        scaleMode,
        ...(person.blockedPeriods?.length ? { blockedPeriods: sanitizeBlockedPeriods(person.blockedPeriods) } : {}),
        ...(person.folgaSeedDate ? { folgaSeedDate: sanitizeFolgaSeedDate(person.folgaSeedDate) } : {}),
        ...(person.importedDutyDates?.length
          ? { importedDutyDates: sanitizeImportedDutyDates(person.importedDutyDates) }
          : {}),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
    batch.set(doc(db, 'audit_logs', createDocId('log')), {
      action: 'update_personnel',
      scheduleId: person.id,
      scheduleName: 'Efetivo',
      summary: `Restrição de escala atualizada: ${person.rank ? `${person.rank} ` : ''}${person.warName}`.slice(
        0,
        BLUEPRINT_LIMITS.MAX_SUMMARY_LEN
      ),
      details: `Regra de serviço alterada para: ${SCALE_MODE_LABELS[scaleMode]}`.slice(
        0,
        BLUEPRINT_LIMITS.MAX_DETAILS_LEN
      ),
      actorLabel: 'Administrador',
      createdAt: serverTimestamp(),
    });
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `personnel/${person.id}`);
  }
}

export async function updatePersonnelBlockedPeriods(
  adminToken: string,
  person: PersonnelProfile,
  blockedPeriods: BlockedPeriod[]
): Promise<void> {
  await verifyServerAdminToken(adminToken);

  const clean = sanitizeBlockedPeriods(blockedPeriods);

  try {
    const personRef = doc(db, 'personnel', person.id);
    const snap = await getDoc(personRef);
    const batch = writeBatch(db);
    if (snap.exists()) {
      batch.update(personRef, {
        blockedPeriods: clean,
        updatedAt: serverTimestamp(),
      });
    } else {
      batch.set(personRef, {
        id: person.id,
        fullName: person.fullName.slice(0, BLUEPRINT_LIMITS.MAX_NAME_LEN),
        warName: person.warName.slice(0, BLUEPRINT_LIMITS.MAX_WAR_NAME_LEN),
        rank: person.rank.slice(0, BLUEPRINT_LIMITS.MAX_RANK_LEN),
        company: person.company.slice(0, BLUEPRINT_LIMITS.MAX_COMPANY_LEN),
        normalizedKey: person.normalizedKey.slice(0, BLUEPRINT_LIMITS.MAX_NORMALIZED_KEY_LEN),
        active: person.active,
        scaleMode: person.scaleMode ?? 'both',
        blockedPeriods: clean,
        ...(person.folgaSeedDate ? { folgaSeedDate: sanitizeFolgaSeedDate(person.folgaSeedDate) } : {}),
        ...(person.importedDutyDates?.length
          ? { importedDutyDates: sanitizeImportedDutyDates(person.importedDutyDates) }
          : {}),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
    const summaryText =
      clean.length > 0
        ? clean.map((p) => `${p.reason}: ${p.startDate} a ${p.endDate}`).join(' | ')
        : 'Sem férias/afastamentos cadastrados';
    batch.set(doc(db, 'audit_logs', createDocId('log')), {
      action: 'update_personnel',
      scheduleId: person.id,
      scheduleName: 'Efetivo',
      summary: `Férias/Afastamento atualizado: ${person.rank ? `${person.rank} ` : ''}${person.warName}`.slice(
        0,
        BLUEPRINT_LIMITS.MAX_SUMMARY_LEN
      ),
      details: summaryText.slice(0, BLUEPRINT_LIMITS.MAX_DETAILS_LEN),
      actorLabel: 'Administrador',
      createdAt: serverTimestamp(),
    });
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `personnel/${person.id}`);
  }
}

export interface SpreadsheetPersonnelDiffUpdate {
  person: PersonnelProfile;
  blockedPeriods?: BlockedPeriod[];
  folgaSeedDate?: string;
  importedDutyDates?: string[];
}

export interface PulledSpreadsheetDiffSummary {
  updates: SpreadsheetPersonnelDiffUpdate[];
  soldiersChanged: number;
  dutiesAdded: number;
  dutiesRemoved: number;
  vacationsUpdated: number;
  folgasUpdated: number;
}

function areStringArraysEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function areBlockedPeriodListsEqual(a: BlockedPeriod[], b: BlockedPeriod[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (
      a[i].startDate !== b[i].startDate ||
      a[i].endDate !== b[i].endDate ||
      a[i].scope !== b[i].scope ||
      (a[i].type ?? 'blocked') !== (b[i].type ?? 'blocked') ||
      a[i].reason !== b[i].reason
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Computes the minimal set of Firestore personnel updates needed to mirror edits made
 * directly in the linked Google Drive / Sheets workbook (generic SV dates, black-cell Férias,
 * and baseline folga seed dates) while preserving explicit SIEB schedule duties and non-vacation blocks.
 */
export function computePulledSpreadsheetPersonnelDiffs(
  personnel: PersonnelProfile[],
  analysis: {
    duties: { date: string; person: PersonnelProfile }[];
    vacations: { person: PersonnelProfile; periods: BlockedPeriod[] }[];
    folgaBaselines: { person: PersonnelProfile; computedFolgaSeedDate: string }[];
    scannedDatesByPersonId?: Record<string, string[]>;
  },
  entriesBySchedule: Record<string, ScheduleEntry[]>
): PulledSpreadsheetDiffSummary {
  const scannedMap = analysis.scannedDatesByPersonId ?? {};
  const personById = new Map(personnel.map((p) => [p.id, p]));

  // Map dates where each soldier already has an explicit named duty in SIEB schedules
  const explicitScheduleDatesByPerson = new Map<string, Set<string>>();
  for (const entries of Object.values(entriesBySchedule)) {
    for (const entry of entries) {
      for (const rawVal of Object.values(entry.assignments)) {
        const strVal = String(rawVal ?? '').trim();
        if (!strVal) continue;
        const mention = extractMilitaryMentionsFromCell(strVal);
        if (!mention.effective) continue;
        const matched = findMatchingPersonnel(mention.effective, personnel);
        if (!matched) continue;
        let set = explicitScheduleDatesByPerson.get(matched.id);
        if (!set) {
          set = new Set<string>();
          explicitScheduleDatesByPerson.set(matched.id, set);
        }
        set.add(entry.date);
      }
    }
  }

  const pulledDutiesByPerson = new Map<string, Set<string>>();
  for (const d of analysis.duties) {
    let set = pulledDutiesByPerson.get(d.person.id);
    if (!set) {
      set = new Set<string>();
      pulledDutiesByPerson.set(d.person.id, set);
    }
    set.add(d.date);
  }

  const pulledVacationsByPerson = new Map<string, BlockedPeriod[]>();
  for (const v of analysis.vacations) {
    pulledVacationsByPerson.set(v.person.id, v.periods);
  }

  const pulledFolgaSeedByPerson = new Map<string, string>();
  for (const fb of analysis.folgaBaselines) {
    pulledFolgaSeedByPerson.set(fb.person.id, fb.computedFolgaSeedDate);
  }

  const updates: SpreadsheetPersonnelDiffUpdate[] = [];
  let dutiesAdded = 0;
  let dutiesRemoved = 0;
  let vacationsUpdated = 0;
  let folgasUpdated = 0;

  for (const [personId, scannedDates] of Object.entries(scannedMap)) {
    const person = personById.get(personId);
    if (!person || scannedDates.length === 0) continue;

    const scannedSet = new Set(scannedDates);
    const minScanned = scannedDates[0];
    const maxScanned = scannedDates[scannedDates.length - 1];
    const explicitDates = explicitScheduleDatesByPerson.get(personId);

    // 1. Diff importedDutyDates (additions & removals inside scanned dates, preserving outside dates)
    const prevDuties = sanitizeImportedDutyDates(person.importedDutyDates);
    const prevDutySet = new Set(prevDuties);
    const keptOutsideDuties = prevDuties.filter((dt) => !scannedSet.has(dt));
    const pulledForPerson = Array.from(pulledDutiesByPerson.get(personId) ?? []).filter(
      (dt) => !explicitDates?.has(dt)
    );
    const nextDuties = sanitizeImportedDutyDates([...keptOutsideDuties, ...pulledForPerson]);
    const dutiesChanged = !areStringArraysEqual(prevDuties, nextDuties);

    if (dutiesChanged) {
      const nextDutySet = new Set(nextDuties);
      for (const dt of nextDuties) {
        if (!prevDutySet.has(dt)) dutiesAdded += 1;
      }
      for (const dt of prevDuties) {
        if (!nextDutySet.has(dt)) dutiesRemoved += 1;
      }
    }

    // 2. Diff vacation blockedPeriods overlapping [minScanned, maxScanned] (preserve non-vacation & outside vacations)
    const prevBlocks = sanitizeBlockedPeriods(person.blockedPeriods);
    const keptBlocks = prevBlocks.filter((bp) => {
      const isVac =
        bp.type === 'vacation' ||
        /ferias/i.test(bp.reason.normalize('NFD').replace(/[\u0300-\u036f]/g, ''));
      if (!isVac) return true;
      // Preserve vacations completely outside the scanned range of the spreadsheet
      return bp.endDate < minScanned || bp.startDate > maxScanned;
    });
    const pulledVacs = pulledVacationsByPerson.get(personId) ?? [];
    const nextBlocks = sanitizeBlockedPeriods([...keptBlocks, ...pulledVacs]);
    const blocksChanged = !areBlockedPeriodListsEqual(prevBlocks, nextBlocks);
    if (blocksChanged) {
      vacationsUpdated += 1;
    }

    // 3. Diff baseline folgaSeedDate
    const prevSeed = sanitizeFolgaSeedDate(person.folgaSeedDate);
    const pulledSeed = sanitizeFolgaSeedDate(pulledFolgaSeedByPerson.get(personId));
    const seedChanged = Boolean(pulledSeed && pulledSeed !== prevSeed);
    if (seedChanged) {
      folgasUpdated += 1;
    }

    if (dutiesChanged || blocksChanged || seedChanged) {
      updates.push({
        person,
        ...(blocksChanged ? { blockedPeriods: nextBlocks } : {}),
        ...(seedChanged && pulledSeed ? { folgaSeedDate: pulledSeed } : {}),
        ...(dutiesChanged ? { importedDutyDates: nextDuties } : {}),
      });
    }
  }

  return {
    updates,
    soldiersChanged: updates.length,
    dutiesAdded,
    dutiesRemoved,
    vacationsUpdated,
    folgasUpdated,
  };
}

/**
 * Batch-applies imported generic SV dates, vacation periods (black cells), and folga baseline seed dates from
 * the linked Google Drive/Sheets workbook into Firestore `personnel` documents in safe 350-op chunks.
 */
export async function batchApplySpreadsheetPersonnelData(
  adminToken: string,
  updates: SpreadsheetPersonnelDiffUpdate[],
  auditOptions?: { summary?: string; details?: string }
): Promise<number> {
  await verifyServerAdminToken(adminToken);
  if (updates.length === 0) return 0;

  try {
    const existingSnap = await getDocs(collection(db, 'personnel'));
    const existingIds = new Set(existingSnap.docs.map((d) => d.id));

    const CHUNK = 350;
    let updatedCount = 0;

    for (let start = 0; start < updates.length; start += CHUNK) {
      const slice = updates.slice(start, start + CHUNK);
      const batch = writeBatch(db);

      for (const item of slice) {
        const ref = doc(db, 'personnel', item.person.id);
        const exists = existingIds.has(item.person.id);
        const cleanBlocked =
          item.blockedPeriods !== undefined
            ? sanitizeBlockedPeriods(item.blockedPeriods)
            : sanitizeBlockedPeriods(item.person.blockedPeriods);
        const cleanSeed =
          item.folgaSeedDate !== undefined
            ? sanitizeFolgaSeedDate(item.folgaSeedDate)
            : sanitizeFolgaSeedDate(item.person.folgaSeedDate);
        const cleanImportedDuties =
          item.importedDutyDates !== undefined
            ? sanitizeImportedDutyDates(item.importedDutyDates)
            : sanitizeImportedDutyDates(item.person.importedDutyDates);

        if (exists) {
          batch.update(ref, {
            ...(item.blockedPeriods !== undefined ? { blockedPeriods: cleanBlocked } : {}),
            ...(cleanSeed ? { folgaSeedDate: cleanSeed } : {}),
            ...(item.importedDutyDates !== undefined
              ? { importedDutyDates: cleanImportedDuties }
              : {}),
            updatedAt: serverTimestamp(),
          });
        } else {
          batch.set(ref, {
            id: item.person.id,
            fullName: item.person.fullName.slice(0, BLUEPRINT_LIMITS.MAX_NAME_LEN),
            warName: item.person.warName.slice(0, BLUEPRINT_LIMITS.MAX_WAR_NAME_LEN),
            rank: item.person.rank.slice(0, BLUEPRINT_LIMITS.MAX_RANK_LEN),
            company: item.person.company.slice(0, BLUEPRINT_LIMITS.MAX_COMPANY_LEN),
            normalizedKey: item.person.normalizedKey.slice(0, BLUEPRINT_LIMITS.MAX_NORMALIZED_KEY_LEN),
            active: item.person.active,
            scaleMode: item.person.scaleMode ?? 'both',
            ...(cleanBlocked.length > 0 ? { blockedPeriods: cleanBlocked } : {}),
            ...(cleanSeed ? { folgaSeedDate: cleanSeed } : {}),
            ...(cleanImportedDuties.length > 0 ? { importedDutyDates: cleanImportedDuties } : {}),
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        }
        updatedCount += 1;
      }

      if (start + CHUNK >= updates.length) {
        const summaryText =
          auditOptions?.summary ??
          `Planilha de folga (Nov/Dez 2026) atualizada para ${updatedCount} militar(es)`;
        const detailsText =
          auditOptions?.details ??
          'Dias de serviço (SV genérico), contagem inicial de folga e períodos de férias em preto sincronizados sem alterar tabelas específicas de serviço.';
        batch.set(doc(db, 'audit_logs', createDocId('log')), {
          action: 'import_personnel',
          scheduleId: 'planilha-vinculada',
          scheduleName: 'Planilha de Folga',
          summary: summaryText.slice(0, BLUEPRINT_LIMITS.MAX_SUMMARY_LEN),
          details: detailsText.slice(0, BLUEPRINT_LIMITS.MAX_DETAILS_LEN),
          actorLabel: 'Administrador',
          createdAt: serverTimestamp(),
        });
      }

      await batch.commit();
    }

    return updatedCount;
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, 'personnel');
  }
}

export async function setPersonnelActiveStatus(
  adminToken: string,
  person: PersonnelProfile,
  active: boolean
): Promise<void> {
  await verifyServerAdminToken(adminToken);

  try {
    const personRef = doc(db, 'personnel', person.id);
    const snap = await getDoc(personRef);
    const batch = writeBatch(db);
    if (snap.exists()) {
      batch.update(personRef, {
        active,
        updatedAt: serverTimestamp(),
      });
    } else {
      batch.set(personRef, {
        id: person.id,
        fullName: person.fullName.slice(0, BLUEPRINT_LIMITS.MAX_NAME_LEN),
        warName: person.warName.slice(0, BLUEPRINT_LIMITS.MAX_WAR_NAME_LEN),
        rank: person.rank.slice(0, BLUEPRINT_LIMITS.MAX_RANK_LEN),
        company: person.company.slice(0, BLUEPRINT_LIMITS.MAX_COMPANY_LEN),
        normalizedKey: person.normalizedKey.slice(0, BLUEPRINT_LIMITS.MAX_NORMALIZED_KEY_LEN),
        active,
        scaleMode: person.scaleMode ?? 'both',
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
    batch.set(doc(db, 'audit_logs', createDocId('log')), {
      action: 'deactivate_personnel',
      scheduleId: person.id,
      scheduleName: 'Efetivo',
      summary: `${active ? 'Militar reativado' : 'Militar desativado'}: ${person.rank ? `${person.rank} ` : ''}${person.warName}`.slice(
        0,
        BLUEPRINT_LIMITS.MAX_SUMMARY_LEN
      ),
      details: 'Histórico de serviços e missões preservado integralmente.',
      actorLabel: 'Administrador',
      createdAt: serverTimestamp(),
    });
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `personnel/${person.id}`);
  }
}

export async function importPersonnelBatch(
  adminToken: string,
  plan: ImportPreviewItem[]
): Promise<{ created: number; updated: number; unchanged: number }> {
  await verifyServerAdminToken(adminToken);

  const actionable = plan.filter((item) => item.action === 'create' || item.action === 'update');
  const unchanged = plan.length - actionable.length;
  let created = 0;
  let updated = 0;

  if (actionable.length === 0) {
    return { created: 0, updated: 0, unchanged };
  }

  try {
    for (let i = 0; i < actionable.length; i += 350) {
      const chunk = actionable.slice(i, i + 350);
      const batch = writeBatch(db);

      for (const item of chunk) {
        if (item.action === 'create') {
          const id = createDocId('mil');
          const fullName = item.candidate.fullName.trim().slice(0, BLUEPRINT_LIMITS.MAX_NAME_LEN);
          const warName = (item.candidate.warName.trim() || fullName)
            .toUpperCase()
            .slice(0, BLUEPRINT_LIMITS.MAX_WAR_NAME_LEN);
          const rank = normalizeRankLabel(item.candidate.rank.trim()).slice(
            0,
            BLUEPRINT_LIMITS.MAX_RANK_LEN
          );
          const company = item.candidate.company.trim().slice(0, BLUEPRINT_LIMITS.MAX_COMPANY_LEN);
          const seniorityOrder = sanitizeSeniorityOrder(item.candidate.seniorityOrder);
          const normalizedKey = buildNormalizedKey(warName, fullName).slice(
            0,
            BLUEPRINT_LIMITS.MAX_NORMALIZED_KEY_LEN
          );

          batch.set(doc(db, 'personnel', id), {
            id,
            fullName,
            warName,
            rank,
            company,
            normalizedKey,
            active: true,
            ...(seniorityOrder !== undefined ? { seniorityOrder } : {}),
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
          created += 1;
        } else if (item.action === 'update' && item.matchedProfile) {
          const existing = item.matchedProfile;
          const nextFullName = (item.candidate.fullName.trim() || existing.fullName).slice(
            0,
            BLUEPRINT_LIMITS.MAX_NAME_LEN
          );
          const nextWarName = (item.candidate.warName.trim() || existing.warName)
            .toUpperCase()
            .slice(0, BLUEPRINT_LIMITS.MAX_WAR_NAME_LEN);
          const nextRank = normalizeRankLabel(item.candidate.rank.trim() || existing.rank).slice(
            0,
            BLUEPRINT_LIMITS.MAX_RANK_LEN
          );
          const nextCompany = (item.candidate.company.trim() || existing.company).slice(
            0,
            BLUEPRINT_LIMITS.MAX_COMPANY_LEN
          );
          const nextSeniorityOrder = sanitizeSeniorityOrder(
            item.candidate.seniorityOrder ?? existing.seniorityOrder
          );
          const nextKey = buildNormalizedKey(nextWarName, nextFullName).slice(
            0,
            BLUEPRINT_LIMITS.MAX_NORMALIZED_KEY_LEN
          );

          const targetRef = doc(db, 'personnel', existing.id);
          const existsInCloud = Boolean(existing.createdAt);
          if (existsInCloud) {
            batch.update(targetRef, {
              fullName: nextFullName,
              warName: nextWarName,
              rank: nextRank,
              company: nextCompany,
              normalizedKey: nextKey,
              ...(nextSeniorityOrder !== undefined ? { seniorityOrder: nextSeniorityOrder } : {}),
              updatedAt: serverTimestamp(),
            });
          } else {
            batch.set(targetRef, {
              id: existing.id,
              fullName: nextFullName,
              warName: nextWarName,
              rank: nextRank,
              company: nextCompany,
              normalizedKey: nextKey,
              active: existing.active,
              ...(nextSeniorityOrder !== undefined ? { seniorityOrder: nextSeniorityOrder } : {}),
              scaleMode: existing.scaleMode ?? 'both',
              createdAt: serverTimestamp(),
              updatedAt: serverTimestamp(),
            });
          }
          updated += 1;
        }
      }

      if (i + 350 >= actionable.length) {
        batch.set(doc(db, 'audit_logs', createDocId('log')), {
          action: 'import_personnel',
          scheduleId: 'efetivo',
          scheduleName: 'Efetivo',
          summary: `Importação de efetivo: ${created} novo(s), ${updated} atualizado(s), ${unchanged} já atualizado(s)`,
          details: 'Perfis existentes conciliados sem duplicação e com preservação do histórico.',
          actorLabel: 'Administrador',
          createdAt: serverTimestamp(),
        });
      }

      await batch.commit();
    }

    return { created, updated, unchanged };
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, 'personnel');
  }
}

// --- Missions CRUD ---

export async function createMission(
  adminToken: string,
  input: {
    title: string;
    location: string;
    startDate: string;
    endDate: string;
    personnelIds: string[];
    notes: string;
  }
): Promise<string> {
  await verifyServerAdminToken(adminToken);

  const title = input.title.trim().slice(0, BLUEPRINT_LIMITS.MAX_NAME_LEN);
  const location = input.location.trim().slice(0, BLUEPRINT_LIMITS.MAX_LOCATION_LEN);
  const notes = input.notes.trim().slice(0, BLUEPRINT_LIMITS.MAX_NOTES_LEN);
  const uniqueIds = Array.from(new Set(input.personnelIds)).slice(
    0,
    BLUEPRINT_LIMITS.MAX_MISSION_PERSONNEL
  );

  if (title.length < 2) {
    throw new Error('Informe o nome/título da missão.');
  }
  if (!BLUEPRINT_LIMITS.DATE_REGEX.test(input.startDate) || !BLUEPRINT_LIMITS.DATE_REGEX.test(input.endDate)) {
    throw new Error('Datas da missão inválidas.');
  }
  if (input.endDate < input.startDate) {
    throw new Error('A data final da missão não pode ser anterior à data inicial.');
  }

  const id = createDocId('mis');

  try {
    const batch = writeBatch(db);
    batch.set(doc(db, 'missions', id), {
      id,
      title,
      location,
      startDate: input.startDate,
      endDate: input.endDate,
      personnelIds: uniqueIds,
      notes,
      status: 'active',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });

    batch.set(doc(db, 'audit_logs', createDocId('log')), {
      action: 'create_mission',
      scheduleId: id,
      scheduleName: 'Missões',
      summary: `Missão criada: ${title} (${input.startDate} a ${input.endDate})`.slice(
        0,
        BLUEPRINT_LIMITS.MAX_SUMMARY_LEN
      ),
      details: `${uniqueIds.length} militar(es) designado(s)${location ? ` · Local: ${location}` : ''}.`.slice(
        0,
        BLUEPRINT_LIMITS.MAX_DETAILS_LEN
      ),
      actorLabel: 'Administrador',
      createdAt: serverTimestamp(),
    });

    await batch.commit();
    return id;
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, `missions/${id}`);
  }
}

export async function updateMission(
  adminToken: string,
  mission: MissionRecord,
  patch: {
    title: string;
    location: string;
    startDate: string;
    endDate: string;
    personnelIds: string[];
    notes: string;
  }
): Promise<void> {
  await verifyServerAdminToken(adminToken);

  const title = patch.title.trim().slice(0, BLUEPRINT_LIMITS.MAX_NAME_LEN);
  const location = patch.location.trim().slice(0, BLUEPRINT_LIMITS.MAX_LOCATION_LEN);
  const notes = patch.notes.trim().slice(0, BLUEPRINT_LIMITS.MAX_NOTES_LEN);
  const uniqueIds = Array.from(new Set(patch.personnelIds)).slice(
    0,
    BLUEPRINT_LIMITS.MAX_MISSION_PERSONNEL
  );

  if (title.length < 2) {
    throw new Error('Informe o nome/título da missão.');
  }
  if (!BLUEPRINT_LIMITS.DATE_REGEX.test(patch.startDate) || !BLUEPRINT_LIMITS.DATE_REGEX.test(patch.endDate)) {
    throw new Error('Datas da missão inválidas.');
  }
  if (patch.endDate < patch.startDate) {
    throw new Error('A data final da missão não pode ser anterior à data inicial.');
  }

  try {
    const batch = writeBatch(db);
    batch.update(doc(db, 'missions', mission.id), {
      title,
      location,
      startDate: patch.startDate,
      endDate: patch.endDate,
      personnelIds: uniqueIds,
      notes,
      status: mission.status,
      updatedAt: serverTimestamp(),
    });

    batch.set(doc(db, 'audit_logs', createDocId('log')), {
      action: 'update_mission',
      scheduleId: mission.id,
      scheduleName: 'Missões',
      summary: `Missão atualizada: ${title} (${patch.startDate} a ${patch.endDate})`.slice(
        0,
        BLUEPRINT_LIMITS.MAX_SUMMARY_LEN
      ),
      details: `Período anterior: ${mission.startDate} a ${mission.endDate} · Efetivo: ${mission.personnelIds.length} → ${uniqueIds.length} militar(es).`.slice(
        0,
        BLUEPRINT_LIMITS.MAX_DETAILS_LEN
      ),
      actorLabel: 'Administrador',
      createdAt: serverTimestamp(),
    });

    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `missions/${mission.id}`);
  }
}

export async function deleteMission(adminToken: string, mission: MissionRecord): Promise<void> {
  await verifyServerAdminToken(adminToken);

  try {
    await deleteDoc(doc(db, 'missions', mission.id));
    await setDoc(doc(db, 'audit_logs', createDocId('log')), {
      action: 'delete_mission',
      scheduleId: mission.id,
      scheduleName: 'Missões',
      summary: `Missão excluída: ${mission.title}`.slice(0, BLUEPRINT_LIMITS.MAX_SUMMARY_LEN),
      details: `Período ${mission.startDate} a ${mission.endDate} (${mission.personnelIds.length} militar(es)) removido da planilha dinâmica.`,
      actorLabel: 'Administrador',
      createdAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `missions/${mission.id}`);
  }
}

export { updateDoc };
