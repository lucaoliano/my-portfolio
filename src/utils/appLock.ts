type LockListener = () => void;

const listeners = new Set<LockListener>();

export const subscribeAppLockRequest = (listener: LockListener): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export const requestAppLock = (): void => {
  listeners.forEach((listener) => {
    try {
      listener();
    } catch {
      // ignore listener errors
    }
  });
};
