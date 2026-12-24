import {
  decodeGroupId,
  decodeTabId,
  encodeGroupId,
  encodeTabId,
  RADIUS_AUTOMATION_EVENT_SCHEMA_VERSION,
  type RadiusAutomationCommand,
  type RadiusAutomationErrorCode,
  type RadiusAutomationEvent,
  type RadiusAutomationEventInput,
  type RadiusAutomationEventName,
  type RadiusAutomationEventScope,
} from '@sandbox-technologies/radius-cli/protocol'

export type AutomationEventWriter = {
  destroyed?: boolean
  write: (chunk: string) => unknown
}

export type AutomationEventFilters = {
  groupId?: string
  windowId?: string
}

type SnapshotGroup = Record<string, unknown> & {
  id: string
  tabIds: string[]
}

type SnapshotTab = Record<string, unknown> & {
  groupId: string | null
  id: string
  nativeId?: number
}

export type AutomationWorkspaceSnapshot = Record<string, unknown> & {
  activeTabId: string | null
  displayOrder: string[]
  groups: SnapshotGroup[]
  nativeOrder: string[]
  splits: unknown
  tabs: SnapshotTab[]
  workspaceRevision: number
}

export type AutomationEventSubscriber = {
  filters: AutomationEventFilters
  writer: AutomationEventWriter
}

export type AutomationEventSubscriptionResult =
  | { ok: true; subscriber: AutomationEventSubscriber }
  | { code: RadiusAutomationErrorCode; message: string; ok: false }

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

function stringValue(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.flatMap((entry) => typeof entry === 'string' && entry.length > 0 ? [entry] : [])
    : []
}

function uniqueSorted(values: Iterable<string>): string[] {
  return [...new Set(values)].sort((left, right) => left < right ? -1 : left > right ? 1 : 0)
}

function unique(values: Iterable<string>): string[] {
  return [...new Set(values)]
}

function canonicalTabId(value: unknown): string | null {
  const text = stringValue(value)
  const tabId = text ? decodeTabId(text) : null
  return tabId === null ? null : encodeTabId(tabId)
}

function canonicalGroupId(value: unknown): string | null {
  const text = stringValue(value)
  const groupId = text ? decodeGroupId(text) : null
  return groupId ? encodeGroupId(groupId) : null
}

function canonicalWindowId(value: unknown): string | null {
  const text = stringValue(value)
  if (!text) return null
  const match = /^(?:window_)?([1-9]\d*)$/.exec(text)
  return match ? `window_${match[1]}` : null
}

function snapshotGroup(value: unknown): SnapshotGroup | null {
  const candidate = record(value)
  const id = canonicalGroupId(candidate?.id)
  if (!candidate || !id) return null
  return {
    ...candidate,
    id,
    tabIds: unique(stringArray(candidate.tabIds).flatMap((entry) => canonicalTabId(entry) ?? [])),
  }
}

function snapshotTab(value: unknown): SnapshotTab | null {
  const candidate = record(value)
  const id = canonicalTabId(candidate?.id)
  if (!candidate || !id) return null
  const nativeId = typeof candidate.nativeId === 'number' && Number.isSafeInteger(candidate.nativeId)
    ? candidate.nativeId
    : decodeTabId(id) ?? undefined
  return {
    ...candidate,
    id,
    groupId: canonicalGroupId(candidate.groupId),
    ...(nativeId !== undefined ? { nativeId } : {}),
  }
}

export function automationWorkspaceSnapshot(value: unknown): AutomationWorkspaceSnapshot | null {
  const candidate = record(value)
  if (!candidate || !Array.isArray(candidate.groups) || !Array.isArray(candidate.tabs)) return null
  const workspaceRevision = Number(candidate.workspaceRevision)
  if (!Number.isFinite(workspaceRevision)) return null
  return {
    ...candidate,
    workspaceRevision,
    activeTabId: canonicalTabId(candidate.activeTabId),
    displayOrder: stringArray(candidate.displayOrder).flatMap((entry) => canonicalTabId(entry) ?? []),
    nativeOrder: stringArray(candidate.nativeOrder).flatMap((entry) => canonicalTabId(entry) ?? []),
    groups: candidate.groups.flatMap((entry) => snapshotGroup(entry) ?? []),
    tabs: candidate.tabs.flatMap((entry) => snapshotTab(entry) ?? []),
    splits: candidate.splits,
  }
}

