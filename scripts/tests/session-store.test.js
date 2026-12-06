import assert from 'node:assert/strict'
import { test } from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fork } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import * as store from '../../dist/util/SessionStore.js'

function directory(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rewards-session-lock-'))
    t.after(() => {
        store.closeSessionStore()
        fs.rmSync(dir, { recursive: true, force: true })
    })
    return dir
}
function worker(t, mode, dir, value) {
    const child = fork(path.join(import.meta.dirname, 'fixtures/session-worker.mjs'), [mode, dir, String(value)], {
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        execArgv: []
    })
    t.after(() => {
        if (child.exitCode === null) child.kill()
    })
    let stderr = ''
    child.stderr.on('data', data => {
        stderr += data
    })
    const ready = new Promise((resolve, reject) => {
        child.once('message', resolve)
        child.once('error', reject)
        child.once('exit', code => reject(new Error(`worker exited before ready: ${code}: ${stderr}`)))
    })
    const done = new Promise((resolve, reject) => {
        child.once('error', reject)
        child.once('exit', code => (code === 0 ? resolve() : reject(new Error(`worker exit ${code}: ${stderr}`))))
    })
    return { child, ready, done }
}
function seed(dir) {
    const db = new DatabaseSync(path.join(dir, 'sessions.db'))
    db.exec(`CREATE TABLE sessions (
        email TEXT NOT NULL, platform TEXT NOT NULL, storage_state TEXT,
        fingerprint TEXT, updated_at INTEGER NOT NULL, PRIMARY KEY(email, platform))`)
    const state = {
        cookies: [],
        origins: [{ origin: 'https://example.test', localStorage: [{ name: 'marker', value: 'preserve' }] }]
    }
    db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?)').run(
        'existing',
        'mobile',
        JSON.stringify(state),
        null,
        Date.now()
    )
    db.close()
    return state
}

test(
    'old implementation reproduces immediate journal-mode lock failure',
    { skip: !process.env.SESSION_STORE_BEFORE },
    async t => {
        const before = await import(process.env.SESSION_STORE_BEFORE)
        const dir = directory(t)
        seed(dir)
        const lock = worker(t, 'lock', dir, 700)
        await lock.ready
        const started = performance.now()
        assert.throws(() => before.loadSession(dir, 'existing', true), /database is locked/)
        assert.ok(performance.now() - started < 500, 'old implementation fails before the short lock releases')
        before.closeSessionStore()
        await lock.done
    }
)

test('short initialization lock waits and preserves existing sessions', async t => {
    const dir = directory(t)
    const state = seed(dir)
    const lock = worker(t, 'lock', dir, 700)
    await lock.ready
    assert.deepEqual(store.loadSession(dir, 'existing', true).storageState, state)
    store.saveResolvedRegion(dir, 'new-account', 'CN')
    assert.equal(store.loadResolvedRegion(dir, 'new-account'), 'CN')
    await lock.done
})

test('lock timeout stays bounded and failed initialization is retryable in the same process', async t => {
    const dir = directory(t)
    const state = seed(dir)
    const lock = worker(t, 'lock', dir, 5700)
    await lock.ready
    const started = performance.now()
    assert.throws(() => store.loadSession(dir, 'existing', true), /database is locked/)
    const elapsed = performance.now() - started
    assert.ok(elapsed >= 4500 && elapsed < 5600, `bounded wait: ${elapsed}ms`)
    await lock.done
    assert.deepEqual(store.loadSession(dir, 'existing', true).storageState, state)
    store.saveResolvedRegion(dir, 'existing', 'CN')
    assert.equal(store.loadResolvedRegion(dir, 'existing'), 'CN')
})

test('four cold-start processes retain both platforms and independent account metadata', async t => {
    const dir = directory(t)
    const workers = Array.from({ length: 4 }, (_, i) => worker(t, 'write', dir, `account-${i}`))
    await Promise.all(workers.map(w => w.ready))
    for (const w of workers) w.child.send('start')
    await Promise.all(workers.map(w => w.done))
    const db = new DatabaseSync(path.join(dir, 'sessions.db'))
    try {
        assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sessions').get().n, 8)
        assert.equal(db.prepare('SELECT COUNT(*) AS n FROM account_metadata').get().n, 4)
        assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
    } finally {
        db.close()
    }
    for (let i = 0; i < 4; i++) {
        assert.deepEqual(store.loadSession(dir, `account-${i}`, true).storageState, { cookies: [], origins: [] })
        assert.deepEqual(store.loadSession(dir, `account-${i}`, false).storageState, { cookies: [], origins: [] })
        assert.equal(store.loadResolvedRegion(dir, `account-${i}`), 'CN')
    }
})
