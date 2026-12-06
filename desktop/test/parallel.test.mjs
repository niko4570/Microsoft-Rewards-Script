import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { DesktopService } from '../lib/service.mjs'
import { defaults, validateSettings, atomicJson } from '../lib/data.mjs'
import { backendEnvironment } from '../lib/runtime.mjs'
import { localDate } from '../lib/dailyState.mjs'

const turn = () => new Promise(resolve => setImmediate(resolve))
async function drain() {
    for (let i = 0; i < 8; i++) await turn()
}
async function fixture(t, { concurrency = 2, failedEmail, startGate } = {}) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rewards-parallel-'))
    const starts = []
    const backends = new Map()
    const sessions = []
    let live = 0
    let peak = 0
    const options = {
        executable: process.execPath,
        resourceDirectory: path.resolve(import.meta.dirname, '../..'),
        dataDirectory: directory,
        version: 'test',
        sessionReader: () => sessions,
        browserDetector: () => ({
            installed: [],
            selected: { id: 'edge', name: 'Edge', executablePath: process.execPath }
        }),
        backendFactory: options => {
            const b = new EventEmitter()
            b.endpoint = null
            b.start = async () => {
                const email = options.settings().email
                if (startGate) await startGate(email)
                if (email === failedEmail) throw new Error('synthetic startup failure')
                b.endpoint = 'fake'
                b.email = email
                backends.set(email, b)
                starts.push(email)
                live++
                peak = Math.max(peak, live)
            }
            b.close = async () => {
                if (b.endpoint) live--
                b.endpoint = null
            }
            b.request = async route => {
                if (route === '/status') return { state: 'idle' }
                if (route === '/stop') b.stopped = true
                return {}
            }
            return b
        }
    }
    const service = new DesktopService(options)
    t.after(async () => {
        await service.close()
        fs.rmSync(directory, { recursive: true, force: true })
    })
    for (const email of ['a@example.com', 'b@example.com', 'c@example.com', 'd@example.com']) {
        await service.saveAccount({ email, name: '' })
        sessions.push(...['mobile', 'desktop'].map(platform => ({ email, platform, hasStorageState: true })))
    }
    await service.saveSettings({ ...service.settings, concurrency })
    const finish = async (email, code = 0, reportAccount = email) => {
        const account = service.settings.accounts.find(a => a.email === email)
        const lane = service.parallel.services.get(account.id)
        const run = lane.runState.value
        atomicJson(
            path.join(directory, 'reports', `tasks-${account.id.replaceAll('-', '').slice(0, 12)}-${Date.now()}.json`),
            {
                account: reportAccount,
                runId: run.runId,
                startedAt: run.startedAt,
                finishedAt: new Date().toISOString(),
                tasks: [{ id: 'daily', status: 'completed' }]
            }
        )
        backends.get(email).emit('status', { state: 'idle', lastExit: { code, at: new Date().toISOString() } })
        await lane.finishing
        await drain()
    }
    return { service, directory, starts, backends, sessions, finish, options, peak: () => peak, live: () => live }
}

test('parallel queue overlaps two accounts, refills as they finish and keeps completion independent', async t => {
    const f = await fixture(t)
    await f.service.startQueue()
    assert.deepEqual(f.starts, ['a@example.com', 'b@example.com'])
    assert.equal(f.peak(), 2)
    let snapshot = await f.service.snapshot()
    assert.equal(snapshot.state, 'running')
    assert.deepEqual(
        snapshot.accounts.map(a => a.automation.status),
        ['running', 'running', 'pending', 'pending']
    )
    const runs = [...f.service.parallel.services.values()].map(lane => lane.runState.value.runId)
    assert.equal(new Set(runs).size, 2)
    await assert.rejects(f.service.startQueue(), /队列/)
    await assert.rejects(f.service.saveSettings(f.service.settings), /队列/)
    await f.finish('b@example.com', 1)
    assert.deepEqual(f.starts, ['a@example.com', 'b@example.com', 'c@example.com'])
    await f.finish('a@example.com')
    await f.finish('c@example.com')
    await f.finish('d@example.com')
    assert.equal(f.peak(), 2)
    assert.equal(f.service.queue.running, false)
    assert.deepEqual(
        f.service.queue.items.map(i => i.status),
        ['completed', 'review', 'completed', 'completed']
    )
    snapshot = await f.service.snapshot()
    assert.deepEqual(
        snapshot.accounts.map(a => a.automation.completedToday),
        [true, false, true, true]
    )
    const failed = f.service.settings.accounts[1]
    assert.match(snapshot.accounts.find(a => a.id === failed.id).review, /导出诊断/)
    assert.equal(snapshot.accounts[0].review, null)
    await f.service.startRun('手动', failed.id)
    assert.equal((await f.service.snapshot()).accounts.find(a => a.id === failed.id).review, null)
    await f.service.close()
    const restored = new DesktopService(f.options)
    assert.deepEqual(
        (await restored.snapshot()).accounts.map(a => a.automation.completedToday),
        [true, false, true, true]
    )
    await restored.close()
})

