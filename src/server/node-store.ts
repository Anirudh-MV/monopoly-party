// ── The Node store: coalesced fs snapshots ──
// The Node adapter's implementation of the Store port (ports.ts). Every
// state change is persisted to disk, so a dev restart never ends the
// party: on boot the rooms come back and phones rejoin via their tokens.
// A Durable Object's SQLite store implements the same port with rows.
//
// Serialized, atomic snapshot writes. Rooms are marked dirty and flushed in
// batches: one write in flight at a time, each written to a temp file and
// renamed into place — so bursts of updates coalesce, and a crash mid-write
// can never leave a half-written JSON behind for the restore to choke on.

import { mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync } from 'node:fs'
import * as fsp from 'node:fs/promises'
import path from 'node:path'
import { validCode } from '../shared/validate.js'
import { DEFAULT_ROUNDS_CAP, DEFAULT_TURN_TIMEOUT_MS, type Room } from './core.js'
import type { Registry, RoomHost, Store } from './ports.js'
import { restoreRoomFromSnapshot, serializeRoom, validateSnapshot } from './persist.js'

let SNAP_DIR = 'snapshots'

// The boot path sets the directory before loading (attach() wires it).
export function setSnapDir(dir: string): void {
  SNAP_DIR = dir
}

const dirtyRooms = new Set<Room>()
let flushing = false
let flushChain: Promise<void> = Promise.resolve()

function flushSnapshot(room: Room): Promise<void> {
  const file = path.join(SNAP_DIR, `${room.code}.json`)
  const tmp = `${file}.tmp`
  return fsp
    .mkdir(SNAP_DIR, { recursive: true })
    .then(() => fsp.writeFile(tmp, JSON.stringify(serializeRoom(room))))
    .then(() => fsp.rename(tmp, file))
}

function saveRoom(room: Room, registry: Registry): void {
  dirtyRooms.add(room)
  if (flushing) return // a flush is already draining — this mark rides it
  flushing = true
  flushChain = flushChain
    .then(async () => {
      // Let a burst of updates coalesce before the first disk write.
      await new Promise((r) => setTimeout(r, 250))
      while (dirtyRooms.size > 0) {
        const batch = [...dirtyRooms]
        dirtyRooms.clear()
        for (const r of batch) {
          // a room dissolved mid-flush (lobby reset) must not resurrect its
          // snapshot after the unlink — skip anything no longer registered
          if (!registry.has(r.code)) continue
          try {
            await flushSnapshot(r)
          } catch (e) {
            console.error(`[snapshots] failed to save ${r.code}:`, e)
          }
        }
      }
    })
    .catch(() => {})
    .finally(() => {
      flushing = false
      // anything marked while the last write was closing gets a new flush
      if (dirtyRooms.size > 0) {
        const first = dirtyRooms.values().next().value
        if (first) saveRoom(first, registry)
      }
    })
}

function unlinkSnapshotFile(code: string): void {
  try {
    unlinkSync(path.join(SNAP_DIR, `${code}.json`))
  } catch {
    /* already gone */
  }
}

// The Node Store port: save marks dirty (coalesced); forget drops the room
// from the pending-save set BEFORE unlinking, or the 250ms coalescing flush
// resurrects the file after a lobby reset dissolved it.
export function makeNodeStore(registry: Registry): Store {
  return {
    save(room: Room): void {
      saveRoom(room, registry)
    },
    forget(code: string): void {
      // Note: the pending-save set is keyed by Room object; a code whose
      // room was already replaced by a fresh mint at the same code (never
      // today — codes are unique per live registry) would need the object.
      // Sweep by code: cheap and exact for the reset path.
      for (const r of dirtyRooms) if (r.code === code) dirtyRooms.delete(r)
      unlinkSnapshotFile(code)
    },
  }
}

// The boot restore: rooms come back from disk before the first socket
// arrives. Called by attach() right after the snapshot dir is set.
export function loadSnapshots(host: RoomHost): void {
  try {
    mkdirSync(SNAP_DIR, { recursive: true })
    // Orphaned temp files from a crash mid-write are never valid state.
    for (const f of readdirSync(SNAP_DIR).filter((x) => x.endsWith('.tmp'))) {
      try {
        unlinkSync(path.join(SNAP_DIR, f))
      } catch {
        /* already gone */
      }
    }
    for (const f of readdirSync(SNAP_DIR).filter((x) => x.endsWith('.json'))) {
      try {
        const raw: unknown = JSON.parse(readFileSync(path.join(SNAP_DIR, f), 'utf8'))
        // Boot restore gets the same treatment as a god import: every
        // renderable field is validated and normalized BEFORE anything
        // reaches a room, a client, or the disk. The one relaxation: a
        // live party's lobby may hold a single waiting phone, so the boot
        // accepts 1-seat lobbies (a 0-seat record is create-spam junk —
        // the TTL's own definition — and still quarantines).
        const snap = validateSnapshot(raw, { minSeats: 1 })
        if (!snap) throw new Error('failed snapshot validation')
        if (!validCode(snap.code)) throw new Error('snapshot carries no usable room code')
        const room: Room = {
          code: snap.code,
          hostToken: '', // restoreRoomFromSnapshot never touches the host
          // token (a same-room god import keeps the live TV's), so the
          // boot applies the snapshot's own identity here.
          hostPlayerId: null,
          turnTimeoutMs: DEFAULT_TURN_TIMEOUT_MS,
          roundsCap: DEFAULT_ROUNDS_CAP,
          state: null,
          hostSockets: new Set(),
          players: [],
          lastActive: Date.now(),
          timer: null,
          timerKey: null,
          watchdogBusy: false,
          graceTimer: null,
          graceKey: null,
        }
        restoreRoomFromSnapshot(room, snap, host)
        room.hostToken = snap.hostToken
        host.registry.set(room)
        console.log(
          `[snapshots] restored room ${room.code} (${room.players.length} players, ${room.state ? `turn ${room.state.turn}` : 'lobby'})`,
        )
      } catch (e) {
        // QUARANTINE, never delete — these are party records. The file is
        // renamed out of the boot path with a .bad suffix (a crashed
        // half-write, a corrupt or tampered JSON — all the same here) and
        // the boot continues with the rest.
        const why = e instanceof Error ? e.message : String(e)
        try {
          renameSync(path.join(SNAP_DIR, f), path.join(SNAP_DIR, `${f}.bad`))
          console.error(`[snapshots] quarantined ${f} (${why}) — boot continues`)
        } catch {
          console.error(`[snapshots] failed to restore ${f} and could not quarantine it:`, why)
        }
      }
    }
  } catch {
    /* no snapshot dir yet — fine */
  }
}

// Flush pending snapshot writes right now — called on SIGTERM/SIGINT so a
// systemd restart can never lose a move that was already acknowledged.
export async function flushSnapshots(): Promise<void> {
  try {
    await flushChain.catch(() => {})
    const batch = [...dirtyRooms]
    dirtyRooms.clear()
    for (const r of batch) {
      try {
        await flushSnapshot(r)
      } catch (e) {
        console.error(`[snapshots] failed to save ${r.code}:`, e)
      }
    }
  } catch {
    /* nothing more we can do at shutdown */
  }
}
