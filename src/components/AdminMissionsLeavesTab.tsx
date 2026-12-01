import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { Briefcase, Pencil, Plus, Trash2, Users, X } from 'lucide-react';
import { getTodayIsoLocal } from '../data/initialSchedules';
import { getRestoredSlice, registerSnapshotProvider } from '../lib/autoUpdate';
import {
  comparePersonnelBySeniority,
  formatPersonnelDisplay,
  parseMilitaryInput,
} from '../lib/matrixEngine';
import { SPRING_MODAL, TRANSITION_MICRO } from '../lib/motion';
import {
  createMission,
  createPersonnelProfile,
  deleteMission,
  updateMission,
} from '../lib/personnelService';
import {
  BLUEPRINT_LIMITS,
  type MissionRecord,
  type PersonnelProfile,
} from '../types/schedule';
import {
  ConfirmNewPersonnelModal,
  type ConfirmedNewPersonnelPayload,
} from './ConfirmNewPersonnelModal';
import { PersonnelAutocompleteInput } from './PersonnelAutocompleteInput';

interface AdminMissionsLeavesTabProps {
  adminToken: string;
  personnel: PersonnelProfile[];
  missions: MissionRecord[];
  busyMessage: string;
  setBusyMessage: (msg: string) => void;
  setFeedback: (fb: { type: 'success' | 'error'; text: string } | null) => void;
  onActionError: (err: unknown) => void;
}