test('startup failure frees a slot and a foreign account report cannot complete another account', async t => {
    const f = await fixture(t, { failedEmail: 'a@example.com' })
    await f.service.startQueue()
    await drain()
    assert.equal(f.service.queue.items[0].status, 'failed')
    assert.deepEqual(f.starts, ['b@example.com', 'c@example.com'])
    await f.finish('b@example.com', 0, 'a@example.com')
    assert.equal(f.service.queue.items[1].status, 'review')
    assert.equal(f.service.daily.completed('a@example.com', 'tasks', localDate()), false)
    assert.equal(f.peak(), 2)
})

for (const closing of [false, true])
    test(`${closing ? 'close' : 'stop'} cancels all live and pending accounts`, async t => {
        const f = await fixture(t)
        await f.service.startQueue()
        if (closing) await f.service.close()
        else await f.service.stopRun()
        await drain()
        assert.equal(f.live(), 0)
        assert.deepEqual(f.starts, ['a@example.com', 'b@example.com'])
        assert.equal(f.service.queue.running, false)
        assert.deepEqual(
            f.service.queue.items.map(i => i.status),
            ['cancelled', 'cancelled', 'cancelled', 'cancelled']
        )
        if (!closing) {
            assert.ok([...f.backends.values()].every(b => b.stopped))
            await f.service.startQueue([f.service.settings.accounts[2].id])
            assert.equal(f.starts.at(-1), 'c@example.com')
        }
    })

test('stop during concurrent startup waits for both starts and never starts pending accounts', async t => {
    let release
    const gate = new Promise(resolve => {
        release = resolve
    })
    let entered = 0
    const f = await fixture(t, {
        startGate: async () => {
            entered++
            await gate
        }
    })
    const starting = f.service.startQueue()
    while (entered < 2) await turn()
    const stopping = f.service.stopRun()
    release()
    await starting
    await stopping
    await drain()
    assert.equal(f.live(), 0)
    assert.equal(f.starts.length, 2)
    assert.ok([...f.backends.values()].every(b => b.stopped))
    assert.ok(f.service.queue.items.every(i => i.status === 'cancelled'))
})

test('automatic parallel queue skips completed and disabled accounts and deduplicates selected IDs', async t => {
    const f = await fixture(t)
    const [a, b, c, d] = f.service.settings.accounts
    await f.service.saveAccount({ id: d.id, name: '', enabled: false })
    await f.service.saveSettings({ ...f.service.settings, schedule: { enabled: true } })
    f.service.daily.record({ account: a.email, mode: 'tasks', date: localDate() }, true)
    await f.service.scheduler.tick()
    assert.deepEqual(f.starts, [b.email, c.email])
    await f.finish(b.email)
    await f.finish(c.email)
    await f.service.scheduler.tick()
    assert.deepEqual(f.starts, [b.email, c.email])
    await f.service.startQueue([a.id, a.id])
    assert.equal(f.service.queue.items.length, 1)
    assert.equal(f.starts.at(-1), a.email)
})

