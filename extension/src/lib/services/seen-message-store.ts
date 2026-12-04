// seen-message-store.ts
// InboxKey - Persistent Duplicate Suppression with Outcome-Aware TTL
// -----------------------------------------------------------------------------
// Stores seen message IDs in chrome.storage.session with per-entry TTL.
// Survives across EmailPollingService instance lifetimes (within a browser
// session) so the same email is never re-processed even when the service
// worker restarts and creates a fresh EmailPollingService.
//
// Outcome-aware TTL (fixes the "tightened extractor doesn't take effect for
// 24h" trap):
//   - HIT_TTL_MS  (24h): a candidate (OTP or magic link) was extracted.
//                        Long TTL prevents re-shipping the same code/link
//                        to the user on every subsequent poll.
//   - MISS_TTL_MS (5min): no candidate was found. Short TTL allows fast
//                         retry if extraction heuristics change between
//                         polls (extension upgrade, version bump, etc.).
//
// Callers should also stamp the EXTRACTOR_VERSION constant into the seen
// key so a version bump invalidates cached miss entries immediately rather
// than waiting for them to age out naturally.
// -----------------------------------------------------------------------------

const STORAGE_KEY = 'inboxkey.seen_messages'

/** TTL for messages where extraction succeeded (a code or link was found). */
export const HIT_TTL_MS = 24 * 60 * 60 * 1000

/** TTL for messages where extraction returned no candidate. */
export const MISS_TTL_MS = 5 * 60 * 1000

/**
 * The part of a seen store that the polling service needs. Implemented
 * by SeenMessageStore (persisted, shared) and by short-lived in-memory
 * scopes such as a single watch session.
 */
export interface SeenStoreLike {
  hasSeen(messageId: string): Promise<boolean>
  add(messageId: string, ttl: number): Promise<void>
  /**
   * True when the message is recorded as one that produced a code or
   * link. Optional: a store without it is asked `hasSeen` instead.
   */
  hasSeenHit?(messageId: string): Promise<boolean>
}

/**
 * Leading part of the key the polling service records for a message.
 * The service appends the extractor version; callers that only need to
 * recognise a message use the prefix.
 */
export function seenKeyPrefix(mailboxId: string, messageId: string): string {
  return `${mailboxId}:${messageId}:`
}

interface SeenEntry {
  /** Epoch ms when the entry was recorded. */
  ts: number
  /** TTL applied to this entry (HIT_TTL_MS or MISS_TTL_MS). */
  ttl: number
}

/**
 * Persistent duplicate suppression for email message IDs with per-entry TTL.
 * Stores Map<messageId, SeenEntry> in chrome.storage.session.
 * Prunes expired entries on each write.
 *
 * Every write persists the whole map, so the background worker must use
 * a single instance. Two instances would each overwrite the entries the
 * other one added.
 */
export class SeenMessageStore implements SeenStoreLike {
  private entries: Map<string, SeenEntry> = new Map()
  private loaded = false

  /**
   * Load persisted entries from chrome.storage.session.
   * Idempotent: no-op if already loaded.
   *
   * Backward-compatible with the pre-TTL-aware storage shape, where each
   * entry was just a timestamp. Legacy entries are treated as HIT_TTL_MS
   * (the previous global TTL) so an upgrade doesn't re-show codes the
   * user already saw.
   */
  async load(): Promise<void> {
    if (this.loaded) return

    try {
      const result = await chrome.storage.session.get(STORAGE_KEY)
      const raw = result[STORAGE_KEY]
      if (typeof raw === 'string') {
        const pairs: Array<[string, number | SeenEntry]> = JSON.parse(raw)
        const now = Date.now()
        for (const [id, value] of pairs) {
          const entry: SeenEntry = typeof value === 'number'
            ? { ts: value, ttl: HIT_TTL_MS }
            : value
          if (now - entry.ts < entry.ttl) {
            this.entries.set(id, entry)
          }
        }
      }
    } catch {
      // Start fresh on parse error - better to re-process than to crash
      this.entries.clear()
    }
    this.loaded = true
  }

