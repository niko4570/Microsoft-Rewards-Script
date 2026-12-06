import { DatabaseSync } from 'node:sqlite'
import path from 'node:path'
import * as store from '../../../dist/util/SessionStore.js'
const [mode, directory, value] = process.argv.slice(2)
if (mode === 'lock') {
    const db = new DatabaseSync(path.join(directory, 'sessions.db'))
    db.exec('PRAGMA busy_timeout = 5000')
    db.exec('BEGIN IMMEDIATE')
    process.send('ready')
    setTimeout(() => {
        db.exec('ROLLBACK')
        db.close()
        process.disconnect()
    }, Number(value))
} else {
    process.send('ready')
    process.once('message', () => {
        for (let i = 0; i < 15; i++) {
            store.saveStorageState(directory, value, true, { cookies: [], origins: [] })
            store.saveStorageState(directory, value, false, { cookies: [], origins: [] })
            store.saveResolvedRegion(directory, value, 'CN')
        }
        store.closeSessionStore()
        process.disconnect()
    })
}
