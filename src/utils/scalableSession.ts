const DAY_MS = 24 * 60 * 60 * 1000;
/** Limiti documentati da Scalable: 7 giorni dal login, non prorogati dai rinnovi del token */
const MAX_SESSION_MS = 7 * DAY_MS;
// L'inizio lo scrive il server: un orologio del dispositivo appena indietro non lo rende "futuro"
const CLOCK_SKEW_MS = 5 * 60 * 1000;

export interface ScalableSessionEnd {
  /** Fine massima: la sessione può chiudersi prima (24 ore senza richieste) */
  endsAt: Date;
  expiringSoon: boolean;
}

/** null = nulla da affermare: data assente, non valida, futura o limite già superato. */
export function scalableSessionEnd(startedAt: string | undefined, now: Date): ScalableSessionEnd | null {
  const start = startedAt ? new Date(startedAt).getTime() : NaN;
  if (!Number.isFinite(start) || start > now.getTime() + CLOCK_SKEW_MS) return null;
  const end = start + MAX_SESSION_MS;
  if (end <= now.getTime()) return null;
  return { endsAt: new Date(end), expiringSoon: end - now.getTime() <= DAY_MS };
}