function tabGroupId(snapshot: AutomationWorkspaceSnapshot | null, tabId: string): string | null {
  const tab = snapshot?.tabs.find((candidate) => candidate.id === tabId)
  if (tab?.groupId) return tab.groupId
  return snapshot?.groups.find((group) => group.tabIds.includes(tabId))?.id ?? null
}

function allSnapshotTabIds(snapshot: AutomationWorkspaceSnapshot): string[] {
  return uniqueSorted([
    ...snapshot.displayOrder,
    ...snapshot.nativeOrder,
    ...snapshot.tabs.map((tab) => tab.id),
    ...snapshot.groups.flatMap((group) => group.tabIds),
  ])
}

function allSnapshotGroupIds(snapshot: AutomationWorkspaceSnapshot): string[] {
  return uniqueSorted(snapshot.groups.map((group) => group.id))
}

function stableValue(value: unknown): string {
  return JSON.stringify(value)
}

function groupMetadata(group: SnapshotGroup | undefined): Record<string, unknown> | undefined {
  if (!group) return undefined
  const { tabIds: _tabIds, ...metadata } = group
  return metadata
}

function changedOrderedIds(previous: readonly string[], next: readonly string[]): string[] {
  const previousIndex = new Map(previous.map((id, index) => [id, index]))
  const nextIndex = new Map(next.map((id, index) => [id, index]))
  return uniqueSorted([...previous, ...next].filter((id) => previousIndex.get(id) !== nextIndex.get(id)))
}

type SplitRecord = {
  signature: string
  tabIds: string[]
}

function splitRecords(value: unknown): Map<string, SplitRecord> {
  const result = new Map<string, SplitRecord>()
  const state = record(value)
  const slots = Array.isArray(state?.slots) ? state.slots : []
  const visit = (candidate: unknown): string[] => {
    const node = record(candidate)
    if (!node) return []
    if (node.kind === 'leaf') {
      const tabId = typeof node.tabId === 'number'
        ? encodeTabId(node.tabId)
        : canonicalTabId(node.tabId)
      return tabId ? [tabId] : []
    }
    if (node.kind !== 'split' || !Array.isArray(node.children)) return []
    const childTabIds = node.children.map(visit)
    const tabIds = uniqueSorted(childTabIds.flat())
    const id = stringValue(node.id)
    if (id) {
      result.set(`split:${id}`, {
        signature: stableValue({
          axis: node.axis,
          children: node.children.map((child) => {
            const entry = record(child)
            return entry?.kind === 'leaf'
              ? { kind: 'leaf', tabId: entry.tabId }
              : { kind: entry?.kind, id: entry?.id }
          }),
          sizes: node.sizes,
          metadata: node.metadata,
        }),
        tabIds,
      })
    }
    return tabIds
  }
  for (const slotValue of slots) {
    const slot = record(slotValue)
    if (!slot) continue
    const tabIds = visit(slot.root)
    const id = stringValue(slot.id)
    if (id) {
      const root = record(slot.root)
      result.set(`slot:${id}`, {
        signature: stableValue({ root: { kind: root?.kind, id: root?.id, tabId: root?.tabId }, metadata: slot.metadata }),
        tabIds,
      })
    }
  }
  return result
}

function focusedSplitTabId(value: unknown, cellId: unknown): string | null {
  const target = stringValue(cellId)
  if (!target) return null
  let found: string | null = null
  const visit = (candidate: unknown): void => {
    if (found) return
    const node = record(candidate)
    if (!node) return
    if (node.kind === 'leaf' && node.id === target) {
      found = typeof node.tabId === 'number' ? encodeTabId(node.tabId) : canonicalTabId(node.tabId)
      return
    }
    if (Array.isArray(node.children)) node.children.forEach(visit)
  }
  const state = record(value)
  if (Array.isArray(state?.slots)) state.slots.forEach((slot) => visit(record(slot)?.root))
  return found
}

function changedSplitTabIds(previous: unknown, next: unknown): string[] {
  const changed = new Set<string>()
  const before = splitRecords(previous)
  const after = splitRecords(next)
  for (const key of uniqueSorted([...before.keys(), ...after.keys()])) {
    const previousRecord = before.get(key)
    const nextRecord = after.get(key)
    if (previousRecord?.signature === nextRecord?.signature) continue
    previousRecord?.tabIds.forEach((id) => changed.add(id))
    nextRecord?.tabIds.forEach((id) => changed.add(id))
  }
  const previousState = record(previous)
  const nextState = record(next)
  if (previousState?.activeSlotId !== nextState?.activeSlotId) {
    before.get(`slot:${String(previousState?.activeSlotId)}`)?.tabIds.forEach((id) => changed.add(id))
    after.get(`slot:${String(nextState?.activeSlotId)}`)?.tabIds.forEach((id) => changed.add(id))
  }
  if (previousState?.focusedCellId !== nextState?.focusedCellId) {
    const previousTabId = focusedSplitTabId(previous, previousState?.focusedCellId)
    const nextTabId = focusedSplitTabId(next, nextState?.focusedCellId)
    if (previousTabId) changed.add(previousTabId)
    if (nextTabId) changed.add(nextTabId)
  }
  return uniqueSorted(changed)
}