test('concurrency settings validate, persist and isolate the core to one account per desktop process', async t => {
    const legacy = { ...defaults }
    delete legacy.concurrency
    assert.equal(validateSettings(legacy).concurrency, 1)
    for (const concurrency of [0, 5, 1.5, '2', NaN])
        assert.throws(() => validateSettings({ ...defaults, concurrency }), /同时运行/)
    const f = await fixture(t, { concurrency: 3 })
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.directory, 'desktop.json'))).concurrency, 3)
    assert.equal(
        backendEnvironment({ dataDirectory: f.directory, resourceDirectory: '.', settings: defaults }).CONFIG_CLUSTERS,
        '1'
    )
    await f.service.startQueue()
    assert.equal(f.starts.length, 3)
    assert.equal(f.peak(), 3)
})

test('real independent API processes overlap, refill and terminate their task trees', { timeout: 20000 }, async t => {
    const { Backend } = await import('../lib/backend.mjs')
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rewards-real-parallel-'))
    const resources = path.join(directory, 'resources')
    const data = path.join(directory, 'data')
    const root = path.resolve(import.meta.dirname, '../..')
    fs.mkdirSync(path.join(resources, 'scripts'), { recursive: true })
    fs.mkdirSync(path.join(resources, 'dist'), { recursive: true })
    fs.cpSync(path.join(root, 'scripts/api'), path.join(resources, 'scripts/api'), { recursive: true })
    for (const name of ['package.json', 'env.js', 'runtimePaths.js'])
        fs.copyFileSync(path.join(root, 'scripts', name), path.join(resources, 'scripts', name))
    fs.copyFileSync(path.join(root, 'config.tasks.example.json'), path.join(resources, 'config.tasks.example.json'))
    fs.writeFileSync(path.join(resources, 'package.json'), '{"name":"parallel-test-runtime"}')
    fs.writeFileSync(
        path.join(resources, 'dist/index.js'),
        `
        const fs = require('node:fs'); const path = require('node:path');
        const dir = process.env.MRS_DATA_DIR; const email = process.env.ACCOUNT_1_EMAIL;
        const runId = process.env.MRS_RUN_ID; const startedAt = new Date().toISOString();
        if (process.env.CONFIG_CLUSTERS !== '1' || !runId) process.exit(2);
        fs.writeFileSync(path.join(dir, email + '.started'), JSON.stringify({pid: process.pid, runId}));
        setInterval(() => {
            if (!fs.existsSync(path.join(dir, email + '.release'))) return;
            fs.writeFileSync(path.join(dir, 'reports/tasks-abcdef123456-' + process.pid + '.json'),
                JSON.stringify({account: email, runId, startedAt, finishedAt: new Date().toISOString(), tasks: [{status: 'completed'}]}));
            process.exit(email === 'b@example.com' ? 1 : 0);
        }, 10);
    `
    )
    const emails = ['a@example.com', 'b@example.com', 'c@example.com']
    const service = new DesktopService({
        executable: process.execPath,
        resourceDirectory: resources,
        dataDirectory: data,
        version: 'test',
        backendFactory: options => new Backend(options),
        sessionReader: () =>
            emails.flatMap(email =>
                ['mobile', 'desktop'].map(platform => ({ email, platform, hasStorageState: true }))
            ),
        browserDetector: () => ({
            installed: [],
            selected: { id: 'edge', name: 'test', executablePath: process.execPath }
        })
    })
    t.after(async () => {
        await service.close()
        await fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    })
    const waitFor = async condition => {
        const end = Date.now() + 5000
        while (!condition() && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 15))
        assert.ok(condition(), 'condition did not become true')
    }
    const started = email => fs.existsSync(path.join(data, email + '.started'))
    const release = email => fs.writeFileSync(path.join(data, email + '.release'), '')
    for (const email of emails) await service.saveAccount({ email, name: '' })
    await service.saveSettings({ ...service.settings, concurrency: 2 })
    await service.startQueue()
    await waitFor(() => started(emails[0]) && started(emails[1]))
    assert.equal(started(emails[2]), false)
    const markers = emails.slice(0, 2).map(email => JSON.parse(fs.readFileSync(path.join(data, email + '.started'))))
    assert.notEqual(markers[0].pid, markers[1].pid)
    assert.notEqual(markers[0].runId, markers[1].runId)
    release(emails[0])
    await waitFor(() => started(emails[2]))
    release(emails[1])
    release(emails[2])
    await waitFor(() => !service.queue.running)
    assert.deepEqual(
        (await service.snapshot()).accounts.map(a => a.automation.completedToday),
        [true, false, true]
    )
    for (const email of emails) {
        fs.unlinkSync(path.join(data, email + '.started'))
        fs.unlinkSync(path.join(data, email + '.release'))
    }
    await service.startQueue()
    await waitFor(() => started(emails[0]) && started(emails[1]))
    const pids = emails.slice(0, 2).map(email => JSON.parse(fs.readFileSync(path.join(data, email + '.started'))).pid)
    await service.stopRun()
    await waitFor(() =>
        pids.every(pid => {
            try {
                process.kill(pid, 0)
                return false
            } catch {
                return true
            }
        })
    )
    assert.equal(started(emails[2]), false)
    assert.ok(service.queue.items.every(item => item.status === 'cancelled'))
})

