import { useSyncExternalStore } from "react";

let requested = false;
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function requestToastRegion() {
  requested = true;
  for (const listener of listeners) listener();
}

/** Whether a page that can show toasts was opened since the visit began. */
export function useToastRegion() {
  return useSyncExternalStore(
    subscribe,
    () => requested,
    () => false,
  );
}