export function changedWorkspaceScope(
  instanceId: string,
  windowId: string,
  previous: AutomationWorkspaceSnapshot | null,
  next: AutomationWorkspaceSnapshot,
): RadiusAutomationEventScope {
  if (!previous) {
    return normalizeEventScope(instanceId, {
      windowId,
      groupIds: allSnapshotGroupIds(next),
      tabIds: allSnapshotTabIds(next),
    })
  }

  const changedTabIds = new Set<string>()
  const changedGroupIds = new Set<string>()
  const previousTabs = new Map(previous.tabs.map((tab) => [tab.id, tab]))
  const nextTabs = new Map(next.tabs.map((tab) => [tab.id, tab]))
  const previousGroups = new Map(previous.groups.map((group) => [group.id, group]))
  const nextGroups = new Map(next.groups.map((group) => [group.id, group]))

  for (const id of uniqueSorted([...previousTabs.keys(), ...nextTabs.keys()])) {
    if (stableValue(previousTabs.get(id)) !== stableValue(nextTabs.get(id))) changedTabIds.add(id)
  }
  changedOrderedIds(previous.displayOrder, next.displayOrder).forEach((id) => changedTabIds.add(id))
  changedOrderedIds(previous.nativeOrder, next.nativeOrder).forEach((id) => changedTabIds.add(id))
  if (previous.activeTabId !== next.activeTabId) {
    if (previous.activeTabId) changedTabIds.add(previous.activeTabId)
    if (next.activeTabId) changedTabIds.add(next.activeTabId)
  }

  for (const id of uniqueSorted([...previousGroups.keys(), ...nextGroups.keys()])) {
    const before = previousGroups.get(id)
    const after = nextGroups.get(id)
    const membershipChanged = stableValue(before?.tabIds) !== stableValue(after?.tabIds)
    const metadataChanged = stableValue(groupMetadata(before)) !== stableValue(groupMetadata(after))
    if (!membershipChanged && !metadataChanged) continue
    changedGroupIds.add(id)
    if (membershipChanged) {
      changedOrderedIds(before?.tabIds ?? [], after?.tabIds ?? []).forEach((tabId) => changedTabIds.add(tabId))
    }
  }

  if (stableValue(previous.splits) !== stableValue(next.splits)) {
    changedSplitTabIds(previous.splits, next.splits).forEach((id) => changedTabIds.add(id))
  }

  for (const tabId of changedTabIds) {
    const beforeGroup = tabGroupId(previous, tabId)
    const afterGroup = tabGroupId(next, tabId)
    if (beforeGroup) changedGroupIds.add(beforeGroup)
    if (afterGroup) changedGroupIds.add(afterGroup)
  }

  return normalizeEventScope(instanceId, {
    windowId,
    groupIds: [...changedGroupIds],
    tabIds: [...changedTabIds],
  })
}

export function normalizeEventScope(
  instanceId: string,
  scope: Partial<RadiusAutomationEventScope> = {},
): RadiusAutomationEventScope {
  const windowId = canonicalWindowId(scope.windowId)
  return {
    instanceId,
    groupIds: uniqueSorted((scope.groupIds ?? []).flatMap((id) => canonicalGroupId(id) ?? [])),
    tabIds: uniqueSorted((scope.tabIds ?? []).flatMap((id) => canonicalTabId(id) ?? [])),
    ...(windowId ? { windowId } : {}),
  }
}

function commandTabIds(command: RadiusAutomationCommand): string[] {
  const ids = new Set<string>()
  const add = (value: unknown) => {
    const id = canonicalTabId(value)
    if (id) ids.add(id)
  }
  const options = command.options ?? {}
  add(options.tabId)
  add(options.anchorTabId)
  add(options.targetTabId)
  if (command.resource === 'tab' && command.verb !== 'open') {
    add(command.subject)
    command.values?.forEach(add)
  }
  return uniqueSorted(ids)
}