test('stop holds the operation gate until every account backend closes', async t => {
    const f = await fixture(t)
    await f.service.startQueue()
    let release
    const gate = new Promise(resolve => {
        release = resolve
    })
    let entered = false
    const backend = f.backends.get('a@example.com')
    const request = backend.request
    backend.request = async route => {
        if (route === '/stop') {
            entered = true
            await gate
        }
        return request(route)
    }
    const stopping = f.service.stopRun()
    while (!entered) await turn()
    try {
        assert.equal((await f.service.snapshot()).state, 'stopping')
        await assert.rejects(f.service.startQueue(), /停止/)
        await assert.rejects(f.service.saveSettings(f.service.settings), /停止/)
        await assert.rejects(f.service.login(), /停止/)
    } finally {
        release()
    }
    await stopping
    assert.equal(f.live(), 0)
})

test('single-account runs after parallel work never overwrite another account run record', async t => {
    const f = await fixture(t)
    await f.service.startQueue(f.service.settings.accounts.slice(0, 2).map(a => a.id))
    await f.finish('a@example.com')
    await f.finish('b@example.com')
    const [a, b] = f.service.settings.accounts
    const savedB = fs.readFileSync(f.service.accountRuns.get(b.id).file, 'utf8')
    await f.service.startRun('手动', a.id)
    assert.equal(f.service.runState, f.service.accountRuns.get(a.id))
    await f.service.stopRun()
    await f.service.finishing
    await f.service.saveAccount({ email: 'new@example.com', name: '' })
    const added = f.service.settings.accounts.at(-1)
    f.sessions.push(...['mobile', 'desktop'].map(platform => ({ email: added.email, platform, hasStorageState: true })))
    await f.service.startRun('手动', added.id)
    assert.equal(f.service.runState, f.service.primaryRunState)
    assert.equal(fs.readFileSync(f.service.accountRuns.get(b.id).file, 'utf8'), savedB)
    assert.equal(f.service.accountRuns.get(a.id).value.account, a.email)
    assert.equal((await f.service.snapshot()).accounts.find(a => a.id === added.id).automation.status, 'running')
})

test('limit one uses independent lanes and restores per-account records after stop and restart', async t => {
    const f = await fixture(t, { concurrency: 1 })
    const [a, b] = f.service.settings.accounts
    await f.service.startQueue([a.id, b.id])
    assert.deepEqual(f.starts, [a.email])
    assert.equal(f.service.backend.endpoint, null)
    assert.equal(f.service.runState.value, null)
    assert.ok(f.service.parallel.services.has(a.id))
    await f.finish(a.email)
    assert.deepEqual(f.starts, [a.email, b.email])
    assert.equal(f.peak(), 1)
    await f.service.stopRun()
    assert.equal(f.live(), 0)
    assert.equal(f.service.queue.running, false)
    assert.equal(f.service.queue.items[1].status, 'cancelled')
    await f.service.close()
    const restarted = new DesktopService(f.options)
    const snapshot = await restarted.snapshot()
    assert.equal(snapshot.accounts.find(x => x.id === a.id).automation.completedToday, true)
    assert.equal(snapshot.accounts.find(x => x.id === b.id).automation.completedToday, false)
    assert.equal(restarted.accountRuns.get(a.id).value.account, a.email)
    assert.equal(restarted.accountRuns.get(b.id).value.account, b.email)
    assert.equal(snapshot.accounts.find(x => x.id === b.id).interruption !== null, true)
    await restarted.close()
})
