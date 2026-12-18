import type { SessionInfo, Station, SystemInfo } from '@audiostack/shared';
import { createContext, useCallback, useContext, useMemo, type ReactNode } from 'react';
import { api } from './api.ts';
import { useQuery } from './hooks.ts';

interface DataValue {
  stations: Station[];
  stationsLoading: boolean;
  stationsError: string | null;
  reloadStations: () => Promise<void>;
  /** Put a station the server just returned into the list without waiting for a reload. */
  upsertStation: (station: Station) => void;
  removeStation: (id: string) => void;
  system: SystemInfo | null;
  reloadSystem: () => Promise<void>;
}

const DataContext = createContext<DataValue | null>(null);

/** Stations and system info are needed on every page, so they are loaded once and shared. */
export function DataProvider({ children }: { children: ReactNode }) {
  const stationsQuery = useQuery((signal) => api.get<Station[]>('/stations', { signal }), [], { refreshMs: 30_000 });
  const systemQuery = useQuery((signal) => api.get<SystemInfo>('/system', { signal }), [], { refreshMs: 10_000 });

  const { data: stationData, setData: setStations } = stationsQuery;
  const upsertStation = useCallback(
    (station: Station) => {
      const list = stationData ?? [];
      const exists = list.some((s) => s.id === station.id);
      setStations(exists ? list.map((s) => (s.id === station.id ? station : s)) : [...list, station]);
    },
    [stationData, setStations],
  );
  const removeStation = useCallback(
    (id: string) => setStations((stationData ?? []).filter((s) => s.id !== id)),
    [stationData, setStations],
  );

  const value = useMemo<DataValue>(
    () => ({
      stations: stationData ?? [],
      stationsLoading: stationsQuery.loading,
      stationsError: stationsQuery.error,
      reloadStations: stationsQuery.reload,
      upsertStation,
      removeStation,
      system: systemQuery.data ?? null,
      reloadSystem: systemQuery.reload,
    }),
    [stationData, stationsQuery.loading, stationsQuery.error, stationsQuery.reload, upsertStation, removeStation, systemQuery.data, systemQuery.reload],
  );
  return <DataContext.Provider value={value}>{children}</DataContext.Provider>;
}

export function useData(): DataValue {
  const value = useContext(DataContext);
  if (!value) throw new Error('useData must be used inside DataProvider');
  return value;
}

interface SessionValue {
  session: SessionInfo;
  setSession: (session: SessionInfo) => void;
  logout: () => Promise<void>;
}

export const SessionContext = createContext<SessionValue | null>(null);

export function useSession(): SessionValue {
  const value = useContext(SessionContext);
  if (!value) throw new Error('useSession must be used inside SessionContext');
  return value;
}

/** Base URL for listen links: the configured public URL, or this page's origin as a last resort. */
export function streamBase(system: SystemInfo | null): string {
  return system?.publicStreamUrl || window.location.origin;
}
