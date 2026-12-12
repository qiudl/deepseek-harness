/** Shared native execution slots survive caller cancellation and uncertain HTTP outcomes. */
import { randomBytes } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import { HostAuthorityError } from './types.ts'

/** Subscribe to one original settlement on the captured Profile worker connection. */
export type NativeRoomSettlementSubscription = (nonce: string, settled: () => void) => () => void

interface NativeRoomWorker {
  readonly origin: string
  readonly token: string
  readonly signal: AbortSignal
  /** Aborts only after the captured child process actually exits. */
  readonly exited: AbortSignal
  readonly stopped: () => boolean
  readonly cancelUnsettledRequest?: boolean
  readonly subscribeSettlement?: NativeRoomSettlementSubscription
}

type NativeRoomPost = (route: string, target: unknown) => Promise<Response>

function rejection(error: unknown): Error {
  return error instanceof Error ? error : new HostAuthorityError('unavailable')
}

async function waitForPreparationExpiry(deadline: bigint, exited: AbortSignal): Promise<void> {
  while (!exited.aborted) {
    const remaining = deadline - process.hrtime.bigint()
    if (remaining <= 0n) return
    try { await wait(Number((remaining + 999_999n) / 1_000_000n), undefined, { signal: exited }) }
    catch { return }
  }
}

async function readCancelledSettlement(
  worker: NativeRoomWorker, route: string, nonce: string, complete: () => boolean, poll = true,
): Promise<boolean> {
  const fastUntil = performance.now() + 35_000
  while (!worker.exited.aborted && !complete()) {
    try {
      const signal = AbortSignal.any([worker.exited, AbortSignal.timeout(3_000)])
      const result = await fetch(`${worker.origin}${route}`, {
        method: 'POST', redirect: 'error', signal,
        headers: { authorization: `Bearer ${worker.token}`, 'x-dsh-native-settlement': nonce },
      })
      if (result.status === 204 && result.headers.get('x-dsh-native-settled') === nonce) return true
      await result.body?.cancel()
    } catch { /* Retry with this same worker and nonce while the proof is live. */ }
    if (!poll) return false
    try { await wait(performance.now() < fastUntil ? 250 : 1_000, undefined, { signal: worker.exited }) }
    catch { return false }
  }
  return false
}

/** Own one Host factory's eight unsettled native operations across all its workers. */
export class NativeRoomDrain {
  private running = 0

