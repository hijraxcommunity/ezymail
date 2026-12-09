'use client'

import { useEffect, useCallback, useRef, useState } from 'react'
import {
  RefreshCw,
  Archive,
  Trash2,
  Mail,
  MailOpen,
  ArchiveRestore,
  X,
  Search,
  Clock,
  CalendarClock,
} from 'lucide-react'
import { format, isToday, isYesterday, isAfter, startOfWeek } from 'date-fns'
import { toast } from 'sonner'
import { motion, AnimatePresence } from 'framer-motion'
import { Checkbox } from '@/components/ui/checkbox'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { useAppStore, type Label } from '@/store/use-app-store'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { EmailCard } from './email-card'
import { EmailListSkeleton } from '@/components/shared/loading-skeleton'
import { FolderEmptyState } from '@/components/shared/empty-state'

export function EmailList() {
  const {
    isAuthenticated,
    currentFolder,
    emails,
    searchResults,
    selectedEmailId,
    isLoading,
    currentPage,
    totalEmails,
    selectedEmailIds,
    searchQuery,
    searchTotal,
    searchOperators,
    settingsView,
    contactsView,
    adminView,
    setSelectedEmailId,
    setEmails,
    appendEmails,
    labelFilter,
    labels,
    setLabelFilter,
    setIsLoading,
    setCurrentPage,
    setTotalEmails,
    selectAllEmails,
    clearSelection,
    toggleSelectEmail,
    deleteSelected,
    removeEmail,
    archiveSelected,
    markSelectedRead,
    setSearchQuery,
    setCurrentFolder,
    setSearchResults,
    setSearchTotal,
    setSearchOperators,
    scrollPositions,
    setScrollPosition,
  } = useAppStore()

  // Pull-to-refresh state
  const [pullDistance, setPullDistance] = useState(0)
  const [isRefreshing, setIsRefreshing] = useState(false)
  const [showBulkDeleteConfirm, setShowBulkDeleteConfirm] = useState(false)
  const [showEmptyTrashConfirm, setShowEmptyTrashConfirm] = useState(false)
  const touchStartY = useRef<number | null>(null)
  const scrollContainerRef = useRef<HTMLDivElement>(null)
  const scrollSaveRafRef = useRef<number | null>(null)
  // Gmail-style infinite scroll: older messages auto-append as the user scrolls
  const sentinelRef = useRef<HTMLDivElement | null>(null)
  const isLoadingMoreRef = useRef(false) // guards the setPage → fetch gap
  const [noMore, setNoMore] = useState(false) // older history exhausted for this folder (state, not a ref: the render path reads it to compute hasMore — F-68 refs rule)
  const maxPageLoadedRef = useRef(0) // highest page fetched for this folder
  const lastLoadErrorAtRef = useRef(0) // throttle auto-retries after a failure
  // Floating loader pill: stays visible for a minimum window so fast loads
  // and instantly-failing requests still give perceptible Gmail-style feedback
  const [showLoaderPill, setShowLoaderPill] = useState(false)
  const loaderHideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const prevListLoadingRef = useRef(false)
  // Auto-recovery when a load-older fetch fails (flaky network): the same page
  // is retried after the backoff window so the list can never get stuck silent
  const autoRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const autoRetriesRef = useRef(0)

  const fetchEmails = useCallback(async () => {
    if (!isAuthenticated) return
    if (currentFolder === 'search') {
      setIsLoading(false)
      return
    }
    // A new fetch cycle invalidates any pending load-more trigger
    isLoadingMoreRef.current = false
    if (autoRetryTimerRef.current) {
      clearTimeout(autoRetryTimerRef.current)
      autoRetryTimerRef.current = null
    }
    // Page 1 replaces the list (fresh view); deeper pages APPEND to it so
    // previously loaded messages (and the user's scroll position) are kept
    const append = currentPage > 1
    let failed = false
    setIsLoading(true)
    try {
      const params = new URLSearchParams()
      params.set('folder', currentFolder === 'folder' ? 'custom' : currentFolder)
      params.set('page', String(currentPage))
      params.set('limit', '20')
      // D2 (Batch 9): honor the sidebar label filter (inbox view only)
      const activeLabel = useAppStore.getState().labelFilter
      if (activeLabel && currentFolder === 'inbox') params.set('label', activeLabel)
      const res = await fetch(`/api/emails?${params}`)
      const data = await res.json()
      if (res.ok) {
        // D2 (Batch 9): refresh the label map for every fetched row so the
        // card chips (and the detail chips) render from one source.
        const mapBatch = { ...useAppStore.getState().emailLabelsMap }
        for (const row of (data.emails || []) as Array<{ id: string; labels?: Label[] }>) {
          mapBatch[row.id] = row.labels || []
        }
        useAppStore.setState({ emailLabelsMap: mapBatch })
        if (append) {
          const added = appendEmails(data.emails || [])
          if (currentPage > maxPageLoadedRef.current) {
            maxPageLoadedRef.current = currentPage
            // A brand-new page that yielded nothing new means older history
            // is exhausted (server thread-grouping can shrink pages)
            if (added === 0) setNoMore(true)
          }
        } else {
          maxPageLoadedRef.current = 1
          setNoMore(false)
          setEmails(data.emails || [])
        }
        setTotalEmails(data.total || 0)
      } else {
        failed = true
        lastLoadErrorAtRef.current = Date.now()
      }
    } catch {
      failed = true
      lastLoadErrorAtRef.current = Date.now()
      toast.error('Failed to load emails')
    } finally {
      setIsLoading(false)
      if (append && failed) {
        // A failed load-older must not leave the list silently stuck: retry
        // the same page after the backoff window (bounded, so a permanently
        // broken folder cannot turn into a request storm)
        if (autoRetriesRef.current < 5) {
          autoRetriesRef.current += 1
          if (autoRetryTimerRef.current) clearTimeout(autoRetryTimerRef.current)
          autoRetryTimerRef.current = setTimeout(() => {
            autoRetryTimerRef.current = null
            void fetchEmailsRef.current?.()
          }, 2500)
        }
      } else if (!failed) {
        autoRetriesRef.current = 0
      }
      if (!append) {
        // PRD 5.2: Restore scroll position (page-1 loads only — appends must
        // never move the viewport while the user is reading)
        const saved = scrollPositions[currentFolder]
        if (saved && saved > 0 && scrollContainerRef.current) {
          requestAnimationFrame(() => {
            scrollContainerRef.current?.scrollTo(0, saved)
          })
        }
      }
    }
  }, [
    isAuthenticated,
    currentFolder,
    currentPage,
    appendEmails,
    setEmails,
    setIsLoading,
    setTotalEmails,
  ])

  // F-68 set-state-in-effect: fetchEmails flips its loading flags before its
  // first await. Scheduling the kickoff on a MICROTASK keeps the load starting
  // before the next paint (identical visual behavior) while no setState runs
  // synchronously inside the effect body.
  useEffect(() => {
    queueMicrotask(() => void fetchEmails())
  }, [fetchEmails])
  // Latest-ref handle so the auto-retry can re-run the current fetch cycle.
  // The assignment runs at COMMIT time (effect), not render — readers are all
  // timers/handlers, so the one-frame delay is unobservable (F-68 refs rule).
  const fetchEmailsRef = useRef<(() => Promise<void>) | null>(null)
  useEffect(() => {
    fetchEmailsRef.current = fetchEmails
  })

  // ─── Auto-refresh when navigating back from an opened email ──────────────
  // Refetches the list so newly arrived emails appear without a manual reload
  const prevSelectedRef = useRef(selectedEmailId)
  useEffect(() => {
    if (prevSelectedRef.current && !selectedEmailId) {
      fetchEmails()
    }
    prevSelectedRef.current = selectedEmailId
  }, [selectedEmailId, fetchEmails])

  // ─── Auto-refresh when returning from another in-app page ────────────────
  // Covers settings / contacts / admin panels: refetch when the overlay page
  // closes so newly arrived emails are visible without a manual reload
  const prevOverlayRef = useRef(false)
  useEffect(() => {
    const overlayOpen = Boolean(settingsView || contactsView || adminView)
    if (prevOverlayRef.current && !overlayOpen) {
      fetchEmails()
    }
    prevOverlayRef.current = overlayOpen
  }, [settingsView, contactsView, adminView, fetchEmails])

  // ─── Auto-refresh when the browser tab becomes visible again ─────────────
  // Owner request 2026-11-08: switching from another tab back to EzyMail must
  // refresh the app itself (Gmail-style). Runs the list's OWN fetch cycle —
  // page-1 replace with the normal loader pill — so anything that arrived
  // while the tab was hidden is on screen the moment the user returns.
  // Throttled to one refresh per 15s and skipped on paginated views (page>1):
  // there the silent page-1 merge from the notification poll adds the new
  // mail without wiping the loaded history.
  const lastVisibleRefreshRef = useRef(0)
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return
      if (Date.now() - lastVisibleRefreshRef.current < 15000) return
      lastVisibleRefreshRef.current = Date.now()
      if (useAppStore.getState().currentPage === 1) {
        void fetchEmailsRef.current?.()
      }
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [])

  // ─── Explicit refresh (button / pull-to-refresh) ──────────────────────
  // Reloads from the newest page like Gmail: pagination resets to page 1 and
  // the stale deep-scroll memory is cleared so the viewport is not yanked
  const refreshFromTop = async () => {
    if (currentFolder === 'search') return
    setNoMore(false)
    scrollContainerRef.current?.scrollTo(0, 0)
    if (currentPage !== 1) {
      setScrollPosition(currentFolder, 0)
      setCurrentPage(1) // effect refetches page 1 and replaces the list
    } else {
      await fetchEmails()
    }
  }

  // Pull-to-refresh touch handlers
  const handleTouchStart = (e: React.TouchEvent) => {
    const scrollTop = scrollContainerRef.current?.scrollTop || 0
    if (scrollTop <= 0) {
      touchStartY.current = e.touches[0].clientY
    }
  }

  const handleTouchMove = (e: React.TouchEvent) => {
    if (touchStartY.current === null) return
    const scrollTop = scrollContainerRef.current?.scrollTop || 0
    if (scrollTop > 0) {
      touchStartY.current = null
      setPullDistance(0)
      return
    }
    const delta = e.touches[0].clientY - touchStartY.current
    if (delta > 0) {
      setPullDistance(Math.min(delta * 0.4, 100))
    }
  }

  const handleTouchEnd = async () => {
    if (pullDistance > 60 && !isRefreshing) {
      setIsRefreshing(true)
      setPullDistance(0)
      touchStartY.current = null
      await refreshFromTop()
      toast.success('Emails refreshed')
      setIsRefreshing(false)
    } else {
      setPullDistance(0)
      touchStartY.current = null
    }
  }

  // Clear search
  const handleClearSearch = () => {
    setSearchQuery('')
    setSearchResults([])
    setSearchTotal(0)
    setSearchOperators(null)
    setCurrentFolder('inbox')
  }

  // Compute display emails
  let displayEmails =
    currentFolder === 'search'
      ? searchResults
      : currentFolder === 'starred'
        ? emails.filter((e) => e.isStarred)
        : emails
  displayEmails = [...displayEmails].sort(
    (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
  )
  const isSearch = currentFolder === 'search'
  const hasMore = !isSearch && !noMore && currentPage * 20 < totalEmails
  const selectedCount = selectedEmailIds.size
  const allSelected =
    displayEmails.length > 0 &&
    displayEmails.every((e) => selectedEmailIds.has(e.id))

  // ─── Gmail-style infinite scroll ─────────────────────────────────────────
  // A sentinel below the last card auto-loads the next page shortly before
  // the user reaches the bottom, so older messages appear seamlessly
  useEffect(() => {
    const el = sentinelRef.current
    const root = scrollContainerRef.current
    if (!el || !root || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return
        if (isLoading || isLoadingMoreRef.current) return
        if (!hasMore) return
        // Back off briefly after a failed load to avoid a request storm
        if (Date.now() - lastLoadErrorAtRef.current < 2000) return
        isLoadingMoreRef.current = true
        setCurrentPage(currentPage + 1)
      },
      { root, rootMargin: '600px 0px' }
    )
    observer.observe(el)
    return () => observer.disconnect()
  }, [hasMore, isLoading, currentPage, currentFolder, displayEmails.length, setCurrentPage])

  // ─── Floating loader (scroll-load only) ─────────────────────────────
  // Shows ONLY while older messages are being appended on scroll — never for
  // folder switches, refreshes or returning from an email. Stays visible for
  // a short grace period so fast or instantly-failing fetches still give the
  // user a perceptible "wait, loading older mail" signal
  useEffect(() => {
    const loading = isLoading && emails.length > 0 && currentPage > 1
    if (loading) {
      if (loaderHideTimerRef.current) {
        clearTimeout(loaderHideTimerRef.current)
        loaderHideTimerRef.current = null
      }
      // Microtask-deferred (not synchronous): same paint timing, no sync
      // setState in the effect body (F-68 set-state-in-effect).
      queueMicrotask(() => setShowLoaderPill(true))
    } else if (prevListLoadingRef.current) {
      loaderHideTimerRef.current = setTimeout(() => {
        loaderHideTimerRef.current = null
        setShowLoaderPill(false)
      }, 800)
    }
    prevListLoadingRef.current = loading
  }, [isLoading, emails.length, currentPage])

  // Clear pending loader/auto-retry timers when the list unmounts
  useEffect(
    () => () => {
      if (loaderHideTimerRef.current) clearTimeout(loaderHideTimerRef.current)
      if (autoRetryTimerRef.current) clearTimeout(autoRetryTimerRef.current)
    },
    []
  )

  // Bulk actions
  const handleBulkDelete = async () => {
    setShowBulkDeleteConfirm(false)
    const deleted = deleteSelected()
    const movedIds = new Set<string>()
    let failures = 0
    try {
      await Promise.all(
        deleted.map(async (e) => {
          // Global deletion contract: a DRAFT selected on the Drafts page
          // moves to Trash with ?trash=1 (restorable as a draft) — plain
          // DELETE would hard-discard it. Every other row uses the plain
          // conversation move.
          const draftTrashParam = e.folder === 'drafts' && e.isDraft ? '?trash=1' : ''
          const res = await fetch(`/api/emails/${e.id}${draftTrashParam}`, { method: 'DELETE' })
          if (!res.ok) throw new Error('delete failed')
          // Each server delete returns the exact rows it moved (its whole
          // resolved conversation). Collect them all: forked-key members
          // that were still on screen (each orphan row renders as its own
          // conversation) must leave the list too, and the resurrection
          // guard must cover every id so an in-flight poll cannot
          // re-insert them.
          const data = await res.json().catch(() => null)
          if (data?.movedIds?.length) {
            data.movedIds.forEach((id: string) => movedIds.add(id))
          } else {
            movedIds.add(e.id)
          }
        })
      )
      useAppStore.getState().removeEmailsByIds([...movedIds])
      toast.success(`${deleted.length} email${deleted.length > 1 ? 's' : ''} deleted`)
    } catch {
      failures = 1
      // Do not leave the optimistic state half-applied against a half-done
      // server write: the next fetch converges to the real backend state.
      fetchEmails()
      toast.error('Failed to delete some emails')
    }
    if (!failures) setTotalEmails(totalEmails - deleted.length)
  }

  const handleBulkArchive = async () => {
    const archived = archiveSelected()
    try {
      // F-58: fetch resolves on 4xx/5xx — HTTP failures used to be counted
      // as success (optimistic archive stuck, totals drifted). Any failed
      // response re-fetches so the list converges to server truth, and the
      // total is only decremented when everything succeeded.
      const results = await Promise.all(
        archived.map((e) =>
          fetch(`/api/emails/${e.id}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ isArchived: true }),
          })
        )
      )
      if (results.some((r) => !r.ok)) {
        throw new Error('archive failed')
      }
      toast.success(`${archived.length} email${archived.length > 1 ? 's' : ''} archived`)
      setTotalEmails(totalEmails - archived.length)
    } catch {
      fetchEmails()
      toast.error('Failed to archive some emails')
    }
  }

  const handleBulkUnarchive = async () => {
    const ids = Array.from(selectedEmailIds)
    const selected = emails.filter((e) => ids.includes(e.id))
    selected.forEach((e) => {
      useAppStore.getState().updateEmail(e.id, { isArchived: false } as Partial<typeof e>)
    })
    clearSelection()
    try {
      await Promise.all(
        ids.map((id) =>
          fetch(`/api/emails/${id}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ isArchived: false }),
          })
        )
      )
      toast.success(`${selected.length} email${selected.length > 1 ? 's' : ''} unarchived`)
    } catch {
      toast.error('Failed to unarchive some emails')
    }
    fetchEmails()
  }

  const handleBulkMarkRead = async (read: boolean) => {
    const ids = Array.from(selectedEmailIds)
    markSelectedRead(read)
    try {
      await Promise.all(
        ids.map((id) =>
          fetch(`/api/emails/${id}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ isRead: read }),
          })
        )
      )
      toast.success(read ? 'Marked as read' : 'Marked as unread')
    } catch {
      toast.error('Failed to update some emails')
    }
  }

  const handleEmptySpam = async () => {
    try {
      await Promise.all(
        displayEmails.map((e) =>
          fetch(`/api/emails/${e.id}`, { method: 'DELETE' })
        )
      )
      displayEmails.forEach((e) => removeEmail(e.id))
      setTotalEmails(0)
      toast.success('All spam deleted')
    } catch {
      toast.error('Failed to delete spam')
    }
  }

  // Empty Trash — permanent by definition (everything in the folder is
  // already deleted), so it sits behind its own explicit confirm dialog and
  // uses the dedicated endpoint whose scope is EXACTLY the rows the Trash
  // view lists: the user's received copies in trash, their own trashed sent
  // copies, and their own trashed drafts — never live mail, never rows
  // another user trashed in their own mailbox. The per-row DELETE calls the
  // other views rely on would also work, but only over the CURRENT page;
  // the endpoint covers every page in one server-side delete.
  const handleEmptyTrash = async () => {
    setShowEmptyTrashConfirm(false)
    try {
      const res = await fetch('/api/emails/empty-trash', { method: 'POST' })
      if (!res.ok) throw new Error('empty trash failed')
      const data = await res.json().catch(() => null)
      const deletedCount = typeof data?.deletedCount === 'number' ? data.deletedCount : 0
      displayEmails.forEach((e) => removeEmail(e.id))
      setTotalEmails(0)
      toast.success(
        deletedCount === 1
          ? '1 email permanently deleted'
          : `${deletedCount} emails permanently deleted`
      )
    } catch {
      // On failure leave the list untouched — the next poll converges to the
      // real backend state.
      toast.error('Failed to empty trash')
    }
  }

  // Build operator badges for search header
  const operatorBadges = searchOperators
    ? Object.entries(searchOperators)
        .filter(([, v]) => v !== undefined && v !== null && v !== '')
        .map(([key, value]) => ({ key, value: String(value) }))
    : []



  return (
    <div className="relative flex-1 flex flex-col min-w-0 h-full">
      {/* Header bar */}
      <div className="flex items-center justify-between px-4 h-12 border-b border-gray-100 dark:border-gray-800 shrink-0">
        {currentFolder === 'spam' ? (
          <div className="flex items-center justify-between w-full">
            <h2 className="text-sm font-semibold text-[#1F1F1F] dark:text-white capitalize">Spam</h2>
            {displayEmails.length > 0 && (
              <Button
                variant="ghost"
                size="sm"
                className="text-xs text-red-600 hover:text-red-700 hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-950/30 h-8 px-3"
                onClick={handleEmptySpam}
              >
                <Trash2 className="w-3.5 h-3.5 mr-1.5" />
                Empty spam
              </Button>
            )}
          </div>
        ) : (
          <>
        <div className="flex items-center gap-2 min-w-0">
          {/* Select All checkbox */}
          {displayEmails.length > 0 && (
            <Checkbox
              checked={allSelected}
              onCheckedChange={() => allSelected ? clearSelection() : selectAllEmails()}
              aria-label={allSelected ? 'Deselect all' : 'Select all'}
              className="size-4 shrink-0"
            />
          )}
          <h2 className="text-sm font-semibold text-[#1F1F1F] dark:text-white capitalize shrink-0">
            {selectedCount > 0
              ? `${selectedCount} of ${displayEmails.length} selected`
              : isSearch ? 'Search Results' : currentFolder === 'scheduled' ? 'Scheduled' : currentFolder === 'snoozed' ? 'Snoozed' : currentFolder}
          </h2>
          {!isLoading && displayEmails.length > 0 && (
            <span className="text-xs text-gray-400 bg-gray-100 dark:bg-gray-800 px-2 py-0.5 rounded-full shrink-0">
              {isSearch ? searchTotal : displayEmails.length}
            </span>
          )}
          {/* Empty Trash (desktop) — stays in the title cluster on wide
              screens; on mobile it moves to the right slot the refresh icon
              held. Still behind an explicit confirm: everything in this
              folder is already deleted and Empty makes the removal permanent. */}
          {currentFolder === 'trash' && !isLoading && displayEmails.length > 0 && (
            <Button
              variant="ghost"
              size="sm"
              className="text-xs text-red-600 hover:text-red-700 hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-950/30 h-8 px-3 shrink-0 hidden md:inline-flex"
              onClick={() => setShowEmptyTrashConfirm(true)}
            >
              <Trash2 className="w-3.5 h-3.5 mr-1.5" />
              Empty trash
            </Button>
          )}
          {/* D2 (Batch 9): active label filter — same pill language, dismissible */}
          {labelFilter && currentFolder === 'inbox' && (() => {
            const active = labels.find((l) => l.id === labelFilter)
            if (!active) return null
            return (
              <span
                className="inline-flex items-center gap-1 text-[11px] font-medium rounded-full px-2 py-0.5 shrink-0"
                style={{ backgroundColor: `${active.color}1A`, color: active.color }}
              >
                <span className="w-1.5 h-1.5 rounded-full shrink-0" style={{ backgroundColor: active.color }} />
                {active.name}
                <button
                  onClick={() => {
                    setLabelFilter(null)
                    refreshFromTop()
                  }}
                  className="ml-0.5 rounded-full hover:bg-black/5 dark:hover:bg-white/10 p-0.5"
                  aria-label="Clear label filter"
                >
                  <X className="w-3 h-3" />
                </button>
              </span>
            )
          })()}
        </div>
        {/* Empty Trash (mobile) — right-side slot, exactly where the refresh
            icon sat; the refresh icon itself is mobile-redundant because the
            list already has pull-to-refresh. */}
        {!isSearch && currentFolder === 'trash' && !isLoading && displayEmails.length > 0 && (
          <Button
            variant="ghost"
            size="sm"
            className="text-xs text-red-600 hover:text-red-700 hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-950/30 h-8 px-3 shrink-0 md:hidden"
            onClick={() => setShowEmptyTrashConfirm(true)}
          >
            <Trash2 className="w-3.5 h-3.5 mr-1.5" />
            Empty trash
          </Button>
        )}
        {!isSearch ? (
          <Button
            variant="ghost"
            size="icon"
            className="h-11 w-11 shrink-0 hidden md:inline-flex"
            onClick={refreshFromTop}
            disabled={isLoading}
          >
            <RefreshCw
              className={`w-4 h-4 ${isLoading || isRefreshing ? 'animate-spin' : ''}`}
            />
          </Button>
        ) : (
          <Button
            variant="ghost"
            size="icon"
            className="h-11 w-11 shrink-0 text-gray-500 hover:text-gray-700 dark:hover:text-gray-300"
            onClick={handleClearSearch}
            title="Clear search"
          >
            <X className="w-4 h-4" />
          </Button>
        )}
        </>
        )}
      </div>

      {/* Search query banner */}
      <AnimatePresence>
        {isSearch && searchQuery && (
          <motion.div
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: 0.2 }}
            className="overflow-hidden"
          >
            <div className="px-4 py-2.5 bg-gray-50 dark:bg-gray-900 border-b border-gray-100 dark:border-gray-800">
              <div className="flex items-start gap-2">
                <Search className="w-4 h-4 text-gray-400 mt-0.5 shrink-0" />
                <div className="flex-1 min-w-0">
                  <p className="text-sm text-[#1F1F1F] dark:text-white font-medium truncate">
                    &quot;{searchQuery}&quot;
                  </p>
                  {/* Operator badges */}
                  {operatorBadges.length > 0 && (
                    <div className="flex flex-wrap gap-1 mt-1.5">
                      {operatorBadges.map(({ key, value }) => (
                        <Badge
                          key={key}
                          variant="secondary"
                          className="text-[10px] px-1.5 py-0 h-5 bg-[#D3E3FD] dark:bg-[#4285F4]/20 text-[#4285F4] font-normal"
                        >
                          {key}:{value}
                        </Badge>
                      ))}
                    </div>
                  )}
                  <p className="text-xs text-gray-400 mt-1">
                    {searchTotal} result{searchTotal !== 1 ? 's' : ''} found
                  </p>
                </div>
                <Button
                  variant="ghost"
                  size="sm"
                  className="text-xs text-gray-500 h-6 px-2 shrink-0"
                  onClick={handleClearSearch}
                >
                  Clear
                </Button>
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Bulk action bar */}
      {currentFolder !== 'spam' && (
      <AnimatePresence>
        {selectedCount > 0 && (
          <motion.div
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: 0.2 }}
            className="sticky top-0 z-10 bg-white dark:bg-gray-950 border-b border-gray-200 dark:border-gray-800"
          >
            <div className="flex items-center justify-between px-3 py-2 gap-2">
              <span className="text-sm font-medium text-[#1F1F1F] dark:text-white whitespace-nowrap">
                {selectedCount} selected
              </span>
              <div className="flex items-center gap-1">
                <Button
                  variant="ghost"
                  size="icon"
                  className="h-11 w-11"
                  onClick={() => handleBulkMarkRead(true)}
                  title="Mark as read"
                >
                  <MailOpen className="w-3.5 h-3.5" />
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  className="h-11 w-11"
                  onClick={() => handleBulkMarkRead(false)}
                  title="Mark as unread"
                >
                  <Mail className="w-3.5 h-3.5" />
                </Button>
                {currentFolder === 'archive' ? (
                  <Button
                    variant="ghost"
                    size="icon"
                    className="h-11 w-11"
                    onClick={handleBulkUnarchive}
                    title="Unarchive"
                  >
                    <ArchiveRestore className="w-3.5 h-3.5" />
                  </Button>
                ) : (
                  <Button
                    variant="ghost"
                    size="icon"
                    className="h-11 w-11"
                    onClick={handleBulkArchive}
                    title="Archive"
                  >
                    <Archive className="w-3.5 h-3.5" />
                  </Button>
                )}
                <Button
                  variant="ghost"
                  size="icon"
                  className="h-7 w-7 text-red-600 hover:text-red-700 hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-950/30"
                  onClick={() => setShowBulkDeleteConfirm(true)}
                  title="Delete"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </Button>
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
      )}

      {/* Pull-to-refresh indicator */}
      <div
        className="overflow-hidden transition-all duration-200 ease-out flex items-center justify-center"
        style={{ height: pullDistance > 0 ? Math.max(pullDistance, 40) : 0 }}
      >
        {pullDistance > 0 && (
          <div className="flex items-center gap-2 text-sm text-gray-400">
            <RefreshCw
              className={`w-4 h-4 ${
                pullDistance > 60 ? 'animate-spin' : ''
              }`}
            />
            <span className="text-xs">
              {pullDistance > 60 ? 'Release to refresh' : 'Pull to refresh'}
            </span>
          </div>
        )}
      </div>

      {/* Scrollable list */}
      <div
        ref={scrollContainerRef}
        className="flex-1 overflow-y-auto overscroll-contain pb-16 md:pb-0 gpu-scroll"
        onTouchStart={handleTouchStart}
        onTouchMove={handleTouchMove}
        onTouchEnd={handleTouchEnd}
        onScroll={() => {
          // PRD 5.2: Save scroll position (throttled to avoid re-render flood on low-end devices)
          if (!scrollSaveRafRef.current) {
            scrollSaveRafRef.current = requestAnimationFrame(() => {
              scrollSaveRafRef.current = null
              if (scrollContainerRef.current) {
                const pos = scrollContainerRef.current.scrollTop
                if (pos > 10) setScrollPosition(currentFolder, pos)
              }
            })
          }
        }}
      >
        {isLoading && emails.length === 0 ? (
          <EmailListSkeleton />
        ) : displayEmails.length === 0 ? (
          <FolderEmptyState
            folder={isSearch ? 'search' : currentFolder}
            isSearch={isSearch}
            onClearSearch={isSearch ? handleClearSearch : undefined}
          />
        ) : (
          <div>
            {/* Date grouping */}
            {(() => {
              const groups: { label: string; emails: typeof displayEmails }[] = []
              let currentGroup = ''
              for (const email of displayEmails) {
                const date = new Date(email.createdAt)
                let group: string
                if (isToday(date)) group = 'Today'
                else if (isYesterday(date)) group = 'Yesterday'
                else if (isAfter(date, startOfWeek(new Date(), { weekStartsOn: 1 }))) group = 'This Week'
                else group = 'Earlier'
                if (group !== currentGroup) {
                  groups.push({ label: group, emails: [email] })
                  currentGroup = group
                } else {
                  groups[groups.length - 1].emails.push(email)
                }
              }
              let globalIndex = 0
              return groups.map((group) => (
                <div key={group.label}>
                  <div className="px-3 sm:px-4 py-1.5">
                    <span className="text-xs font-semibold uppercase tracking-wider text-gray-400 dark:text-gray-500">
                      {group.label}
                    </span>
                  </div>
                  {group.emails.map((email) => (
                    <div key={email.id} className="relative">
                      <EmailCard
                        email={email}
                        isSelected={selectedEmailId === email.id}
                        onSelect={() => setSelectedEmailId(email.id)}
                        index={globalIndex++}
                        currentFolder={currentFolder}
                      />
                      {/* Cancel scheduled button */}
                      {currentFolder === 'scheduled' && email.scheduledAt && (
                        <div className="absolute right-2 bottom-2 z-10">
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation()
                              removeEmail(email.id)
                              fetch(`/api/emails/${email.id}`, { method: 'DELETE' })
                                .then(() => toast.success('Scheduled email cancelled'))
                                .catch(() => toast.error('Failed to cancel'))
                            }}
                            className="text-[10px] text-red-500 hover:text-red-600 hover:underline cursor-pointer"
                          >
                            Cancel
                          </button>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              ))
            })()}
            {hasMore && (
              <div ref={sentinelRef} className="p-4 text-center">
                {typeof IntersectionObserver === 'undefined' ? (
                  // Manual fallback only for browsers without IntersectionObserver
                  <Button
                    variant="ghost"
                    onClick={() => {
                      isLoadingMoreRef.current = true
                      setCurrentPage(currentPage + 1)
                    }}
                    disabled={isLoading}
                    className="text-sm text-[#4285F4] hover:text-[#1a73e8]"
                  >
                    Load more emails
                  </Button>
                ) : null}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Gmail-style loading spinner — shown ONLY while older messages are
          being fetched on scroll (the in-flow sentinel sits up to 600px below
          the viewport, so it could never be seen when loading). Icon-only
          Material indeterminate spinner, rendered through showLoaderPill so
          it survives fast/failed loads long enough to be seen */}
      {showLoaderPill && (
        <div className="absolute bottom-20 md:bottom-6 left-1/2 -translate-x-1/2 z-30 pointer-events-none">
          <style>{`
            @keyframes ezm-md-rotate { 0% { transform: rotate(0deg); } 100% { transform: rotate(360deg); } }
            @keyframes ezm-md-dash {
              0% { stroke-dasharray: 1px, 200px; stroke-dashoffset: 0px; }
              50% { stroke-dasharray: 100px, 200px; stroke-dashoffset: 15px; }
              100% { stroke-dasharray: 1px, 200px; stroke-dashoffset: -120px; }
            }
            .ezm-md-spin { animation: ezm-md-rotate 1.4s linear infinite; }
            .ezm-md-dash { animation: ezm-md-dash 1.4s ease-in-out infinite; }
          `}</style>
          <svg
            className="ezm-md-spin"
            width="30"
            height="30"
            viewBox="0 0 50 50"
            aria-hidden="true"
            focusable="false"
          >
            <circle
              className="ezm-md-dash"
              cx="25"
              cy="25"
              r="20"
              fill="none"
              stroke="#4285F4"
              strokeWidth="5"
              strokeLinecap="round"
            />
          </svg>
        </div>
      )}

      {/* Bulk Delete Confirmation Dialog */}
      <AlertDialog open={showBulkDeleteConfirm} onOpenChange={setShowBulkDeleteConfirm}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete {selectedCount} email{selectedCount > 1 ? 's' : ''}?</AlertDialogTitle>
            <AlertDialogDescription>
              This will move the selected email{selectedCount > 1 ? 's' : ''} to trash.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={handleBulkDelete} className="bg-red-500 hover:bg-red-600">Delete</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Empty Trash Confirmation Dialog — permanent deletion must be
          explicit, never a stray click: this empties the whole folder. */}
      <AlertDialog open={showEmptyTrashConfirm} onOpenChange={setShowEmptyTrashConfirm}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Empty Trash?</AlertDialogTitle>
            <AlertDialogDescription>
              This permanently deletes every email in Trash. This action cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={handleEmptyTrash} className="bg-red-500 hover:bg-red-600">Empty Trash</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
