import { useLayoutEffect, useRef, type RefObject } from 'react';

export function useScrollMemory(
  viewport: RefObject<HTMLDivElement | null>, memory: { top: number } | undefined, pending: boolean, active = true,
) {
  const initial = useRef(memory?.top);
  useLayoutEffect(() => {
    const element = viewport.current;
    if (!element || !active || pending || initial.current === undefined) return;
    element.scrollTop = initial.current;
    initial.current = undefined;
    if (memory) memory.top = element.scrollTop;
  }, [viewport, memory, pending, active]);

  return (element: HTMLDivElement) => {
    if (memory && initial.current === undefined && active) memory.top = element.scrollTop;
  };
}