  /** Run sequential private requests on one captured worker without releasing unknown effects.
   * @param worker - Original worker, caller cancellation, and actual process-exit witness.
   * @param operation - One native operation or phase; each post awaits its receiver's terminal receipt.
   * @returns The caller result, which can reject before receiver settlement without freeing its slot.
   */
  async run<T>(worker: NativeRoomWorker, operation: (post: NativeRoomPost) => Promise<T>): Promise<T> {
    const workerUnavailable = () => worker.exited.aborted || worker.stopped()
    worker.signal.throwIfAborted()
    if (workerUnavailable()) throw new HostAuthorityError('unavailable')
    if (this.running >= 8) throw new HostAuthorityError('busy')
    this.running++
    let released = false
    const actual = { pending: false }
    const cancellations: (() => void)[] = []
    const subscriptions: (() => void)[] = []
    const release = () => {
      if (released) return
      released = true
      this.running--
      for (const unsubscribe of subscriptions) unsubscribe()
      worker.exited.removeEventListener('abort', release)
    }
    worker.exited.addEventListener('abort', release, { once: true })
    const completion = (async () => {
      try {
        return await operation(async (route, target) => {
          worker.signal.throwIfAborted()
          if (workerUnavailable()) throw new HostAuthorityError('unavailable')
          if (actual.pending) throw new HostAuthorityError('busy')
          const nonce = randomBytes(32).toString('base64url')
          const body = JSON.stringify(target)
          const bodyCancellation = new AbortController()
          let waitingForProof = false
          const settlement = { reported: false }
          if (worker.cancelUnsettledRequest) {
            // Both processes run on the same machine and use its monotonic clock.
            const prepareUntil = process.hrtime.bigint() + 10_000_000_000n
            let acknowledged = false
            const unsubscribe = worker.subscribeSettlement?.(nonce, () => {
              settlement.reported = true
              if (waitingForProof) release()
            })
            if (unsubscribe) subscriptions.push(unsubscribe)
            try {
              const prepared = await fetch(`${worker.origin}${route}`, {
                method: 'POST', redirect: 'error',
                headers: { authorization: `Bearer ${worker.token}`, 'x-dsh-native-prepare': nonce,
                  'x-dsh-native-prepare-until': prepareUntil.toString() },
                signal: AbortSignal.any([worker.exited, AbortSignal.timeout(3_000)]),
              })
              if (prepared.status !== 204 || prepared.headers.get('x-dsh-native-prepared') !== nonce) {
                await prepared.body?.cancel()
                throw new HostAuthorityError(prepared.status === 429 ? 'busy' : 'upgrade_required')
              }
              acknowledged = true
              worker.signal.throwIfAborted()
              if (workerUnavailable()) throw new HostAuthorityError('unavailable')
            } catch (error) {
              // Without acknowledgement, a cleanup could precede a delayed
              // preparation. Keep the slot until the shared deadline rules it out.
              const cleared = acknowledged &&
                await readCancelledSettlement(worker, route, nonce, () => released, false)
              if (!cleared && !settlement.reported)
                await waitForPreparationExpiry(prepareUntil, worker.exited)
              throw error
            }
          }
          actual.pending = true
          const recoverSettlement = () => {
            if (!worker.cancelUnsettledRequest) return
            waitingForProof = true
            if (settlement.reported) { release(); return }
            // Original responses can be lost while the captured worker is still
            // alive. Only that worker's authenticated receipt frees this slot.
            void readCancelledSettlement(worker, route, nonce, () => released).then((settled) => {
              if (settled) release()
            })
          }
          let response: Response
          try {
            response = await fetch(`${worker.origin}${route}`, {
              method: 'POST', redirect: 'error',
              headers: { authorization: `Bearer ${worker.token}`, 'content-type': 'application/json',
                'x-dsh-native-drain': nonce }, body,
              signal: AbortSignal.any([worker.exited, bodyCancellation.signal,
                ...(worker.cancelUnsettledRequest ? [worker.signal] : [])]),
            })
          } catch (error) {
            recoverSettlement()
            throw error
          }
          if (response.headers.get('x-dsh-native-settled') !== nonce) {
            await response.body?.cancel()
            recoverSettlement()
            throw new HostAuthorityError('upgrade_required')
          }
          actual.pending = false
          // Once the receiver is settled, cancelling response parsing cannot hide service work.
          const cancel = () => { bodyCancellation.abort() }
          worker.signal.addEventListener('abort', cancel, { once: true })
          cancellations.push(() => { worker.signal.removeEventListener('abort', cancel); cancel() })
          if (worker.signal.aborted) cancel()
          return response
        })
      } catch (error) {
        if (error instanceof HostAuthorityError || worker.signal.aborted) throw error
        throw new HostAuthorityError('unavailable')
      } finally {
        for (const cancel of cancellations) cancel()
        if (!actual.pending) release()
        // Unknown effects retain the slot until this same worker's actual exit.
      }
    })()
    return new Promise<T>((resolve, reject) => {
      const abort = () => { reject(rejection(worker.signal.reason)) }
      const cleanup = () => { worker.signal.removeEventListener('abort', abort) }
      worker.signal.addEventListener('abort', abort, { once: true })
      if (worker.signal.aborted) abort()
      void completion.then((value) => { cleanup(); resolve(value) }, (error: unknown) => { cleanup(); reject(rejection(error)) })
    })
  }
}