function commandGroupIds(command: RadiusAutomationCommand): string[] {
  const ids = new Set<string>()
  const add = (value: unknown) => {
    const id = canonicalGroupId(value)
    if (id) ids.add(id)
  }
  add(command.options?.groupId)
  if (command.resource === 'group' && command.verb !== 'create') add(command.subject)
  return uniqueSorted(ids)
}

export function commandEventScope(
  instanceId: string,
  windowId: string | undefined,
  command: RadiusAutomationCommand,
  snapshot: AutomationWorkspaceSnapshot | null,
): RadiusAutomationEventScope {
  const tabIds = commandTabIds(command)
  const groupIds = new Set(commandGroupIds(command))
  tabIds.forEach((tabId) => {
    const groupId = tabGroupId(snapshot, tabId)
    if (groupId) groupIds.add(groupId)
  })
  return normalizeEventScope(instanceId, {
    ...(windowId ? { windowId } : {}),
    groupIds: [...groupIds],
    tabIds,
  })
}

export function scopeWithCommandResult(
  instanceId: string,
  scope: RadiusAutomationEventScope,
  value: unknown,
  snapshot: AutomationWorkspaceSnapshot | null,
): RadiusAutomationEventScope {
  const groupIds = new Set(scope.groupIds)
  const tabIds = new Set(scope.tabIds)
  const addId = (candidate: unknown) => {
    const text = stringValue(candidate)
    if (!text) return
    const tabId = /^(?:tab_)?[1-9]\d*$/.test(text) ? canonicalTabId(text) : null
    if (tabId) {
      tabIds.add(tabId)
      const groupId = tabGroupId(snapshot, tabId)
      if (groupId) groupIds.add(groupId)
      return
    }
    const groupId = text.startsWith('group_') ? canonicalGroupId(text) : null
    if (groupId) groupIds.add(groupId)
  }
  const visit = (candidate: unknown): void => {
    if (Array.isArray(candidate)) {
      candidate.forEach(visit)
      return
    }
    const entry = record(candidate)
    if (!entry) return
    addId(entry.id)
    addId(entry.tabId)
    addId(entry.groupId)
    if (Array.isArray(entry.closedTabIds)) entry.closedTabIds.forEach(addId)
    if (Array.isArray(entry.movedTabIds)) entry.movedTabIds.forEach(addId)
    Object.entries(entry).forEach(([key, nested]) => {
      if (!['id', 'tabId', 'groupId', 'closedTabIds'].includes(key)) visit(nested)
    })
  }
  visit(value)
  return normalizeEventScope(instanceId, {
    ...scope,
    groupIds: [...groupIds],
    tabIds: [...tabIds],
  })
}

function projectSplitNode(value: unknown, allowedNativeIds: ReadonlySet<number>): unknown | null {
  const node = record(value)
  if (!node) return null
  if (node.kind === 'leaf') {
    const tabId = Number(node.tabId)
    return Number.isSafeInteger(tabId) && allowedNativeIds.has(tabId) ? node : null
  }
  if (node.kind !== 'split' || !Array.isArray(node.children)) return null
  const children = node.children.flatMap((child, index) => {
    const projected = projectSplitNode(child, allowedNativeIds)
    return projected ? [{ index, node: projected }] : []
  })
  if (children.length === 0) return null
  if (children.length === 1) return children[0].node
  const sizes = Array.isArray(node.sizes) && node.sizes.length === node.children.length
    ? children.map(({ index }) => Number(node.sizes?.[index]))
    : null
  const sizeTotal = sizes?.reduce((sum, size) => Number.isFinite(size) ? sum + size : sum, 0) ?? 0
  return {
    ...node,
    children: children.map((child) => child.node),
    ...(sizes && sizeTotal > 0 ? { sizes: sizes.map((size) => size / sizeTotal) } : { sizes: undefined }),
  }
}

