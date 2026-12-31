import React, { useLayoutEffect } from 'react'
import { isComposerInPane, useAppStore } from '../store/useAppStore'

/** Where emails are read. The composer lies over it (.composer-in-pane), so what is open here keeps its state. */
export const ReadingPane: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const covered = useAppStore(isComposerInPane)
  useLayoutEffect(() => {
    useAppStore.setState({ readingPane: true })
    return () => useAppStore.setState({ readingPane: false })
  }, [])
  return (
    <div data-testid="reading-pane" className="reading-pane flex min-w-0 flex-1" inert={covered}>
      {children}
    </div>
  )
}
