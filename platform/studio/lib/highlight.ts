"use client"

import { useSyncExternalStore } from "react"

// The row a drawer just added (Pajamas, saving and feedback: the new item shows in the list behind it). A drawer's
// success marks the new row's key here; the table with that key (AdminTable's rowKeys) shades the row for a few
// seconds and scrolls it into view. One row at a time, studio-wide.

let current: string | null = null
let timer: ReturnType<typeof setTimeout> | null = null
const listeners = new Set<() => void>()
const emit = () => listeners.forEach((l) => l())

export const HIGHLIGHT_MS = 4000

/** Marks `key`'s row as just added, for HIGHLIGHT_MS. */
export function highlightRow(key: string, ms = HIGHLIGHT_MS) {
  current = key
  if (timer) clearTimeout(timer)
  timer = setTimeout(() => {
    current = null
    timer = null
    emit()
  }, ms)
  emit()
}

export function clearHighlight() {
  current = null
  if (timer) clearTimeout(timer)
  timer = null
  emit()
}

const subscribe = (l: () => void) => {
  listeners.add(l)
  return () => void listeners.delete(l)
}

/** The key of the row just added, or null. */
export function useHighlighted(): string | null {
  return useSyncExternalStore(
    subscribe,
    () => current,
    () => null,
  )
}

/** Waits up to `ms` for `key`'s row to be on the page (the list behind a drawer, refreshed): whether the new item
 * shows there, after the list's search, filters and paging. */
export function rowAppears(key: string, ms = 2000): Promise<boolean> {
  if (typeof document === "undefined") return Promise.resolve(false)
  return new Promise((done) => {
    const started = Date.now()
    const look = () => {
      if (document.querySelector(rowSelector(key))) return done(true)
      if (Date.now() - started >= ms) return done(false)
      setTimeout(look, 100)
    }
    look()
  })
}

// The lists on the page (AdminList), each with a way to clear its search and filters and go back to its first page:
// a drawer's "Show it in the list" when they hid what it just added.
const lists = new Set<() => void>()
export function registerList(clear: () => void) {
  lists.add(clear)
  return () => void lists.delete(clear)
}
export const clearLists = () => lists.forEach((c) => c())

/** A key as a quoted attribute value in a selector (CSS.escape isn't everywhere). */
export const rowSelector = (key: string) => `[data-row="${key.replace(/["\\]/g, "\\$&")}"]`

/** The row on the page with that key (`data-row`), scrolled into view and focused: a toast's View. */
export function revealRow(key: string) {
  if (typeof document === "undefined") return
  const row = document.querySelector<HTMLElement>(rowSelector(key))
  if (!row) return
  row.scrollIntoView?.({ block: "nearest" })
  if (!row.hasAttribute("tabindex")) row.setAttribute("tabindex", "-1")
  row.focus({ preventScroll: true })
}
