import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DesktopService } from '../lib/service.mjs'

test('existing v2 accounts and sessions survive service initialization unchanged', t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rewards-upgrade-v2-'))
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
    const settings = {
        version: 2,
        accounts: [
            { id: 'alpha', email: 'a@example.com', name: 'A', enabled: true },
            { id: 'beta', email: 'b@example.com', name: 'B', enabled: true }
        ],
        mode: 'tasks-search',
        browser: 'auto',
        concurrency: 2,
        schedule: { enabled: false },
        startOnLogin: false
    }
    const file = path.join(directory, 'desktop.json')
    fs.writeFileSync(file, JSON.stringify(settings))
    const session = path.join(directory, 'sessions', 'sentinel.bin')
    fs.mkdirSync(path.dirname(session), { recursive: true })
    fs.writeFileSync(session, 'synthetic-session-do-not-rewrite')
    const before = fs.readFileSync(file)
    const service = new DesktopService({
        executable: process.execPath,
        resourceDirectory: path.resolve(import.meta.dirname, '../..'),
        dataDirectory: directory,
        version: '0.6.3',
        browserDetector: () => ({ available: false, error: 'test' }),
        sessionReader: () => []
    })
    assert.deepEqual(service.settings.accounts, settings.accounts)
    assert.equal(service.settings.concurrency, 2)
    assert.deepEqual(fs.readFileSync(file), before)
    assert.equal(fs.readFileSync(session, 'utf8'), 'synthetic-session-do-not-rewrite')
})