function projectedSplits(snapshot: AutomationWorkspaceSnapshot, tabIds: ReadonlySet<string>): unknown {
  const splits = record(snapshot.splits)
  if (!splits || !Array.isArray(splits.slots)) return snapshot.splits
  const allowedNativeIds = new Set(snapshot.tabs.flatMap((tab) =>
    tabIds.has(tab.id) && typeof tab.nativeId === 'number' ? [tab.nativeId] : []))
  const retainedCellIds = new Set<string>()
  const visitIds = (value: unknown): void => {
    const entry = record(value)
    if (!entry) return
    const id = stringValue(entry.id)
    if (id) retainedCellIds.add(id)
    if (Array.isArray(entry.children)) entry.children.forEach(visitIds)
  }
  const slots = splits.slots.flatMap((slotValue) => {
    const slot = record(slotValue)
    if (!slot) return []
    const root = projectSplitNode(slot.root, allowedNativeIds)
    if (!root) return []
    visitIds(root)
    return [{ ...slot, root }]
  })
  const retainedSlotIds = new Set(slots.flatMap((slot) => stringValue(slot.id) ?? []))
  return {
    ...splits,
    slots,
    activeSlotId: retainedSlotIds.has(String(splits.activeSlotId)) ? splits.activeSlotId : null,
    focusedCellId: retainedCellIds.has(String(splits.focusedCellId)) ? splits.focusedCellId : null,
  }
}

export function projectWorkspaceSnapshotToGroup(
  snapshot: AutomationWorkspaceSnapshot,
  groupId: string,
): AutomationWorkspaceSnapshot | null {
  const canonicalId = canonicalGroupId(groupId)
  const group = canonicalId ? snapshot.groups.find((candidate) => candidate.id === canonicalId) : null
  if (!group) return null
  const tabIds = new Set(group.tabIds)
  return {
    ...snapshot,
    activeTabId: snapshot.activeTabId && tabIds.has(snapshot.activeTabId) ? snapshot.activeTabId : null,
    displayOrder: snapshot.displayOrder.filter((id) => tabIds.has(id)),
    nativeOrder: snapshot.nativeOrder.filter((id) => tabIds.has(id)),
    groups: [group],
    tabs: snapshot.tabs.filter((tab) => tabIds.has(tab.id)),
    splits: projectedSplits(snapshot, tabIds),
  }
}

function eventMatchesFilters(event: RadiusAutomationEvent, filters: AutomationEventFilters): boolean {
  if (filters.windowId && event.scope.windowId !== filters.windowId) return false
  if (filters.groupId && !event.scope.groupIds.includes(filters.groupId)) return false
  return true
}

function eventForSubscriber(
  event: RadiusAutomationEvent,
  subscriber: AutomationEventSubscriber,
): RadiusAutomationEvent {
  if (!subscriber.filters.groupId || !event.event.startsWith('workspace.')) return event
  const snapshot = automationWorkspaceSnapshot(event.payload)
  const projected = snapshot
    ? projectWorkspaceSnapshotToGroup(snapshot, subscriber.filters.groupId) ?? {
        ...snapshot,
        activeTabId: null,
        displayOrder: [],
        nativeOrder: [],
        groups: [],
        tabs: [],
        splits: projectedSplits(snapshot, new Set()),
      }
    : null
  return projected ? { ...event, payload: projected } : event
}

export class RadiusAutomationEventBroker {
  private readonly instanceId: string
  private readonly snapshots = new Map<string, AutomationWorkspaceSnapshot>()
  private readonly subscribers = new Set<AutomationEventSubscriber>()

  constructor(instanceId: string) {
    this.instanceId = instanceId
  }

  snapshotForWindow(windowId: string | undefined): AutomationWorkspaceSnapshot | null {
    return windowId ? this.snapshots.get(windowId) ?? null : null
  }

  addSubscriber(
    filtersValue: Record<string, unknown>,
    writer: AutomationEventWriter,
  ): AutomationEventSubscriptionResult {
    const requestedWindow = stringValue(filtersValue.windowId)
    const windowId = requestedWindow ? canonicalWindowId(requestedWindow) : null
    if (requestedWindow && (!windowId || !this.snapshots.has(windowId))) {
      return { ok: false, code: 'WINDOW_NOT_FOUND', message: `Window ${requestedWindow} was not found` }
    }
    const requestedGroup = stringValue(filtersValue.groupId)
    const groupId = requestedGroup ? canonicalGroupId(requestedGroup) : null
    const candidateSnapshots = windowId
      ? [this.snapshots.get(windowId)].flatMap((snapshot) => snapshot ? [snapshot] : [])
      : [...this.snapshots.values()]
    if (requestedGroup && (!groupId || !candidateSnapshots.some((snapshot) =>
      snapshot.groups.some((group) => group.id === groupId)))) {
      return { ok: false, code: 'GROUP_NOT_FOUND', message: `Group ${requestedGroup} was not found` }
    }
    for (const existing of this.subscribers) {
      if (existing.writer.destroyed) this.subscribers.delete(existing)
    }
    const subscriber: AutomationEventSubscriber = {
      filters: {
        ...(windowId ? { windowId } : {}),
        ...(groupId ? { groupId } : {}),
      },
      writer,
    }
    this.subscribers.add(subscriber)
    return { ok: true, subscriber }
  }

