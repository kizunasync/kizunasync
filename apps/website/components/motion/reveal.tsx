import type { CSSProperties, ReactNode } from 'react'

// MARK: - Reveal

/**
 * Pure critical-CSS animation: hero children are LCP candidates, and any
 * JS-applied change after hydration re-rasterizes them and hurts LCP on
 * throttled mobile. The keyframe starts at first paint; reduced-motion
 * disables it in the stylesheet. Server component: zero client JS. A browser
 * does not count an element that starts transparent as the largest paint, so
 * the block with the title moves without fading.
 */
export function Reveal({
  children,
  delay = 0,
  fades = true,
  className,
}: {
  children: ReactNode
  delay?: number
  fades?: boolean
  className?: string
}) {
  const style: CSSProperties | undefined = delay > 0 ? { animationDelay: `${delay}s` } : undefined

  return (
    <div className={`${fades ? 'hero-rise' : 'hero-slide'} ${className ?? ''}`} style={style}>
      {children}
    </div>
  )
}
