import * as React from 'react'
import { motion, useReducedMotion } from 'framer-motion'
import { TERMINAL_INTERACTION_DURATION_MS } from '@inspector/ghostty-terminal'
import './project-terminal-dock.css'

import type { BrowserShellTerminalSnapshot } from '@shared/terminal/contracts'

import {
  MAX_TERMINAL_HEIGHT_PX,
  MIN_TERMINAL_HEIGHT_PX,
} from './terminal-constants'
import {
  resetTerminalDockTabs,
} from './terminal-dock-store'
import {
  buildTerminalDockTabsKey,
} from './terminal-session-keys'
import {
  clearFocusedTerminalShortcutScope,
  setFocusedTerminalShortcutScope,
  type TerminalShortcutAction,
} from './terminal-shortcut-scope'
import { buildDockTerminalAutomationContext } from './terminal-session-keys'
import { createTerminalInstanceId } from './terminal-tabs-state'
import { TerminalTabsHeader } from './terminal-tabs-header'
import { TerminalViewport } from './terminal-viewport'
import {
  publishTerminalTabCommandRunning,
  registerTerminalTabCommandInterruptHandler,
} from './terminal-tab-command-store'
import {
  createTerminalDisplayTracker,
  EMPTY_TERMINAL_TAB_DISPLAY,
} from './terminal-display-tracker'
import { publishTerminalTabDisplayState } from './terminal-tab-display-store'
import type { TerminalTab } from './terminal-types'
import { useTerminalResizeHeight } from './use-terminal-resize-height'
import {
  useConsumeTerminalFocusIntent,
  useTerminalFocusIntent,
} from './use-terminal-focus-intent'
import { useTerminalTabReorder } from './use-terminal-tab-reorder'
import { useTerminalTabs } from './use-terminal-tabs'
import { useTerminalViews } from './use-terminal-views'

export interface ProjectTerminalDockHandle {
  closeActiveTerminalTab: () => void
  focusTerminal: () => void
  interruptActiveTerminalCommand: () => void
  newTerminal: () => void
  runProjectScript: (request: { kind: 'run'; scriptId?: string }) => Promise<void>
}

export interface ProjectTerminalSplitOptions {
  terminalTabs?: {
    tabs: TerminalTab[]
    activeInstanceId: string
    nextOrdinal: number
  }
  transferTerminalTabs?: boolean
}

interface ProjectTerminalDockProps {
  allowHomeDirectory?: boolean
  automationGroupId?: string | null
  /** Required in the browser shell; omitted on the standalone newtab page. */
  browserTabId?: number
  conversationId: string
  focusRequestId?: number | null
  height: number
  isOpen: boolean
  onClose: () => void
  onHeightChange: (height: number) => void
  onOpenTerminalInSplit?: (instanceId: string, options?: ProjectTerminalSplitOptions) => void
  onResizeStateChange?: (isResizing: boolean) => void
  onTerminalFocusChange?: (focused: boolean) => void
  projectLabel?: string | null
  projectPath?: string | null
  scopeId: string
}