  /**
   * Check whether a message ID has been seen and is still within its TTL.
   * Lazy-loads from storage on first call.
   */
  async hasSeen(messageId: string): Promise<boolean> {
    await this.load()
    const entry = this.entries.get(messageId)
    if (!entry) return false
    // Enforce TTL inline (handles entries that aged out after load)
    if (Date.now() - entry.ts >= entry.ttl) {
      this.entries.delete(messageId)
      return false
    }
    return true
  }

  /**
   * Like hasSeen, but only for messages recorded with a result. A message
   * that was read without finding anything does not count.
   */
  async hasSeenHit(messageId: string): Promise<boolean> {
    if (!(await this.hasSeen(messageId))) return false
    return (this.entries.get(messageId)?.ttl ?? 0) >= HIT_TTL_MS
  }

  /**
   * Mark a single message ID as seen with the given TTL and persist
   * immediately. Callers pick HIT_TTL_MS for messages that produced a
   * candidate and MISS_TTL_MS for messages that did not.
   */
  async add(messageId: string, ttl: number): Promise<void> {
    await this.load()
    this.entries.set(messageId, { ts: Date.now(), ttl })
    await this.persist()
  }

  /**
   * Mark multiple message IDs as seen with the same TTL in a single
   * write. More efficient than calling add() in a loop.
   */
  async addBatch(messageIds: string[], ttl: number): Promise<void> {
    await this.load()
    const now = Date.now()
    for (const id of messageIds) {
      this.entries.set(id, { ts: now, ttl })
    }
    await this.persist()
  }

  /**
   * Prune expired entries and write the current set to storage.
   */
  private async persist(): Promise<void> {
    const now = Date.now()
    for (const [id, entry] of this.entries) {
      if (now - entry.ts >= entry.ttl) {
        this.entries.delete(id)
      }
    }
    const serialized = JSON.stringify([...this.entries.entries()])
    await chrome.storage.session.set({ [STORAGE_KEY]: serialized })
  }
}

/**
 * Seen scope of a single watch session.
 *
 * A session must be able to read every recent message itself: whether a
 * message is a new arrival, and whether its sender matches the page, is
 * decided per session. Skipping messages another session or the popup
 * already read would hide a code from the page that is waiting for it.
 * So `hasSeen` answers from this scope only.
 *
 * The shared store keeps its own job, which is to hand each message to
 * the popup once. `add` therefore still records the message there, and
 * `isFirstSighting` tells the caller whether this scope was the first
 * reader to get a result from it, meaning the popup has not been given
 * the message yet.
 *
 * A session reads with the shape of the page's field, which can find a
 * code where a reader without that shape found nothing. Such an earlier
 * miss does not count as a sighting: the result replaces it in the
 * shared store and is still handed on.
 *
 * Lives in memory for the length of one session.
 */
export class SessionSeenScope implements SeenStoreLike {
  private readonly seen = new Set<string>()
  private readonly firstSightings = new Set<string>()

  constructor(private readonly shared: SeenStoreLike) {}

  async hasSeen(messageId: string): Promise<boolean> {
    return this.seen.has(messageId)
  }

  async add(messageId: string, ttl: number): Promise<void> {
    this.seen.add(messageId)
    const isHit = ttl >= HIT_TTL_MS
    const known =
      isHit && this.shared.hasSeenHit
        ? await this.shared.hasSeenHit(messageId)
        : await this.shared.hasSeen(messageId)
    if (!known) {
      this.firstSightings.add(messageId)
      await this.shared.add(messageId, ttl)
    }
  }

  /** True when no other reader had recorded this message before this scope. */
  isFirstSighting(mailboxId: string, messageId: string): boolean {
    const prefix = seenKeyPrefix(mailboxId, messageId)
    for (const key of this.firstSightings) {
      if (key.startsWith(prefix)) return true
    }
    return false
  }
}