  writeInitialSnapshots(subscriber: AutomationEventSubscriber, timestamp = new Date().toISOString()): void {
    if (subscriber.writer.destroyed) {
      this.subscribers.delete(subscriber)
      return
    }
    const snapshots = [...this.snapshots.entries()]
      .filter(([windowId, snapshot]) => {
        if (subscriber.filters.windowId && windowId !== subscriber.filters.windowId) return false
        if (subscriber.filters.groupId && !snapshot.groups.some((group) => group.id === subscriber.filters.groupId)) {
          return false
        }
        return true
      })
      .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    for (const [windowId, snapshot] of snapshots) {
      const deliveredSnapshot = subscriber.filters.groupId
        ? projectWorkspaceSnapshotToGroup(snapshot, subscriber.filters.groupId)
        : snapshot
      if (!deliveredSnapshot) continue
      const event = this.normalize({ event: 'workspace.snapshot', payload: deliveredSnapshot, timestamp }, {
        windowId,
        groupIds: allSnapshotGroupIds(deliveredSnapshot),
        tabIds: allSnapshotTabIds(deliveredSnapshot),
      })
      if (!this.write(subscriber, event)) return
    }
  }

  removeWriter(writer: AutomationEventWriter): void {
    for (const subscriber of this.subscribers) {
      if (subscriber.writer === writer) this.subscribers.delete(subscriber)
    }
  }

  clear(): void {
    this.snapshots.clear()
    this.subscribers.clear()
  }

  forgetWindow(windowId: string): void {
    this.snapshots.delete(windowId)
  }

  pruneWindows(liveWindowIds: ReadonlySet<string>): void {
    for (const windowId of this.snapshots.keys()) {
      if (!liveWindowIds.has(windowId)) this.snapshots.delete(windowId)
    }
  }

  publish(input: RadiusAutomationEventInput, scope: Partial<RadiusAutomationEventScope> = {}): RadiusAutomationEvent {
    const event = this.normalize(input, {
      ...(input.windowId ? { windowId: input.windowId } : {}),
      ...scope,
    })
    for (const subscriber of [...this.subscribers]) {
      if (!this.subscribers.has(subscriber)) continue
      if (subscriber.writer.destroyed) {
        this.subscribers.delete(subscriber)
        continue
      }
      if (!eventMatchesFilters(event, subscriber.filters)) continue
      this.write(subscriber, event)
    }
    return event
  }

  publishRendererEvent(windowId: string, input: RadiusAutomationEventInput): RadiusAutomationEvent {
    const snapshot = automationWorkspaceSnapshot(input.payload)
    const previous = this.snapshots.get(windowId) ?? null
    const scope = snapshot
      ? input.event === 'workspace.changed'
        ? changedWorkspaceScope(this.instanceId, windowId, previous, snapshot)
        : normalizeEventScope(this.instanceId, {
            windowId,
            groupIds: allSnapshotGroupIds(snapshot),
            tabIds: allSnapshotTabIds(snapshot),
          })
      : normalizeEventScope(this.instanceId, { windowId })
    if (snapshot) this.snapshots.set(windowId, snapshot)
    return this.publish(input, scope)
  }

  private normalize(
    input: { event: RadiusAutomationEventName; payload: unknown; timestamp: string; windowId?: string },
    scope: Partial<RadiusAutomationEventScope>,
  ): RadiusAutomationEvent {
    const normalizedScope = normalizeEventScope(this.instanceId, scope)
    return {
      schemaVersion: RADIUS_AUTOMATION_EVENT_SCHEMA_VERSION,
      event: input.event,
      timestamp: input.timestamp,
      scope: normalizedScope,
      ...(normalizedScope.windowId ? { windowId: normalizedScope.windowId } : {}),
      payload: input.payload,
    }
  }

  private write(subscriber: AutomationEventSubscriber, event: RadiusAutomationEvent): boolean {
    if (subscriber.writer.destroyed) {
      this.subscribers.delete(subscriber)
      return false
    }
    const projected = eventForSubscriber(event, subscriber)
    try {
      subscriber.writer.write(`${JSON.stringify(projected)}\n`)
      if (subscriber.writer.destroyed) {
        this.subscribers.delete(subscriber)
        return false
      }
      return true
    } catch {
      this.subscribers.delete(subscriber)
      return false
    }
  }
}
