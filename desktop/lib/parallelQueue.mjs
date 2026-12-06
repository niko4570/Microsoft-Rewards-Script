import { dayKey, localDate } from './dailyState.mjs'
import { redact } from './data.mjs'

// Each lane reuses the single-account lifecycle with its own API and run record.
export class ParallelQueue {
    constructor(owner) {
        this.owner = owner
        this.active = new Map()
        this.services = new Map()
        this.advancing = false
    }
    async advance() {
        const owner = this.owner
        if (this.advancing || !owner.queue?.running || owner.stopping) return
        this.advancing = true
        try {
            do {
                const starts = []
                for (const item of owner.queue.items) {
                    if (!owner.queue.running || owner.stopping || this.active.size >= owner.settings.concurrency) break
                    if (item.status !== 'pending') continue
                    const account = owner.account(item.id)
                    if (
                        owner.queue.source === '自动' &&
                        owner.daily.completed(account.email, owner.queue.mode, localDate(owner.now()))
                    ) {
                        item.status = 'skipped'
                        continue
                    }
                    starts.push(this.launch(item))
                }
                await Promise.all(starts)
            } while (
                owner.queue.running &&
                !owner.stopping &&
                this.active.size < owner.settings.concurrency &&
                owner.queue.items.some(item => item.status === 'pending')
            )
        } finally {
            this.advancing = false
            this.update()
        }
    }
    async launch(item) {
        const owner = this.owner
        const lane = owner.createQueueLane(item.id)
        this.services.set(item.id, lane)
        this.active.set(item.id, lane)
        item.status = 'running'
        let started = false
        let settled = false
        const settle = error => {
            if (settled) return
            settled = true
            lane.off('change', check)
            this.active.delete(item.id)
            if (item.status !== 'cancelled') {
                if (error) {
                    item.status = 'failed'
                    item.safeToRetry = Boolean(error.safeToRetry)
                    item.error = redact(error.message)
                    owner.accountErrors[item.id] = item.error
                    if (owner.queue.source === '自动') {
                        const run = {
                            account: owner.account(item.id).email,
                            mode: owner.queue.mode,
                            date: localDate(owner.now())
                        }
                        if (error.safeToRetry) owner.scheduler.attempts.delete(dayKey(run.account, run.mode, run.date))
                        else owner.scheduler.markAttempt(run)
                    }
                } else {
                    const run = lane.runState.value
                    item.status = run && owner.daily.completed(run.account, run.mode, run.date) ? 'completed' : 'review'
                }
            }
            this.update()
            setImmediate(
                () =>
                    void this.advance().catch(error => {
                        owner.error = redact(error.message)
                        owner.emit('change')
                    })
            )
        }
        const check = () => {
            if (started && !lane.operation && !lane.finishing && lane.runState.value?.status !== 'running') settle()
        }
        lane.on('change', check)
        owner.emit('change')
        try {
            await lane.startRun(owner.queue.source, item.id)
            started = true
            check()
        } catch (error) {
            settle(error)
        }
    }
    update() {
        const owner = this.owner
        if (owner.queue?.running && !this.active.size && !owner.queue.items.some(item => item.status === 'pending'))
            owner.queue.running = false
        owner.emit('change')
    }
    stop(closing = false) {
        if (this.stopping) return this.stopping
        this.stopping = this.stopActive(closing).finally(() => {
            this.stopping = null
            this.owner.emit('change')
        })
        return this.stopping
    }
    async stopActive(closing) {
        const owner = this.owner
        if (owner.queue) {
            owner.queue.running = false
            for (const item of owner.queue.items)
                if (['pending', 'running'].includes(item.status)) item.status = 'cancelled'
        }
        const results = await Promise.allSettled(
            [...this.active.values()].map(async lane => {
                if (closing) await lane.close()
                else {
                    try {
                        await lane.stopRun()
                        await lane.finishing
                    } finally {
                        // Even a failed /stop response must not leave a browser tree running.
                        await lane.close()
                    }
                }
            })
        )
        this.active.clear()
        this.update()
        const failed = results.find(result => result.status === 'rejected')
        if (failed) throw failed.reason
    }
}
