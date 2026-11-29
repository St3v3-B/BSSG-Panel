"use client";
import { useCallback, useEffect, useState } from "react";

/**
 * Is het element (ongeveer) in beeld? Voor lange lijsten die per item data ophalen, zoals de serverkaarten in
 * Beheer > Servers: alleen wat zichtbaar is pollt. `enabled: false` of geen IntersectionObserver (oude browser,
 * jsdom) = altijd "in beeld", dus hetzelfde gedrag als zonder deze hook.
 */
export function useInView<T extends Element>(enabled = true, rootMargin = "200px"): [(el: T | null) => void, boolean] {
  const supported = typeof IntersectionObserver !== "undefined";
  const [el, setEl] = useState<T | null>(null);
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    if (!enabled || !supported || !el) return;
    const io = new IntersectionObserver((es) => setVisible(es.some((e) => e.isIntersecting)), { rootMargin });
    io.observe(el);
    return () => io.disconnect();
  }, [enabled, supported, el, rootMargin]);
  const ref = useCallback((node: T | null) => setEl(node), []);
  return [ref, !enabled || !supported || visible];
}