export const AdminMissionsLeavesTab: React.FC<AdminMissionsLeavesTabProps> = ({
  adminToken,
  personnel,
  missions,
  busyMessage,
  setBusyMessage,
  setFeedback,
  onActionError,
}) => {
  const restoredMissions = useMemo(
    () =>
      getRestoredSlice<{
        editingMission?: {
          mode: 'create' | 'edit';
          original?: MissionRecord;
          title: string;
          personnelIds: string[];
          notes: string;
        } | null;
        missionPersonQuery?: string;
      }>('missions'),
    []
  );

  // Simplified Mission modal state: only title, optional description (notes), and assigned personnel
  const [editingMission, setEditingMission] = useState<{
    mode: 'create' | 'edit';
    original?: MissionRecord;
    title: string;
    personnelIds: string[];
    notes: string;
  } | null>(restoredMissions?.editingMission ?? null);
  const [missionPersonQuery, setMissionPersonQuery] = useState(
    restoredMissions?.missionPersonQuery ?? ''
  );

  // Confirmation modal before creating a new soldier from mission autocomplete
  const [pendingQuickCreate, setPendingQuickCreate] = useState<{
    initial: { fullName: string; warName: string; rank: string; company?: string };
    resolve: (profile: PersonnelProfile | null) => void;
  } | null>(null);

  const missionsSnapshotRef = useRef({ editingMission, missionPersonQuery });
  missionsSnapshotRef.current = { editingMission, missionPersonQuery };

  useEffect(() => registerSnapshotProvider('missions', () => missionsSnapshotRef.current), []);

  // Delete confirmation modal
  const [confirmDelete, setConfirmDelete] = useState<{
    title: string;
    description: string;
    onConfirm: () => Promise<void>;
  } | null>(null);

  const personById = useMemo(
    () => new Map(personnel.map((p) => [p.id, p])),
    [personnel]
  );

  const handleQuickCreatePerson = (rawInput: string): Promise<PersonnelProfile | null> => {
    const parsed = parseMilitaryInput(rawInput);
    if (!parsed) return Promise.resolve(null);
    return new Promise((resolve) => {
      setPendingQuickCreate({
        initial: {
          fullName: parsed.fullName,
          warName: parsed.warName,
          rank: parsed.rank,
          company: '',
        },
        resolve,
      });
    });
  };

  const handleConfirmQuickCreate = async (payload: ConfirmedNewPersonnelPayload) => {
    if (!pendingQuickCreate) return;
    const { resolve } = pendingQuickCreate;
    setBusyMessage('Cadastrando militar...');
    try {
      const res = await createPersonnelProfile(adminToken, payload, personnel);
      setPendingQuickCreate(null);
      resolve(res.profile);
    } catch (err) {
      onActionError(err);
      setPendingQuickCreate(null);
      resolve(null);
    } finally {
      setBusyMessage('');
    }
  };

  const handleSaveMission = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingMission) return;

    setBusyMessage(
      editingMission.mode === 'create' ? 'Cadastrando missão...' : 'Atualizando missão...'
    );
    setFeedback(null);
    const fallbackDate = getTodayIsoLocal();
    try {
      if (editingMission.mode === 'create') {
        await createMission(adminToken, {
          title: editingMission.title,
          location: '',
          startDate: fallbackDate,
          endDate: fallbackDate,
          personnelIds: editingMission.personnelIds,
          notes: editingMission.notes,
        });
        setFeedback({
          type: 'success',
          text: `Missão "${editingMission.title}" cadastrada com sucesso.`,
        });
      } else if (editingMission.original) {
        await updateMission(adminToken, editingMission.original, {
          title: editingMission.title,
          location: '',
          startDate: editingMission.original.startDate || fallbackDate,
          endDate: editingMission.original.endDate || fallbackDate,
          personnelIds: editingMission.personnelIds,
          notes: editingMission.notes,
        });
        setFeedback({
          type: 'success',
          text: `Missão "${editingMission.title}" atualizada com sucesso.`,
        });
      }
      setEditingMission(null);
      setMissionPersonQuery('');
    } catch (err) {
      onActionError(err);
    } finally {
      setBusyMessage('');
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="inline-flex items-center gap-2 text-[#F1F5F3]">
          <Briefcase className="w-5 h-5 text-[#C8A45D]" />
          <h2 className="font-display text-lg font-semibold">
            Missões ({missions.length})
          </h2>
        </div>

        <button
          type="button"
          onClick={() => {
            setMissionPersonQuery('');
            setEditingMission({
              mode: 'create',
              title: '',
              personnelIds: [],
              notes: '',
            });
          }}
          className="btl-btn btl-btn-primary text-xs sm:text-sm self-start sm:self-auto"
        >
          <Plus className="w-4 h-4" />
          <span>Nova missão</span>
        </button>
      </div>

      {/* MISSIONS LIST — Only Name, Optional Description, and Assigned Personnel */}
      {missions.length === 0 ? (
        <div className="btl-card p-10 text-center text-sm text-[#A4B3AB]">
          Nenhuma missão cadastrada.
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {missions.map((mission) => {
            const assignedProfiles = mission.personnelIds
              .map((pid) => personById.get(pid))
              .filter((p): p is PersonnelProfile => Boolean(p))
              .sort(comparePersonnelBySeniority);
            const fallbackIds = mission.personnelIds.filter((pid) => !personById.has(pid));
            const description = mission.notes.trim();

            return (
              <div
                key={mission.id}
                className="btl-home-card p-5 flex flex-col justify-between gap-4"
              >
                <div className="space-y-2.5">
                  <div className="flex items-start justify-between gap-3">
                    <h3 className="font-display text-base font-semibold text-[#F1F5F3] leading-snug">
                      {mission.title}
                    </h3>
                    <span className="text-xs font-mono tabular-nums text-[#A4B3AB] inline-flex items-center gap-1 shrink-0 pt-0.5">
                      <Users className="w-3.5 h-3.5 text-[#DFBE78]" />
                      {mission.personnelIds.length}
                    </span>
                  </div>

                  {description && (
                    <p className="text-xs text-[#C8D4CD] leading-relaxed whitespace-pre-line">
                      {description}
                    </p>
                  )}

                  <div className="pt-2.5 border-t border-[#1F2924] flex flex-wrap gap-1.5">
                    {mission.personnelIds.length === 0 ? (
                      <span className="text-xs text-[#6E7E76]">Sem militares escalados</span>
                    ) : (
                      <>
                        {assignedProfiles.map((p) => (
                          <span
                            key={p.id}
                            className="px-2 py-0.5 rounded-md bg-[#1C1810] border border-[#63512C] text-[11px] font-medium text-[#DFBE78]"
                          >
                            {formatPersonnelDisplay(p)}
                          </span>
                        ))}
                        {fallbackIds.map((pid) => (
                          <span
                            key={pid}
                            className="px-2 py-0.5 rounded-md bg-[#1C1810] border border-[#63512C] text-[11px] font-medium text-[#DFBE78]"
                          >
                            {pid}
                          </span>
                        ))}
                      </>
                    )}
                  </div>
                </div>

                <div className="flex items-center justify-between gap-2 pt-3 border-t border-[#1F2924]">
                  <button
                    type="button"
                    onClick={() => {
                      setMissionPersonQuery('');
                      setEditingMission({
                        mode: 'edit',
                        original: mission,
                        title: mission.title,
                        personnelIds: [...mission.personnelIds],
                        notes: mission.notes,
                      });
                    }}
                    className="btl-btn btl-btn-secondary min-h-[36px] px-3 py-1 text-xs"
                  >
                    <Pencil className="w-3.5 h-3.5 text-[#DFBE78]" />
                    <span>Editar missão</span>
                  </button>

                  <button
                    type="button"
                    onClick={() =>
                      setConfirmDelete({
                        title: 'Excluir missão',
                        description: `Remover a missão "${mission.title}"?`,
                        onConfirm: async () => {
                          await deleteMission(adminToken, mission);
                          setFeedback({
                            type: 'success',
                            text: `Missão "${mission.title}" excluída com sucesso.`,
                          });
                        },
                      })
                    }
                    className="btl-btn btl-btn-danger min-h-[36px] px-3 py-1 text-xs"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    <span>Excluir</span>
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* CREATE / EDIT MISSION MODAL — Only Title, Optional Description, and Assigned Personnel */}
      <AnimatePresence>
        {editingMission && (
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
              onSubmit={handleSaveMission}
              className="w-full max-w-xl btl-modal overflow-hidden max-h-[90vh] flex flex-col"
            >
              <div className="px-6 py-4 bg-[#161D1A] border-b border-[#1F2924] flex items-center justify-between">
                <h3 className="font-display text-base font-semibold text-[#F1F5F3]">
                  {editingMission.mode === 'create' ? 'Cadastrar Missão' : 'Editar Missão'}
                </h3>
                <button
                  type="button"
                  onClick={() => setEditingMission(null)}
                  className="p-1.5 text-[#A4B3AB] hover:text-[#F1F5F3] hover:bg-[#1C2521] rounded-lg transition-colors cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div className="p-6 overflow-y-auto flex-1 space-y-4">
                <label className="block space-y-1 text-xs font-semibold text-[#C8D4CD]">
                  <span>Nome da missão</span>
                  <input
                    type="text"
                    required
                    minLength={2}
                    maxLength={BLUEPRINT_LIMITS.MAX_NAME_LEN}
                    value={editingMission.title}
                    onChange={(e) =>
                      setEditingMission({ ...editingMission, title: e.target.value })
                    }
                    placeholder="Ex: Operação Fronteira"
                    className="btl-input px-3 py-2 font-normal"
                  />
                </label>

                <label className="block space-y-1 text-xs font-semibold text-[#C8D4CD]">
                  <span>Descrição (opcional)</span>
                  <textarea
                    rows={3}
                    maxLength={BLUEPRINT_LIMITS.MAX_NOTES_LEN}
                    value={editingMission.notes}
                    onChange={(e) =>
                      setEditingMission({ ...editingMission, notes: e.target.value })
                    }
                    placeholder="Escreva alguma informação adicional, se necessário..."
                    className="btl-input px-3 py-2 font-normal resize-none"
                  />
                </label>

                {/* Multi-select Personnel with Autocomplete */}
                <div className="space-y-2">
                  <label className="block text-xs font-semibold text-[#C8D4CD]">
                    Militares escalados ({editingMission.personnelIds.length})
                  </label>
                  <PersonnelAutocompleteInput
                    value={missionPersonQuery}
                    onChange={setMissionPersonQuery}
                    personnel={personnel}
                    excludeIds={editingMission.personnelIds}
                    placeholder="Digite nome ou graduação para adicionar..."
                    onSelectPerson={(person) => {
                      if (!editingMission.personnelIds.includes(person.id)) {
                        setEditingMission({
                          ...editingMission,
                          personnelIds: [...editingMission.personnelIds, person.id],
                        });
                      }
                      setMissionPersonQuery('');
                    }}
                    onQuickCreate={async (raw) => {
                      const created = await handleQuickCreatePerson(raw);
                      if (created && !editingMission.personnelIds.includes(created.id)) {
                        setEditingMission((prev) =>
                          prev
                            ? { ...prev, personnelIds: [...prev.personnelIds, created.id] }
                            : prev
                        );
                      }
                      setMissionPersonQuery('');
                      return created;
                    }}
                  />

                  {editingMission.personnelIds.length > 0 && (
                    <div className="flex flex-wrap gap-1.5 pt-1">
                      {editingMission.personnelIds.map((pid) => {
                        const p = personById.get(pid);
                        return (
                          <span
                            key={pid}
                            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-[#1C1810] border border-[#63512C] text-xs font-medium text-[#DFBE78]"
                          >
                            <span>{p ? formatPersonnelDisplay(p) : pid}</span>
                            <button
                              type="button"
                              onClick={() =>
                                setEditingMission({
                                  ...editingMission,
                                  personnelIds: editingMission.personnelIds.filter(
                                    (id) => id !== pid
                                  ),
                                })
                              }
                              className="text-[#DFBE78] hover:text-[#FCA5A5] cursor-pointer"
                              aria-label="Remover militar da missão"
                            >
                              <X className="w-3.5 h-3.5" />
                            </button>
                          </span>
                        );
                      })}
                    </div>
                  )}
                </div>
              </div>

              <div className="px-6 py-4 bg-[#0D1210] border-t border-[#1F2924] flex justify-end gap-2.5">
                <button
                  type="button"
                  onClick={() => setEditingMission(null)}
                  className="btl-btn btl-btn-secondary text-sm"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  disabled={Boolean(busyMessage)}
                  className="btl-btn btl-btn-primary text-sm px-5"
                >
                  {editingMission.mode === 'create' ? 'Salvar missão' : 'Atualizar missão'}
                </button>
              </div>
            </motion.form>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Confirm New Military Modal when quick-creating from Mission autocomplete */}
      <ConfirmNewPersonnelModal
        isOpen={Boolean(pendingQuickCreate)}
        initialData={pendingQuickCreate?.initial ?? null}
        personnel={personnel}
        busy={Boolean(busyMessage)}
        onCancel={() => {
          pendingQuickCreate?.resolve(null);
          setPendingQuickCreate(null);
        }}
        onConfirm={(payload) => void handleConfirmQuickCreate(payload)}
      />

      {/* Delete Confirmation Modal */}
      <AnimatePresence>
        {confirmDelete && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={TRANSITION_MICRO}
            className="fixed inset-0 z-50 flex items-center justify-center bg-[#050706]/80 p-4"
            role="dialog"
            aria-modal="true"
          >
            <motion.div
              initial={{ opacity: 0, scale: 0.98, y: 6 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.98, y: 4 }}
              transition={SPRING_MODAL}
              className="w-full max-w-md btl-modal p-6 space-y-4"
            >
              <h3 className="font-display text-base font-semibold text-[#F1F5F3]">
                {confirmDelete.title}
              </h3>
              <p className="text-sm text-[#A4B3AB] leading-relaxed">
                {confirmDelete.description}
              </p>
              <div className="flex items-center justify-end gap-2.5 pt-2">
                <button
                  type="button"
                  onClick={() => setConfirmDelete(null)}
                  className="btl-btn btl-btn-secondary text-sm"
                >
                  Cancelar
                </button>
                <button
                  type="button"
                  disabled={Boolean(busyMessage)}
                  onClick={async () => {
                    const fn = confirmDelete.onConfirm;
                    setConfirmDelete(null);
                    setBusyMessage('Excluindo registro...');
                    try {
                      await fn();
                    } catch (err) {
                      onActionError(err);
                    } finally {
                      setBusyMessage('');
                    }
                  }}
                  className="btl-btn btl-btn-danger text-sm"
                >
                  Confirmar exclusão
                </button>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
};
