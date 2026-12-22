import { useCallback, useEffect, useRef } from "react";

// Each independent loader gets its own sequence. A newer load or unmount
// invalidates the previous result, including its error and loading state.
export function useLatestRequest(active = true) {
  const version = useRef(0);
  useEffect(() => () => { version.current++; }, [active]);

  return useCallback(() => {
    const current = ++version.current;
    return () => active && current === version.current;
  }, [active]);
}
