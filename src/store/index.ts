/**
 * Checkpoint store facade — the only module the host half imports.
 *
 * The store is a host-free unit: it works on plain session ids, message ids,
 * paths and the per-file cap. The implementation is the pure-TypeScript
 * engine in `store.ts` (v4 layout); the host shell owns DSH session
 * semantics, path roots and policy, and hands them in as arguments.
 *
 * Error surface: coded failures (unsupported version, refused root, range
 * validation) pass through unchanged; every other failure is replaced with
 * a sanitized `StoreIoError` so raw system error text (paths, `ENOENT`, …)
 * never reaches contract callers.
 *
 * @module dsh-rewind/store
 */

import { SnapshotStore as BaseSnapshotStore } from './store.ts'
import {
  StoreIoError,
  StoreRefusedError,
  UnknownStoreVersionError,
  isStoreIoError,
} from './contract.ts'

export {
  DEFAULT_MAX_FILE_BYTES,
  STORE_IO,
  STORE_REFUSED,
  STORE_VERSION_UNSUPPORTED,
  StoreIoError,
  StoreRefusedError,
  UnknownStoreVersionError,
  isStoreIoError,
  isStoreRefusedError,
  isUnknownStoreVersionError,
} from './contract.ts'
export type {
  Checkpoint,
  FailedCode,
  FailedPath,
  FileImpact,
  FileState,
  PruneStaleReport,
  RestoreOutcome,
  SkippedPath,
  SnapshotStoreOptions,
  StoreSession,
  StoreWarning,
  StoreWarningCode,
} from './contract.ts'

/** Pass coded/range failures through; sanitize everything else. */
function sanitizeStoreError(error: unknown): unknown {
  if (
    error instanceof UnknownStoreVersionError
    || error instanceof StoreRefusedError
    || error instanceof RangeError
    || isStoreIoError(error)
  ) {
    return error
  }
  return new StoreIoError()
}

async function guarded<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation()
  } catch (error) {
    throw sanitizeStoreError(error)
  }
}

/** The store as the host sees it: base engine plus facade sanitization. */
export class SnapshotStore extends BaseSnapshotStore {
  override async loadSession(...args: Parameters<BaseSnapshotStore['loadSession']>) {
    return guarded(() => super.loadSession(...args))
  }

  override async createCheckpoints(...args: Parameters<BaseSnapshotStore['createCheckpoints']>) {
    return guarded(() => super.createCheckpoints(...args))
  }

  override async captureFirstTouch(...args: Parameters<BaseSnapshotStore['captureFirstTouch']>) {
    return guarded(() => super.captureFirstTouch(...args))
  }

  override async stageFirstTouch(...args: Parameters<BaseSnapshotStore['stageFirstTouch']>) {
    return guarded(() => super.stageFirstTouch(...args))
  }

  override async commitFirstTouch(...args: Parameters<BaseSnapshotStore['commitFirstTouch']>) {
    return guarded(() => super.commitFirstTouch(...args))
  }

  override async discardFirstTouch(...args: Parameters<BaseSnapshotStore['discardFirstTouch']>) {
    return guarded(() => super.discardFirstTouch(...args))
  }

  override async abandonCurrent(...args: Parameters<BaseSnapshotStore['abandonCurrent']>) {
    return guarded(() => super.abandonCurrent(...args))
  }

  override async preview(...args: Parameters<BaseSnapshotStore['preview']>) {
    return guarded(() => super.preview(...args))
  }

  override async restoreAfter(...args: Parameters<BaseSnapshotStore['restoreAfter']>) {
    return guarded(() => super.restoreAfter(...args))
  }

  override async pruneStale(...args: Parameters<BaseSnapshotStore['pruneStale']>) {
    return guarded(() => super.pruneStale(...args))
  }

  override async readStoreVersion(...args: Parameters<BaseSnapshotStore['readStoreVersion']>) {
    return guarded(() => super.readStoreVersion(...args))
  }

  override async exists(...args: Parameters<BaseSnapshotStore['exists']>) {
    return guarded(() => super.exists(...args))
  }
}
