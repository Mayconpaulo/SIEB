import React, { useMemo, useState } from 'react';
import { motion } from 'motion/react';
import { Briefcase, Search, Users, X } from 'lucide-react';
import {
  comparePersonnelBySeniority,
  formatPersonnelDisplay,
  normalizeMilitaryText,
} from '../lib/matrixEngine';
import { STAGGER_CONTAINER, STAGGER_ITEM } from '../lib/motion';
import type { MissionRecord, PersonnelProfile } from '../types/schedule';

interface PublicMissionsViewProps {
  missions: MissionRecord[];
  personnel: PersonnelProfile[];
}

export const PublicMissionsView: React.FC<PublicMissionsViewProps> = ({
  missions,
  personnel,
}) => {
  const [query, setQuery] = useState('');

  const personById = useMemo(
    () => new Map(personnel.map((p) => [p.id, p])),
    [personnel]
  );

  const activeMissions = useMemo(() => {
    const active = missions.filter((m) => m.status === 'active');
    const q = normalizeMilitaryText(query.trim());
    if (!q) return active;

    return active.filter((mission) => {
      if (normalizeMilitaryText(mission.title).includes(q)) return true;
      if (mission.notes && normalizeMilitaryText(mission.notes).includes(q)) return true;
      return mission.personnelIds.some((pid) => {
        const p = personById.get(pid);
        if (!p) return false;
        return (
          normalizeMilitaryText(p.warName).includes(q) ||
          normalizeMilitaryText(p.fullName).includes(q) ||
          normalizeMilitaryText(p.rank).includes(q)
        );
      });
    });
  }, [missions, query, personById]);

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4 pb-5 border-b border-[#1F2924]">
        <div className="space-y-1">
          <div className="inline-flex items-center gap-2 text-xs text-[#DFBE78] font-medium">
            <Briefcase className="w-3.5 h-3.5" />
            <span>Missões do Batalhão</span>
          </div>
          <h1 className="font-display text-2xl sm:text-[26px] font-bold tracking-tight text-[#F1F5F3]">
            Missões Escaladas
          </h1>
          <p className="text-xs text-[#A4B3AB]">
            {activeMissions.length}{' '}
            {activeMissions.length === 1 ? 'missão ativa' : 'missões ativas'}
          </p>
        </div>

        <div className="relative w-full sm:w-80">
          <Search className="w-4 h-4 text-[#C8A45D] absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Buscar missão ou militar..."
            aria-label="Buscar missão ou militar"
            className="btl-input min-h-[40px] pl-10 pr-9 py-1.5"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery('')}
              className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 text-[#A4B3AB] hover:text-[#F1F5F3] cursor-pointer"
              aria-label="Limpar busca"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>
      </div>

      {activeMissions.length === 0 ? (
        <div className="btl-card p-10 text-center space-y-2">
          <p className="text-base font-semibold text-[#F1F5F3]">
            {query.trim()
              ? 'Nenhuma missão encontrada para a busca'
              : 'Nenhuma missão cadastrada no momento'}
          </p>
          <p className="text-sm text-[#A4B3AB]">
            {query.trim()
              ? 'Tente pesquisar por outro nome de missão ou nome de guerra.'
              : 'Quando a administração publicar missões, elas aparecerão aqui com os militares escalados.'}
          </p>
        </div>
      ) : (
        <motion.div
          variants={STAGGER_CONTAINER}
          initial="hidden"
          animate="show"
          className="grid grid-cols-1 md:grid-cols-2 gap-5"
        >
          {activeMissions.map((mission) => {
            const assignedProfiles = mission.personnelIds
              .map((pid) => personById.get(pid))
              .filter((p): p is PersonnelProfile => Boolean(p))
              .sort(comparePersonnelBySeniority);
            const fallbackIds = mission.personnelIds.filter((pid) => !personById.has(pid));
            const totalAssigned = assignedProfiles.length + fallbackIds.length;
            const description = mission.notes.trim();

            return (
              <motion.article
                key={mission.id}
                variants={STAGGER_ITEM}
                className="btl-card overflow-hidden flex flex-col"
              >
                <div className="px-5 py-4 bg-[#161D1A] border-b border-[#1F2924] flex items-start justify-between gap-3">
                  <h2 className="font-display text-base sm:text-lg font-semibold text-[#F1F5F3] leading-snug">
                    {mission.title}
                  </h2>
                  <span className="inline-flex items-center gap-1 text-xs font-mono tabular-nums text-[#A4B3AB] shrink-0 pt-0.5">
                    <Users className="w-3.5 h-3.5 text-[#DFBE78]" />
                    <span>{totalAssigned}</span>
                  </span>
                </div>

                <div className="p-5 flex-1 space-y-4">
                  {description && (
                    <p className="text-sm text-[#C8D4CD] leading-relaxed whitespace-pre-line">
                      {description}
                    </p>
                  )}

                  <div className={description ? 'pt-3 border-t border-[#1F2924]' : ''}>
                    <div className="text-xs font-semibold text-[#A4B3AB] mb-2.5">
                      Militares escalados
                    </div>
                    {totalAssigned === 0 ? (
                      <p className="text-xs text-[#6E7E76]">Nenhum militar escalado.</p>
                    ) : (
                      <div className="flex flex-wrap gap-1.5">
                        {assignedProfiles.map((p) => (
                          <span
                            key={p.id}
                            className="px-2.5 py-1 rounded-md bg-[#1C1810] border border-[#63512C] text-xs font-semibold text-[#DFBE78]"
                          >
                            {formatPersonnelDisplay(p)}
                          </span>
                        ))}
                        {fallbackIds.map((pid) => (
                          <span
                            key={pid}
                            className="px-2.5 py-1 rounded-md bg-[#1C1810] border border-[#63512C] text-xs font-semibold text-[#DFBE78]"
                          >
                            {pid}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              </motion.article>
            );
          })}
        </motion.div>
      )}
    </div>
  );
};
