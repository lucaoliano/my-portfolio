import { useEffect, useRef, useState } from 'react';
import { syncScalablePortfolio } from '../services/scalableMcp';

export interface SyncBannerState {
  message: string;
  type: 'syncing' | 'success' | 'partial' | 'error';
  sessionExpired?: boolean;
}

const isSessionError = (msg: string) => {
  const m = msg.toLowerCase();
  return (
    m.includes('missing or invalid credentials') ||
    m.includes('scaduta') ||
    m.includes('unauthenticated') ||
    m.includes('token refresh fallito')
  );
};

/** Messaggi per l'utente: mai il testo tecnico del backend. */
const friendlySyncError = (msg: string) => {
  if (isSessionError(msg)) return 'Sessione Scalable scaduta: tocca qui per ricollegare il conto.';
  const m = msg.toLowerCase();
  if (m.includes('network') || m.includes('fetch') || m.includes('unavailable') || m.includes('deadline')) {
    return 'Sincronizzazione non riuscita: Scalable non risponde. I dati mostrati sono quelli dell\'ultima sincronizzazione.';
  }
  return 'Sincronizzazione non riuscita. I dati mostrati sono quelli dell\'ultima sincronizzazione.';
};

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * Sincronizzazione Scalable lanciata dalla panoramica, con il messaggio di esito.
 * `onSynced` ricarica le quotazioni prima di chiudere lo spinner.
 */
export const useScalableSync = (onSynced: () => Promise<unknown>, onSettled: () => void) => {
  const [syncing, setSyncing] = useState(false);
  const [banner, setBanner] = useState<SyncBannerState | null>(null);
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearBannerTimeout = () => {
    if (timeoutRef.current) {
      clearTimeout(timeoutRef.current);
      timeoutRef.current = null;
    }
  };

  useEffect(() => clearBannerTimeout, []);

  const dismiss = () => {
    clearBannerTimeout();
    setBanner(null);
  };

  const sync = async (isAuto = false) => {
    if (syncing) return;
    setSyncing(true);
    clearBannerTimeout();
    setBanner({
      type: 'syncing',
      message: isAuto
        ? 'Sincronizzazione automatica con Scalable in corso…'
        : 'Sincronizzazione con Scalable in corso…'
    });

    try {
      // In automatico decide il server se basta aggiornare liquidità e quotazioni
      const res = await syncScalablePortfolio({ targetGroup: 'Scalable', mode: isAuto ? 'auto' : 'full' });
      // I prezzi aggiornati arrivano in scalable_quotes: ricarica le quotazioni prima di chiudere lo spinner di sync
      await onSynced();

      const parts: string[] = [];
      if (res.importedCount > 0) {
        parts.push(plural(res.importedCount, 'nuova transazione', 'nuove transazioni'));
      }
      if (res.deduplicatedCount && res.deduplicatedCount > 0) {
        parts.push(plural(res.deduplicatedCount, 'duplicato unificato', 'duplicati unificati'));
      }

      if (res.incompleteSections?.length) {
        // Resta visibile finché l'utente non lo chiude, come gli errori
        const detail = parts.length > 0 ? `${parts.join(', ')}. ` : '';
        setBanner({
          type: 'partial',
          message: `Sincronizzazione parziale: ${detail}Scalable non ha risposto per alcuni dati, che restano quelli dell'ultima volta.`,
        });
      } else {
        // La sincronizzazione rapida non controlla i movimenti: non lo si lascia intendere
        const fallback = res.mode === 'quick' ? 'liquidità e quotazioni aggiornate' : 'portafoglio e liquidità aggiornati';
        setBanner({ type: 'success', message: `Scalable sincronizzato: ${parts.length > 0 ? parts.join(', ') : fallback}` });
        timeoutRef.current = setTimeout(() => setBanner(null), 4500);
      }
    } catch (err: unknown) {
      const msg = (err as Error)?.message || '';
      console.error('Errore sincronizzazione Scalable:', err);
      // Gli errori restano visibili finché l'utente non li chiude o riprova: un'occhiata non deve perderli
      setBanner({ type: 'error', message: friendlySyncError(msg), sessionExpired: isSessionError(msg) });
    } finally {
      setSyncing(false);
      onSettled();
    }
  };

  return { syncing, banner, sync, dismiss };
};