export const ProjectTerminalDock = React.forwardRef<ProjectTerminalDockHandle, ProjectTerminalDockProps>(function ProjectTerminalDock({
  allowHomeDirectory = false,
  automationGroupId,
  browserTabId,
  conversationId,
  focusRequestId,
  height,
  isOpen,
  onClose,
  onHeightChange,
  onOpenTerminalInSplit,
  onResizeStateChange,
  onTerminalFocusChange,
  projectLabel,
  projectPath,
  scopeId,
}, ref) {
  const reducedMotion = useReducedMotion()
  const shortcutScopeId = React.useId()
  const [isFullscreen, setIsFullscreen] = React.useState(false)
  const [isResizeHandleHovered, setIsResizeHandleHovered] = React.useState(false)
  const commandRunningByInstanceIdRef = React.useRef<Record<string, boolean>>({})
  const displayTrackerRef = React.useRef(createTerminalDisplayTracker())
  const publishDisplayRef = React.useRef<() => void>(() => {})
  const terminalInstanceIdsRef = React.useRef<Set<string> | null>(null)
  const onTerminalFocusChangeRef = React.useRef(onTerminalFocusChange)
  const runTerminalShortcutRef = React.useRef<(action: TerminalShortcutAction) => void>(() => {})
  const {
    requestTerminalFocus: requestLocalTerminalFocus,
    terminalFocusRequestId: localTerminalFocusRequestId,
  } = useTerminalFocusIntent()
  const tabsKey = buildTerminalDockTabsKey({ scopeId, conversationId, projectPath })
  const {
    activeInstanceId,
    closeTerminalTab,
    handleNewTerminal: createTerminal,
    nextOrdinal,
    setActiveInstanceId,
    setTabs,
    tabs,
  } = useTerminalTabs({ tabsKey, onClose })
  const terminalInstanceIds = React.useMemo(
    () => new Set(tabs.map((tab) => tab.instanceId)),
    [tabs],
  )
  terminalInstanceIdsRef.current = terminalInstanceIds
  const handleTerminalSnapshotChange = React.useCallback((
    snapshot: BrowserShellTerminalSnapshot | null,
    instanceId: string,
  ) => {
    if (!terminalInstanceIdsRef.current?.has(instanceId)) {
      if (displayTrackerRef.current.remove(instanceId)) {
        publishDisplayRef.current()
      }
      const current = commandRunningByInstanceIdRef.current
      if (current[instanceId] !== undefined) {
        const next = { ...current }
        delete next[instanceId]
        commandRunningByInstanceIdRef.current = next
        publishTerminalTabCommandRunning(browserTabId, Object.values(next).some(Boolean))
      }
      return
    }

    if (displayTrackerRef.current.update(instanceId, snapshot)) {
      publishDisplayRef.current()
    }

    const commandRunning = snapshot?.commandRunning === true
    const current = commandRunningByInstanceIdRef.current
    if (current[instanceId] === commandRunning) return

    const next = {
      ...current,
      [instanceId]: commandRunning,
    }
    commandRunningByInstanceIdRef.current = next
    publishTerminalTabCommandRunning(browserTabId, Object.values(next).some(Boolean))
  }, [browserTabId])
  const {
    focusTerminalInstance,
    getTerminalContainerRef,
    interruptTerminalInstance,
    pasteIntoTerminalInstance,
    runProjectScriptInTerminal,
    stopTerminalInstance,
  } = useTerminalViews({
    activeInstanceId,
    allowHomeDirectory,
    browserTabId,
    conversationId,
    isOpen,
    projectLabel,
    projectPath,
    automationContext: buildDockTerminalAutomationContext({ browserTabId, groupId: automationGroupId }),
    retentionScope: 'dock',
    scopeId,
    onSnapshotChange: handleTerminalSnapshotChange,
  })
  const focusActiveTerminal = React.useCallback(
    () => focusTerminalInstance(activeInstanceId),
    [activeInstanceId, focusTerminalInstance],
  )
  useConsumeTerminalFocusIntent({
    focus: focusActiveTerminal,
    focusRequestId,
    ready: isOpen,
  })
  useConsumeTerminalFocusIntent({
    focus: focusActiveTerminal,
    focusRequestId: localTerminalFocusRequestId,
    ready: isOpen,
  })

  const handleNewTerminal = React.useCallback(() => {
    createTerminal()
    requestLocalTerminalFocus()
  }, [createTerminal, requestLocalTerminalFocus])
  const handleSelectTerminal = React.useCallback((instanceId: string) => {
    setActiveInstanceId(instanceId)
    requestLocalTerminalFocus()
  }, [requestLocalTerminalFocus, setActiveInstanceId])
  const {
    finishTabReorder,
    handleTerminalTabPointerDown,
    handleTerminalTabPointerMove,
    isReorderingTabs,
    setTabElementRef,
    tabDragVisual,
    tabOrderKey,
  } = useTerminalTabReorder({
    setActiveInstanceId: handleSelectTerminal,
    setTabs,
    tabs,
  })
  const handleResizeStart = React.useCallback(() => {
    onResizeStateChange?.(true)
  }, [onResizeStateChange])
  const handleResizeEnd = React.useCallback(() => {
    onResizeStateChange?.(false)
  }, [onResizeStateChange])
  const { isDragging: isResizingTerminal, onPointerDown: onResizePointerDown } = useTerminalResizeHeight({
    height,
    onHeightChange,
    onResizeEnd: handleResizeEnd,
    onResizeStart: handleResizeStart,
  })

  const handleCloseTerminalTab = React.useCallback((tab: TerminalTab) => {
    const shouldRefocusTerminal = tab.instanceId === activeInstanceId && tabs.length > 1
    closeTerminalTab(tab, stopTerminalInstance)
    if (shouldRefocusTerminal) requestLocalTerminalFocus()
  }, [activeInstanceId, closeTerminalTab, requestLocalTerminalFocus, stopTerminalInstance, tabs.length])

  const closeActiveTerminalTab = React.useCallback(() => {
    const activeTab = tabs.find((tab) => tab.instanceId === activeInstanceId)
    if (!activeTab) return
    handleCloseTerminalTab(activeTab)
  }, [activeInstanceId, handleCloseTerminalTab, tabs])

  const interruptActiveTerminalCommand = React.useCallback(() => {
    const commandRunningByInstanceId = commandRunningByInstanceIdRef.current
    const targetInstanceId = commandRunningByInstanceId[activeInstanceId] === true
      ? activeInstanceId
      : Object.entries(commandRunningByInstanceId).find(([, running]) => running)?.[0]
    if (!targetInstanceId) return
    interruptTerminalInstance(targetInstanceId)
  }, [activeInstanceId, interruptTerminalInstance])

  runTerminalShortcutRef.current = (action) => {
    if (action === 'new-tab') {
      handleNewTerminal()
      return
    }
    closeActiveTerminalTab()
  }

  const handleFocusTerminal = React.useCallback(() => {
    focusActiveTerminal()
  }, [focusActiveTerminal])

  const handleRunProjectScript = React.useCallback(async (request: {
    kind: 'run'
    scriptId?: string
  }) => {
    requestLocalTerminalFocus()
    try {
      await runProjectScriptInTerminal(request, activeInstanceId)
    } catch (error) {
      console.warn('[terminal] failed to run project script:', error)
    }
  }, [activeInstanceId, requestLocalTerminalFocus, runProjectScriptInTerminal])

  React.useImperativeHandle(ref, () => ({
    closeActiveTerminalTab,
    focusTerminal: requestLocalTerminalFocus,
    interruptActiveTerminalCommand,
    newTerminal: handleNewTerminal,
    runProjectScript: handleRunProjectScript,
  }), [
    closeActiveTerminalTab,
    handleNewTerminal,
    handleRunProjectScript,
    interruptActiveTerminalCommand,
    requestLocalTerminalFocus,
  ])

  // The dock owns the tab's title/favicon only while it covers the page;
  // as a bottom dock the chat content stays the tab's identity.
  publishDisplayRef.current = () => {
    const display = displayTrackerRef.current.displayFor(activeInstanceId, isFullscreen && isOpen)
    if (!displayTrackerRef.current.shouldPublish(display)) return
    publishTerminalTabDisplayState(browserTabId, display)
  }

  React.useEffect(() => {
    publishDisplayRef.current()
  }, [activeInstanceId, browserTabId, isFullscreen, isOpen])

  React.useEffect(() => {
    const displayTracker = displayTrackerRef.current
    publishTerminalTabCommandRunning(
      browserTabId,
      Object.values(commandRunningByInstanceIdRef.current).some(Boolean),
    )
    return () => {
      publishTerminalTabCommandRunning(browserTabId, false)
      displayTracker.resetPublishDedupe()
      publishTerminalTabDisplayState(browserTabId, EMPTY_TERMINAL_TAB_DISPLAY)
    }
  }, [browserTabId])

  React.useEffect(() => {
    if (typeof window !== 'undefined' && window.contentViewPage) return undefined
    return registerTerminalTabCommandInterruptHandler(browserTabId, () => {
      interruptActiveTerminalCommand()
      return true
    })
  }, [browserTabId, interruptActiveTerminalCommand])

  React.useEffect(() => {
    onTerminalFocusChangeRef.current = onTerminalFocusChange
  }, [onTerminalFocusChange])

  const handleTerminalFocusChange = React.useCallback((focused: boolean) => {
    if (focused) {
      setFocusedTerminalShortcutScope({
        id: shortcutScopeId,
        run: (action) => runTerminalShortcutRef.current(action),
      })
    } else {
      clearFocusedTerminalShortcutScope(shortcutScopeId)
    }
    onTerminalFocusChangeRef.current?.(focused)
  }, [shortcutScopeId])

  const handleToggleFullscreen = React.useCallback(() => {
    setIsResizeHandleHovered(false)
    setIsFullscreen((current) => !current)
    requestLocalTerminalFocus()
  }, [requestLocalTerminalFocus])

  const handleOpenTerminalInSplit = React.useCallback((terminalInstanceId: string) => {
    if (!onOpenTerminalInSplit) return
    onOpenTerminalInSplit(terminalInstanceId, {
      terminalTabs: {
        tabs: tabs.map((tab) => ({ ...tab })),
        activeInstanceId: terminalInstanceId,
        nextOrdinal,
      },
      transferTerminalTabs: true,
    })
    resetTerminalDockTabs(tabsKey, createTerminalInstanceId())
    commandRunningByInstanceIdRef.current = {}
    publishTerminalTabCommandRunning(browserTabId, false)
    displayTrackerRef.current.clear()
    publishDisplayRef.current()
    onClose()
  }, [
    browserTabId,
    nextOrdinal,
    onClose,
    onOpenTerminalInSplit,
    tabs,
    tabsKey,
  ])

  React.useEffect(() => {
    if (!isResizingTerminal && !isResizeHandleHovered && !isReorderingTabs) return undefined
    const previous = document.body.style.cursor
    const previousUserSelect = document.body.style.userSelect
    const previousWebkitUserSelect = document.body.style.webkitUserSelect
    document.body.style.cursor = isResizingTerminal || isResizeHandleHovered ? 'row-resize' : previous
    document.body.style.userSelect = 'none'
    document.body.style.webkitUserSelect = 'none'
    return () => {
      document.body.style.cursor = previous
      document.body.style.userSelect = previousUserSelect
      document.body.style.webkitUserSelect = previousWebkitUserSelect
    }
  }, [isReorderingTabs, isResizeHandleHovered, isResizingTerminal])

  const title = projectLabel?.trim() || (projectPath ? projectPath.split('/').filter(Boolean).at(-1) ?? 'Project' : 'Project')
  const canStartTerminal = Boolean(projectPath?.trim() || allowHomeDirectory)

  React.useEffect(() => {
    if (isOpen) return
    setIsFullscreen(false)
    handleTerminalFocusChange(false)
  }, [handleTerminalFocusChange, isOpen])

  React.useEffect(() => {
    return () => {
      clearFocusedTerminalShortcutScope(shortcutScopeId)
      onTerminalFocusChangeRef.current?.(false)
    }
  }, [shortcutScopeId])

  if (!isOpen) return null

  return (
    <motion.section
      aria-label="Project terminal"
      className={`terminal-surface absolute inset-x-0 bottom-0 flex flex-col overflow-hidden border-t ${
        isFullscreen ? 'top-0 z-[60]' : 'z-30'
      } ${
        isOpen ? 'pointer-events-auto' : 'pointer-events-none'
      }`}
      style={isFullscreen ? { height: 'auto' } : { height }}
      initial={false}
      animate={{
        opacity: isOpen ? 1 : 0,
        y: isOpen ? 0 : 28,
        pointerEvents: isOpen ? 'auto' : 'none',
      }}
      transition={{ duration: reducedMotion ? 0 : TERMINAL_INTERACTION_DURATION_MS / 1000, ease: [0.22, 1, 0.36, 1] }}
      onPointerDownCapture={handleFocusTerminal}
      onFocusCapture={handleFocusTerminal}
    >
      {isOpen && !isFullscreen ? (
        <div
          role="separator"
          aria-label="Resize terminal"
          aria-orientation="horizontal"
          aria-valuemin={MIN_TERMINAL_HEIGHT_PX}
          aria-valuemax={MAX_TERMINAL_HEIGHT_PX}
          aria-valuenow={height}
          className="project-terminal-resize-handle group absolute inset-x-0 -top-2 z-10 h-4 cursor-row-resize"
          data-dragging={isResizingTerminal ? 'true' : 'false'}
          onPointerDown={(event) => {
            event.preventDefault()
            onResizePointerDown(event)
          }}
          onPointerEnter={() => setIsResizeHandleHovered(true)}
          onPointerLeave={() => setIsResizeHandleHovered(false)}
        >
          <div className="pointer-events-none absolute project-terminal-resize-affordance" />
        </div>
      ) : null}
      <TerminalTabsHeader
        activeInstanceId={activeInstanceId}
        isFullscreen={isFullscreen}
        layoutGroupId={`${scopeId}-${conversationId}-project-terminal-tabs`}
        onCloseTerminalTab={handleCloseTerminalTab}
        onFullscreenTerminal={handleToggleFullscreen}
        onMinimizeTerminal={onClose}
        onNewTerminal={handleNewTerminal}
        onOpenTerminalInSplit={handleOpenTerminalInSplit}
        onRunProjectScript={(request) => {
          void handleRunProjectScript(request)
        }}
        onSelectTerminal={handleSelectTerminal}
        onTabPointerCancel={finishTabReorder}
        onTabPointerDown={handleTerminalTabPointerDown}
        onTabPointerMove={handleTerminalTabPointerMove}
        onTabPointerUp={finishTabReorder}
        canStartTerminal={canStartTerminal}
        setTabElementRef={setTabElementRef}
        tabDragVisual={tabDragVisual}
        tabOrderKey={tabOrderKey}
        tabs={tabs}
        title={title}
        projectPath={projectPath}
      />
      <TerminalViewport
        activeInstanceId={activeInstanceId}
        canStartTerminal={canStartTerminal}
        onFocusTerminal={handleFocusTerminal}
        onPasteText={pasteIntoTerminalInstance}
        onTerminalFocusChange={handleTerminalFocusChange}
        getTerminalContainerRef={getTerminalContainerRef}
        tabs={tabs}
      />
    </motion.section>
  )
})
